import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpDelegateTaskInput,
  type ProjectHubConfig,
  type ProjectHubWorkerModelPreferences,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProjectHubStorageError } from "../projectHub/ProjectHubErrors.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const now = DateTime.makeUnsafe(1_700_000_000_000);
const localEnvironmentId = EnvironmentId.make("env-local");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const projectId = ProjectId.make("project-hub-prefs");
const parentThreadId = ThreadId.make("thread:project:mcp%3Ahub-prefs:coord");
const parentRunId = RunId.make("run:parent");
const parentNodeId = NodeId.make("node:parent");

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");

const parentSelection: ModelSelection = {
  instanceId: claudeInstanceId,
  model: "claude-opus-4-6",
};

const implPreference: ModelSelection = {
  instanceId: antigravityInstanceId,
  model: "gemini-4-neon",
  options: [
    { id: "thought_level", value: "high" },
    { id: "fastMode", value: false },
  ],
};

const reviewPreference: ModelSelection = {
  instanceId: codexInstanceId,
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const makeProviders = (options?: {
  readonly codexDisabled?: boolean;
  readonly antigravityModels?: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly isCustom: boolean;
    readonly capabilities?: unknown;
  }>;
}): ReadonlyArray<ServerProvider> =>
  [
    {
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude Code",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T12:00:00.000Z",
      models: [
        { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
        {
          slug: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          isCustom: false,
          capabilities: null,
        },
      ],
    },
    {
      instanceId: antigravityInstanceId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T12:00:00.000Z",
      models: options?.antigravityModels ?? [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
              {
                id: "fastMode",
                label: "Fast mode",
                type: "boolean",
              },
            ],
          },
        },
      ],
    },
    {
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: options?.codexDisabled !== true,
      installed: true,
      version: null,
      status: options?.codexDisabled === true ? "disabled" : "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T12:00:00.000Z",
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2 Sol",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
        {
          slug: "gpt-6.1-sol",
          name: "GPT-6.1 Sol",
          isCustom: false,
          capabilities: null,
        },
      ],
    },
  ] as unknown as ReadonlyArray<ServerProvider>;

const makeScope = (overrides?: Partial<McpInvocationScope>): McpInvocationScope => ({
  environmentId: localEnvironmentId,
  requestNamespace: "provider-session-hub-prefs",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-hub-prefs",
    providerInstanceId: claudeInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  ...overrides,
});

const makeHubConfig = (
  workerModelPreferences: ProjectHubWorkerModelPreferences,
  enabled = true,
): ProjectHubConfig =>
  ({
    projectId,
    enabled,
    goal: "Ship cleanly",
    coordinatorThreadId: parentThreadId,
    coordinatorModelSelection: parentSelection,
    workerModelPreferences,
  }) as unknown as ProjectHubConfig;

interface HarnessOptions {
  readonly hubConfig?: ProjectHubConfig | null;
  readonly hubGetConfigError?: ProjectHubStorageError;
  readonly omitHubService?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly disabledForProject?: ReadonlySet<ProviderInstanceId>;
}

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const dispatchedSelections = yield* Ref.make<ReadonlyArray<ModelSelection>>([]);
    const remoteCalls = yield* Ref.make<
      ReadonlyArray<
        OrchestratorMcpDelegateTaskInput & {
          readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
            readonly environmentId: EnvironmentId;
          };
        }
      >
    >([]);
    const subagents = new Map<NodeId, OrchestrationV2Subagent>();
    const childSelections = new Map<ThreadId, ModelSelection>();
    let seq = 0;

    const providers = options.providers ?? makeProviders();
    const disabledForProject = options.disabledForProject ?? new Set<ProviderInstanceId>();

    const makeParentProjection = (): OrchestrationV2ThreadProjection =>
      ({
        thread: {
          id: parentThreadId,
          projectId,
          title: "Coordinator",
          modelSelection: parentSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          activeProviderThreadId: null,
          archivedAt: null,
          deletedAt: null,
          providerInstanceId: claudeInstanceId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: parentThreadId,
          },
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
        runs: [
          {
            id: parentRunId,
            threadId: parentThreadId,
            rootNodeId: parentNodeId,
            providerInstanceId: claudeInstanceId,
            runtimeMode: "full-access",
            interactionMode: "default",
            ordinal: 1,
            status: "running",
            modelSelection: parentSelection,
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            errorMessage: null,
          } as unknown as OrchestrationV2Run,
        ],
        visibleTurnItems: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        contextTransfers: [],
        subagents: [...subagents.values()],
        providerThreads: [],
        updatedAt: now,
      }) as unknown as OrchestrationV2ThreadProjection;

    const hubLayer =
      options.omitHubService === true
        ? Layer.empty
        : Layer.succeed(ProjectHubService.ProjectHubService, {
            getConfig: () =>
              options.hubGetConfigError !== undefined
                ? Effect.fail(options.hubGetConfigError)
                : Effect.succeed(options.hubConfig ?? null),
            consumeReviewRound: () => Effect.succeed({ enforced: false as const }),
          } as unknown as ProjectHubService.ProjectHubService["Service"]);

    const layer = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          hubLayer,
          Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
            runStarted: () => Effect.void,
            turnCompleted: () => Effect.void,
            runSettled: () => Effect.void,
            recordDelegateRole: () => Effect.void,
            getDelegateRole: () => Effect.undefined,
          }),
          NodeCrypto.layer,
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadShell: () => Effect.succeed(makeParentProjection().thread as never),
            getThreadRecords: (threadId) =>
              Effect.sync(() => {
                if (threadId === parentThreadId) return makeParentProjection();
                const childSelection = childSelections.get(threadId) ?? parentSelection;
                return {
                  ...makeParentProjection(),
                  thread: {
                    ...makeParentProjection().thread,
                    id: threadId,
                    modelSelection: childSelection,
                    providerInstanceId: childSelection.instanceId,
                    lineage: {
                      parentThreadId,
                      relationshipToParent: "subagent",
                      rootThreadId: parentThreadId,
                    },
                  },
                  runs: [],
                  subagents: [],
                } as unknown as OrchestrationV2ThreadProjection;
              }),
            isProviderInstanceEnabledForProject: ({ instanceId }) =>
              Effect.succeed(!disabledForProject.has(instanceId)),
            dispatch: (command) =>
              Effect.gen(function* () {
                const req = command as {
                  readonly commandId: string;
                  readonly task: string;
                  readonly modelSelection: ModelSelection;
                };
                yield* Ref.update(dispatchedSelections, (list) => [...list, req.modelSelection]);
                const childId = ThreadId.make(`thread:delegated-task:child-${++seq}`);
                const taskId = NodeId.make(`node:subagent-${seq}`);
                childSelections.set(childId, req.modelSelection);
                const subagent: OrchestrationV2Subagent = {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  childThreadId: childId,
                  driver: ProviderDriverKind.make(String(req.modelSelection.instanceId)),
                  providerInstanceId: req.modelSelection.instanceId,
                  model: req.modelSelection.model,
                  prompt: req.task,
                  title: "Child",
                  status: "running",
                  result: null,
                  completionDelivery: { state: "pending" },
                  createdAt: now,
                  updatedAt: now,
                } as unknown as OrchestrationV2Subagent;
                subagents.set(taskId, subagent);
                return {
                  storedEvents: [
                    {
                      sequence: seq,
                      commandId: req.commandId,
                      event: { type: "subagent.updated", payload: subagent },
                    },
                  ],
                } as never;
              }),
            delegatedTaskResultPending: () => Effect.succeed(false),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshInstance: () => Effect.succeed(providers),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({
            delegate: (_scope, input) =>
              Effect.gen(function* () {
                yield* Ref.update(remoteCalls, (calls) => [...calls, input]);
                const taskId = NodeId.make(`node:remote-${++seq}`);
                const subagent: OrchestrationV2Subagent = {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  childThreadId: null,
                  remoteChild: {
                    environmentId: input.target.environmentId,
                    threadId: ThreadId.make(`thread:remote-${seq}`),
                    label: "Remote",
                  },
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: claudeInstanceId,
                  model: input.target.model ?? parentSelection.model,
                  prompt: input.task,
                  title: "Remote Child",
                  status: "running",
                  result: null,
                  completionDelivery: { state: "pending" },
                  createdAt: now,
                  updatedAt: now,
                } as unknown as OrchestrationV2Subagent;
                subagents.set(taskId, subagent);
                return { taskId };
              }),
            runStatus: () => Effect.succeed("running" as const),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );

    return { layer, dispatchedSelections, remoteCalls };
  });

describe("OrchestratorMcpService Hub workerModelPreferences", () => {
  it.effect(
    "auto-applies workerModelPreferences by role (review -> review; all other/omitted -> implementation) and preserves target.options overrides",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const reviewResult = yield* service.delegateTask(scope, {
            task: "Review the diff",
            role: "review",
          });
          expect(reviewResult.providerInstanceId).toBe(codexInstanceId);
          expect(reviewResult.model).toBe("gpt-6.2-sol");
          expect(reviewResult.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
          expect(reviewResult.preferenceOverride).toBeUndefined();

          const nonReviewRoles = [
            "implementation",
            "research",
            "design",
            "test",
            "general",
            undefined,
          ] as const;
          for (const role of nonReviewRoles) {
            const res = yield* service.delegateTask(scope, {
              task: `Work for ${role ?? "omitted"}`,
              ...(role === undefined ? {} : { role }),
            });
            expect(res.providerInstanceId).toBe(antigravityInstanceId);
            expect(res.model).toBe("gemini-4-neon");
            expect(res.options).toEqual([
              { id: "thought_level", value: "high" },
              { id: "fastMode", value: false },
            ]);
            expect(res.preferenceOverride).toBeUndefined();
          }

          // Local environmentId matching scope.environmentId still auto-applies Hub preferences.
          const explicitLocalEnv = yield* service.delegateTask(scope, {
            task: "Local env review",
            role: "review",
            target: { environmentId: localEnvironmentId },
          });
          expect(explicitLocalEnv.providerInstanceId).toBe(codexInstanceId);
          expect(explicitLocalEnv.model).toBe("gpt-6.2-sol");
          expect(explicitLocalEnv.preferenceOverride).toBeUndefined();

          // Caller target.options overrides matching option id while keeping other preference options.
          const mergedOptions = yield* service.delegateTask(scope, {
            task: "Override thinking level",
            role: "implementation",
            target: { options: [{ id: "thought_level", value: "medium" }] },
          });
          expect(mergedOptions.providerInstanceId).toBe(antigravityInstanceId);
          expect(mergedOptions.model).toBe("gemini-4-neon");
          expect(mergedOptions.options).toEqual([
            { id: "fastMode", value: false },
            { id: "thought_level", value: "medium" },
          ]);
          expect(mergedOptions.preferenceOverride).toBeUndefined();

          // Explicit empty options clears preference options without overriding model/provider.
          const clearedOptions = yield* service.delegateTask(scope, {
            task: "Clear options",
            role: "review",
            target: { options: [] },
          });
          expect(clearedOptions.providerInstanceId).toBe(codexInstanceId);
          expect(clearedOptions.model).toBe("gpt-6.2-sol");
          expect(clearedOptions.options).toEqual([]);
          expect(clearedOptions.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "lets explicit target override workerModelPreferences and attaches preferenceOverride only when resolved provider/model differs",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          // Explicit override to a different provider/model returns preferenceOverride.
          const overridden = yield* service.delegateTask(scope, {
            task: "Review with Claude",
            role: "review",
            target: {
              providerInstanceId: claudeInstanceId,
              model: "claude-sonnet-4-6",
            },
          });
          expect(overridden.providerInstanceId).toBe(claudeInstanceId);
          expect(overridden.model).toBe("claude-sonnet-4-6");
          expect(overridden.preferenceOverride).toEqual({
            role: "review",
            configured: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            requested: {
              providerInstanceId: claudeInstanceId,
              model: "claude-sonnet-4-6",
            },
          });

          // Explicit override with omitted role reports role: "general" against implementation slot.
          const omittedRoleOverride = yield* service.delegateTask(scope, {
            task: "Quick task on Codex",
            target: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.1-sol",
            },
          });
          expect(omittedRoleOverride.preferenceOverride).toEqual({
            role: "general",
            configured: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [
                { id: "thought_level", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
            requested: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.1-sol",
            },
          });

          // Explicit target matching configured provider/model omits preferenceOverride.
          const matchingExplicit = yield* service.delegateTask(scope, {
            task: "Explicitly pass review preference",
            role: "review",
            target: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.2-sol",
            },
          });
          expect(matchingExplicit.providerInstanceId).toBe(codexInstanceId);
          expect(matchingExplicit.model).toBe("gpt-6.2-sol");
          expect(matchingExplicit.preferenceOverride).toBeUndefined();

          // Explicit driverKind-only override also wins and reports preferenceOverride when different.
          const driverOverride = yield* service.delegateTask(scope, {
            task: "Use claude driver",
            role: "review",
            target: {
              driverKind: ProviderDriverKind.make("claudeAgent"),
            },
          });
          expect(driverOverride.providerInstanceId).toBe(claudeInstanceId);
          expect(driverOverride.preferenceOverride?.role).toBe("review");
          expect(driverOverride.preferenceOverride?.requested.providerInstanceId).toBe(
            claudeInstanceId,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "fails open gracefully to inherited defaults when preferred provider/model is unavailable or disabled for the project",
    () =>
      Effect.gen(function* () {
        // 1. Preferred review provider disabled globally; preferred implementation model missing.
        const unavailableHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
          providers: makeProviders({
            codexDisabled: true,
            antigravityModels: [
              { slug: "other-model", name: "Other Model", isCustom: false, capabilities: null },
            ],
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const reviewFallback = yield* service.delegateTask(scope, {
            task: "Review while codex disabled",
            role: "review",
          });
          expect(reviewFallback.providerInstanceId).toBe(claudeInstanceId);
          expect(reviewFallback.model).toBe("claude-opus-4-6");
          expect(reviewFallback.preferenceOverride).toBeUndefined();

          const implFallback = yield* service.delegateTask(scope, {
            task: "Implement while preferred model missing",
            role: "implementation",
          });
          expect(implFallback.providerInstanceId).toBe(claudeInstanceId);
          expect(implFallback.model).toBe("claude-opus-4-6");
          expect(implFallback.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(unavailableHarness.layer));

        // 2. Preferred provider disabled for this specific project.
        const projectDisabledHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
          disabledForProject: new Set([codexInstanceId]),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const reviewFallback = yield* service.delegateTask(scope, {
            task: "Review while codex disabled for project",
            role: "review",
          });
          expect(reviewFallback.providerInstanceId).toBe(claudeInstanceId);
          expect(reviewFallback.model).toBe("claude-opus-4-6");
          expect(reviewFallback.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(projectDisabledHarness.layer));

        // 3. Hub config storage error fails open without crashing delegate_task.
        const errorHarness = yield* makeHarness({
          hubGetConfigError: new ProjectHubStorageError({
            operation: "getConfig",
            cause: new Error("db locked"),
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(makeScope(), {
            task: "Implement during transient hub read error",
            role: "implementation",
          });
          expect(result.providerInstanceId).toBe(claudeInstanceId);
          expect(result.model).toBe("claude-opus-4-6");
          expect(result.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(errorHarness.layer));
      }),
  );

  it.effect(
    "does not leak local Hub workerModelPreferences into remote environment delegations",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(makeScope(), {
            task: "Run on remote environment",
            role: "review",
            target: { environmentId: remoteEnvironmentId },
          });
          expect(result.preferenceOverride).toBeUndefined();
          const calls = yield* Ref.get(harness.remoteCalls);
          expect(calls).toHaveLength(1);
          expect(calls[0]?.target).toEqual({ environmentId: remoteEnvironmentId });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "surfaces workerModelPreferences in orchestrator_capabilities on enabled Hub threads and omits on non-Hub threads and remote queries",
    () =>
      Effect.gen(function* () {
        // Enabled Hub with both preferences configured.
        const fullHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const localCaps = yield* service.capabilities(scope);
          expect(localCaps.workerModelPreferences).toEqual({
            implementation: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [
                { id: "thought_level", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
            review: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            note: expect.stringContaining("Omit `target` on `delegate_task`"),
          });

          // Explicit local environmentId still surfaces Hub preferences.
          const explicitLocalCaps = yield* service.capabilities(scope, {
            environmentId: localEnvironmentId,
          });
          expect(explicitLocalCaps.workerModelPreferences).toEqual(
            localCaps.workerModelPreferences,
          );

          // Remote environmentId query must NOT leak local Hub preferences.
          const remoteCaps = yield* service.capabilities(scope, {
            environmentId: remoteEnvironmentId,
          });
          expect(remoteCaps.workerModelPreferences).toBeUndefined();

          // Outside/linked client without thread scope must NOT leak project preferences.
          const outsideCaps = yield* service.capabilities(
            makeScope({
              thread: undefined,
              client: {
                sessionId: "linked-1",
                label: "Remote Peer",
                access: "full-access",
                linked: true,
              },
            }),
          );
          expect(outsideCaps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(fullHarness.layer));

        // Partial configuration (only review set) omits implementation slot.
        const partialHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: null,
            review: reviewPreference,
          }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences?.implementation).toBeUndefined();
          expect(caps.workerModelPreferences?.review).toEqual({
            providerInstanceId: codexInstanceId,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          });
        }).pipe(Effect.provide(partialHarness.layer));

        // Both slots null -> omit workerModelPreferences entirely.
        const emptyPrefsHarness = yield* makeHarness({
          hubConfig: makeHubConfig({ implementation: null, review: null }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(emptyPrefsHarness.layer));

        // Disabled Hub -> omit workerModelPreferences.
        const disabledHubHarness = yield* makeHarness({
          hubConfig: makeHubConfig(
            { implementation: implPreference, review: reviewPreference },
            false,
          ),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(disabledHubHarness.layer));

        // Non-Hub thread (no config) -> omit workerModelPreferences.
        const nonHubHarness = yield* makeHarness({ hubConfig: null });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(nonHubHarness.layer));
      }),
  );
});
