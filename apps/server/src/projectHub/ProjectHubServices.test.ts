import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeTestEnv = (
  suffix: string,
  dispatchedPrompts?: Array<{ projectId: string; prompt: string }>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-services-${suffix}`);
      const dispatcher =
        dispatchedPrompts === undefined
          ? undefined
          : Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
              wakeCoordinator: ({ projectId, prompt }) =>
                Effect.sync(() => {
                  dispatchedPrompts.push({ projectId, prompt });
                  return { runId: RunId.make(`run-${dispatchedPrompts.length}`) };
                }),
            });
      return ProjectHubLayer.layerTest(rootDir, dispatcher);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("memory service: seed, optimistic concurrency, FTS search, history, and revert", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const projectId = ProjectId.make("proj-mem");

    yield* hub.enable({ projectId, goal: "Ship Project Hub v0", createCoordinatorThread: false });
    const files = yield* memory.list(projectId);
    expect(files.map((f) => f.relPath)).toEqual(["INSTRUCTIONS.md", "MEMORY.md", "decisions.md"]);

    const v1 = yield* memory.write({
      projectId,
      relPath: "topics/architecture.md",
      content: "# Architecture\nUses isolated SQLite WAL database for zero rebase conflicts.",
      reason: "Initial architecture note",
      actorKind: "coordinator",
    });
    expect(v1.revision).toBe(1);

    const conflictExit = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "topics/architecture.md",
        content: "stale overwrite",
        expectedRevision: 99,
        actorKind: "worker",
      }),
    );
    expect(Exit.isFailure(conflictExit)).toBe(true);

    const traversalExit = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "../escape.md",
        content: "nope",
        actorKind: "worker",
      }),
    );
    expect(Exit.isFailure(traversalExit)).toBe(true);

    const v2 = yield* memory.append({
      projectId,
      relPath: "topics/architecture.md",
      text: "Added FTS5 full-text search index.",
      reason: "Append search detail",
      actorKind: "worker",
    });
    expect(v2.revision).toBe(2);

    const hits = yield* memory.search(projectId, "SQLite rebase!");
    expect(hits.some((hit) => hit.relPath === "topics/architecture.md")).toBe(true);

    const reverted = yield* memory.revert({
      projectId,
      relPath: "topics/architecture.md",
      targetRevision: 1,
      actorKind: "user",
    });
    expect(reverted.revision).toBe(3);
    expect(reverted.content).toBe(v1.content);

    const history = yield* memory.history(projectId, "topics/architecture.md");
    expect(history.map((h) => h.revision)).toEqual([3, 2, 1]);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("mem-1"))),
);

it.effect("artifact service: publish, versioning, pin, archive, and HTML viewport guard", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
    const projectId = ProjectId.make("proj-art");

    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const v1 = yield* artifacts.publish({
      projectId,
      slug: "spec-v0",
      title: "Project Hub Spec",
      kind: "markdown",
      summary: "Initial spec",
      tags: ["spec", "v0"],
      pinned: true,
      content: "# Spec v1",
      changeNote: "Initial draft",
    });
    expect(v1.artifact.currentVersion).toBe(1);

    const v2 = yield* artifacts.publish({
      projectId,
      slug: "spec-v0",
      title: "Project Hub Spec",
      kind: "markdown",
      content: "# Spec v2",
      changeNote: "Added board leases",
    });
    expect(v2.artifact.currentVersion).toBe(2);

    const readV1 = yield* artifacts.read(projectId, "spec-v0", 1);
    expect(readV1.content).toBe("# Spec v1");

    const badHtmlExit = yield* Effect.exit(
      artifacts.publish({
        projectId,
        slug: "bad-dash",
        title: "Bad Dashboard",
        kind: "html",
        content: "<div style='height: 100vh'>loop</div>",
      }),
    );
    expect(Exit.isFailure(badHtmlExit)).toBe(true);

    const history = yield* artifacts.history(projectId, v1.artifact.id);
    expect(history.map((h) => h.version)).toEqual([2, 1]);

    yield* artifacts.archive(projectId, v1.artifact.id, true);
    expect(yield* artifacts.list(projectId)).toHaveLength(0);
    expect(yield* artifacts.list(projectId, { includeArchived: true })).toHaveLength(1);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("mem-1"))),
);

it.effect("board service: task DAG auto-unblock, atomic claim race, lease expiry, claim_lost", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    const projectId = ProjectId.make("proj-board");

    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const task1 = yield* board.createTask({
      projectId,
      title: "Implement DB layer",
      labels: ["area=server"],
      priority: 10,
    });
    const task2 = yield* board.createTask({
      projectId,
      title: "Implement Web UI",
      labels: ["area=web"],
      dependsOn: [task1.id],
    });
    expect(task1.status).toBe("ready");
    expect(task2.status).toBe("waiting");

    // Concurrent claim race: only one worker may win task1.
    const [claimA, claimB] = yield* Effect.all(
      [
        board.claimTask({
          projectId,
          labels: ["area=server"],
          claimedByThreadId: ThreadId.make("worker-1"),
          leaseMs: 50,
        }),
        board.claimTask({
          projectId,
          labels: ["area=server"],
          claimedByThreadId: ThreadId.make("worker-2"),
          leaseMs: 50,
        }),
      ],
      { concurrency: "unbounded" },
    );
    const winner = claimA ?? claimB;
    const loser = claimA !== null ? claimB : claimA;
    expect(winner).not.toBeNull();
    expect(loser).toBeNull();

    // Wrong token fails with claim_lost.
    const wrongTokenExit = yield* Effect.exit(
      board.renewLease({
        projectId,
        taskId: task1.id,
        leaseToken: "stale-token",
      }),
    );
    expect(Exit.isFailure(wrongTokenExit)).toBe(true);

    // Expire lease via sweep with future timestamp.
    const futureIso = "2099-01-01T00:00:00.000Z";
    const expired = yield* board.sweepExpiredLeases(futureIso);
    expect(expired.map((t) => t.id)).toEqual([task1.id]);

    // Re-claim and complete task1 -> task2 auto-promotes to ready!
    const reclaimed = yield* board.claimTask({
      projectId,
      taskId: task1.id,
      claimedByThreadId: ThreadId.make("worker-3"),
    });
    expect(reclaimed).not.toBeNull();
    const completed = yield* board.completeTask({
      projectId,
      taskId: task1.id,
      leaseToken: reclaimed!.leaseToken,
      resultSummary: "DB layer complete",
    });
    expect(completed.task.status).toBe("completed");
    expect(completed.unblockedTasks.map((t) => t.id)).toEqual([task2.id]);
    expect(completed.unblockedTasks[0]?.status).toBe("ready");

    const post = yield* board.post({
      projectId,
      channelName: "general",
      authorKind: "worker",
      authorLabel: "Worker 3",
      body: "Finished DB layer — @coordinator ready for UI worker.",
    });
    expect(post.mentions).toContain("coordinator");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("mem-1"))),
);

it.effect("always-on loop: inbox coalescing, timers, outbox anti-nag, context builder & wake", () =>
  Effect.gen(function* () {
    const dispatched: Array<{ projectId: string; prompt: string }> = [];
    const env = makeTestEnv("always-on-1", dispatched);

    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const timers = yield* ProjectTimerService.ProjectTimerService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

      const projectId = ProjectId.make("proj-always-on");
      const coordinatorThreadId = ThreadId.make("thread-coord");
      yield* hub.enable({
        projectId,
        goal: "Autonomous self-hosting loop",
        createCoordinatorThread: false,
      });
      yield* config.updateExisting({ projectId, coordinatorThreadId });

      // Context builder produces compact provider-agnostic block.
      const ctx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(ctx).toContain("<t3_project_context>");
      expect(ctx).toContain("Project Coordinator");
      expect(ctx).toContain("Autonomous self-hosting loop");
      expect(ctx).not.toContain("Preferred Worker Models");

      // Configuring per-role worker model preferences surfaces them for the Coordinator only.
      yield* config.updateExisting({
        projectId,
        workerModelPreferences: {
          implementation: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
          review: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
      });

      const coordinatorCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(coordinatorCtx).toContain("### Preferred Worker Models");
      expect(coordinatorCtx).toContain(
        '{"providerInstanceId":"antigravity","model":"gemini-4-neon","options":{"thought_level":"high"}}',
      );
      expect(coordinatorCtx).toContain(
        '{"providerInstanceId":"codex","model":"gpt-6.2-sol","options":{"reasoningEffort":"high"}}',
      );
      expect(coordinatorCtx.length).toBeLessThanOrEqual(3_850);

      const workerCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: ThreadId.make("thread-worker-other"),
      });
      expect(workerCtx).not.toContain("### Preferred Worker Models");

      // Remote-targeted Board tasks surface targetEnvironmentId in Coordinator context.
      const board = yield* ProjectBoardService.ProjectBoardService;
      const devboxEnv = EnvironmentId.make("env-devbox-1");
      const remoteTask = yield* board.createTask({
        projectId,
        title: "Run Linux build on devbox",
        targetEnvironmentId: devboxEnv,
      });
      expect(remoteTask.targetEnvironmentId).toBe(devboxEnv);

      const remoteCoordinatorCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(remoteCoordinatorCtx).toContain("Remote-targeted tasks");
      expect(remoteCoordinatorCtx).toContain(`→ ${devboxEnv}`);
      expect(remoteCoordinatorCtx).toContain(`projectId: ${projectId}`);
      expect(remoteCoordinatorCtx).toContain("Run Linux build on devbox");

      const remoteWorkerCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: ThreadId.make("thread-worker-other"),
      });
      expect(remoteWorkerCtx).not.toContain("Remote-targeted tasks");

      const clearedTask = yield* board.updateTask({
        projectId,
        taskId: remoteTask.id,
        targetEnvironmentId: null,
      });
      expect(clearedTask.targetEnvironmentId).toBeNull();

      // A huge project goal or oversized option must never drop or truncate target JSON.
      yield* config.updateExisting({
        projectId,
        goal: "G".repeat(4_500),
        workerModelPreferences: {
          implementation: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [
              { id: "thought_level", value: "high" },
              { id: "oversized", value: "x".repeat(600) },
            ],
          },
        },
      });
      const budgetedCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(budgetedCtx).toContain("### Preferred Worker Models");
      expect(budgetedCtx).toContain(
        '{"providerInstanceId":"antigravity","model":"gemini-4-neon","options":{"thought_level":"high"}}',
      );
      expect(budgetedCtx).toContain(
        '{"providerInstanceId":"codex","model":"gpt-6.2-sol","options":{"reasoningEffort":"high"}}',
      );
      expect(budgetedCtx.length).toBeLessThanOrEqual(3_850);
      yield* config.updateExisting({ projectId, goal: "Autonomous self-hosting loop" });

      // Dedupe coalescing in inbox.
      yield* inbox.enqueue({
        projectId,
        kind: "thread_completed",
        sourceType: "thread",
        sourceId: "worker-1",
        dedupeKey: "w1",
        payload: { attempt: 1 },
      });
      yield* inbox.enqueue({
        projectId,
        kind: "thread_completed",
        sourceType: "thread",
        sourceId: "worker-1",
        dedupeKey: "w1",
        payload: { attempt: 2 },
      });
      expect(yield* inbox.countPending(projectId)).toBe(1);

      // Follow-up timer fires into inbox.
      const pastIso = "2020-01-01T00:00:00.000Z";
      yield* timers.create({
        projectId,
        kind: "followup",
        title: "Check build",
        promptHint: "Verify build passed",
        schedule: { type: "once", runAt: pastIso },
      });
      const swept = yield* runtime.sweepOnce("2020-01-01T00:05:00.000Z");
      expect(swept.firedTimers).toBe(1);
      expect(yield* inbox.countPending(projectId)).toBe(2);

      // Single-writer drain dispatches ONE coalesced prompt to Coordinator.
      const drained = yield* runtime.drainProjectNow(projectId);
      expect(drained).toBe(true);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.prompt).toContain("2 coalesced project events");
      expect(dispatched[0]?.prompt).toContain("Verify build passed");
      expect(yield* inbox.countPending(projectId)).toBe(0);

      // Outbox anti-nag dedupe + unread tracking.
      const firstAlert = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Review PR #1",
        body: "Ready for review",
        dedupeKey: "pr-1",
      });
      const dupAlert = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Review PR #1",
        body: "Still ready",
        dedupeKey: "pr-1",
      });
      expect(firstAlert.status).toBe("delivered");
      expect(dupAlert.status).toBe("suppressed");
      expect(yield* outbox.unreadCount(projectId)).toBe(1);

      yield* outbox.markRead(projectId, firstAlert.id);
      expect(yield* outbox.unreadCount(projectId)).toBe(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(env));
  }),
);
