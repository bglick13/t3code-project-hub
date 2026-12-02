import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  boardGroomingSuggestionToAction,
  CLIENT_GUARDED_RPC_SCOPES,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type ProjectBoardTask,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import {
  BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY,
  BOARD_GROOMING_DREAM_PROPOSED_LABEL,
  detectBoardGrooming,
} from "./ProjectBoardGrooming.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import { isoFromEpochMs } from "./projectHubUtils.ts";

const PROJECT_ID = ProjectId.make("proj-groom");
const CHANNEL_ID = "chan-general";
const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const DAY_MS = 86_400_000;

function makeTask(
  overrides: Partial<ProjectBoardTask> & { readonly id: string; readonly seq: number },
): ProjectBoardTask {
  const iso = isoFromEpochMs(NOW_MS);
  return {
    projectId: PROJECT_ID,
    channelId: CHANNEL_ID,
    title: `Task #${overrides.seq}`,
    description: "",
    status: "ready",
    priority: 50,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    targetEnvironmentId: null,
    reviewRound: 0,
    createdByThreadId: null,
    createdAt: iso,
    updatedAt: iso,
    completedAt: null,
    ...overrides,
  };
}

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-board-grooming-${suffix}`);
      return ProjectHubLayer.layerTest(rootDir);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

describe("detectBoardGrooming (pure read-only rot detection)", () => {
  it("detects stale parent tasks via dependsOn or referenced children while avoiding false positives", () => {
    const childDone1 = makeTask({
      id: "t-c1",
      seq: 10,
      status: "completed",
      completedAt: isoFromEpochMs(NOW_MS - 3 * DAY_MS),
      updatedAt: isoFromEpochMs(NOW_MS - 3 * DAY_MS),
    });
    const childDone2 = makeTask({
      id: "t-c2",
      seq: 11,
      status: "completed",
      completedAt: isoFromEpochMs(NOW_MS - 2 * DAY_MS),
      updatedAt: isoFromEpochMs(NOW_MS - 2 * DAY_MS),
    });
    const childOpen = makeTask({
      id: "t-c3",
      seq: 12,
      status: "ready",
    });

    const parentByDepsAndCue = makeTask({
      id: "t-parent-deps",
      seq: 52,
      title: "Epic: Board hygiene",
      status: "ready",
      dependsOn: [childDone1.id, childDone2.id],
    });
    const parentByChecklist = makeTask({
      id: "t-parent-checklist",
      seq: 53,
      title: "Rollout checklist",
      description: "- [ ] #10\n- [x] task:#11\nSee PR #999 for background",
      status: "ready",
    });
    const parentImplicitMultiDepStale = makeTask({
      id: "t-parent-implicit",
      seq: 54,
      title: "Ship release bundle",
      status: "ready",
      dependsOn: [childDone1.id, childDone2.id],
      updatedAt: isoFromEpochMs(NOW_MS - 2 * DAY_MS),
    });
    const parentWithOpenChild = makeTask({
      id: "t-parent-open-child",
      seq: 55,
      title: "Epic: Still in progress",
      description: "Subtasks: #10, #12",
      status: "ready",
    });
    const claimedParent = makeTask({
      id: "t-parent-claimed",
      seq: 56,
      title: "Epic: Actively worked",
      status: "claimed",
      claimedByThreadId: ThreadId.make("thread-worker"),
      dependsOn: [childDone1.id, childDone2.id],
    });
    const freshDownstream = makeTask({
      id: "t-downstream",
      seq: 57,
      title: "Deploy after build",
      status: "ready",
      dependsOn: [childDone1.id],
      updatedAt: isoFromEpochMs(NOW_MS - 60_000),
    });

    const tasks = [
      childDone1,
      childDone2,
      childOpen,
      parentByDepsAndCue,
      parentByChecklist,
      parentImplicitMultiDepStale,
      parentWithOpenChild,
      claimedParent,
      freshDownstream,
    ];
    const snapshotBefore = JSON.stringify(tasks);
    const report = detectBoardGrooming({ projectId: PROJECT_ID, tasks, nowMs: NOW_MS });

    expect(JSON.stringify(tasks)).toBe(snapshotBefore);
    const closeParents = report.suggestions.filter((s) => s.category === "close_stale_parent");
    expect(closeParents.map((s) => s.taskSeq)).toEqual([52, 53, 54]);
    expect(closeParents[0]?.completedChildSeqs).toEqual([10, 11]);
    expect(closeParents[1]?.completedChildSeqs).toEqual([10, 11]);
    expect(closeParents[2]?.expectedCompletedTaskIds).toEqual(["t-c1", "t-c2"]);
  });

  it("detects case-variant and single-edit typo labels without false merges", () => {
    const tasks = [
      makeTask({ id: "t-1", seq: 1, labels: ["bug", "area=web", "dreaming", "ui", "phase-1"] }),
      makeTask({ id: "t-2", seq: 2, labels: ["bug", "area=web", "dreaming", "ux", "phase-2"] }),
      makeTask({ id: "t-3", seq: 3, labels: ["bug", "area=web", "dreaming", "p1"] }),
      makeTask({ id: "t-4", seq: 4, labels: ["Bug", "area=Web", "dreamign", "p2"] }),
      makeTask({ id: "t-5", seq: 5, labels: ["Bug", "area=wbe"] }),
      // Completed tasks should not be targeted for label merge mutations.
      makeTask({ id: "t-6", seq: 6, status: "completed", labels: ["LEGACY"] }),
    ];

    const report = detectBoardGrooming({ projectId: PROJECT_ID, tasks, nowMs: NOW_MS });
    const merges = report.suggestions.filter((s) => s.category === "merge_duplicate_label");
    expect(
      merges.map((m) => ({
        from: m.fromLabel,
        to: m.toLabel,
        seqs: m.tasks.map((t) => t.seq),
      })),
    ).toEqual([
      { from: "area=wbe", to: "area=web", seqs: [5] },
      { from: "area=Web", to: "area=web", seqs: [4] },
      { from: "Bug", to: "bug", seqs: [4, 5] },
      { from: "dreamign", to: "dreaming", seqs: [4] },
    ]);
  });

  it("detects stale waiting tasks and stale high-priority anomalies with zero false positives", () => {
    const blocker = makeTask({ id: "t-blocker", seq: 1, status: "ready" });
    const staleDreamWaiting = makeTask({
      id: "t-dream-stale",
      seq: 2,
      status: "waiting",
      priority: 900,
      labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
      updatedAt: isoFromEpochMs(NOW_MS - 9 * DAY_MS),
    });
    const freshDreamWaiting = makeTask({
      id: "t-dream-fresh",
      seq: 3,
      status: "waiting",
      priority: 900,
      labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
      updatedAt: isoFromEpochMs(NOW_MS - 3 * DAY_MS),
    });
    const blockedWaitingOld = makeTask({
      id: "t-waiting-blocked",
      seq: 4,
      status: "waiting",
      dependsOn: [blocker.id],
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });
    const staleUnblockedWaiting = makeTask({
      id: "t-waiting-stale",
      seq: 5,
      status: "waiting",
      updatedAt: isoFromEpochMs(NOW_MS - 16 * DAY_MS),
    });
    const staleUrgent = makeTask({
      id: "t-urgent-stale",
      seq: 6,
      status: "ready",
      priority: 2,
      updatedAt: isoFromEpochMs(NOW_MS - 18 * DAY_MS),
    });
    const recentUrgent = makeTask({
      id: "t-urgent-fresh",
      seq: 7,
      status: "ready",
      priority: 2,
      updatedAt: isoFromEpochMs(NOW_MS - 4 * DAY_MS),
    });
    const staleNormal = makeTask({
      id: "t-normal-stale",
      seq: 8,
      status: "ready",
      priority: 50,
      updatedAt: isoFromEpochMs(NOW_MS - 30 * DAY_MS),
    });
    const staleClaimedUrgent = makeTask({
      id: "t-claimed-urgent",
      seq: 9,
      status: "claimed",
      priority: 1,
      claimedByThreadId: ThreadId.make("thread-worker"),
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });

    const report = detectBoardGrooming({
      projectId: PROJECT_ID,
      tasks: [
        blocker,
        staleDreamWaiting,
        freshDreamWaiting,
        blockedWaitingOld,
        staleUnblockedWaiting,
        staleUrgent,
        recentUrgent,
        staleNormal,
        staleClaimedUrgent,
      ],
      nowMs: NOW_MS,
    });

    const archived = report.suggestions.filter((s) => s.category === "archive_stale_waiting");
    expect(archived.map((s) => ({ seq: s.taskSeq, isDream: s.isDreamProposed }))).toEqual([
      { seq: 2, isDream: true },
      { seq: 5, isDream: false },
    ]);

    const reprio = report.suggestions.filter((s) => s.category === "reprioritize_stale");
    expect(reprio.map((s) => ({ seq: s.taskSeq, from: s.fromPriority, to: s.toPriority }))).toEqual(
      [{ seq: 6, from: 2, to: BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY }],
    );
  });
});

describe("ProjectBoardGrooming service integration", () => {
  it("declares read scope for preview and operate scope for apply", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubBoardGroomPreview]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubBoardGroomApply]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectHubBoardGroomPreview)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectHubBoardGroomApply)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it.effect(
    "records passive rot diagnostics during Dreaming without mutating Board tasks, surfaces summary on snapshot, and applies only checked valid actions transactionally",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const hub = yield* ProjectHubService.ProjectHubService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;

        const projectId = ProjectId.make("proj-groom-integration");
        yield* hub.enable({
          projectId,
          goal: "Keep Board clean",
          coordinatorModelSelection: null,
          dreamConfig: { modelSelection: null },
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: null });

        // 1. Stale parent task with completed child + waiting downstream dependent.
        const child = yield* board.createTask({
          projectId,
          title: "Child implementation",
          labels: ["bug"],
        });
        yield* board.completeTask({ projectId, taskId: child.id, force: true });

        const parent = yield* board.createTask({
          projectId,
          title: "Epic: Finish hygiene",
          dependsOn: [child.id],
          labels: ["bug"],
        });
        const downstream = yield* board.createTask({
          projectId,
          title: "Announce release",
          dependsOn: [parent.id],
          labels: ["bug"],
        });
        expect(downstream.status).toBe("waiting");

        // 2. Case-variant label + stale urgent priority on the same task.
        const staleUrgentVariant = yield* board.createTask({
          projectId,
          title: "Legacy alert",
          priority: 1,
          labels: ["Bug"],
        });

        // 3. Stale dream-proposed waiting task (will be modified concurrently before apply).
        const staleDreamTask = yield* board.createTask({
          projectId,
          title: "Old dream proposal",
          priority: 900,
          labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
          initialStatus: "waiting",
        });

        // Backdate timestamps to trigger stale detection.
        const oldUrgentIso = isoFromEpochMs(NOW_MS - 16 * DAY_MS);
        const oldDreamIso = isoFromEpochMs(NOW_MS - 10 * DAY_MS);
        yield* db.sql`
          UPDATE hub_tasks SET updated_at = ${oldUrgentIso}
          WHERE project_id = ${projectId} AND id = ${staleUrgentVariant.id}
        `;
        yield* db.sql`
          UPDATE hub_tasks SET updated_at = ${oldDreamIso}
          WHERE project_id = ${projectId} AND id = ${staleDreamTask.id}
        `;

        // Snapshot exposes lightweight summary without extra RPCs.
        const initialSnapshot = yield* hub.getSnapshot(projectId);
        expect(initialSnapshot.boardGroomingSummary?.suggestionCount).toBe(4);

        // Passive Dreaming records boardRotCount in diagnostics and NEVER mutates the Board.
        const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(dreamRun.diagnostics?.boardRotCount).toBe(4);
        expect(dreamRun.diagnostics?.boardGroomingSummary?.suggestionCount).toBe(4);

        const listedDreams = yield* dreams.listRuns(projectId, 5);
        expect(listedDreams[0]?.diagnostics?.boardRotCount).toBe(4);

        const tasksAfterDream = yield* board.listTasks(projectId);
        expect(tasksAfterDream.find((t) => t.id === parent.id)?.status).toBe("ready");
        expect(tasksAfterDream.find((t) => t.id === staleUrgentVariant.id)?.labels).toEqual([
          "Bug",
        ]);
        expect(tasksAfterDream.find((t) => t.id === staleUrgentVariant.id)?.priority).toBe(1);
        expect(tasksAfterDream.find((t) => t.id === staleDreamTask.id)?.status).toBe("waiting");

        // Preview returns all 4 suggestions read-only.
        const preview = yield* hub.previewBoardGrooming(projectId);
        expect(preview.suggestionCount).toBe(4);
        const closeParentSuggestion = preview.suggestions.find(
          (s) => s.category === "close_stale_parent",
        )!;
        const mergeLabelSuggestion = preview.suggestions.find(
          (s) => s.category === "merge_duplicate_label",
        )!;
        const reprioSuggestion = preview.suggestions.find(
          (s) => s.category === "reprioritize_stale",
        )!;
        const staleWaitingSuggestion = preview.suggestions.find(
          (s) => s.category === "archive_stale_waiting",
        )!;

        // Subscribe to board change signals before mutating; the concurrent edit below proves
        // the subscription is live before applyBoardGrooming runs.
        const subscriptionLive = yield* Deferred.make<void>();
        const boardChangesFiber = yield* configService.changes.pipe(
          Stream.filter((signal) => signal.projectId === projectId && signal.area === "board"),
          Stream.tap(() => Deferred.succeed(subscriptionLive, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.setTime(NOW_MS + 60_000);
        yield* board.updateTask({
          projectId,
          taskId: staleDreamTask.id,
          title: "Old dream proposal (edited by user)",
          force: true,
        });
        yield* Deferred.await(subscriptionLive);

        // Apply all 4 suggestions:
        // - close_stale_parent applies & unblocks downstream
        // - merge_duplicate_label + reprioritize_stale BOTH apply on staleUrgentVariant
        // - stale archive_stale_waiting is skipped safely without corrupting the concurrent edit
        const applyResult = yield* hub.applyBoardGrooming({
          projectId,
          actions: [
            boardGroomingSuggestionToAction(closeParentSuggestion),
            boardGroomingSuggestionToAction(mergeLabelSuggestion),
            boardGroomingSuggestionToAction(reprioSuggestion),
            boardGroomingSuggestionToAction(staleWaitingSuggestion),
          ],
        });

        expect(applyResult.appliedCount).toBe(3);
        expect(applyResult.skippedCount).toBe(1);
        expect(applyResult.skipped[0]?.suggestionId).toBe(staleWaitingSuggestion.id);

        const boardChanges = Array.from(yield* Fiber.join(boardChangesFiber));
        expect(boardChanges).toHaveLength(2);

        const tasksAfterApply = yield* board.listTasks(projectId);
        const updatedParent = tasksAfterApply.find((t) => t.id === parent.id)!;
        const updatedDownstream = tasksAfterApply.find((t) => t.id === downstream.id)!;
        const updatedUrgent = tasksAfterApply.find((t) => t.id === staleUrgentVariant.id)!;
        const updatedDream = tasksAfterApply.find((t) => t.id === staleDreamTask.id)!;

        expect(updatedParent.status).toBe("completed");
        expect(updatedParent.completedAt).not.toBeNull();
        expect(updatedDownstream.status).toBe("ready");
        expect(updatedUrgent.labels).toEqual(["bug"]);
        expect(updatedUrgent.priority).toBe(BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY);
        expect(updatedDream.status).toBe("waiting");
        expect(updatedDream.title).toBe("Old dream proposal (edited by user)");

        // Snapshot summary drops to 0 now that all remaining rot is resolved (staleDreamTask was just edited).
        const finalSnapshot = yield* hub.getSnapshot(projectId);
        expect(finalSnapshot.boardGroomingSummary?.suggestionCount).toBe(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("integration"))),
  );

  it.effect("applies only checked suggestions and leaves unchecked ones untouched", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const db = yield* ProjectHubDb.ProjectHubDb;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;

      const projectId = ProjectId.make("proj-groom-selective");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const t1 = yield* board.createTask({ projectId, title: "Canonical", labels: ["bug"] });
      const t2 = yield* board.createTask({ projectId, title: "Variant", labels: ["Bug"] });
      const t3 = yield* board.createTask({
        projectId,
        title: "Stale waiting",
        initialStatus: "waiting",
        labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
      });
      yield* db.sql`
        UPDATE hub_tasks SET updated_at = ${isoFromEpochMs(NOW_MS - 10 * DAY_MS)}
        WHERE project_id = ${projectId} AND id = ${t3.id}
      `;

      const preview = yield* hub.previewBoardGrooming(projectId);
      expect(preview.suggestionCount).toBe(2);
      const onlyMerge = preview.suggestions.find((s) => s.category === "merge_duplicate_label")!;

      const applied = yield* hub.applyBoardGrooming({
        projectId,
        actions: [boardGroomingSuggestionToAction(onlyMerge)],
      });
      expect(applied.appliedCount).toBe(1);
      expect(applied.skippedCount).toBe(0);

      const tasks = yield* board.listTasks(projectId);
      expect(tasks.find((t) => t.id === t1.id)?.labels).toEqual(["bug"]);
      expect(tasks.find((t) => t.id === t2.id)?.labels).toEqual(["bug"]);
      expect(tasks.find((t) => t.id === t3.id)?.status).toBe("waiting");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("selective"))),
  );
});
