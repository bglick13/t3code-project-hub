import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../orchestration-v2/ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as CheckpointRollbackService from "../orchestration-v2/CheckpointRollbackService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const makeTurnProjection = (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly worktreePath: string;
  readonly createdBy?: "user" | "system";
  readonly freshContext?: boolean;
}): OrchestrationV2ThreadProjection => {
  const now = DateTime.makeUnsafe("2026-12-06T12:00:00Z");
  const rootNodeId = NodeId.make(`node:${input.runId}`);
  const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.runId}`);
  const providerSessionId = ProviderSessionId.make(`provider-session:${input.runId}`);
  const instanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make(`scope:${input.runId}`);

  return {
    thread: {
      id: input.threadId,
      activeProviderThreadId: providerThreadId,
      projectId: input.projectId,
      title: `Thread ${input.threadId}`,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/test",
      worktreePath: input.worktreePath,
      taskFolderId: null,
      latestTurn: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    runs: [
      {
        id: input.runId,
        threadId: input.threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId,
        userMessageId: input.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        ...(input.freshContext === true ? { freshContext: true } : {}),
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId: input.threadId,
        runId: input.runId,
        parentNodeId: null,
        kind: "root_run",
        providerThreadId,
        checkpointScopeId,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    ],
    attempts: [
      {
        id: attemptId,
        threadId: input.threadId,
        runId: input.runId,
        rootNodeId,
        providerThreadId,
        attemptOrdinal: 1,
        reason: "initial",
        status: "starting",
        startedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: input.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    messages: [
      {
        id: input.messageId,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        role: "user",
        text: input.text,
        attachments: [],
        streaming: false,
        createdBy: input.createdBy ?? "user",
        creationSource: input.createdBy === "system" ? "server" : "web",
        createdAt: now,
        updatedAt: now,
      },
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: input.worktreePath,
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
};

it.effect(
  "server layer topology injects <t3_project_context> into Coordinator, rotation boot, and worker turns with runtime deps attached",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-ctx-wiring-" });
        const workspaceRoot = path.join(stateDir, "repo");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });

        const projectId = ProjectId.make("proj-server-wiring");
        const coordThreadId = ThreadId.make("thread:wiring-coord");
        const workerAThreadId = ThreadId.make("thread:wiring-worker-a");
        const workerBThreadId = ThreadId.make("thread:wiring-worker-b");
        const hubEnvId = EnvironmentId.make("env-server-wiring");

        const projectionsByThread = new Map<ThreadId, OrchestrationV2ThreadProjection>();
        const capturedTurns: Array<{
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly text: string;
        }> = [];
        const sentRotationPrompts: Array<string> = [];

        const layerProjectionStore = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === coordThreadId
                ? ({
                    id: coordThreadId,
                    projectId,
                    title: "Coordinator",
                    activeRunId: null,
                    deletedAt: null,
                    settledAt: null,
                    createdAt: DateTime.makeUnsafe("2026-12-06T11:00:00Z"),
                    updatedAt: DateTime.makeUnsafe("2026-12-06T11:30:00Z"),
                  } as never)
                : null,
            ),
          getThreadProjection: (threadId) => {
            const existing = projectionsByThread.get(threadId);
            if (existing !== undefined) return Effect.succeed(existing);
            return Effect.succeed(
              makeTurnProjection({
                projectId,
                threadId,
                runId: RunId.make(`run:empty:${threadId}`),
                messageId: MessageId.make(`msg:empty:${threadId}`),
                text: "Initial",
                worktreePath: workspaceRoot,
              }),
            );
          },
          getTurnStartContext: (threadId) => {
            const projection = projectionsByThread.get(threadId);
            if (projection === undefined) {
              return Effect.die(`Missing test projection for ${threadId}`);
            }
            return Effect.succeed({
              ...projection,
              hasConversation: false,
            } as never);
          },
          getRun: (threadId, runId) =>
            Effect.succeed(
              projectionsByThread.get(threadId)?.runs.find((candidate) => candidate.id === runId),
            ),
          getRuntimeRecoveryProjection: (threadId) =>
            Effect.succeed({
              ...projectionsByThread.get(threadId)!,
              hasConversation: false,
            } as never),
          getThreadRecords: (threadId) => Effect.succeed(projectionsByThread.get(threadId)!),
          getForkSourceRunIds: () => Effect.succeed([]),
          getTurnItem: () => Effect.succeed(null),
          getTurnStartHistory: () => Effect.succeed([]),
        });

        const layerEventSink = Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent: ({ threadId, runId, activeAttemptId, expectedStatus, events }) =>
            Effect.sync(() => {
              let current = projectionsByThread.get(threadId);
              const run = current?.runs.find((candidate) => candidate.id === runId);
              const committed =
                current !== undefined &&
                run !== undefined &&
                run.activeAttemptId === activeAttemptId &&
                run.status === expectedStatus;
              if (committed && current !== undefined) {
                for (const event of events) {
                  current = ProjectionStore.applyToProjection(current, event);
                }
                projectionsByThread.set(threadId, current);
              }
              return { committed, storedEvents: [] };
            }),
          write: ({ events }) =>
            Effect.sync(() => {
              for (const event of events) {
                const current = projectionsByThread.get(event.threadId);
                if (current !== undefined) {
                  projectionsByThread.set(
                    event.threadId,
                    ProjectionStore.applyToProjection(current, event),
                  );
                }
              }
              return [];
            }),
        });

        const layerProviderSessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: (input) => {
            const projection = projectionsByThread.get(input.threadId)!;
            const providerThread = projection.providerThreads[0]!;
            const run = projection.runs[0]!;
            const providerSession = {
              id: input.providerSessionId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              status: "ready",
              cwd: workspaceRoot,
              model: null,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: projection.updatedAt,
              updatedAt: projection.updatedAt,
              lastError: null,
            };
            const startTurn = vi.fn((turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
              Effect.sync(() => {
                capturedTurns.push({
                  threadId: projection.thread.id,
                  runId: run.id,
                  text: turn.message.text,
                });
              }),
            );
            return Effect.succeed({
              driver: providerThread.driver,
              providerSession,
              events: Stream.empty,
              ensureThread: () => Effect.succeed(providerThread),
              resumeThread: () => Effect.succeed(providerThread),
              startTurn,
            } as never);
          },
          isLive: () => Effect.succeed(false),
          get: () => Effect.succeedNone,
        });

        const layerRunExecution = Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          forkBaseline: () => Effect.succeed(Effect.void),
          startRootRun: (runInput) =>
            runInput.session.startTurn(runInput as never).pipe(Effect.orDie),
        });

        const workerShells = new Map([
          [
            workerAThreadId,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerAThreadId),
              projectId,
              title: "Worker A implementing wiring",
              branch: GitRefName.make("t3/worker-a"),
            },
          ],
          [
            workerBThreadId,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerBThreadId),
              projectId,
              title: "Worker B verifying rotation",
              branch: GitRefName.make("t3/worker-b"),
            },
          ],
        ]);
        const layerThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(workerShells.get(id) ?? null),
          listProjectThreads: ({ projectId: targetProjectId }) =>
            Effect.succeed(
              [...workerShells.values()].filter((shell) => shell.projectId === targetProjectId),
            ),
          sendToThread: (input) =>
            Effect.sync(() => {
              sentRotationPrompts.push(input.text);
              return {
                run: {
                  id: RunId.make("run:coord-rotation-boot"),
                  modelSelection: input.modelSelection ?? {
                    instanceId: ProviderInstanceId.make("codex-personal"),
                    model: "gpt-5.4",
                  },
                },
              } as never;
            }),
        });

        // Mirrors runtimeLayer.ts: ProviderTurnStartService.layer sits inside EffectWorker inside
        // layerOrchestrationApplication, which is ABOVE ProjectHubLayer.layerWorkflowBridge.
        const layerProviderTurnStartProvided = ProviderTurnStartService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerEventSink,
              Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
              IdAllocator.layer,
              layerNoTaskFolders,
              Layer.mock(GitWorkflow.GitWorkflowService)({}),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot } as never),
              }),
              Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
                runForThread: () => Effect.succeed({ status: "no-script" }),
              }),
              Layer.mock(ProviderAuthService.ProviderAuthService)({
                tryHandlePromptCommand: () => Effect.succeed(false),
              }),
              layerProjectionStore,
              layerProviderSessions,
              layerRunExecution,
              Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                resolve: ({ thread }) =>
                  Effect.succeed({
                    cwd: thread.worktreePath ?? workspaceRoot,
                    runtimeMode: thread.runtimeMode,
                  } as never),
              }),
              Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
              Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
            ),
          ),
        );

        const layerEffectOutbox = EffectOutbox.layer.pipe(
          Layer.provide(SqlitePersistence.layerMemory),
        );

        const layerOrchestrationApplication = Layer.mergeAll(
          EffectWorker.layerWithOptions({ maxAttempts: 1 }).pipe(
            Layer.provideMerge(
              Layer.merge(
                EffectWorker.layerExecutor.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      layerProviderTurnStartProvided,
                      layerProviderSessions,
                      Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
                      Layer.mock(RunFinalizationService.RunFinalizationService)({}),
                      Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
                      Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
                      Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
                      layerThreadManagement,
                      layerProjectionStore,
                      Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
                    ),
                  ),
                ),
                layerEffectOutbox,
              ),
            ),
          ),
          layerThreadManagement,
          layerProjectionStore,
        );

        // Mirrors server.ts: startRuntime + ProjectHubLayer.layer sit above orchestration,
        // while layerWorkflowBridge sits below orchestration and above ServerEnvironment/Config.
        const serverTopologyLayer = Layer.effectDiscard(ProjectHubLayer.startRuntime).pipe(
          Layer.provide(
            Layer.mock(CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher)({
              start: () => Effect.void,
            }),
          ),
          Layer.provideMerge(ProjectHubLayer.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(PeerLinks.PeerLinks)({ list: Effect.succeed([]) }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({}),
              layerProjectionStore,
              layerEffectOutbox,
              Layer.mock(TextGeneration.TextGeneration)({}),
            ),
          ),
          Layer.provideMerge(layerOrchestrationApplication),
          Layer.provideMerge(ProjectHubLayer.layerWorkflowBridge),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(hubEnvId),
              }),
              StateOwnership.layerOwned,
              ServerSettings.layerTest(),
              Layer.mock(ServerConfig.ServerConfig)({
                stateDir,
                worktreesDir: path.join(stateDir, "worktrees"),
              } as ServerConfig.ServerConfig["Service"]),
              NodeServices.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const rotation =
            yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* hub.enable({
            projectId,
            goal: "Prove live server context wiring across turns and rotations",
            createCoordinatorThread: false,
            dreamConfig: { enabled: false },
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: coordThreadId,
          });
          const seededInstr = yield* memory.read(projectId, "INSTRUCTIONS.md");
          yield* memory.write({
            projectId,
            relPath: "INSTRUCTIONS.md",
            content: "# Standing Rules\nAlways create Board tasks before delegating.",
            expectedRevision: seededInstr.revision,
            actorKind: "coordinator",
          });
          const seededMemory = yield* memory.read(projectId, "MEMORY.md");
          yield* memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: "# Memory Index\n- Context wiring verified.",
            expectedRevision: seededMemory.revision,
            actorKind: "coordinator",
          });

          const taskA = yield* board.createTask({
            projectId,
            title: "Verify wiring in server topology",
          });
          yield* board.claimTask({
            projectId,
            taskId: taskA.id,
            claimedByThreadId: workerAThreadId,
          });
          const taskB = yield* board.createTask({
            projectId,
            title: "Verify sibling visibility",
          });
          yield* board.claimTask({
            projectId,
            taskId: taskB.id,
            claimedByThreadId: workerBThreadId,
          });

          // 1. Coordinator regular turn started through EffectWorker -> ProviderTurnStartServiceV2.
          const coordRunId = RunId.make("run:coord-regular");
          projectionsByThread.set(
            coordThreadId,
            makeTurnProjection({
              projectId,
              threadId: coordThreadId,
              runId: coordRunId,
              messageId: MessageId.make("msg:coord-regular"),
              text: "Investigate our caching spike and plan the rollout.",
              worktreePath: workspaceRoot,
            }),
          );
          yield* outbox.enqueue([
            {
              id: "effect:coord-regular",
              commandId: CommandId.make("cmd:coord-regular"),
              threadId: coordThreadId,
              request: { type: "provider-turn.start", runId: coordRunId },
            },
          ]);
          yield* worker.drain();
          const coordEffect = yield* outbox
            .get("effect:coord-regular")
            .pipe(Effect.map(Option.getOrThrow));
          expect(coordEffect).toMatchObject({ status: "succeeded" });

          const coordTurn = capturedTurns.find((turn) => turn.runId === coordRunId);
          expect(coordTurn).toBeDefined();
          expect(coordTurn!.text).toContain("<t3_project_context>");
          expect(coordTurn!.text).toContain(ProjectContextBuilder.PROJECT_COORDINATOR_ROLE);
          expect(coordTurn!.text).toContain(
            'overrides generic "Ordinary coding tasks need no T3 tools"',
          );
          expect(coordTurn!.text).toContain("### Project Board Summary");
          expect(coordTurn!.text).toContain("### Instructions (INSTRUCTIONS.md");
          expect(coordTurn!.text).toContain("Always create Board tasks before delegating.");
          expect(coordTurn!.text).toContain("### Memory Index (MEMORY.md");
          expect(coordTurn!.text).toContain("Investigate our caching spike and plan the rollout.");

          // Settle the Coordinator's regular run so rotation sees an idle Coordinator thread.
          const currentCoordProjection = projectionsByThread.get(coordThreadId)!;
          projectionsByThread.set(coordThreadId, {
            ...currentCoordProjection,
            runs: currentCoordProjection.runs.map((run) => ({
              ...run,
              status: "completed" as const,
            })),
          });

          // 2. Coordinator rotation boot turn: real rotation handoff prompt delivered via EffectWorker.
          const rotated = yield* rotation.rotateCoordinator({
            projectId,
            reason: "verify rotation boot context injection",
            nowIso: "2026-12-06T12:00:00.000Z",
          });
          expect(rotated.rotated).toBe(true);
          expect(sentRotationPrompts.length).toBe(1);
          const rotationPrompt = sentRotationPrompts[0]!;

          const rotationRunId = RunId.make("run:coord-rotation");
          projectionsByThread.set(
            coordThreadId,
            makeTurnProjection({
              projectId,
              threadId: coordThreadId,
              runId: rotationRunId,
              messageId: MessageId.make("msg:coord-rotation"),
              text: rotationPrompt,
              worktreePath: workspaceRoot,
              createdBy: "system",
              freshContext: true,
            }),
          );
          yield* outbox.enqueue([
            {
              id: "effect:coord-rotation",
              commandId: CommandId.make("cmd:coord-rotation"),
              threadId: coordThreadId,
              request: { type: "provider-turn.start", runId: rotationRunId },
            },
          ]);
          yield* worker.drain();

          const rotationTurn = capturedTurns.find((turn) => turn.runId === rotationRunId);
          expect(rotationTurn).toBeDefined();
          expect(rotationTurn!.text).toContain("<t3_project_context>");
          expect(rotationTurn!.text).toContain(ProjectContextBuilder.PROJECT_COORDINATOR_ROLE);
          expect(rotationTurn!.text).toContain("### Project Board Summary");
          expect(rotationTurn!.text).toContain("<project_coordinator_session_rotation>");
          expect(rotationTurn!.text).toContain(
            'Coordinator charter (overrides generic "Ordinary coding tasks need no T3 tools" guidance):',
          );

          // 3. Worker turn after startRuntime attached ThreadManagementService above layerWorkflowBridge:
          //    receives Active Sibling Workers via the shared memoized ProjectContextBuilder!
          const workerRunId = RunId.make("run:worker-a-turn");
          projectionsByThread.set(
            workerAThreadId,
            makeTurnProjection({
              projectId,
              threadId: workerAThreadId,
              runId: workerRunId,
              messageId: MessageId.make("msg:worker-a-turn"),
              text: "Continue implementing task #1.",
              worktreePath: workspaceRoot,
            }),
          );
          yield* outbox.enqueue([
            {
              id: "effect:worker-a-turn",
              commandId: CommandId.make("cmd:worker-a-turn"),
              threadId: workerAThreadId,
              request: { type: "provider-turn.start", runId: workerRunId },
            },
          ]);
          yield* worker.drain();

          const workerTurn = capturedTurns.find((turn) => turn.runId === workerRunId);
          expect(workerTurn).toBeDefined();
          expect(workerTurn!.text).toContain("<t3_project_context>");
          expect(workerTurn!.text).toContain("Role: Project Worker Thread");
          expect(workerTurn!.text).toContain("### Active Sibling Workers");
          expect(workerTurn!.text).toContain(workerBThreadId);
          expect(workerTurn!.text).toContain("Verify sibling visibility");
        }).pipe(Effect.provide(serverTopologyLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
