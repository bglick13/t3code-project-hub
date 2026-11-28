import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { isoFromEpochMs, parseIsoEpochMs } from "./projectHubUtils.ts";

const makeTestEnv = (
  suffix: string,
  options?: {
    readonly dispatchedPrompts?: Array<{ projectId: string; prompt: string }>;
    readonly dreamExecutor?: ProjectDreamService.ProjectDreamExecutorPort;
  },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-dream-${suffix}`);
      const dispatcher =
        options?.dispatchedPrompts === undefined
          ? undefined
          : Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
              wakeCoordinator: ({ projectId, prompt }) =>
                Effect.sync(() => {
                  options.dispatchedPrompts!.push({ projectId, prompt });
                  return { runId: RunId.make(`run-${options.dispatchedPrompts!.length}`) };
                }),
            });
      const executorLayer =
        options?.dreamExecutor === undefined
          ? undefined
          : Layer.succeed(ProjectDreamService.ProjectDreamExecutor, options.dreamExecutor);
      return ProjectHubLayer.layerTest(rootDir, dispatcher, undefined, executorLayer);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "migration v2 and v3 coexist and create hub_dream_runs plus revision metadata columns",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;

      const migrations = yield* db.sql<{ readonly version: number; readonly name: string }>`
      SELECT version, name FROM hub_schema_migrations ORDER BY version ASC
    `;
      expect(migrations.map((m) => [Number(m.version), m.name])).toEqual([
        [1, "001_InitialProjectHub"],
        [2, "002_WorkerModelPreferences"],
        [3, "003_ProjectDreamRuns"],
      ]);

      const columns = yield* db.sql<{ readonly name: string }>`
      PRAGMA table_info(hub_dream_runs)
    `;
      expect(columns.map((c) => c.name)).toEqual([
        "id",
        "project_id",
        "trigger",
        "status",
        "model_selection_json",
        "summary",
        "changed_paths_json",
        "revisions_json",
        "error_message",
        "started_at",
        "completed_at",
        "reverted_at",
      ]);

      const revColumns = yield* db.sql<{ readonly name: string }>`
      PRAGMA table_info(hub_memory_revisions)
    `;
      expect(revColumns.map((c) => c.name)).toContain("summary");
      expect(revColumns.map((c) => c.name)).toContain("pinned");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("migration-v3"))),
);

it.effect(
  "manual dream run distills inputs, enforces budgets, records revisions, and reverts cleanly",
  () =>
    Effect.gen(function* () {
      const receivedInputs: Array<ProjectDreamService.ProjectDreamInput> = [];
      const dispatched: Array<{ projectId: string; prompt: string }> = [];

      const env = makeTestEnv("manual-revert", {
        dispatchedPrompts: dispatched,
        dreamExecutor: {
          consolidate: (input) =>
            Effect.sync(() => {
              receivedInputs.push(input);
              return {
                summary: "Distilled episodic logs, completed tasks, and architecture artifact.",
                updates: [
                  {
                    relPath: "INSTRUCTIONS.md",
                    content: "SHOULD BE IGNORED BY GUARD",
                  },
                  {
                    relPath: "MEMORY.md",
                    content: `# Project Memory Index\n\n${"x".repeat(2_000)}\n`,
                    reason: "Compact pointer index",
                  },
                  {
                    relPath: "decisions.md",
                    content:
                      "# Architectural & Product Decisions\n\n- Adopted sleep-time memory consolidation.\n",
                    reason: "Record dreaming decision",
                  },
                  {
                    relPath: "topics/dreaming.md",
                    content: "# Dreaming Notes\n\nConsolidated from episodic notes.\n",
                    summary: "Dreaming subsystem notes",
                    reason: "Create dreaming topic file",
                  },
                ],
              };
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-dream-manual");
        const coordThreadId = ThreadId.make("thread-coord-dream");
        yield* hub.enable({
          projectId,
          goal: "Ship sleep-time dreaming",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });

        const instructionsBefore = yield* memory.read(projectId, "INSTRUCTIONS.md");
        const memoryBefore = yield* memory.read(projectId, "MEMORY.md");
        const decisionsBefore = yield* memory.read(projectId, "decisions.md");

        yield* memory.write({
          projectId,
          relPath: "episodic/2026-11-27.md",
          content: "# Session Log\nDecided to keep MEMORY.md strictly within 1200 chars.",
          actorKind: "worker",
        });

        const task = yield* board.createTask({
          projectId,
          title: "Build ProjectDreamService",
        });
        yield* board.completeTask({
          projectId,
          taskId: task.id,
          force: true,
          resultSummary: "Implemented isolated dream runs with revert.",
        });

        yield* artifacts.publish({
          projectId,
          slug: "dream-spec",
          title: "Dreaming Engine Spec",
          kind: "markdown",
          summary: "Consolidation architecture",
          content: "# Spec\nConsolidate episodic notes into MEMORY.md.",
        });

        const run = yield* hub.triggerDream({
          projectId,
          reason: "Manual consolidation test",
        });

        expect(run.status).toBe("completed");
        expect(run.trigger).toBe("manual");
        expect(run.summary).toBe(
          "Distilled episodic logs, completed tasks, and architecture artifact.",
        );
        expect(run.changedPaths).toEqual(["MEMORY.md", "decisions.md", "topics/dreaming.md"]);
        expect(run.revisionIds).toHaveLength(3);
        expect(run.revisions).toHaveLength(3);
        expect(run.completedAt).not.toBeNull();
        expect(run.revertedAt).toBeNull();

        // Executor received episodic memory, completed task, and artifact.
        expect(receivedInputs).toHaveLength(1);
        expect(receivedInputs[0]?.episodicMemoryFiles.map((f) => f.relPath)).toEqual([
          "episodic/2026-11-27.md",
        ]);
        expect(receivedInputs[0]?.completedTasks.map((t) => t.id)).toEqual([task.id]);
        expect(receivedInputs[0]?.recentArtifacts.map((a) => a.meta.slug)).toEqual(["dream-spec"]);

        // INSTRUCTIONS.md is protected from dream edits.
        const instructionsAfter = yield* memory.read(projectId, "INSTRUCTIONS.md");
        expect(instructionsAfter.revision).toBe(instructionsBefore.revision);
        expect(instructionsAfter.content).toBe(instructionsBefore.content);

        // MEMORY.md is strictly capped to pointer-index budget.
        const memoryAfter = yield* memory.read(projectId, "MEMORY.md");
        expect(memoryAfter.content.length).toBeLessThanOrEqual(
          ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
        );
        expect(memoryAfter.updatedByActor).toBe("dream");

        // Revisions recorded with actorKind: "dream".
        const decisionsHistory = yield* memory.history(projectId, "decisions.md");
        expect(decisionsHistory[0]?.actorKind).toBe("dream");
        expect(run.revisionIds).toContain(decisionsHistory[0]?.id);

        // dreamConfig.lastDreamAt updated and dream_completed audit event recorded without waking Coordinator.
        const configAfter = yield* hub.getConfig(projectId);
        expect(configAfter?.dreamConfig.lastDreamAt).toBe(run.completedAt);

        const recentInbox = yield* inbox.listRecent(projectId, 10);
        const dreamAudit = recentInbox.find((ev) => ev.kind === "dream_completed");
        expect(dreamAudit).toBeDefined();
        expect(dreamAudit?.status).toBe("completed");
        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
        expect(dispatched).toHaveLength(0);

        // Snapshot exposes recentDreamRuns for Automation UI.
        const snapshot = yield* hub.getSnapshot(projectId);
        expect(snapshot.recentDreamRuns.map((r) => r.id)).toEqual([run.id]);

        // One-click revert restores pre-dream content and removes newly created dream file.
        const reverted = yield* hub.revertDreamRun({
          projectId,
          dreamRunId: run.id,
          reason: "Undo test dream",
        });
        expect(reverted.status).toBe("reverted");
        expect(reverted.revertedAt).not.toBeNull();

        const memoryRestored = yield* memory.read(projectId, "MEMORY.md");
        expect(memoryRestored.content).toBe(memoryBefore.content);

        const decisionsRestored = yield* memory.read(projectId, "decisions.md");
        expect(decisionsRestored.content).toBe(decisionsBefore.content);

        const createdFileExit = yield* Effect.exit(memory.read(projectId, "topics/dreaming.md"));
        expect(Exit.isFailure(createdFileExit)).toBe(true);

        // Double-revert fails cleanly with conflict.
        const doubleRevertExit = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: run.id }),
        );
        expect(Exit.isFailure(doubleRevertExit)).toBe(true);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "idle eligibility evaluation and idle/scheduled dream triggers in ProjectHubRuntime",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const env = makeTestEnv("idle-and-timer", {
        dispatchedPrompts: dispatched,
        dreamExecutor: {
          consolidate: (input) =>
            Effect.succeed({
              summary: `Dream (${input.trigger}) consolidated ${input.completedTasks.length} tasks.`,
              updates: [
                {
                  relPath: "decisions.md",
                  content: `# Decisions\n\n- Triggered via ${input.trigger} (${input.dreamRunId})\n`,
                },
              ],
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-dream-idle");
        yield* hub.enable({
          projectId,
          goal: "Test idle & timer triggers",
          createCoordinatorThread: false,
        });

        // Disabled by default.
        const disabledCheck = yield* dreams.evaluateIdleEligibility(
          projectId,
          "2099-01-01T00:00:00.000Z",
        );
        expect(disabledCheck.eligible).toBe(false);
        expect(disabledCheck.reason).toBe("disabled");

        // Enable idle dreaming: 30 min idle, min 2 events.
        yield* configService.updateExisting({
          projectId,
          coordinatorThreadId: ThreadId.make("coord-idle"),
          dreamConfig: {
            enabled: true,
            modelSelection: null,
            idleMinutes: 30,
            minEvents: 2,
            lastDreamAt: null,
          },
        });

        // Only 1 task completed -> insufficient_events.
        const t1 = yield* board.createTask({ projectId, title: "Task 1" });
        yield* board.completeTask({ projectId, taskId: t1.id, force: true });
        const oneTaskCheck = yield* dreams.evaluateIdleEligibility(
          projectId,
          "2099-01-01T00:00:00.000Z",
        );
        expect(oneTaskCheck.eligible).toBe(false);
        expect(oneTaskCheck.reason).toBe("insufficient_events");
        expect(oneTaskCheck.completedEventCount).toBe(1);

        // Complete 2nd task.
        const t2 = yield* board.createTask({ projectId, title: "Task 2" });
        const t2Done = yield* board.completeTask({ projectId, taskId: t2.id, force: true });
        const completedAtMs = parseIsoEpochMs(t2Done.task.completedAt!)!;

        // Pending inbox item blocks idle dream.
        yield* inbox.enqueue({
          projectId,
          kind: "thread_completed",
          sourceType: "thread",
          payload: { ok: true },
        });
        const pendingCheck = yield* dreams.evaluateIdleEligibility(
          projectId,
          isoFromEpochMs(completedAtMs + 60 * 60_000),
        );
        expect(pendingCheck.eligible).toBe(false);
        expect(pendingCheck.reason).toBe("pending_inbox");

        // Drain pending inbox so project becomes quiet.
        expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
        expect(dispatched).toHaveLength(1);

        // Only 10 minutes elapsed -> idle_window_not_elapsed.
        const tooSoonIso = isoFromEpochMs(completedAtMs + 10 * 60_000);
        const tooSoonCheck = yield* dreams.evaluateIdleEligibility(projectId, tooSoonIso);
        expect(tooSoonCheck.eligible).toBe(false);
        expect(tooSoonCheck.reason).toBe("idle_window_not_elapsed");

        // 45 minutes elapsed -> eligible!
        const idleReadyIso = isoFromEpochMs(completedAtMs + 45 * 60_000);
        const eligibleCheck = yield* dreams.evaluateIdleEligibility(projectId, idleReadyIso);
        expect(eligibleCheck.eligible).toBe(true);
        expect(eligibleCheck.reason).toBe("eligible");

        // Sweep triggers idle dream once, updates lastDreamAt, and does NOT wake Coordinator.
        const firstSweep = yield* runtime.sweepOnce(idleReadyIso);
        expect(firstSweep.triggeredDreams).toBe(1);
        expect(dispatched).toHaveLength(1);

        // Second sweep even further in the future does NOT re-trigger (0 new events since lastDreamAt).
        const secondSweep = yield* runtime.sweepOnce(isoFromEpochMs(completedAtMs + 120 * 60_000));
        expect(secondSweep.triggeredDreams).toBe(0);

        // Scheduled dream timer triggers a "scheduled" dream run without waking Coordinator.
        const pastTimerIso = isoFromEpochMs(completedAtMs + 60 * 60_000);
        yield* timers.create({
          projectId,
          kind: "dream",
          title: "Nightly consolidation",
          promptHint: "Consolidate daily progress",
          schedule: { type: "once", runAt: pastTimerIso },
        });

        const timerSweep = yield* runtime.sweepOnce(isoFromEpochMs(completedAtMs + 180 * 60_000));
        expect(timerSweep.firedTimers).toBe(1);
        expect(timerSweep.triggeredDreams).toBe(1);
        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(dispatched).toHaveLength(1);

        const runs = yield* dreams.listRuns(projectId);
        expect(runs).toHaveLength(2);
        expect(runs.map((r) => r.trigger)).toEqual(["scheduled", "idle"]);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect("single-flight guard prevents overlapping dream runs and releases lock on failure", () =>
  Effect.gen(function* () {
    const startedDeferred = yield* Deferred.make<void>();
    const releaseDeferred = yield* Deferred.make<void>();
    let callCount = 0;

    const env = makeTestEnv("single-flight", {
      dreamExecutor: {
        consolidate: () =>
          Effect.gen(function* () {
            callCount += 1;
            if (callCount === 1) {
              yield* Deferred.succeed(startedDeferred, undefined);
              yield* Deferred.await(releaseDeferred);
              return { summary: "First run finished", updates: [] };
            }
            if (callCount === 2) {
              return yield* new ProjectHubStorageError({
                operation: "dream.executor.boom",
                cause: new Error("model unavailable"),
              });
            }
            return { summary: "Third run recovered", updates: [] };
          }),
      },
    });

    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const dreams = yield* ProjectDreamService.ProjectDreamService;

      const projectId = ProjectId.make("proj-dream-lock");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      // Start run #1 and wait until it is actively executing.
      const run1Fiber = yield* Effect.forkChild(
        dreams.triggerDream({ projectId, trigger: "manual" }),
      );
      yield* Deferred.await(startedDeferred);

      // Overlapping run #2 must fail immediately with ProjectHubConflictError.
      const overlapExit = yield* Effect.exit(dreams.triggerDream({ projectId, trigger: "manual" }));
      expect(Exit.isFailure(overlapExit)).toBe(true);

      // Release run #1 and verify completion.
      yield* Deferred.succeed(releaseDeferred, undefined);
      const run1 = yield* Fiber.join(run1Fiber);
      expect(run1.status).toBe("completed");

      // Run #2 fails inside executor -> persisted as 'failed' and lock is released.
      const run2 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
      expect(run2.status).toBe("failed");
      expect(run2.errorMessage).toContain("dream.executor.boom");

      // Run #3 succeeds immediately, proving lock was released after failure.
      const run3 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
      expect(run3.status).toBe("completed");
      expect(run3.summary).toBe("Third run recovered");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(env));
  }),
);

it.effect(
  "default executor consolidates deterministically when no text generator API is configured",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;

      const projectId = ProjectId.make("proj-dream-default");
      yield* hub.enable({
        projectId,
        goal: "Default executor test",
        createCoordinatorThread: false,
      });

      // With no new activity, default executor emits 0 updates.
      const noopRun = yield* hub.triggerDream({ projectId });
      expect(noopRun.status).toBe("completed");
      expect(noopRun.changedPaths).toEqual([]);

      // Advance TestClock so subsequent activity timestamps are strictly after lastDreamAt.
      yield* TestClock.adjust("1 minute");

      // Add episodic note, completed task, and artifact -> consolidates into decisions.md + MEMORY.md.
      yield* memory.write({
        projectId,
        relPath: "episodic/note-1.md",
        content: "# Discovery\nSQLite WAL mode avoids lock contention.",
        actorKind: "worker",
      });
      const task = yield* board.createTask({ projectId, title: "Tune SQLite pragmas" });
      yield* board.completeTask({
        projectId,
        taskId: task.id,
        force: true,
        resultSummary: "Enabled WAL + busy_timeout.",
      });
      yield* artifacts.publish({
        projectId,
        slug: "sqlite-report",
        title: "SQLite Benchmark",
        kind: "markdown",
        content: "# Benchmark\n10k reads/sec",
      });

      const run = yield* hub.triggerDream({ projectId });
      expect(run.status).toBe("completed");
      expect(run.changedPaths).toContain("decisions.md");
      expect(run.changedPaths).toContain("MEMORY.md");

      const decisions = yield* memory.read(projectId, "decisions.md");
      expect(decisions.content).toContain("Tune SQLite pragmas");
      expect(decisions.content).toContain("episodic/note-1.md");

      const memIndex = yield* memory.read(projectId, "MEMORY.md");
      expect(memIndex.content.length).toBeLessThanOrEqual(
        ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
      );
      expect(memIndex.content).toContain("sqlite-report");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("default-executor"))),
);

it.effect(
  "Blocker #1: revertDreamRun rejects conflicts without mutating any file if a modified or created file moved ahead",
  () =>
    Effect.gen(function* () {
      const env = makeTestEnv("revert-conflict-guard", {
        dreamExecutor: {
          consolidate: () =>
            Effect.succeed({
              summary: "Update decisions and create topic",
              updates: [
                {
                  relPath: "decisions.md",
                  content: "# Decisions\n\n- Dream decision\n",
                },
                {
                  relPath: "topics/created-by-dream.md",
                  content: "# Created\nInitial dream note.\n",
                },
              ],
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-revert-guard");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        // Case A: modified file (decisions.md) moves ahead after dream.
        const run1 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(run1.status).toBe("completed");
        expect(run1.changedPaths).toEqual(["decisions.md", "topics/created-by-dream.md"]);

        yield* memory.write({
          projectId,
          relPath: "decisions.md",
          content: "# Decisions\n\n- User edited after dream!\n",
          actorKind: "user",
        });

        const revertExit1 = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: run1.id }),
        );
        expect(Exit.isFailure(revertExit1)).toBe(true);
        // Neither file may be mutated, and dream-created file must still exist.
        expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
          "User edited after dream!",
        );
        expect((yield* memory.read(projectId, "topics/created-by-dream.md")).content).toContain(
          "Initial dream note.",
        );
        expect((yield* dreams.listRuns(projectId))[0]?.status).toBe("completed");

        // Case B: dream-created file moves ahead after dream.
        const run2 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(run2.status).toBe("completed");

        const projectId2 = ProjectId.make("proj-revert-guard-created");
        yield* hub.enable({ projectId: projectId2, createCoordinatorThread: false });
        const run3 = yield* dreams.triggerDream({ projectId: projectId2, trigger: "manual" });
        expect(run3.status).toBe("completed");
        const decisionsRevAfterDream = (yield* memory.read(projectId2, "decisions.md")).revision;

        // User edits the dream-created file after the dream.
        yield* memory.write({
          projectId: projectId2,
          relPath: "topics/created-by-dream.md",
          content: "# Created\nUser expanded this topic.\n",
          actorKind: "user",
        });

        const revertExit2 = yield* Effect.exit(
          dreams.revertDreamRun({ projectId: projectId2, dreamRunId: run3.id }),
        );
        expect(Exit.isFailure(revertExit2)).toBe(true);
        // decisions.md must NOT have been reverted because pre-flight caught the created-file conflict.
        expect((yield* memory.read(projectId2, "decisions.md")).revision).toBe(
          decisionsRevAfterDream,
        );
        expect((yield* memory.read(projectId2, "topics/created-by-dream.md")).content).toContain(
          "User expanded this topic.",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "Blocker #2 & #3: concurrent write conflicts roll back partial dream writes and never overwrite concurrent work",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const env = makeTestEnv("write-conflict-rollback", {
        dreamExecutor: {
          consolidate: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return {
                summary: "Write MEMORY.md then decisions.md",
                updates: [
                  { relPath: "MEMORY.md", content: "# Updated index by dream\n" },
                  { relPath: "decisions.md", content: "# Stale dream overwrite\n" },
                ],
              };
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-write-conflict");
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        const memoryBefore = yield* memory.read(projectId, "MEMORY.md");

        // Start dream while executor pauses before emitting updates.
        const fiber = yield* Effect.forkChild(
          dreams.triggerDream({ projectId, trigger: "manual" }),
        );
        yield* Deferred.await(started);

        // Concurrent worker edits decisions.md while dream is thinking.
        yield* memory.write({
          projectId,
          relPath: "decisions.md",
          content: "# Concurrent Worker Decision\n",
          actorKind: "worker",
        });

        yield* Deferred.succeed(release, undefined);
        const failedRun = yield* Fiber.join(fiber);

        expect(failedRun.status).toBe("failed");
        expect(failedRun.errorMessage).toContain("expected revision");
        // Partial write to MEMORY.md must have been rolled back cleanly.
        expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryBefore.content);
        // Concurrent worker edit to decisions.md must be preserved.
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(
          "# Concurrent Worker Decision\n",
        );
        expect(failedRun.revisions).toEqual([]);
        // lastDreamAt must NOT advance on failure.
        expect((yield* hub.getConfig(projectId))?.dreamConfig.lastDreamAt).toBeNull();

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));

      // Verify newly-created file conflict (expectedRevision: 0).
      const startedNew = yield* Deferred.make<void>();
      const releaseNew = yield* Deferred.make<void>();
      const env2 = makeTestEnv("created-conflict-rollback", {
        dreamExecutor: {
          consolidate: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(startedNew, undefined);
              yield* Deferred.await(releaseNew);
              return {
                summary: "Create raced topic",
                updates: [{ relPath: "topics/raced.md", content: "# Dream version\n" }],
              };
            }),
        },
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-created-conflict");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const fiber = yield* Effect.forkChild(
          dreams.triggerDream({ projectId, trigger: "manual" }),
        );
        yield* Deferred.await(startedNew);

        yield* memory.write({
          projectId,
          relPath: "topics/raced.md",
          content: "# Worker created first\n",
          actorKind: "worker",
        });

        yield* Deferred.succeed(releaseNew, undefined);
        const failedRun = yield* Fiber.join(fiber);
        expect(failedRun.status).toBe("failed");
        expect((yield* memory.read(projectId, "topics/raced.md")).content).toBe(
          "# Worker created first\n",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env2));
    }),
);

it.effect(
  "Blocker #3: startup recovery fails stale running rows and fiber interruption/defects never strand running rows",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const neverEnds = yield* Deferred.make<void>();
      let shouldDefect = false;

      const env = makeTestEnv("recovery-and-interrupt", {
        dreamExecutor: {
          consolidate: () =>
            Effect.gen(function* () {
              if (shouldDefect) {
                return yield* Effect.die(new Error("unhandled executor defect"));
              }
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(neverEnds);
              return { summary: "never", updates: [] };
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-recovery");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        // 1. Seed a simulated crashed 'running' row and recover it.
        yield* db.sql`
          INSERT INTO hub_dream_runs (
            id, project_id, trigger, status, model_selection_json,
            summary, changed_paths_json, revisions_json, error_message,
            started_at, completed_at, reverted_at
          ) VALUES (
            'crashed-run-1', ${projectId}, 'manual', 'running', NULL,
            '', '[]', '[]', NULL,
            '2026-01-01T00:00:00.000Z', NULL, NULL
          )
        `;
        const recoveredCount = yield* dreams.recoverStuckRunning();
        expect(recoveredCount).toBe(1);
        const afterRecover = yield* dreams.listRuns(projectId);
        expect(afterRecover[0]?.id).toBe("crashed-run-1");
        expect(afterRecover[0]?.status).toBe("failed");
        expect(afterRecover[0]?.errorMessage).toBe("Interrupted by server restart");
        expect(afterRecover[0]?.completedAt).not.toBeNull();

        // 2. Interrupt an active dream fiber -> persisted as failed, lock released.
        const fiber = yield* Effect.forkChild(
          dreams.triggerDream({ projectId, trigger: "manual" }),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);

        const afterInterrupt = yield* dreams.listRuns(projectId);
        const interruptedRun = afterInterrupt.find((r) => r.id !== "crashed-run-1");
        expect(interruptedRun?.status).toBe("failed");
        expect(interruptedRun?.errorMessage).toContain("interrupted");

        // 3. Executor defect -> persisted as failed, defect propagates, lock released.
        shouldDefect = true;
        const defectExit = yield* Effect.exit(
          dreams.triggerDream({ projectId, trigger: "manual" }),
        );
        expect(Exit.isFailure(defectExit)).toBe(true);
        const afterDefect = yield* dreams.listRuns(projectId);
        expect(afterDefect.every((r) => r.status === "failed")).toBe(true);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "Blocker #4: live configured Dream model runs through ProjectHubLayer via TextGeneration and TextGenerators",
  () =>
    Effect.gen(function* () {
      const capturedSelections: Array<ModelSelection> = [];
      const configuredSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
        options: [{ id: "reasoningEffort", value: "medium" }],
      };

      const mockTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
        runStructured: ((request) =>
          Effect.sync(() => {
            capturedSelections.push(request.modelSelection);
            return {
              summary: "Consolidated via live TextGeneration model",
              updates: [
                {
                  relPath: "decisions.md",
                  content: "# Decisions\n\n- Generated by live Codex model.\n",
                },
              ],
            };
          })) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
      });

      const envWithTextGen = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-dream-live-textgen");
          return ProjectHubLayer.layerTest(rootDir).pipe(Layer.provide(mockTextGeneration));
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;

        const projectId = ProjectId.make("proj-live-model");
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        yield* hub.updateConfig({
          projectId,
          dreamConfig: {
            enabled: true,
            modelSelection: configuredSelection,
            idleMinutes: 30,
            minEvents: 1,
            lastDreamAt: null,
          },
        });

        const run = yield* hub.triggerDream({ projectId });
        expect(run.status).toBe("completed");
        expect(run.summary).toBe("Consolidated via live TextGeneration model");
        expect(capturedSelections).toEqual([configuredSelection]);
        expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
          "Generated by live Codex model.",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(envWithTextGen));

      // Also verify standalone TextGenerators path through ProjectHubLayer.
      const tgSelections: Array<ModelSelection> = [];
      const tgSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("tg-fast"),
        model: "gpt-4.1-mini",
      };
      const mockTextGenerators = Layer.mock(TextGenerators.TextGenerators)({
        runner: (id) =>
          Effect.succeed(
            id === tgSelection.instanceId
              ? (((request) =>
                  Effect.sync(() => {
                    tgSelections.push(request.modelSelection);
                    return {
                      summary: "Consolidated via TextGenerators API",
                      updates: [
                        {
                          relPath: "topics/api-dream.md",
                          content: "# API Dream\nGenerated by TextGenerators.\n",
                        },
                      ],
                    };
                  })) as import("@t3tools/provider-core/server/textGenerationOperations").Runner)
              : undefined,
          ),
      });

      const envWithTg = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-dream-live-tg");
          return ProjectHubLayer.layerTest(rootDir).pipe(Layer.provide(mockTextGenerators));
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;

        const projectId = ProjectId.make("proj-live-tg");
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        yield* hub.updateConfig({
          projectId,
          dreamConfig: {
            enabled: true,
            modelSelection: tgSelection,
            idleMinutes: 30,
            minEvents: 1,
            lastDreamAt: null,
          },
        });

        const run = yield* hub.triggerDream({ projectId });
        expect(run.status).toBe("completed");
        expect(run.summary).toBe("Consolidated via TextGenerators API");
        expect(tgSelections).toEqual([tgSelection]);
        expect((yield* memory.read(projectId, "topics/api-dream.md")).content).toContain(
          "Generated by TextGenerators.",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(envWithTg));
    }),
);

it.effect(
  "Important #5: scheduled dream timers durably queue runs without dropping on single-flight conflict or blocking timers",
  () =>
    Effect.gen(function* () {
      const manualStarted = yield* Deferred.make<void>();
      const manualRelease = yield* Deferred.make<void>();
      const triggersSeen: Array<string> = [];

      const env = makeTestEnv("durable-scheduled-dream", {
        dreamExecutor: {
          consolidate: (input) =>
            Effect.gen(function* () {
              triggersSeen.push(input.trigger);
              if (input.trigger === "manual") {
                yield* Deferred.succeed(manualStarted, undefined);
                yield* Deferred.await(manualRelease);
              }
              return { summary: `Done ${input.trigger}`, updates: [] };
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-durable-timer");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        // Start a manual dream that holds the single-flight slot.
        const manualFiber = yield* Effect.forkChild(
          dreams.triggerDream({ projectId, trigger: "manual" }),
        );
        yield* Deferred.await(manualStarted);

        // Schedule a due dream timer and fire due timers WHILE manual dream is in flight.
        yield* timers.create({
          projectId,
          kind: "dream",
          title: "Nightly dream",
          promptHint: "Consolidate nightly",
          schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
        });

        const fired = yield* timers.fireDueTimers("2020-01-01T00:05:00.000Z");
        expect(fired).toHaveLength(1);

        // Attempting to process queued dreams while busy leaves the queued row intact (never dropped!).
        const whileBusy = yield* dreams.processQueuedDreams("2020-01-01T00:05:00.000Z");
        expect(whileBusy).toHaveLength(0);
        const runsWhileBusy = yield* dreams.listRuns(projectId);
        expect(runsWhileBusy.some((r) => r.status === "queued" && r.trigger === "scheduled")).toBe(
          true,
        );

        // Finish manual dream -> now queued scheduled dream runs cleanly!
        yield* Deferred.succeed(manualRelease, undefined);
        const manualRun = yield* Fiber.join(manualFiber);
        expect(manualRun.status).toBe("completed");

        const drained = yield* dreams.processQueuedDreams("2020-01-01T00:06:00.000Z");
        expect(drained).toHaveLength(1);
        expect(drained[0]?.trigger).toBe("scheduled");
        expect(drained[0]?.status).toBe("completed");
        expect(triggersSeen).toEqual(["manual", "scheduled"]);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));

      // Verify runtime.start() recovers and drains durable queued scheduled dreams asynchronously.
      const queuedCompleted = yield* Deferred.make<void>();
      const restartEnv = makeTestEnv("durable-scheduled-restart", {
        dreamExecutor: {
          consolidate: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(queuedCompleted, undefined);
              return { summary: "Drained after restart", updates: [] };
            }),
        },
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const timers = yield* ProjectTimerService.ProjectTimerService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          const projectId = ProjectId.make("proj-restart-queued");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* timers.create({
            projectId,
            kind: "dream",
            title: "Pre-restart scheduled dream",
            promptHint: "Survive restart",
            schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
          });
          yield* timers.fireDueTimers("2020-01-01T00:01:00.000Z");

          // Start runtime -> must asynchronously drain the persisted 'queued' row in FiberMap.
          yield* runtime.start();
          yield* Deferred.await(queuedCompleted);

          // Give the queued worker fiber a turn to commit completion.
          yield* Effect.yieldNow;
          const runs = yield* dreams.listRuns(projectId);
          expect(runs[0]?.trigger).toBe("scheduled");
          expect(runs[0]?.status).toBe("completed");

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(restartEnv));
    }),
);

it.effect(
  "Important #6: watermark lastDreamAt avoids skipping mid-dream activity, preserves concurrent config edits, and respects active runs",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const seenTasksPerRun: Array<ReadonlyArray<string>> = [];
      let activeThreadStatus: OrchestrationV2ThreadShell["status"] = "running";

      const mockProjectionStore = Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getShellSnapshot: () =>
          Effect.succeed({
            snapshotSequence: 1,
            threads: [
              {
                id: ThreadId.make("worker-active-1"),
                status: activeThreadStatus,
                activityRunStatus: activeThreadStatus === "running" ? "running" : null,
                pendingRuntimeRequest: null,
                pendingBackgroundTasks: [],
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell,
            ],
          } as unknown as import("@t3tools/contracts").OrchestrationV2ThreadShellSnapshot),
      });

      const env = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-dream-watermark");
          const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: (input) =>
              Effect.gen(function* () {
                seenTasksPerRun.push(input.completedTasks.map((t) => t.title));
                if (seenTasksPerRun.length === 1) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                return { summary: `Run #${seenTasksPerRun.length}`, updates: [] };
              }),
          });
          return ProjectHubLayer.layerTest(rootDir, undefined, undefined, execLayer).pipe(
            Layer.provide(mockProjectionStore),
          );
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-watermark");
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        yield* hub.updateConfig({
          projectId,
          dreamConfig: {
            enabled: true,
            modelSelection: null,
            idleMinutes: 30,
            minEvents: 1,
            lastDreamAt: null,
          },
        });

        const t1 = yield* board.createTask({ projectId, title: "Before dream task" });
        yield* board.completeTask({ projectId, taskId: t1.id, force: true });

        // Active run in ProjectionStore blocks idle dreaming.
        const blockedByActiveRun = yield* dreams.evaluateIdleEligibility(
          projectId,
          "2099-01-01T00:00:00.000Z",
        );
        expect(blockedByActiveRun.eligible).toBe(false);
        expect(blockedByActiveRun.reason).toBe("active_runs");

        activeThreadStatus = "completed";
        const unblockedCheck = yield* dreams.evaluateIdleEligibility(
          projectId,
          "2099-01-01T00:00:00.000Z",
        );
        expect(unblockedCheck.eligible).toBe(true);

        // Start dream #1; while it runs, advance clock, complete a new task, AND edit dreamConfig!
        const fiber = yield* Effect.forkChild(
          dreams.triggerDream({ projectId, trigger: "manual" }),
        );
        yield* Deferred.await(started);

        yield* TestClock.adjust("5 minutes");
        const t2 = yield* board.createTask({ projectId, title: "Mid-dream task" });
        yield* board.completeTask({ projectId, taskId: t2.id, force: true });

        yield* hub.updateConfig({
          projectId,
          dreamConfig: {
            enabled: false,
            modelSelection: null,
            idleMinutes: 15,
            minEvents: 2,
            lastDreamAt: null,
          },
        });

        yield* Deferred.succeed(release, undefined);
        const run1 = yield* Fiber.join(fiber);
        expect(run1.status).toBe("completed");

        const configAfter = yield* hub.getConfig(projectId);
        // lastDreamAt must equal run1.startedAt (pre-gather watermark), NOT run1.completedAt!
        expect(configAfter?.dreamConfig.lastDreamAt).toBe(run1.startedAt);
        expect(run1.startedAt < run1.completedAt!).toBe(true);
        // Concurrent user edits to dreamConfig must be preserved!
        expect(configAfter?.dreamConfig.enabled).toBe(false);
        expect(configAfter?.dreamConfig.idleMinutes).toBe(15);
        expect(configAfter?.dreamConfig.minEvents).toBe(2);

        // Next dream run MUST see the mid-dream task because its timestamp > watermarkAt.
        const run2 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(run2.status).toBe("completed");
        expect(seenTasksPerRun).toEqual([["Before dream task"], ["Mid-dream task"]]);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "Important #7: case-insensitive INSTRUCTIONS.md guard, path validation, and exact 1200-char MEMORY.md budget",
  () =>
    Effect.gen(function* () {
      // Boundary unit checks on enforceMemoryIndexBudget (including exact 1200-char input!).
      expect(
        ProjectDreamService.enforceMemoryIndexBudget("a".repeat(1_200), 1_200).length,
      ).toBeLessThanOrEqual(1_200);
      expect(ProjectDreamService.enforceMemoryIndexBudget("a".repeat(1_199), 1_200).length).toBe(
        1_200,
      );
      expect(
        ProjectDreamService.enforceMemoryIndexBudget("a".repeat(1_201), 1_200).length,
      ).toBeLessThanOrEqual(1_200);

      let emitInvalidPath = false;
      const env = makeTestEnv("guards-and-budget", {
        dreamExecutor: {
          consolidate: () =>
            Effect.succeed(
              emitInvalidPath
                ? {
                    summary: "Bad path",
                    updates: [{ relPath: "../escape.md", content: "bad" }],
                  }
                : {
                    summary: "Case-insensitive guard test",
                    updates: [
                      { relPath: "instructions.md", content: "BLOCKED 1" },
                      { relPath: "Instructions.MD", content: "BLOCKED 2" },
                      { relPath: "./INSTRUCTIONS.md", content: "BLOCKED 3" },
                      { relPath: "memory.md", content: "a".repeat(1_200) },
                    ],
                  },
            ),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-guards");
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        const instructionsBefore = yield* memory.read(projectId, "INSTRUCTIONS.md");

        const run = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(run.status).toBe("completed");
        expect(run.changedPaths).toEqual(["MEMORY.md"]);

        const instructionsAfter = yield* memory.read(projectId, "INSTRUCTIONS.md");
        expect(instructionsAfter.revision).toBe(instructionsBefore.revision);
        expect(instructionsAfter.content).toBe(instructionsBefore.content);

        const memAfter = yield* memory.read(projectId, "MEMORY.md");
        expect(memAfter.content.length).toBeLessThanOrEqual(
          ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
        );

        emitInvalidPath = true;
        const badRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(badRun.status).toBe("failed");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "Important #8: monotonic memory revisions across delete+recreate and full summary/pinned restoration on revert",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;

      const projectId = ProjectId.make("proj-monotonic-rev");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const v1 = yield* memory.write({
        projectId,
        relPath: "topics/reborn.md",
        content: "# Version 1\n",
        summary: "Pinned summary v1",
        pinned: true,
        actorKind: "user",
      });
      expect(v1.revision).toBe(1);
      expect(v1.revisionId.length).toBeGreaterThan(0);

      const v2 = yield* memory.write({
        projectId,
        relPath: "topics/reborn.md",
        content: "# Version 2\n",
        summary: "Unpinned summary v2",
        pinned: false,
        expectedRevision: 1,
        actorKind: "dream",
      });
      expect(v2.revision).toBe(2);

      // Reverting to v1 restores content, summary, AND pinned metadata.
      const v3 = yield* memory.revert({
        projectId,
        relPath: "topics/reborn.md",
        targetRevision: 1,
        expectedRevision: 2,
        actorKind: "user",
      });
      expect(v3.revision).toBe(3);
      expect(v3.content).toBe("# Version 1\n");
      expect(v3.summary).toBe("Pinned summary v1");
      expect(v3.pinned).toBe(true);

      // Remove file and recreate at same path -> revision continues monotonically at 4 (NOT 1!).
      const removed = yield* memory.remove({
        projectId,
        relPath: "topics/reborn.md",
        expectedRevision: 3,
      });
      expect(removed.removed).toBe(true);
      expect(removed.previousRevision).toBe(3);

      const v4 = yield* memory.write({
        projectId,
        relPath: "topics/reborn.md",
        content: "# Recreated Version 4\n",
        expectedRevision: 0,
        actorKind: "user",
      });
      expect(v4.revision).toBe(4);

      const history = yield* memory.history(projectId, "topics/reborn.md");
      expect(history.map((h) => h.revision)).toEqual([4, 3, 2, 1]);

      // Reverting to revision 1 still unambiguously restores original v1!
      const v5 = yield* memory.revert({
        projectId,
        relPath: "topics/reborn.md",
        targetRevision: 1,
        expectedRevision: 4,
        actorKind: "user",
      });
      expect(v5.revision).toBe(5);
      expect(v5.content).toBe("# Version 1\n");
      expect(v5.summary).toBe("Pinned summary v1");
      expect(v5.pinned).toBe(true);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("monotonic-revisions"))),
);

it.effect(
  "Finding #1: rejects case-insensitive path collisions and makes multi-file dream reverts atomic against concurrent writes",
  () =>
    Effect.gen(function* () {
      const env = makeTestEnv("case-collision-and-atomic-revert", {
        dreamExecutor: {
          consolidate: () =>
            Effect.succeed({
              summary: "Update MEMORY.md, decisions.md, and create topic",
              updates: [
                {
                  relPath: "MEMORY.md",
                  content: "# Memory Index (Dream)\n",
                  summary: "Dream index",
                  pinned: false,
                },
                {
                  relPath: "decisions.md",
                  content: "# Decisions\n\n- Dream consolidated entry\n",
                },
                {
                  relPath: "topics/atomic-revert.md",
                  content: "# Atomic Revert Topic\n",
                },
              ],
            }),
        },
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        const projectId = ProjectId.make("proj-case-atomic");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const memoryInitial = yield* memory.read(projectId, "MEMORY.md");
        const decisionsInitial = yield* memory.read(projectId, "decisions.md");

        // Case-variant write against MEMORY.md must fail with ProjectHubConflictError even with expectedRevision: 0.
        const lowerCollisionWithRev0 = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "memory.md",
            content: "bypass attempt",
            expectedRevision: 0,
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(lowerCollisionWithRev0)).toBe(true);
        const lowerCollisionUnconditional = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "memory.md",
            content: "bypass attempt 2",
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(lowerCollisionUnconditional)).toBe(true);
        expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryInitial.content);
        expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(memoryInitial.revision);

        // Mixed-case topic collision must also be rejected on write and append.
        yield* memory.write({
          projectId,
          relPath: "topics/Auth.md",
          content: "# Auth\nOriginal\n",
          actorKind: "user",
        });
        const topicCollision = yield* Effect.exit(
          memory.append({
            projectId,
            relPath: "topics/auth.md",
            text: "Should collide",
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(topicCollision)).toBe(true);
        expect((yield* memory.read(projectId, "topics/Auth.md")).content).toBe(
          "# Auth\nOriginal\n",
        );

        // Multi-file dream run followed by a concurrent revert + write race must be strictly atomic.
        const run = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(run.status).toBe("completed");
        expect(run.changedPaths).toEqual(["MEMORY.md", "decisions.md", "topics/atomic-revert.md"]);

        // Hold memory write lock briefly so both revertDreamRun and concurrent memory.write queue up together.
        const lockHeld = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        const holderFiber = yield* Effect.forkChild(
          memory.withWriteLock(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(lockHeld, undefined);
              yield* Deferred.await(releaseLock);
            }),
          ),
        );
        yield* Deferred.await(lockHeld);

        const revertFiber = yield* Effect.forkChild(
          Effect.exit(dreams.revertDreamRun({ projectId, dreamRunId: run.id })),
        );
        const writeFiber = yield* Effect.forkChild(
          memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Decisions\n\n- Concurrent edit during revert\n",
            actorKind: "worker",
          }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseLock, undefined);

        yield* Fiber.join(holderFiber);
        const [revertExit, concurrentWrite] = yield* Effect.all([
          Fiber.join(revertFiber),
          Fiber.join(writeFiber),
        ]);
        expect(concurrentWrite.content).toContain("Concurrent edit during revert");

        const latestRun = (yield* dreams.listRuns(projectId))[0];
        if (Exit.isSuccess(revertExit)) {
          // Revert won atomically before the concurrent write: all files reverted cleanly, then write applied.
          expect(latestRun?.status).toBe("reverted");
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryInitial.content);
          expect(
            Exit.isFailure(yield* Effect.exit(memory.read(projectId, "topics/atomic-revert.md"))),
          ).toBe(true);
          expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
            "Concurrent edit during revert",
          );
        } else {
          // Concurrent write won before revert: revert failed cleanly with ZERO partial mutations!
          expect(latestRun?.status).toBe("completed");
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(
            "# Memory Index (Dream)\n",
          );
          expect((yield* memory.read(projectId, "topics/atomic-revert.md")).content).toBe(
            "# Atomic Revert Topic\n",
          );
          expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
            "Concurrent edit during revert",
          );
        }
        expect(decisionsInitial.revision).toBeGreaterThan(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "Finding #3: staged temp writes never mutate live disk files on DB failure and startup recovery rolls back crashed partial dream writes",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const dreams = yield* ProjectDreamService.ProjectDreamService;

      const projectId = ProjectId.make("proj-staged-crash");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const originalMemory = yield* memory.read(projectId, "MEMORY.md");
      const absMemoryPath = path.join(db.memoryDir(projectId), "MEMORY.md");

      // 1. Force hub_memory_revisions INSERT to fail inside writeTx -> live file on disk must stay untouched & temp file cleaned up.
      yield* db.sql`
        CREATE TRIGGER fail_memory_revision_insert
        BEFORE INSERT ON hub_memory_revisions
        WHEN NEW.rel_path = 'MEMORY.md'
        BEGIN
          SELECT RAISE(ABORT, 'simulated db tx failure');
        END
      `;
      const failedWriteExit = yield* Effect.exit(
        memory.write({
          projectId,
          relPath: "MEMORY.md",
          content: "# Corrupted write that failed DB commit\n",
          expectedRevision: originalMemory.revision,
          actorKind: "dream",
        }),
      );
      expect(Exit.isFailure(failedWriteExit)).toBe(true);
      yield* db.sql`DROP TRIGGER fail_memory_revision_insert`;

      expect(yield* fs.readFileString(absMemoryPath)).toBe(originalMemory.content);
      expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(originalMemory.revision);
      const dirEntries = yield* fs.readDirectory(db.memoryDir(projectId));
      expect(dirEntries.some((name) => name.includes(".tmp-"))).toBe(false);

      // 2. Simulate a hard crash mid-dream after partial revisions were already recorded on a 'running' row.
      const partialMemWrite = yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: "# Partial dream write before crash\n",
        summary: "Partial dream summary",
        pinned: false,
        expectedRevision: originalMemory.revision,
        actorKind: "dream",
      });
      const partialCreatedWrite = yield* memory.write({
        projectId,
        relPath: "topics/crashed-partial.md",
        content: "# Created before crash\n",
        expectedRevision: 0,
        actorKind: "dream",
      });

      const crashedRevisions = [
        {
          relPath: "MEMORY.md",
          revisionId: partialMemWrite.revisionId,
          beforeRevision: originalMemory.revision,
          afterRevision: partialMemWrite.revision,
        },
        {
          relPath: "topics/crashed-partial.md",
          revisionId: partialCreatedWrite.revisionId,
          beforeRevision: null,
          afterRevision: partialCreatedWrite.revision,
        },
      ];
      yield* db.sql`
        INSERT INTO hub_dream_runs (
          id, project_id, trigger, status, model_selection_json,
          summary, changed_paths_json, revisions_json, error_message,
          started_at, completed_at, reverted_at
        ) VALUES (
          'crashed-partial-run', ${projectId}, 'manual', 'running', NULL,
          '', ${JSON.stringify(["MEMORY.md", "topics/crashed-partial.md"])}, ${JSON.stringify(crashedRevisions)}, NULL,
          '2026-01-01T00:00:00.000Z', NULL, NULL
        )
      `;

      const recovered = yield* dreams.recoverStuckRunning();
      expect(recovered).toBe(1);

      // Both partial dream mutations must be rolled back on startup recovery!
      const restoredMem = yield* memory.read(projectId, "MEMORY.md");
      expect(restoredMem.content).toBe(originalMemory.content);
      expect(restoredMem.summary).toBe(originalMemory.summary);
      expect(restoredMem.pinned).toBe(originalMemory.pinned);
      expect(
        Exit.isFailure(yield* Effect.exit(memory.read(projectId, "topics/crashed-partial.md"))),
      ).toBe(true);

      const runs = yield* dreams.listRuns(projectId);
      expect(runs[0]?.id).toBe("crashed-partial-run");
      expect(runs[0]?.status).toBe("failed");
      expect(runs[0]?.changedPaths).toEqual([]);
      expect(runs[0]?.revisions).toEqual([]);
      expect(runs[0]?.errorMessage).toBe("Interrupted by server restart");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("staged-and-crash-recovery"))),
);

it.effect(
  "Finding #5: dream drain never drops a wakeup arriving right as the previous drain exits",
  () =>
    Effect.gen(function* () {
      const call2AboutToExit = yield* Deferred.make<void>();
      const releaseCall2Exit = yield* Deferred.make<void>();
      const dream2Completed = yield* Deferred.make<void>();
      let dreamRunCount = 0;
      let processCalls = 0;

      const env = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-dream-exit-race");

          const dbLayer = ProjectHubDb.layerMemory(rootDir);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const memoryLayer = ProjectMemoryService.layer.pipe(Layer.provideMerge(configLayer));
          const artifactLayer = ProjectArtifactService.layer.pipe(Layer.provideMerge(configLayer));
          const boardLayer = ProjectBoardService.layer.pipe(Layer.provideMerge(configLayer));
          const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
          const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(configLayer));

          const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: (input) =>
              Effect.gen(function* () {
                dreamRunCount += 1;
                if (dreamRunCount === 2) {
                  yield* Deferred.succeed(dream2Completed, undefined);
                }
                return { summary: `Dream #${dreamRunCount} (${input.reason ?? ""})`, updates: [] };
              }),
          });

          const baseCore = Layer.mergeAll(
            dbLayer,
            configLayer,
            memoryLayer,
            artifactLayer,
            boardLayer,
            inboxLayer,
            outboxLayer,
            ProjectTimerService.layer.pipe(Layer.provideMerge(inboxLayer)),
          );
          const realDreamLayer = ProjectDreamService.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(baseCore, execLayer)),
          );

          // Wrap processQueuedDreamsForProject so Call #2 pauses right before returning [] while
          // a second one-shot dream timer fires and emits its wakeup signal.
          const instrumentedDreamLayer = Layer.effect(
            ProjectDreamService.ProjectDreamService,
            Effect.gen(function* () {
              const real = yield* ProjectDreamService.ProjectDreamService;
              return ProjectDreamService.ProjectDreamService.of({
                ...real,
                processQueuedDreamsForProject: (projectId, overrideNowIso) =>
                  Effect.gen(function* () {
                    processCalls += 1;
                    const callNum = processCalls;
                    const result = yield* real.processQueuedDreamsForProject(
                      projectId,
                      overrideNowIso,
                    );
                    if (callNum === 2) {
                      expect(result).toHaveLength(0);
                      yield* Deferred.succeed(call2AboutToExit, undefined);
                      yield* Deferred.await(releaseCall2Exit);
                    }
                    return result;
                  }),
              });
            }),
          ).pipe(Layer.provide(realDreamLayer));

          const stack = Layer.mergeAll(
            baseCore,
            instrumentedDreamLayer,
            ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
          );
          return ProjectHubRuntime.layer.pipe(Layer.provideMerge(stack));
        }),
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const timers = yield* ProjectTimerService.ProjectTimerService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          const projectId = ProjectId.make("proj-exit-race");
          yield* configService.upsert({ projectId, enabled: true, goal: "Exit race test" });

          yield* runtime.start();
          yield* Effect.yieldNow;

          // Queue and fire one-shot Dream #1 -> Drain #1 processes it, then enters Call #2 and pauses before returning [].
          yield* timers.create({
            projectId,
            kind: "dream",
            title: "One-shot dream 1",
            promptHint: "first",
            schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
          });
          yield* timers.fireDueTimers("2020-01-01T00:01:00.000Z");

          yield* Deferred.await(call2AboutToExit);

          // Queue and fire one-shot Dream #2 RIGHT AS Drain #1 is about to break & exit!
          yield* timers.create({
            projectId,
            kind: "dream",
            title: "One-shot dream 2",
            promptHint: "second",
            schedule: { type: "once", runAt: "2020-01-01T00:02:00.000Z" },
          });
          yield* timers.fireDueTimers("2020-01-01T00:03:00.000Z");

          // Let the PubSub consumer deliver the wakeup while Call #2 is still in flight.
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // Release Call #2 to return [] -> Drain #1 MUST notice the pending wakeup and drain Dream #2!
          yield* Deferred.succeed(releaseCall2Exit, undefined);
          yield* Deferred.await(dream2Completed);
          yield* Effect.yieldNow;

          const runs = yield* dreams.listRuns(projectId);
          expect(runs).toHaveLength(2);
          expect(runs.every((r) => r.status === "completed")).toBe(true);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(env));
    }),
);
