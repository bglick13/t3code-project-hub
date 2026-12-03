import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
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
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const now = DateTime.makeUnsafe(1_700_000_000_000);
const projectId = ProjectId.make("project-delegate-role");
const parentThreadId = ThreadId.make("thread:project:mcp%3Adelegate-role:coord");
const parentRunId = RunId.make("run:parent");
const parentNodeId = NodeId.make("node:parent");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const makeProvider = (): ServerProvider =>
  ({
    instanceId: codexInstanceId,
    driver: codexDriver,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-03T12:00:00.000Z",
    models: [{ slug: "gpt-6-sol", name: "GPT-6 Sol", isCustom: false }],
  }) as unknown as ServerProvider;

const makeScope = (): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  requestNamespace: "provider-session-delegate-role",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-delegate-role",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

describe("OrchestratorMcpService delegateRole recording", () => {
  it.effect(
    "records explicit delegateRole and defaults omitted role to general in ProviderTurnAnalytics",
    () =>
      Effect.gen(function* () {
        const recorded = yield* Ref.make<
          ReadonlyArray<readonly [ThreadId, ProviderUsageAnalytics.DelegateRole]>
        >([]);
        let seq = 0;
        const subagents: Array<OrchestrationV2Subagent> = [];

        const makeParentProjection = (): OrchestrationV2ThreadProjection =>
          ({
            thread: {
              id: parentThreadId,
              projectId,
              title: "Coordinator",
              modelSelection: { instanceId: codexInstanceId, model: "gpt-6-sol" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: null,
              activeProviderThreadId: null,
              archivedAt: null,
              deletedAt: null,
              providerInstanceId: codexInstanceId,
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
                providerInstanceId: codexInstanceId,
                runtimeMode: "full-access",
                interactionMode: "default",
                ordinal: 1,
                status: "running",
                modelSelection: { instanceId: codexInstanceId, model: "gpt-6-sol" },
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
            subagents: [...subagents],
            providerThreads: [],
            updatedAt: now,
          }) as unknown as OrchestrationV2ThreadProjection;

        const layer = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
                runStarted: () => Effect.void,
                turnCompleted: () => Effect.void,
                runSettled: () => Effect.void,
                recordDelegateRole: (threadId, role) =>
                  Ref.update(recorded, (current) => [...current, [threadId, role] as const]),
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
                  Effect.succeed(
                    threadId === parentThreadId
                      ? makeParentProjection()
                      : ({
                          ...makeParentProjection(),
                          thread: {
                            ...makeParentProjection().thread,
                            id: threadId,
                            lineage: {
                              parentThreadId,
                              relationshipToParent: "subagent",
                              rootThreadId: parentThreadId,
                            },
                          },
                          runs: [],
                          subagents: [],
                        } as unknown as OrchestrationV2ThreadProjection),
                  ),
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                dispatch: (command) =>
                  Effect.sync(() => {
                    const req = command as { readonly commandId: string; readonly task: string };
                    const childId = ThreadId.make(`thread:delegated-task:child-${++seq}`);
                    const subagent: OrchestrationV2Subagent = {
                      id: NodeId.make(`node:subagent-${seq}`),
                      threadId: parentThreadId,
                      runId: parentRunId,
                      parentNodeId,
                      origin: "app_owned",
                      createdBy: "agent",
                      driver: codexDriver,
                      providerInstanceId: codexInstanceId,
                      providerThreadId: null,
                      childThreadId: childId,
                      nativeTaskRef: null,
                      prompt: req.task,
                      title: "Child",
                      model: "gpt-6-sol",
                      status: "pending",
                      result: null,
                      startedAt: null,
                      completedAt: null,
                      updatedAt: now,
                    };
                    subagents.push(subagent);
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
              }),
              ServerSettings.layerTest(),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([makeProvider()]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );

        const scope = makeScope();
        const result = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const explicit = yield* mcp.delegateTask(scope, {
            task: "Design the analytics schema.",
            role: "design",
            mode: "async",
            clientRequestId: "role-explicit",
          });
          const defaulted = yield* mcp.delegateTask(scope, {
            task: "Run general maintenance.",
            mode: "async",
            clientRequestId: "role-default",
          });
          return { explicit, defaulted };
        }).pipe(Effect.provide(layer));

        expect(yield* Ref.get(recorded)).toEqual([
          [result.explicit.childThreadId, "design"],
          [result.defaulted.childThreadId, "general"],
        ]);
      }),
  );
});
