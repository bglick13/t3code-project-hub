import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  type OrchestrationV2ThreadShell,
  type PeerLink,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeDiskHubStack = <A>(rootDir: string, extraLayer: Layer.Layer<A>) => {
  const dbLayer = ProjectHubDb.layerAtDir(rootDir);
  const base = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inbox = ProjectInboxService.layer.pipe(Layer.provideMerge(base));
  const feeders = ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inbox),
    Layer.provide(NodeCrypto.layer),
  );
  const core = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectArtifactService.layer,
    ProjectBoardService.layer,
    ProjectTimerService.layer,
    ProjectOutboxService.layer,
    ProjectHubTransferService.layer,
  ).pipe(Layer.provideMerge(feeders));
  const dream = ProjectDreamService.layer.pipe(
    Layer.provide(ProjectDreamService.layerDefaultDreamExecutor),
    Layer.provideMerge(core),
  );
  const contextAndRotation = Layer.mergeAll(
    ProjectContextBuilder.layer,
    ProjectCoordinatorRotationService.layer.pipe(
      Layer.provide(ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort),
    ),
  ).pipe(Layer.provideMerge(dream));
  const facade = ProjectHubService.layer.pipe(Layer.provideMerge(contextAndRotation));
  const dispatcher = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
    Layer.provide(extraLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return ProjectHubRuntime.layer.pipe(
    Layer.provide(dispatcher),
    Layer.provideMerge(facade),
    Layer.provide(extraLayer),
    Layer.provide(NodeCrypto.layer),
  );
};

it.effect(
  "listPeers discovers active sibling workers strictly within project and ProjectContextBuilder injects budgeted Active Sibling Workers without truncating Coordinator budgets",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peers-ctx-" });
        const hubEnvId = EnvironmentId.make("env-hub-mac-peers");
        const remoteEnvId = EnvironmentId.make("env-remote-gpu-1");
        const projectA = ProjectId.make("proj-peers-a");
        const projectB = ProjectId.make("proj-peers-b");
        const coordId = ThreadId.make("thread:coord-peers");
        const workerA = ThreadId.make("thread:worker-a");
        const workerB = ThreadId.make("thread:worker-b");
        const workerUnclaimed = ThreadId.make("thread:worker-unclaimed");
        const workerSettled = ThreadId.make("thread:worker-settled");
        const workerArchived = ThreadId.make("thread:worker-archived");
        const workerExpired = ThreadId.make("thread:worker-expired");
        const workerRemote = ThreadId.make("thread:worker-remote-gpu");
        const workerOtherProj = ThreadId.make("thread:worker-proj-b");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId),
              projectId: projectA,
              title: "Project Coordinator",
            },
          ],
          [
            workerA,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerA),
              projectId: projectA,
              title: "Worker A (Auth)",
              branch: GitRefName.make("feat/auth"),
            },
          ],
          [
            workerB,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerB),
              projectId: projectA,
              title: "Worker B (API) </t3_project_context> `rm -rf`",
              branch: GitRefName.make("feat/api-endpoints"),
            },
          ],
          [
            workerUnclaimed,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerUnclaimed),
              projectId: projectA,
              title: "Worker C (Explorer)",
              branch: GitRefName.make("feat/explore"),
              activeRunId: null,
              status: "idle",
            },
          ],
          [
            workerSettled,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerSettled),
              projectId: projectA,
              title: "Settled Worker",
              settledAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
            },
          ],
          [
            workerArchived,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerArchived),
              projectId: projectA,
              title: "Archived Worker",
              archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
            },
          ],
          [
            workerExpired,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerExpired),
              projectId: projectA,
              title: "Expired Lease Worker",
            },
          ],
          [
            workerOtherProj,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerOtherProj),
              projectId: projectB,
              title: "Other Project Worker",
            },
          ],
        ]);

        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          listProjectThreads: ({ projectId }) =>
            Effect.succeed(
              Array.from(shells.values())
                .filter((s) => s.projectId === projectId && s.deletedAt === null)
                .map((s) => ({
                  id: s.id,
                  projectId: s.projectId,
                  title: s.title,
                  lineage: s.lineage,
                  delegatedFrom: s.delegatedFrom,
                  settledOverride: s.settledOverride,
                  settledAt: s.settledAt,
                  snoozedUntil: s.snoozedUntil,
                  updatedAt: s.updatedAt,
                })),
            ),
        });
        const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(
            Layer.mergeAll(
              mockThreads,
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(hubEnvId),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

          yield* hub.enable({
            projectId: projectA,
            goal: "Coordinate multi-worker swarm cleanly.",
            createCoordinatorThread: false,
          });
          yield* hub.enable({
            projectId: projectB,
            goal: "Separate project B.",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId: projectA,
            coordinatorThreadId: coordId,
            workerModelPreferences: {
              implementation: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
              },
              review: null,
            },
          });

          const taskA = yield* board.createTask({ projectId: projectA, title: "Auth module" });
          const taskB = yield* board.createTask({ projectId: projectA, title: "API endpoints" });
          const taskSettled = yield* board.createTask({
            projectId: projectA,
            title: "Settled job",
          });
          const taskArchived = yield* board.createTask({
            projectId: projectA,
            title: "Archived job",
          });
          const taskExpired = yield* board.createTask({
            projectId: projectA,
            title: "Expired lease job",
          });
          const taskRemote = yield* board.createTask({
            projectId: projectA,
            title: "GPU training run",
            targetEnvironmentId: remoteEnvId,
          });
          const taskOtherProj = yield* board.createTask({
            projectId: projectB,
            title: "Project B work",
          });

          yield* board.claimTask({
            projectId: projectA,
            taskId: taskA.id,
            claimedByThreadId: workerA,
            leaseMs: 60_000,
          });
          const claimB = yield* board.claimTask({
            projectId: projectA,
            taskId: taskB.id,
            claimedByThreadId: workerB,
            leaseMs: 60_000,
          });
          yield* board.updateTask({
            projectId: projectA,
            taskId: taskB.id,
            linkedBranch: "feat/api-endpoints",
            leaseToken: claimB!.leaseToken,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskSettled.id,
            claimedByThreadId: workerSettled,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskArchived.id,
            claimedByThreadId: workerArchived,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskExpired.id,
            claimedByThreadId: workerExpired,
            leaseMs: 1_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskRemote.id,
            claimedByThreadId: workerRemote,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectB,
            taskId: taskOtherProj.id,
            claimedByThreadId: workerOtherProj,
            leaseMs: 60_000,
          });

          // Advance clock past workerExpired's 1s lease (still well under others' 60s leases).
          yield* TestClock.adjust("2 seconds");

          const peersForA = yield* hub.listPeers(projectA, { excludeThreadId: workerA });
          const peerIds = peersForA.map((p) => p.threadId);
          expect(peerIds).toContain(workerB);
          expect(peerIds).toContain(workerRemote);
          expect(peerIds).toContain(workerUnclaimed);
          // Excluded: self, Coordinator, settled, archived, Project B.
          expect(peerIds).not.toContain(workerA);
          expect(peerIds).not.toContain(coordId);
          expect(peerIds).not.toContain(workerSettled);
          expect(peerIds).not.toContain(workerArchived);
          expect(peerIds).not.toContain(workerOtherProj);
          // Note: workerExpired's lease expired so it has no claimed task, though its shell is active/unclaimed.
          const expiredEntry = peersForA.find((p) => p.threadId === workerExpired);
          expect(expiredEntry?.taskId ?? null).toBeNull();

          const peerB = peersForA.find((p) => p.threadId === workerB)!;
          expect(peerB.taskId).toBe(taskB.id);
          expect(peerB.taskSeq).toBe(taskB.seq);
          expect(peerB.taskTitle).toBe("API endpoints");
          expect(peerB.linkedBranch).toBe("feat/api-endpoints");
          expect(peerB.status).toBe("active");
          expect(peerB.leaseExpiresAt).not.toBeNull();

          const peerRemote = peersForA.find((p) => p.threadId === workerRemote)!;
          expect(peerRemote.status).toBe("remote");
          expect(peerRemote.targetEnvironmentId).toBe(remoteEnvId);

          // Add heavy memory/artifacts to verify context budget never bloats or truncates routing/models.
          yield* memory.write({
            projectId: projectA,
            relPath: "INSTRUCTIONS.md",
            content: "Detailed guidelines. ".repeat(80),
            actorKind: "coordinator",
          });
          yield* memory.write({
            projectId: projectA,
            relPath: "MEMORY.md",
            content: "Long memory index. ".repeat(80),
            actorKind: "coordinator",
          });
          yield* artifacts.publish({
            projectId: projectA,
            slug: "design-doc",
            title: "Design Doc",
            kind: "markdown",
            pinned: true,
            content: "# Design",
          });

          const workerACtx = yield* contextBuilder.buildTurnContext({
            projectId: projectA,
            threadId: workerA,
          });
          expect(workerACtx.length).toBeLessThanOrEqual(3_800);
          const innerWorker = workerACtx.slice(
            "<t3_project_context>\n".length,
            -"\n</t3_project_context>".length,
          );
          expect(innerWorker).not.toMatch(/<\s*\/?\s*t3_project_context/i);
          expect(innerWorker).toContain("### Active Sibling Workers");
          expect(innerWorker).toContain(workerB);
          expect(innerWorker).toContain("feat/api-endpoints");
          expect(innerWorker).toContain(workerRemote);
          expect(innerWorker).toContain(`env: ${remoteEnvId}`);
          expect(innerWorker).toContain("notify_peer");
          expect(innerWorker).toContain("### Project Board Summary");
          expect(innerWorker).toContain("Your active claimed tasks:");
          expect(innerWorker).not.toContain(workerOtherProj);
          expect(innerWorker).not.toContain(workerSettled);

          // Coordinator context keeps Preferred Worker Models + Remote-targeted routing intact without sibling section.
          const coordCtx = yield* contextBuilder.buildTurnContext({
            projectId: projectA,
            threadId: coordId,
          });
          expect(coordCtx.length).toBeLessThanOrEqual(3_800);
          expect(coordCtx).toContain("### Preferred Worker Models");
          expect(coordCtx).toContain("gemini-4-neon");
          expect(coordCtx).toContain(`projectId: ${projectA}`);
          expect(coordCtx).toContain(`environmentId: ${hubEnvId}`);
          expect(coordCtx).not.toContain("### Active Sibling Workers");
        }).pipe(Effect.provide(envLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "direct peer mentions deliver directly to targeted sibling workers without waking Coordinator, honor explicit @coordinator, and block self-echo, cross-project, settled, and ping-pong loops",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-routing-" });
        const projectId = ProjectId.make("proj-peer-routing");
        const otherProjectId = ProjectId.make("proj-peer-other");
        const coordId = ThreadId.make("thread:peer-coord");
        const workerA = ThreadId.make("thread:peer-worker-a");
        const workerB = ThreadId.make("thread:peer-worker-b");
        const workerC = ThreadId.make("thread:peer-worker-c");
        const workerSettled = ThreadId.make("thread:peer-worker-settled");
        const workerOtherProj = ThreadId.make("thread:peer-worker-other");

        const sentCalls: Array<{
          readonly threadId: ThreadId;
          readonly commandId: CommandId;
          readonly messageId: MessageId;
          readonly senderThreadId?: ThreadId;
          readonly text: string;
        }> = [];
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId),
              projectId,
              title: "Coordinator",
            },
          ],
          [
            workerA,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerA),
              projectId,
              title: "Worker A",
            },
          ],
          [
            workerB,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerB),
              projectId,
              title: "Worker B",
            },
          ],
          [
            workerC,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerC),
              projectId,
              title: "Worker C",
            },
          ],
          [
            workerSettled,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerSettled),
              projectId,
              title: "Settled Worker",
              settledOverride: "settled",
            },
          ],
          [
            workerOtherProj,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerOtherProj),
              projectId: otherProjectId,
              title: "Other Project Worker",
            },
          ],
        ]);

        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          sendToThread: (input) =>
            Effect.sync(() => {
              sentCalls.push({
                threadId: input.threadId,
                commandId: input.commandId,
                messageId: input.messageId,
                ...(input.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: input.senderThreadId }),
                text: input.text,
              });
              return {
                run: { id: RunId.make(`run-${sentCalls.length}`) },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });

        const env = makeDiskHubStack(rootDir, mockThreads);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: coordId,
            inboxCoalesceMs: 0,
          });

          const task1 = yield* board.createTask({ projectId, title: "Schema refactor" });
          const task2 = yield* board.createTask({ projectId, title: "API handler update" });
          yield* board.claimTask({
            projectId,
            taskId: task1.id,
            claimedByThreadId: workerA,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId,
            taskId: task2.id,
            claimedByThreadId: workerB,
            leaseMs: 60_000,
          });

          // 1. Worker A mentions task:#2 + duplicate workerB + workerC in #general -> delivers once to B and once to C, 0 to Coordinator.
          const post1 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "handoff",
            body: `Heads-up @task:#${task2.seq} and @${workerC}: I renamed UserRow before rebase.`,
            mentions: [`task:#${task2.seq}`, workerB, workerC],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: post1 });

          expect(sentCalls.filter((c) => c.threadId === workerB)).toHaveLength(1);
          expect(sentCalls.filter((c) => c.threadId === workerC)).toHaveLength(1);
          expect(sentCalls.filter((c) => c.threadId === workerA)).toHaveLength(0);
          expect(sentCalls.filter((c) => c.threadId === coordId)).toHaveLength(0);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          const bCall = sentCalls.find((c) => c.threadId === workerB)!;
          expect(bCall.senderThreadId).toBe(workerA);
          expect(bCall.text).toContain("<project_peer_notice>");
          expect(bCall.text).toContain("I renamed UserRow before rebase.");
          expect(bCall.text).toContain("[peer hop 1/4]");

          // 2. Self-echo, cross-project, settled, and non-existent targets are all cleanly blocked without waking Coordinator.
          const blockedPost = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "note",
            body: "Targeting invalid/blocked peers only.",
            mentions: [
              workerA,
              `task:#${task1.seq}`,
              workerOtherProj,
              workerSettled,
              ThreadId.make("thread:does-not-exist"),
            ],
          });
          const beforeBlockedCount = sentCalls.length;
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: blockedPost });
          expect(sentCalls).toHaveLength(beforeBlockedCount);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // 3. Ping-pong anti-loop guard: A->B (already hop 1), B->A (hop 2), A->B (hop 3), B->A (hop 4), A->B (hop 5 -> BLOCKED!).
          const hop2 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerB,
            authorLabel: "Worker B",
            body: "Got it, rebasing now.",
            mentions: [workerA],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop2 });
          expect(sentCalls.filter((c) => c.threadId === workerA)).toHaveLength(1);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 2/4]");

          const hop3 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Also bumped export name.",
            mentions: [workerB],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop3 });
          expect(sentCalls.filter((c) => c.threadId === workerB)).toHaveLength(2);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 3/4]");

          const hop4 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerB,
            authorLabel: "Worker B",
            body: "Updated import too.",
            mentions: [workerA],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop4 });
          expect(sentCalls.filter((c) => c.threadId === workerA)).toHaveLength(2);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 4/4]");

          const hop5Blocked = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Thanks! (should be blocked as hop 5)",
            mentions: [workerB],
          });
          const countBeforeHop5 = sentCalls.length;
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop5Blocked });
          expect(sentCalls).toHaveLength(countBeforeHop5);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // 4. Explicit @coordinator alongside a peer mention DOES enqueue Coordinator inbox event.
          const withCoord = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "@coordinator escalating blocked schema conflict.",
            mentions: [workerC, "coordinator"],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: withCoord });
          expect(yield* inbox.countPending(projectId)).toBe(1);
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(sentCalls.filter((c) => c.threadId === coordId)).toHaveLength(1);

          // 5. After the 10-minute loop window elapses, Worker A and Worker B can coordinate again.
          yield* TestClock.adjust("11 minutes");
          const afterWindow = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Fresh update after window reset.",
            mentions: [workerB],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: afterWindow });
          expect(sentCalls.filter((c) => c.threadId === workerB)).toHaveLength(3);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 1/4]");
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "peer mention startup recovery reconciles committed receipts without duplicate delivery and completes remaining multi-peer targets after crash",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-recovery-" });
        const projectId = ProjectId.make("proj-peer-recovery");
        const coordId = ThreadId.make("thread:rec-coord");
        const workerA = ThreadId.make("thread:rec-worker-a");
        const workerB = ThreadId.make("thread:rec-worker-b");
        const workerC = ThreadId.make("thread:rec-worker-c");
        const acceptedAt = IsoDateTime.make("2026-11-28T16:00:00.000Z");

        const sendCalls: Array<{
          readonly threadId: ThreadId;
          readonly commandId: CommandId;
          readonly messageId: MessageId;
          readonly text: string;
        }> = [];
        const committedReceipts = new Map<
          CommandId,
          { readonly threadId: ThreadId; readonly runId: RunId; readonly sequence: number }
        >();
        const workerCDelivered = yield* Deferred.make<void>();

        const makeSupportLayer = () => {
          const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id),
                projectId,
                title: `Title ${id}`,
              }),
            sendToThread: (input) =>
              Effect.gen(function* () {
                sendCalls.push({
                  threadId: input.threadId,
                  commandId: input.commandId,
                  messageId: input.messageId,
                  text: input.text,
                });
                const existing = committedReceipts.get(input.commandId);
                if (existing !== undefined) {
                  return { run: { id: existing.runId } } as never;
                }
                const sequence = committedReceipts.size + 1;
                const runId = RunId.make(`run-rec-${sequence}`);
                committedReceipts.set(input.commandId, {
                  threadId: input.threadId,
                  runId,
                  sequence,
                });
                if (input.threadId === workerC) {
                  yield* Deferred.succeed(workerCDelivered, undefined).pipe(Effect.ignore);
                }
                return { run: { id: runId } } as never;
              }),
          });
          const receiptRepo = Layer.succeed(
            OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
            {
              insertIfAbsent: () => Effect.succeed(true),
              upsert: () => Effect.void,
              getByCommandId: ({ commandId }) => {
                const existing = committedReceipts.get(commandId);
                if (existing === undefined) return Effect.succeedNone;
                return Effect.succeedSome({
                  commandId,
                  aggregateKind: "thread" as const,
                  aggregateId: existing.threadId,
                  commandType: "message.dispatch",
                  acceptedAt,
                  resultSequence: NonNegativeInt.make(existing.sequence),
                  status: "accepted" as const,
                  error: null,
                });
              },
            },
          );
          return Layer.mergeAll(mockThreads, receiptRepo);
        };

        // Phase 1: Seed durable post + simulate crash with:
        // - workerB marker 'processing' AFTER receipt already committed (must reconcile without re-sending!)
        // - workerC marker 'processing' BEFORE sendToThread committed (must deliver once on startup!)
        const postId = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          const post = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "handoff",
            body: "Crash recovery test peer alert.",
            mentions: [workerB, workerC],
          });

          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: workerB,
              postId: post.id,
              deliveryKind: "peer_mention",
              authorThreadId: workerA,
              hopDepth: 1,
            }),
          ).toBe(true);
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: workerC,
              postId: post.id,
              deliveryKind: "peer_mention",
              authorThreadId: workerA,
              hopDepth: 1,
            }),
          ).toBe(true);

          // Simulate that workerB's dispatch already committed its receipt before crash.
          committedReceipts.set(CommandId.make(`project-hub:peer-mention:${workerB}:${post.id}`), {
            threadId: workerB,
            runId: RunId.make("run-pre-crash-b"),
            sequence: 1,
          });
          return post.id;
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer())));

        // Phase 2: Fresh runtime boots against the same SQLite DB.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;

            yield* runtime.start();
            yield* Deferred.await(workerCDelivered);
            yield* Effect.yieldNow;

            // workerB reconciled via receipt (0 new sends!), workerC delivered exactly once!
            expect(sendCalls.filter((c) => c.threadId === workerB)).toHaveLength(0);
            expect(sendCalls.filter((c) => c.threadId === workerC)).toHaveLength(1);
            expect(sendCalls[0]?.commandId).toBe(
              CommandId.make(`project-hub:peer-mention:${workerC}:${postId}`),
            );
            expect(sendCalls[0]?.messageId).toBe(
              MessageId.make(`project-hub:peer-mention-msg:${workerC}:${postId}`),
            );
            expect(sendCalls.filter((c) => c.threadId === coordId)).toHaveLength(0);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
            expect(yield* inbox.countPending(projectId)).toBe(0);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "default dispatcher delivers remote peer notices via PeerMcpClient while enforcing PeerLinks access ceilings and linkOrigin fencing",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-remote-peer-dispatch");
      const hubEnvId = EnvironmentId.make("env-hub-mac");
      const remoteEnvId = EnvironmentId.make("env-remote-devbox");
      const senderFull = ThreadId.make("thread:sender-full");
      const senderAuto = ThreadId.make("thread:sender-auto");
      const senderFenced = ThreadId.make("thread:sender-fenced");
      const targetLocalFull = ThreadId.make("thread:target-local-full");
      const targetRemote = ThreadId.make("thread:target-remote-worker");

      const peerCalls: Array<{
        readonly environmentId: EnvironmentId;
        readonly tool: string;
        readonly arguments: Record<string, unknown>;
        readonly limits: { readonly runtimeMode: string; readonly interactionMode: string };
      }> = [];
      const localSends: Array<ThreadId> = [];

      let linksEnabled = true;
      let linkAccess: PeerLink["access"] = "auto";
      let linkExpiresAt = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [
          senderFull,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderFull, { runtimeMode: "full-access" }),
            projectId,
            title: "Full Sender",
          },
        ],
        [
          senderAuto,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderAuto, { runtimeMode: "auto" }),
            projectId,
            title: "Auto Sender",
          },
        ],
        [
          senderFenced,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderFenced, { runtimeMode: "full-access" }),
            projectId,
            title: "Fenced Sender",
            linkOrigin: {
              sessionId: "fenced-session",
              label: "Peer Laptop",
              access: "auto",
            },
          },
        ],
        [
          targetLocalFull,
          {
            ...McpToolAccessTestkit.liveThreadShell(targetLocalFull, {
              runtimeMode: "full-access",
            }),
            projectId,
            title: "Local Full Target",
          },
        ],
      ]);

      const layer = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
              sendToThread: (input) =>
                Effect.sync(() => {
                  localSends.push(input.threadId);
                  return {
                    run: { id: RunId.make("run-local") },
                  } as unknown as ThreadManagementService.ThreadManagementSendResult;
                }),
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              enabled: Effect.sync(() => linksEnabled),
              get: (envId) =>
                Effect.succeed(
                  envId === remoteEnvId
                    ? Option.some({
                        environmentId: remoteEnvId,
                        label: "Devbox",
                        urls: ["https://devbox.local"],
                        access: linkAccess,
                        linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                        expiresAt: linkExpiresAt,
                        lastReachedAt: null,
                        lastError: null,
                      })
                    : Option.none(),
                ),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.sync(() => {
                  peerCalls.push({
                    environmentId: input.environmentId,
                    tool: input.tool,
                    arguments: input.arguments,
                    limits: input.limits,
                  });
                  return {
                    threadId: targetRemote,
                    runId: RunId.make("run-remote-1"),
                    delivery: "queued",
                    link: "t3-thread://remote",
                  } as never;
                }),
            }),
            NodeCrypto.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const dispatcher = yield* ProjectHubRuntime.ProjectHubCoordinatorDispatcher;

        // 1. Remote delivery respects PeerLinks access ceiling (full-access sender narrowed to link's "auto" ceiling).
        const ok = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetRemote,
          targetEnvironmentId: remoteEnvId,
          prompt: "Remote heads-up",
          commandId: CommandId.make("project-hub:peer-mention:remote:1"),
          senderThreadId: senderFull,
          senderLabel: "Full Sender",
        });
        expect(ok).toEqual({ delivered: true, runId: RunId.make("run-remote-1") });
        expect(peerCalls).toHaveLength(1);
        expect(peerCalls[0]?.tool).toBe("t3_thread_send");
        expect(peerCalls[0]?.limits).toEqual({ runtimeMode: "auto", interactionMode: "default" });
        expect(peerCalls[0]?.arguments).toMatchObject({
          threadId: targetRemote,
          mode: "queue",
          clientRequestId: "project-hub:peer-mention:remote:1",
        });

        // 2. Fenced linkOrigin sender cannot hop over PeerLinks or notify unfenced local threads.
        const fencedRemote = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetRemote,
          targetEnvironmentId: remoteEnvId,
          prompt: "Should be fenced",
          senderThreadId: senderFenced,
        });
        expect(fencedRemote).toEqual({ delivered: false, runId: null });

        const fencedLocal = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetLocalFull,
          prompt: "Should be fenced locally",
          senderThreadId: senderFenced,
        });
        expect(fencedLocal).toEqual({ delivered: false, runId: null });

        // 3. Lower-mode local sender (auto) cannot wake higher-mode local target (full-access).
        const escalatedLocal = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetLocalFull,
          prompt: "Should not escalate",
          senderThreadId: senderAuto,
        });
        expect(escalatedLocal).toEqual({ delivered: false, runId: null });
        expect(localSends).toHaveLength(0);

        // 4. Read-only peer link, expired link, and disabled linked environments block remote delivery.
        linkAccess = "read-only";
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemote,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked by read-only",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        linkAccess = "full-access";
        yield* TestClock.setTime(Date.parse("2026-11-28T16:00:00.000Z"));
        linkExpiresAt = DateTime.makeUnsafe("2020-01-01T00:00:00.000Z");
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemote,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked by expiry",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        linkExpiresAt = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
        linksEnabled = false;
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemote,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked when links disabled",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        expect(peerCalls).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }),
);
