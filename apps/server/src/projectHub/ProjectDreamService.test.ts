// @effect-diagnostics-next-line nodeBuiltinImport:off - spies on NodeFSP.open to verify staged FileHandle close ordering.
import type * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ProjectDreamRun,
  ProjectHubSnapshot,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamCodeDrift from "./ProjectDreamCodeDrift.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubConflictError, ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { isoFromEpochMs, makeSha256Hasher, parseIsoEpochMs } from "./projectHubUtils.ts";

const openObserver = vi.hoisted(() => ({
  onOpen: undefined as ((openPath: string, handle: NodeFSP.FileHandle) => void) | undefined,
}));

const rmdirObserver = vi.hoisted(() => ({
  onRmdir: undefined as
    | ((targetPath: string, runActual: () => Promise<void>) => Promise<void>)
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    openObserver.onOpen?.(String(args[0]), handle);
    return handle;
  };
  const rmdir: typeof actual.rmdir = async (...args) => {
    const runActual = () => actual.rmdir(...args);
    if (rmdirObserver.onRmdir !== undefined) {
      return rmdirObserver.onRmdir(String(args[0]), runActual);
    }
    return runActual();
  };
  return { ...actual, open, rmdir };
});

const isProjectHubStorageError = Schema.is(ProjectHubStorageError);
const encodeProjectHubSnapshot = Schema.encodeSync(ProjectHubSnapshot);
const decodeDreamConsolidationReply = Schema.decodeEffect(
  Schema.fromJsonString(ProjectDreamService.DreamConsolidationOutputSchema),
);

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
        [4, "004_OutboxAttentionEngine"],
        [5, "005_CoordinatorRotationConfig"],
        [6, "006_BoardTaskTargetEnvironment"],
        [7, "007_CrossProjectMessaging"],
        [8, "008_BootstrapReceiptOwnership"],
        [9, "009_CircuitBreakerMaxWakesPerHour"],
        [10, "010_ReviewConvergencePolicy"],
        [11, "011_UserVisitTracking"],
        [12, "012_ArtifactCommentAnchors"],
        [13, "013_OutboxQuestionOptions"],
        [14, "014_RelayClaims"],
        [15, "015_HandoffTombstone"],
        [16, "016_BoardTaskReview"],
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
          dreamConfig: { enabled: false },
        });

        // Disabled when the Hub opts out.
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

const OPEN_REQUESTS =
  "## Open User Requests (Pinned Across Rotations)\n- Keep the relay on our own domain.\n";
// About 65 KB, like our own Hub's MEMORY.md when dreams could not read past 2,000 characters.
const HISTORY = Array.from(
  { length: 1_060 },
  (_, i) =>
    `- 2026-11-${String((i % 28) + 1).padStart(2, "0")}: shipped change ${i}; see the Board task for why.`,
).join("\n");
const BIG_MEMORY = `# Project Memory Index\n\n${OPEN_REQUESTS}\n## History\n${HISTORY}\n- LAST LINE SENTINEL\n`;
const LEAN_MEMORY = `# Project Memory Index\n\n- History: topics/history.md\n\n${OPEN_REQUESTS}`;

const runDreamWithMockModel = (input: {
  readonly projectId: ProjectId;
  readonly files: ReadonlyArray<{
    readonly relPath: string;
    readonly content: string;
    readonly pinned?: boolean;
  }>;
  readonly updates: ReadonlyArray<{ readonly relPath: string; readonly content: string }>;
  /** Dream again after the Coordinator handled every inbox event from the first run. */
  readonly runTwice?: boolean;
  readonly check: (result: {
    readonly prompt: string;
    readonly run: ProjectDreamRun;
    readonly inbox: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>;
    readonly read: (relPath: string) => Effect.Effect<string>;
  }) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const prompts: Array<string> = [];
    const mockTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
      runStructured: ((request) =>
        Effect.sync(() => {
          prompts.push(request.prompt);
          return {
            summary: "Split MEMORY.md into topics",
            updates: input.updates,
            proposedTasks: null,
          };
        })) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
    });
    const env = Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-dream-big-memory-" });
        return ProjectHubLayer.layerTest(rootDir).pipe(Layer.provide(mockTextGeneration));
      }),
    ).pipe(Layer.provideMerge(NodeServices.layer));

    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      yield* hub.enable({
        projectId: input.projectId,
        createCoordinatorThread: false,
        coordinatorModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
        dreamConfig: { enabled: false },
      });
      for (const file of input.files) {
        yield* memory.write({
          projectId: input.projectId,
          relPath: file.relPath,
          content: file.content,
          actorKind: "coordinator",
          ...(file.pinned === undefined ? {} : { pinned: file.pinned }),
        });
      }
      let run = yield* hub.triggerDream({ projectId: input.projectId });
      if (input.runTwice === true) {
        const db = yield* ProjectHubDb.ProjectHubDb;
        yield* db.sql`UPDATE hub_inbox_events SET status = 'completed' WHERE project_id = ${input.projectId}`;
        run = yield* hub.triggerDream({ projectId: input.projectId });
      }
      expect(prompts).toHaveLength(input.runTwice === true ? 2 : 1);
      yield* input.check({
        prompt: prompts[0] ?? "",
        run,
        inbox: yield* hub.inbox.listRecent(input.projectId, 20).pipe(Effect.orDie),
        read: (relPath) =>
          memory.read(input.projectId, relPath).pipe(
            Effect.map((file) => file.content),
            Effect.orDie,
          ),
      });
    }).pipe(Effect.provide(env));
  });

const withinPromptBudget = (prompt: string) =>
  expect(ProjectDreamService.estimateDreamTokens(prompt)).toBeLessThanOrEqual(
    ProjectDreamService.DREAM_PROMPT_MAX_TOKENS,
  );

it.effect(
  "a 65 KB MEMORY.md reaches the dream model whole, inside the token budget, and is split",
  () =>
    runDreamWithMockModel({
      projectId: ProjectId.make("proj-big-memory"),
      files: [{ relPath: "MEMORY.md", content: BIG_MEMORY }],
      updates: [
        { relPath: "topics/history.md", content: `# History\n${HISTORY}\n` },
        { relPath: "MEMORY.md", content: LEAN_MEMORY },
      ],
      check: ({ prompt, run, read }) =>
        Effect.gen(function* () {
          expect(BIG_MEMORY.length).toBeGreaterThan(64_000);
          expect(run.status).toBe("completed");
          expect(prompt).toContain(BIG_MEMORY.trimEnd());
          withinPromptBudget(prompt);
          expect(prompt).toContain("Your main job this run is to split it");
          expect(prompt).not.toContain("[truncated for the dream prompt:");

          const after = yield* read("MEMORY.md");
          expect(after.length).toBeLessThan(2_000);
          expect(after).toContain("topics/history.md");
          expect(after).toContain("- Keep the relay on our own domain.");
          expect(yield* read("topics/history.md")).toContain("shipped change 1059");
        }),
    }),
);

const OVER_BUDGET_MEMORY = `# Project Memory Index\n\n${OPEN_REQUESTS}\n## Releases\n${Array.from(
  { length: 4_000 },
  (_, i) => `- v0.${i}.0 shipped ${(i * 7919).toString(16)}`,
).join("\n")}\n`;

it.effect("a MEMORY.md over the dream budget is left out, never written, and reported", () =>
  runDreamWithMockModel({
    projectId: ProjectId.make("proj-memory-over-budget"),
    files: [
      { relPath: "MEMORY.md", content: OVER_BUDGET_MEMORY },
      { relPath: "topics/relay.md", content: "# Relay\n- old host\n" },
    ],
    updates: [
      { relPath: "MEMORY.md", content: "# Project Memory Index\n\n- Everything moved.\n" },
      { relPath: "topics/relay.md", content: "# Relay\n- relay.example.dev\n" },
    ],
    runTwice: true,
    check: ({ prompt, run, read, inbox }) =>
      Effect.gen(function* () {
        expect(Buffer.byteLength(OVER_BUDGET_MEMORY)).toBeGreaterThan(90_000);
        // Two dreams on the same day, the first notice already handled: still one notice.
        expect(
          inbox.filter((event) => JSON.stringify(event.payload).includes('"notice"')),
        ).toHaveLength(1);
        expect(run.status).toBe("completed");
        withinPromptBudget(prompt);
        expect(prompt).toContain("`MEMORY.md` is not shown");
        expect(prompt).not.toContain("- v0.10.0 shipped");
        expect(yield* read("MEMORY.md")).toBe(OVER_BUDGET_MEMORY);
        // Other files the model saw whole are still consolidated.
        expect(yield* read("topics/relay.md")).toContain("relay.example.dev");
        expect(run.summary).toContain(
          "MEMORY.md exceeds the dream budget; needs manual or agentic consolidation.",
        );
        expect(inbox).toContainEqual(
          expect.objectContaining({
            kind: "dream_completed",
            payload: expect.objectContaining({
              notice: "MEMORY.md exceeds the dream budget; needs manual or agentic consolidation.",
            }),
          }),
        );
      }),
  }),
);

it.effect("pinned files past the budget are clipped and never rewritten blind", () => {
  const bigPinned = (tag: string) => `# ${tag}\n${"x".repeat(240_000)}\nEND OF ${tag}\n`;
  return runDreamWithMockModel({
    projectId: ProjectId.make("proj-pinned-overflow"),
    files: [
      { relPath: "MEMORY.md", content: BIG_MEMORY },
      { relPath: "topics/runbook.md", content: bigPinned("RUNBOOK"), pinned: true },
      { relPath: "topics/charter.md", content: bigPinned("CHARTER"), pinned: true },
    ],
    updates: [
      { relPath: "topics/runbook.md", content: "# RUNBOOK\nRewritten from a partial view.\n" },
      { relPath: "MEMORY.md", content: LEAN_MEMORY },
    ],
    check: ({ prompt, run, read }) =>
      Effect.gen(function* () {
        expect(run.status).toBe("completed");
        withinPromptBudget(prompt);
        expect(prompt).toContain(BIG_MEMORY.trimEnd());
        expect(prompt).toContain("[truncated for the dream prompt:");
        expect(yield* read("topics/runbook.md")).toContain("END OF RUNBOOK");
        expect(yield* read("MEMORY.md")).toContain("topics/history.md");
      }),
  });
});

it.effect("a clipped episodic note keeps its Open User Requests", () => {
  const note = `# Session\n${"Long session log line.\n".repeat(800)}\n${OPEN_REQUESTS}- Ship the export fix.\n`;
  const shortNote = `# Ops\n${OPEN_REQUESTS}- Rotate the relay key.\n`;
  return runDreamWithMockModel({
    projectId: ProjectId.make("proj-episodic-guard"),
    files: [
      { relPath: "episodic/2026-11-30.md", content: note, pinned: true },
      { relPath: "topics/ops.md", content: shortNote },
    ],
    updates: [
      { relPath: "episodic/2026-11-30.md", content: "# Session\nSummarized.\n" },
      // Shown whole, but the rewrite drops its Open User Requests: rejected by the invariant.
      { relPath: "topics/ops.md", content: "# Ops\nAll done.\n" },
    ],
    check: ({ prompt, run, read }) =>
      Effect.gen(function* () {
        expect(run.status).toBe("completed");
        expect(prompt).toContain("[truncated for the dream prompt:");
        expect(prompt).not.toContain("- Ship the export fix.");
        expect(yield* read("episodic/2026-11-30.md")).toBe(note);
        expect(yield* read("topics/ops.md")).toBe(shortNote);
      }),
  });
});

it.effect(
  "a rewrite that keeps one Open User Requests section but drops another is rejected",
  () => {
    const twoSections = [
      "# Ops",
      "",
      "## Open User Requests",
      "- Rotate the relay key.",
      "",
      "## Open User Requests (Pinned Across Rotations)",
      "- Never email customers directly.",
      "",
    ].join("\n");
    return runDreamWithMockModel({
      projectId: ProjectId.make("proj-two-request-sections"),
      files: [{ relPath: "topics/ops.md", content: twoSections }],
      updates: [
        {
          relPath: "topics/ops.md",
          content: "# Ops\n\n## Open User Requests\n- Rotate the relay key.\n",
        },
      ],
      check: ({ run, read }) =>
        Effect.gen(function* () {
          expect(run.status).toBe("completed");
          expect(yield* read("topics/ops.md")).toBe(twoSections);
        }),
    });
  },
);

it("the dream token estimate counts one token per UTF-8 byte", () => {
  // Anthropic counted ~1 token per byte on dense input (184,742 tokens for a 191,681-byte prompt).
  expect(ProjectDreamService.estimateDreamTokens("a1b2c3d4")).toBe(8);
  expect(ProjectDreamService.estimateDreamTokens("é")).toBe(2);
  expect(ProjectDreamService.estimateDreamTokens("x".repeat(191_681))).toBeGreaterThan(184_742);
});

it.effect("a rewrite that indents a request into a code block is rejected", () => {
  const twoSections = [
    "# Ops",
    "",
    "## Open User Requests",
    "- Rotate the relay key.",
    "",
    "## Open User Requests (Pinned Across Rotations)",
    "- Never email customers directly.",
    "",
  ].join("\n");
  return runDreamWithMockModel({
    projectId: ProjectId.make("proj-indented-request"),
    files: [{ relPath: "topics/ops.md", content: twoSections }],
    updates: [
      {
        relPath: "topics/ops.md",
        content: twoSections.replace(
          "- Never email customers directly.",
          "    - Never email customers directly.",
        ),
      },
    ],
    check: ({ run, read }) =>
      Effect.gen(function* () {
        expect(run.status).toBe("completed");
        expect(yield* read("topics/ops.md")).toBe(twoSections);
      }),
  });
});

it("every Open User Requests section counts toward what a write must keep", () => {
  const before =
    "## Open User Requests\n- A\n\n## Notes\n- x\n\n## Open User Requests (Pinned Across Rotations)\n- B\n";
  expect(ProjectDreamService.keepsAllOpenUserRequests(before, before)).toBe(true);
  expect(
    ProjectDreamService.keepsAllOpenUserRequests(before, "## Open User Requests\n- A\n- B\n"),
  ).toBe(true);
  expect(ProjectDreamService.keepsAllOpenUserRequests(before, "## Open User Requests\n- A\n")).toBe(
    false,
  );
  expect(ProjectDreamService.keepsAllOpenUserRequests("# No requests\n", "")).toBe(true);
  // Four spaces turn the bullet into an indented code block when rendered.
  expect(
    ProjectDreamService.keepsAllOpenUserRequests(before, before.replace("\n- B\n", "\n    - B\n")),
  ).toBe(false);
});

const memoryFile = (relPath: string, content: string, pinned = false) => ({
  projectId: ProjectId.make("proj-render"),
  relPath,
  revision: 1,
  sha256: "",
  byteSize: content.length,
  summary: "",
  pinned,
  updatedByThreadId: null,
  updatedByActor: "system" as const,
  updatedAt: "2026-11-30T00:00:00.000Z",
  content,
});

it("dream prompt plan puts MEMORY.md first and whole, and tracks what else was shown whole", () => {
  const plan = ProjectDreamService.planDreamPrompt(
    {
      projectId: ProjectId.make("proj-render"),
      dreamRunId: "run-1",
      trigger: "manual",
      goal: "g".repeat(400),
      modelSelection: null,
      lastDreamAt: null,
      memoryIndexBudgetChars: 1_200,
      currentMemoryFiles: [
        memoryFile("topics/a.md", "a".repeat(8_000)),
        memoryFile("INSTRUCTIONS.md", "i".repeat(40), true),
        memoryFile("MEMORY.md", "m".repeat(150), true),
      ],
      episodicMemoryFiles: [],
      completedTasks: [],
      recentArtifacts: [],
    },
    6_000,
  );
  expect(plan.prompt.indexOf("m".repeat(150))).toBeLessThan(plan.prompt.indexOf("Project Goal:"));
  expect(ProjectDreamService.estimateDreamTokens(plan.prompt)).toBeLessThanOrEqual(6_000);
  expect([...plan.fullyShownRelPaths].toSorted()).toEqual(["INSTRUCTIONS.md", "MEMORY.md"]);
  expect(plan.prompt).toContain("### topics/a.md (rev 1)\n");
  expect(plan.prompt).toContain("[truncated for the dream prompt: showing");
});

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
        // Dreaming on, but without the nightly timer, so only this test's timer fires.
        yield* hub.enable({
          projectId,
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* (yield* ProjectHubConfigService.ProjectHubConfigService).updateExisting({
          projectId,
          dreamConfig: { enabled: true },
        });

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
  "Finding #3a & #3b: staged writes, transactional dream progress, rename failure rollback, and real layer-startup recovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r3-startup-",
        });
        const projectId = ProjectId.make("proj-staged-crash");

        let originalMemory!: {
          content: string;
          summary: string;
          pinned: boolean;
          revision: number;
        };

        // Phase A: boot real on-disk DB, verify DB-failure temp cleanup, then seed a crashed
        // 'running' dream row WITH partial revisions and a stray .tmp-* file before shutting down.
        const buildPersistentStack = (
          fsOverride?: Layer.Layer<FileSystem.FileSystem, never, FileSystem.FileSystem>,
          dreamExecutor?: ProjectDreamService.ProjectDreamExecutorPort,
        ) => {
          const baseFs =
            fsOverride === undefined
              ? NodeServices.layer
              : Layer.mergeAll(
                  NodeServices.layer,
                  fsOverride.pipe(Layer.provide(NodeServices.layer)),
                );
          const dbLayer = ProjectHubDb.layerAtDir(rootDir);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
          const core = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectArtifactService.layer,
            ProjectBoardService.layer,
            ProjectTimerService.layer,
            ProjectOutboxService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(inboxLayer));
          const execLayer =
            dreamExecutor === undefined
              ? ProjectDreamService.layerDefaultDreamExecutor
              : Layer.succeed(ProjectDreamService.ProjectDreamExecutor, dreamExecutor);
          const dreamLayer = ProjectDreamService.layer.pipe(
            Layer.provide(execLayer),
            Layer.provideMerge(core),
          );
          const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
            Layer.provideMerge(dreamLayer),
          );
          const hubLayer = ProjectHubService.layer.pipe(Layer.provideMerge(rotationLayer));
          return hubLayer.pipe(Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)));
        };

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const mem = yield* memory.read(projectId, "MEMORY.md");
          originalMemory = {
            content: mem.content,
            summary: mem.summary,
            pinned: mem.pinned,
            revision: mem.revision,
          };
          const absMemoryPath = path.join(db.memoryDir(projectId), "MEMORY.md");

          // 1. Force hub_memory_revisions INSERT to fail inside writeTx -> live file untouched & temp cleaned up.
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
          expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(
            originalMemory.revision,
          );
          const dirEntries = yield* fs.readDirectory(db.memoryDir(projectId));
          expect(dirEntries.some((name) => name.includes(".tmp-"))).toBe(false);

          // 2. Seed partial dream writes + a crashed 'running' row + stray .tmp-* file into SQLite
          // BEFORE booting a fresh ProjectDreamService layer in Phase B (proves zero TDZ ReferenceError!).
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
          yield* fs.writeFileString(
            path.join(db.memoryDir(projectId), ".MEMORY.md.tmp-orphaned-crash"),
            "# stray temp file\n",
          );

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
        }).pipe(Effect.provide(buildPersistentStack()));

        // Phase B: Boot a brand-new ProjectDreamService layer against the seeded SQLite DB.
        // Startup recovery runs inside ProjectDreamService.layer construction and MUST succeed
        // without throwing a TDZ ReferenceError, rolling back both partial writes while leaving
        // unowned stray .tmp-* files untouched (only owned temp handles are unlinked by FD+dev/ino).
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          const restoredMem = yield* memory.read(projectId, "MEMORY.md");
          expect(restoredMem.content).toBe(originalMemory.content);
          expect(restoredMem.summary).toBe(originalMemory.summary);
          expect(restoredMem.pinned).toBe(originalMemory.pinned);
          expect(
            Exit.isFailure(yield* Effect.exit(memory.read(projectId, "topics/crashed-partial.md"))),
          ).toBe(true);

          const unownedStrayTempPath = path.join(
            db.memoryDir(projectId),
            ".MEMORY.md.tmp-orphaned-crash",
          );
          expect(yield* fs.readFileString(unownedStrayTempPath)).toBe("# stray temp file\n");
          yield* fs.remove(unownedStrayTempPath, { force: true });

          const runs = yield* dreams.listRuns(projectId);
          expect(runs[0]?.id).toBe("crashed-partial-run");
          expect(runs[0]?.status).toBe("failed");
          expect(runs[0]?.changedPaths).toEqual([]);
          expect(runs[0]?.revisions).toEqual([]);
          expect(runs[0]?.errorMessage).toBe("Interrupted by server restart");
        }).pipe(Effect.provide(buildPersistentStack()));

        // Phase C (#3b): Inject a fail-once fs.rename failure on the 2nd dream file AFTER SQLite
        // commits both hub_memory_files and hub_dream_runs in the same transaction.
        // Rollback MUST know about the 2nd committed revision and revert BOTH files cleanly!
        let failSecondDreamRename = true;
        const failRenameLayer = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              rename: (oldPath: string, newPath: string) => {
                if (failSecondDreamRename && newPath.endsWith("decisions.md")) {
                  failSecondDreamRename = false;
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: newPath,
                      description: "simulated post-commit rename failure",
                    }),
                  );
                }
                return realFs.rename(oldPath, newPath);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          const memBefore = yield* memory.read(projectId, "MEMORY.md");
          const decBefore = yield* memory.read(projectId, "decisions.md");

          const failedDream = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(failedDream.status).toBe("failed");
          expect(failedDream.errorMessage).toContain("memory.commitFile");
          expect(failedDream.revisions).toEqual([]);
          expect(failedDream.changedPaths).toEqual([]);

          // Both MEMORY.md (file 1) AND decisions.md (file 2 whose SQL tx committed right before rename failed)
          // must be rolled back to their pre-dream content on disk and in SQLite!
          const memAfter = yield* memory.read(projectId, "MEMORY.md");
          const decAfter = yield* memory.read(projectId, "decisions.md");
          expect(memAfter.content).toBe(memBefore.content);
          expect(decAfter.content).toBe(decBefore.content);
          expect(yield* fs.readFileString(path.join(db.memoryDir(projectId), "MEMORY.md"))).toBe(
            memBefore.content,
          );
          expect(yield* fs.readFileString(path.join(db.memoryDir(projectId), "decisions.md"))).toBe(
            decBefore.content,
          );

          const dirEntries = yield* fs.readDirectory(db.memoryDir(projectId));
          expect(dirEntries.some((name) => name.includes(".tmp-"))).toBe(false);

          // Also prove that if hub_dream_runs progress update fails inside onInTransaction,
          // the memory write SQLite transaction itself rolls back atomically (zero revision bump!).
          yield* db.sql`
            CREATE TRIGGER fail_dream_progress_update
            BEFORE UPDATE ON hub_dream_runs
            WHEN NEW.status = 'running'
            BEGIN
              SELECT RAISE(ABORT, 'simulated dream progress update failure');
            END
          `;
          const memRevBeforeTxFail = memAfter.revision;
          const txFailDream = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          yield* db.sql`DROP TRIGGER fail_dream_progress_update`;

          expect(txFailDream.status).toBe("failed");
          expect(txFailDream.errorMessage).toContain("dream.recordPartialRevision");
          expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(memRevBeforeTxFail);
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memBefore.content);
        }).pipe(
          Effect.provide(
            buildPersistentStack(failRenameLayer, {
              consolidate: () =>
                Effect.succeed({
                  summary: "Write MEMORY.md then decisions.md",
                  updates: [
                    { relPath: "MEMORY.md", content: "# Dream Memory Update\n" },
                    { relPath: "decisions.md", content: "# Dream Decisions Update\n" },
                  ],
                }),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #1a: SQLite commits first in revertDreamRun (zero live disk swaps on SQL failure) and startup reconciliation heals post-commit disk failures",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r4-revert-",
        });
        const externalDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r4-external-",
        });

        const liveRenameCalls: string[] = [];
        const liveRemoveCalls: string[] = [];
        let failRenameSuffix: string | null = null;
        let failRemoveSuffix: string | null = null;

        const isTempFileName = (targetPath: string): boolean => {
          const base = path.basename(targetPath);
          return base.startsWith(".") && (base.includes(".tmp-") || base.includes(".restore-"));
        };

        const buildStack = (withFaultFs: boolean) => {
          const faultInjectingFs = Layer.effect(
            FileSystem.FileSystem,
            Effect.gen(function* () {
              const realFs = yield* FileSystem.FileSystem;
              return {
                ...realFs,
                rename: (oldPath: string, newPath: string) => {
                  if (!isTempFileName(newPath)) {
                    liveRenameCalls.push(newPath);
                  }
                  if (failRenameSuffix !== null && newPath.endsWith(failRenameSuffix)) {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "rename",
                        pathOrDescriptor: newPath,
                        description: "simulated post-commit rename error",
                      }),
                    );
                  }
                  return realFs.rename(oldPath, newPath);
                },
                remove: (targetPath, options) => {
                  if (!isTempFileName(targetPath)) {
                    liveRemoveCalls.push(targetPath);
                  }
                  if (failRemoveSuffix !== null && targetPath.endsWith(failRemoveSuffix)) {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "remove",
                        pathOrDescriptor: targetPath,
                        description: "simulated post-commit remove error",
                      }),
                    );
                  }
                  return realFs.remove(targetPath, options);
                },
              } satisfies FileSystem.FileSystem;
            }),
          );

          const baseFs = withFaultFs
            ? Layer.mergeAll(
                NodeServices.layer,
                faultInjectingFs.pipe(Layer.provide(NodeServices.layer)),
              )
            : NodeServices.layer;
          const dbLayer = ProjectHubDb.layerAtDir(rootDir);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
          const core = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectArtifactService.layer,
            ProjectBoardService.layer,
            ProjectTimerService.layer,
            ProjectOutboxService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(inboxLayer));
          const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Dream updates MEMORY.md, decisions.md, and creates topic",
                updates: [
                  {
                    relPath: "MEMORY.md",
                    content: "# Dream Memory Content\n",
                    summary: "Dream index",
                    pinned: false,
                  },
                  {
                    relPath: "decisions.md",
                    content: "# Dream Decisions Content\n",
                    summary: "Dream decisions",
                    pinned: true,
                  },
                  {
                    relPath: "topics/created-retry.md",
                    content: "# Dream Created Topic\n",
                  },
                ],
              }),
          });
          const dreamLayer = ProjectDreamService.layer.pipe(
            Layer.provide(execLayer),
            Layer.provideMerge(core),
          );
          const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
            Layer.provideMerge(dreamLayer),
          );
          return ProjectHubService.layer.pipe(
            Layer.provideMerge(rotationLayer),
            Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
          );
        };

        const projectSqlFail = ProjectId.make("proj-revert-sql-first");
        const projectPostCommit = ProjectId.make("proj-revert-post-commit");
        let instructionsBeforePost!: string;
        let memBeforePost!: string;
        let decBeforePost!: string;
        const externalTargetPath = path.join(externalDir, "outside-secret.md");
        yield* nodeFs.writeFileString(externalTargetPath, "# Outside secret\n");

        // Phase A: Verify (1) SQL status-update failure performs ZERO live disk swaps/unlinks and
        // retries cleanly, and (2) post-commit disk rename/unlink failures propagate cleanly while
        // SQLite already has the authoritative reverted state.
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          // Case 1: SQL status-update failure inside applyRevertBatch -> ZERO live disk mutations!
          yield* hub.enable({ projectId: projectSqlFail, createCoordinatorThread: false });
          const memBeforeSql = yield* memory.read(projectSqlFail, "MEMORY.md");
          const decBeforeSql = yield* memory.read(projectSqlFail, "decisions.md");

          const runSql = yield* dreams.triggerDream({
            projectId: projectSqlFail,
            trigger: "manual",
          });
          expect(runSql.status).toBe("completed");
          const memDreamSql = yield* memory.read(projectSqlFail, "MEMORY.md");
          const decDreamSql = yield* memory.read(projectSqlFail, "decisions.md");
          const topicDreamSql = yield* memory.read(projectSqlFail, "topics/created-retry.md");
          const memHistoryCountBefore = (yield* memory.history(projectSqlFail, "MEMORY.md")).length;

          yield* db.sql`
            CREATE TRIGGER fail_dream_revert_status_update
            BEFORE UPDATE ON hub_dream_runs
            WHEN NEW.status = 'reverted'
            BEGIN
              SELECT RAISE(ABORT, 'simulated dream revert status failure');
            END
          `;
          liveRenameCalls.length = 0;
          liveRemoveCalls.length = 0;
          const failedSqlRevert = yield* Effect.exit(
            dreams.revertDreamRun({ projectId: projectSqlFail, dreamRunId: runSql.id }),
          );
          yield* db.sql`DROP TRIGGER fail_dream_revert_status_update`;
          expect(Exit.isFailure(failedSqlRevert)).toBe(true);

          // ZERO live disk renames or unlinks occurred before SQLite committed!
          expect(liveRenameCalls).toEqual([]);
          expect(liveRemoveCalls).toEqual([]);

          // Both SQLite and disk files remain completely untouched and stray .tmp-* files are gone.
          expect((yield* memory.read(projectSqlFail, "MEMORY.md")).revision).toBe(
            memDreamSql.revision,
          );
          expect((yield* memory.history(projectSqlFail, "MEMORY.md")).length).toBe(
            memHistoryCountBefore,
          );
          expect((yield* memory.read(projectSqlFail, "decisions.md")).revision).toBe(
            decDreamSql.revision,
          );
          expect((yield* memory.read(projectSqlFail, "topics/created-retry.md")).revision).toBe(
            topicDreamSql.revision,
          );
          expect(
            yield* fs.readFileString(path.join(db.memoryDir(projectSqlFail), "MEMORY.md")),
          ).toBe(memDreamSql.content);
          expect(
            yield* fs.readFileString(path.join(db.memoryDir(projectSqlFail), "decisions.md")),
          ).toBe(decDreamSql.content);
          expect(
            yield* fs.readFileString(
              path.join(db.memoryDir(projectSqlFail), "topics/created-retry.md"),
            ),
          ).toBe(topicDreamSql.content);
          expect(
            (yield* fs.readDirectory(db.memoryDir(projectSqlFail))).some((name) =>
              name.includes(".tmp-"),
            ),
          ).toBe(false);
          expect((yield* dreams.listRuns(projectSqlFail))[0]?.status).toBe("completed");

          // Clean retry after clearing the DB failure succeeds 100%!
          const retriedSql = yield* dreams.revertDreamRun({
            projectId: projectSqlFail,
            dreamRunId: runSql.id,
          });
          expect(retriedSql.status).toBe("reverted");
          expect(retriedSql.revertedAt).not.toBeNull();
          expect((yield* memory.read(projectSqlFail, "MEMORY.md")).content).toBe(
            memBeforeSql.content,
          );
          expect((yield* memory.read(projectSqlFail, "MEMORY.md")).pinned).toBe(
            memBeforeSql.pinned,
          );
          expect((yield* memory.read(projectSqlFail, "decisions.md")).content).toBe(
            decBeforeSql.content,
          );
          expect(
            Exit.isFailure(
              yield* Effect.exit(memory.read(projectSqlFail, "topics/created-retry.md")),
            ),
          ).toBe(true);
          expect(
            yield* fs.exists(path.join(db.memoryDir(projectSqlFail), "topics/created-retry.md")),
          ).toBe(false);

          // Case 2: Post-commit disk rename & unlink failures during revertDreamRun!
          yield* hub.enable({ projectId: projectPostCommit, createCoordinatorThread: false });
          instructionsBeforePost = (yield* memory.read(projectPostCommit, "INSTRUCTIONS.md"))
            .content;
          memBeforePost = (yield* memory.read(projectPostCommit, "MEMORY.md")).content;
          decBeforePost = (yield* memory.read(projectPostCommit, "decisions.md")).content;

          const runPost = yield* dreams.triggerDream({
            projectId: projectPostCommit,
            trigger: "manual",
          });
          expect(runPost.status).toBe("completed");

          // Fail BOTH post-commit rename (decisions.md) AND post-commit remove (created-retry.md).
          failRenameSuffix = "decisions.md";
          failRemoveSuffix = "created-retry.md";
          const failedDiskRevert = yield* Effect.exit(
            dreams.revertDreamRun({ projectId: projectPostCommit, dreamRunId: runPost.id }),
          );
          failRenameSuffix = null;
          failRemoveSuffix = null;

          // Disk error MUST propagate cleanly (never silently swallowed).
          expect(Exit.isFailure(failedDiskRevert)).toBe(true);

          // SQLite ALREADY committed atomically: run is 'reverted', decisions reverted, topic deleted.
          const postRuns = yield* dreams.listRuns(projectPostCommit);
          expect(postRuns[0]?.status).toBe("reverted");
          expect(postRuns[0]?.revertedAt).not.toBeNull();
          expect(
            Exit.isFailure(
              yield* Effect.exit(memory.read(projectPostCommit, "topics/created-retry.md")),
            ),
          ).toBe(true);

          // Disk is still out-of-sync right now: decisions.md stale + topics/created-retry.md orphan!
          expect(
            yield* fs.readFileString(path.join(db.memoryDir(projectPostCommit), "decisions.md")),
          ).toBe("# Dream Decisions Content\n");
          expect(
            yield* fs.exists(path.join(db.memoryDir(projectPostCommit), "topics/created-retry.md")),
          ).toBe(true);

          // Also simulate a missing live file, a stray .tmp-* file, and a symlink escape in memory/.
          yield* fs.remove(path.join(db.memoryDir(projectPostCommit), "INSTRUCTIONS.md"), {
            force: true,
          });
          yield* fs.writeFileString(
            path.join(db.memoryDir(projectPostCommit), ".MEMORY.md.tmp-post-commit-crash"),
            "stray temp",
          );
          yield* fs.symlink(
            externalTargetPath,
            path.join(db.memoryDir(projectPostCommit), "escape-link.md"),
          );
        }).pipe(Effect.provide(buildStack(true)));

        // Phase B: Boot a brand-new ProjectDreamService layer (ZERO 'running' dream rows!).
        // Startup reconcileAllProjectsDisk() MUST heal stale/missing/orphan/temp files across ALL
        // projects while safely skipping symlinks!
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          expect((yield* memory.read(projectPostCommit, "MEMORY.md")).content).toBe(memBeforePost);
          expect((yield* memory.read(projectPostCommit, "decisions.md")).content).toBe(
            decBeforePost,
          );
          expect((yield* memory.read(projectPostCommit, "INSTRUCTIONS.md")).content).toBe(
            instructionsBeforePost,
          );
          expect(
            yield* fs.readFileString(path.join(db.memoryDir(projectPostCommit), "decisions.md")),
          ).toBe(decBeforePost);
          expect(
            yield* fs.readFileString(path.join(db.memoryDir(projectPostCommit), "INSTRUCTIONS.md")),
          ).toBe(instructionsBeforePost);

          // Orphan Dream-created file and its empty topics/ subdirectory MUST be deleted!
          expect(
            yield* fs.exists(path.join(db.memoryDir(projectPostCommit), "topics/created-retry.md")),
          ).toBe(false);
          expect(yield* fs.exists(path.join(db.memoryDir(projectPostCommit), "topics"))).toBe(
            false,
          );

          // Unowned stray temp file MUST NOT be unlinked by name during orphan sweep!
          expect(
            yield* fs.readFileString(
              path.join(db.memoryDir(projectPostCommit), ".MEMORY.md.tmp-post-commit-crash"),
            ),
          ).toBe("stray temp");

          // Symlink target outside memoryDir MUST remain completely untouched!
          expect(yield* fs.readFileString(externalTargetPath)).toBe("# Outside secret\n");
        }).pipe(Effect.provide(buildStack(false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #3b: failed fs.remove during Dream rollback strands an orphan file whose SQLite row was deleted and reconcileProjectDisk / startup recovery deletes it cleanly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r4-orphan-",
        });
        const projectId = ProjectId.make("proj-orphan-rollback");

        let failDecisionsRename = false;
        let blockOrphanRemove = true;

        const buildStack = (withFaultFs: boolean) => {
          const faultFs = Layer.effect(
            FileSystem.FileSystem,
            Effect.gen(function* () {
              const realFs = yield* FileSystem.FileSystem;
              return {
                ...realFs,
                rename: (oldPath: string, newPath: string) => {
                  if (failDecisionsRename && newPath.endsWith("decisions.md")) {
                    failDecisionsRename = false;
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "rename",
                        pathOrDescriptor: newPath,
                        description: "simulated dream rename failure",
                      }),
                    );
                  }
                  return realFs.rename(oldPath, newPath);
                },
                remove: (targetPath, options) => {
                  if (blockOrphanRemove && targetPath.endsWith("orphan-rollback.md")) {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "remove",
                        pathOrDescriptor: targetPath,
                        description: "simulated rollback remove failure",
                      }),
                    );
                  }
                  return realFs.remove(targetPath, options);
                },
              } satisfies FileSystem.FileSystem;
            }),
          );

          const baseFs = withFaultFs
            ? Layer.mergeAll(NodeServices.layer, faultFs.pipe(Layer.provide(NodeServices.layer)))
            : NodeServices.layer;
          const dbLayer = ProjectHubDb.layerAtDir(rootDir);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
          const core = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectArtifactService.layer,
            ProjectBoardService.layer,
            ProjectTimerService.layer,
            ProjectOutboxService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(inboxLayer));
          const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Create orphan topic then update decisions",
                updates: [
                  {
                    relPath: "topics/orphan-rollback.md",
                    content: "# Created before rollback failure\n",
                  },
                  {
                    relPath: "decisions.md",
                    content: "# Failing second dream write\n",
                  },
                ],
              }),
          });
          const dreamLayer = ProjectDreamService.layer.pipe(
            Layer.provide(execLayer),
            Layer.provideMerge(core),
          );
          const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
            Layer.provideMerge(dreamLayer),
          );
          return ProjectHubService.layer.pipe(
            Layer.provideMerge(rotationLayer),
            Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
          );
        };

        let decisionsBefore!: string;

        // Phase A: Dream creates topics/orphan-rollback.md, fails on decisions.md rename, then
        // rollback deletes topics/orphan-rollback.md from SQLite while fs.remove fails, stranding
        // the orphan file on disk.
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          decisionsBefore = (yield* memory.read(projectId, "decisions.md")).content;

          failDecisionsRename = true;
          const failedRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(failedRun.status).toBe("failed");

          // SQLite row for topics/orphan-rollback.md was deleted, yet the orphan file is stranded on disk!
          expect(
            Exit.isFailure(yield* Effect.exit(memory.read(projectId, "topics/orphan-rollback.md"))),
          ).toBe(true);
          expect(
            yield* fs.exists(path.join(db.memoryDir(projectId), "topics/orphan-rollback.md")),
          ).toBe(true);
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decisionsBefore);
        }).pipe(Effect.provide(buildStack(true)));

        // Phase B: Boot a fresh ProjectDreamService layer -> startup reconcileAllProjectsDisk()
        // deletes the stranded orphan file AND removes the empty topics/ subdirectory!
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          expect(
            yield* fs.exists(path.join(db.memoryDir(projectId), "topics/orphan-rollback.md")),
          ).toBe(false);
          expect(yield* fs.exists(path.join(db.memoryDir(projectId), "topics"))).toBe(false);
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decisionsBefore);

          // Direct reconcileProjectDisk deletes nested orphan files + empty dirs while leaving
          // unowned .restore-* / .tmp-* temp files untouched.
          const nestedDir = path.join(db.memoryDir(projectId), "topics", "nested", "deep");
          yield* fs.makeDirectory(nestedDir, { recursive: true });
          yield* fs.writeFileString(path.join(nestedDir, "stray-orphan.md"), "# orphan\n");
          yield* fs.writeFileString(
            path.join(db.memoryDir(projectId), ".decisions.md.restore-999"),
            "# stray restore\n",
          );

          yield* memory.reconcileProjectDisk(projectId);

          expect(yield* fs.exists(path.join(nestedDir, "stray-orphan.md"))).toBe(false);
          expect(yield* fs.exists(path.join(db.memoryDir(projectId), "topics"))).toBe(false);
          expect(
            yield* fs.readFileString(
              path.join(db.memoryDir(projectId), ".decisions.md.restore-999"),
            ),
          ).toBe("# stray restore\n");
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decisionsBefore);
        }).pipe(Effect.provide(buildStack(false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #1b: rejects Unicode case and NFC/NFD normalization path collisions and preserves monotonic revisions across aliases",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;

      const projectId = ProjectId.make("proj-unicode-collision");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const nfcUpper = "topics/\u00c9.md"; // topics/É.md (NFC)
      const nfcLower = "topics/\u00e9.md"; // topics/é.md (NFC)
      const nfdLower = "topics/e\u0301.md"; // topics/é.md (NFD)
      const nfdUpper = "topics/E\u0301.md"; // topics/É.md (NFD)

      const v1 = yield* memory.write({
        projectId,
        relPath: nfcUpper,
        content: "# Unicode Original v1\n",
        actorKind: "user",
      });
      expect(v1.revision).toBe(1);

      const v2 = yield* memory.write({
        projectId,
        relPath: nfcUpper,
        content: "# Unicode Original v2\n",
        expectedRevision: 1,
        actorKind: "user",
      });
      expect(v2.revision).toBe(2);

      // Unicode case alias (É.md vs é.md) and normalization aliases (NFC vs NFD) MUST be rejected!
      for (const alias of [nfcLower, nfdLower, nfdUpper]) {
        const writeRev0Exit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: alias,
            content: "# Alias bypass attempt\n",
            expectedRevision: 0,
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(writeRev0Exit)).toBe(true);

        const writeUnconditionalExit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: alias,
            content: "# Alias bypass attempt 2\n",
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(writeUnconditionalExit)).toBe(true);

        const appendExit = yield* Effect.exit(
          memory.append({
            projectId,
            relPath: alias,
            text: "Should collide",
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(appendExit)).toBe(true);
      }

      // Original file remains untouched.
      const intact = yield* memory.read(projectId, nfcUpper);
      expect(intact.revision).toBe(2);
      expect(intact.content).toBe("# Unicode Original v2\n");

      // After deleting É.md (rev 2), recreating under alias é.md (NFD) continues monotonically at rev 3!
      yield* memory.remove({ projectId, relPath: nfcUpper, expectedRevision: 2 });
      const recreatedAlias = yield* memory.write({
        projectId,
        relPath: nfdLower,
        content: "# Recreated under NFD alias\n",
        expectedRevision: 0,
        actorKind: "user",
      });
      expect(recreatedAlias.revision).toBe(3);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("unicode-collision"))),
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
          const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(inboxLayer));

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
            ProjectHubEventFeeders.layer.pipe(Layer.provideMerge(inboxLayer)),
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

          const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
            Layer.provideMerge(baseCore),
          );
          const stack = Layer.mergeAll(
            rotationLayer,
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
          yield* configService.upsert({
            projectId,
            enabled: true,
            goal: "Exit race test",
            dreamConfig: { enabled: true },
          });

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

it.effect(
  "Round-5 Finding #1: startup repair refuses to write outside memory/ when a tracked file's parent dir or leaf is replaced with an external symlink",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r5-symlink-",
        });
        const externalDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r5-external-",
        });
        const projectId = ProjectId.make("proj-tracked-symlink-escape");

        const externalTrackedFile = path.join(externalDir, "tracked-escape.md");
        const externalLeafFile = path.join(externalDir, "outside-leaf.md");
        yield* nodeFs.writeFileString(externalTrackedFile, "# Outside tracked sentinel\n");
        yield* nodeFs.writeFileString(externalLeafFile, "# Outside leaf sentinel\n");

        const buildStack = () => {
          const dbLayer = ProjectHubDb.layerAtDir(rootDir);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
          const core = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectArtifactService.layer,
            ProjectBoardService.layer,
            ProjectTimerService.layer,
            ProjectOutboxService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(inboxLayer));
          const dreamLayer = ProjectDreamService.layer.pipe(
            Layer.provide(ProjectDreamService.layerDefaultDreamExecutor),
            Layer.provideMerge(core),
          );
          const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
            Layer.provideMerge(dreamLayer),
          );
          return ProjectHubService.layer.pipe(
            Layer.provideMerge(rotationLayer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );
        };

        let decisionsCommitted!: string;

        // Phase A: Track topics/tracked-escape.md in SQLite, then replace topics/ with a symlink
        // pointing to externalDir and replace INSTRUCTIONS.md with a symlink to externalLeafFile.
        // Also corrupt decisions.md on disk to verify healthy tracked files still get repaired.
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "topics/tracked-escape.md",
            content: "# Tracked memory content that must NEVER be written outside memory/\n",
            actorKind: "user",
          });
          decisionsCommitted = (yield* memory.read(projectId, "decisions.md")).content;

          const memoryDir = db.memoryDir(projectId);
          yield* fs.remove(path.join(memoryDir, "topics"), { recursive: true, force: true });
          yield* fs.symlink(externalDir, path.join(memoryDir, "topics"));

          yield* fs.remove(path.join(memoryDir, "INSTRUCTIONS.md"), { force: true });
          yield* fs.symlink(externalLeafFile, path.join(memoryDir, "INSTRUCTIONS.md"));

          yield* fs.writeFileString(
            path.join(memoryDir, "decisions.md"),
            "# Stale corrupted decisions on disk\n",
          );
        }).pipe(Effect.provide(buildStack()));

        // Phase B: Boot a fresh ProjectDreamService layer so startup reconcileAllProjectsDisk() runs.
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          // External target directory & files MUST remain completely untouched (zero writes, zero temps).
          expect(yield* fs.readFileString(externalTrackedFile)).toBe(
            "# Outside tracked sentinel\n",
          );
          expect(yield* fs.readFileString(externalLeafFile)).toBe("# Outside leaf sentinel\n");
          expect((yield* fs.readDirectory(externalDir)).toSorted()).toEqual([
            "outside-leaf.md",
            "tracked-escape.md",
          ]);

          // Healthy tracked file decisions.md MUST still be repaired cleanly on disk.
          expect(yield* fs.readFileString(path.join(db.memoryDir(projectId), "decisions.md"))).toBe(
            decisionsCommitted,
          );

          // Direct reconcileProjectDisk and write MUST also refuse to traverse the symlink.
          const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
          expect(Exit.isFailure(reconcileExit)).toBe(true);

          const writeExit = yield* Effect.exit(
            memory.write({
              projectId,
              relPath: "topics/tracked-escape.md",
              content: "# Should never reach externalDir\n",
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(writeExit)).toBe(true);

          expect(yield* fs.readFileString(externalTrackedFile)).toBe(
            "# Outside tracked sentinel\n",
          );
          expect(yield* fs.readFileString(externalLeafFile)).toBe("# Outside leaf sentinel\n");
          expect((yield* fs.readDirectory(externalDir)).toSorted()).toEqual([
            "outside-leaf.md",
            "tracked-escape.md",
          ]);
        }).pipe(Effect.provide(buildStack()));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-5 Finding #2: read and append immediately after a post-commit revert rename failure use committed SQLite content and never resurrect reverted Dream bytes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r5-append-",
        });
        const projectId = ProjectId.make("proj-post-commit-read-append");

        let failRenameSuffix: string | null = null;

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              rename: (oldPath: string, newPath: string) => {
                if (failRenameSuffix !== null && newPath.endsWith(failRenameSuffix)) {
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: newPath,
                      description: `simulated post-commit rename failure for ${failRenameSuffix}`,
                    }),
                  );
                }
                return realFs.rename(oldPath, newPath);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Update decisions during dream",
              updates: [
                {
                  relPath: "decisions.md",
                  content: "# Dream Decisions Content (MUST NOT RESURRECT)\n",
                  summary: "Dream decisions summary",
                  pinned: true,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const before = yield* memory.read(projectId, "decisions.md");

          const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun.status).toBe("completed");
          const afterDream = yield* memory.read(projectId, "decisions.md");
          expect(afterDream.content).toBe("# Dream Decisions Content (MUST NOT RESURRECT)\n");

          // Inject a post-commit rename failure on decisions.md during revertDreamRun.
          failRenameSuffix = "decisions.md";
          const revertExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
          );
          failRenameSuffix = null;

          // Disk error propagates, SQLite committed the revert, and raw disk still has stale Dream bytes!
          expect(Exit.isFailure(revertExit)).toBe(true);
          const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
          expect(yield* fs.readFileString(decisionsPath)).toBe(
            "# Dream Decisions Content (MUST NOT RESURRECT)\n",
          );

          // BEFORE any restart/recovery: memory.read MUST return the committed reverted content!
          const readAfterRevert = yield* memory.read(projectId, "decisions.md");
          expect(readAfterRevert.content).toBe(before.content);
          expect(readAfterRevert.summary).toBe(before.summary);
          expect(readAfterRevert.pinned).toBe(before.pinned);
          expect(readAfterRevert.revision).toBe(afterDream.revision + 1);

          // BEFORE any restart/recovery: memory.append MUST build on the committed reverted content
          // and update disk cleanly once the transient rename error has cleared!
          const appended = yield* memory.append({
            projectId,
            relPath: "decisions.md",
            text: "Post-revert follow-up note.",
            reason: "Append after transient disk error",
            actorKind: "user",
          });
          const expectedAppended = `${before.content}\nPost-revert follow-up note.`;
          expect(appended.revision).toBe(readAfterRevert.revision + 1);
          expect(appended.content).toBe(expectedAppended);
          expect(appended.content).not.toContain("MUST NOT RESURRECT");

          // Both memory.read and raw disk now match the appended post-revert content!
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(expectedAppended);
          expect(yield* fs.readFileString(decisionsPath)).toBe(expectedAppended);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-6 Finding #1: swapping a parent directory to an external symlink between staging a temp file and pre-rename validation blocks BOTH rename and temp-file cleanup outside memory/",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r6-toctou-",
        });
        const externalDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r6-external-",
        });
        const projectId = ProjectId.make("proj-r6-toctou-cleanup");

        const externalTargetFile = path.join(externalDir, "toctou-swap.md");
        yield* nodeFs.writeFileString(externalTargetFile, "# External target sentinel\n");

        let armSwapForFile: string | null = null;
        let swapCount = 0;
        const externalVictimFiles: Array<string> = [];
        const attemptedExternalRemoves: Array<string> = [];
        const topicsSuffix = `${path.sep}topics`;

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              lstat: (targetPath: string) => {
                if (armSwapForFile !== null && targetPath.endsWith(topicsSuffix)) {
                  const prefix = `.${armSwapForFile}.tmp-`;
                  return Effect.gen(function* () {
                    const currentInfo = yield* realFs.lstat(targetPath);
                    if (currentInfo.type === "Directory") {
                      const entries = yield* realFs.readDirectory(targetPath);
                      const stagedTempName = entries.find((entry) => entry.startsWith(prefix));
                      if (stagedTempName !== undefined) {
                        armSwapForFile = null;
                        const victimPath = path.join(externalDir, stagedTempName);
                        yield* realFs.remove(targetPath, { recursive: true, force: true });
                        yield* realFs.symlink(externalDir, targetPath);
                        yield* realFs.writeFileString(
                          victimPath,
                          "# External temp-named victim sentinel (MUST NOT BE DELETED)\n",
                        );
                        externalVictimFiles.push(victimPath);
                        swapCount += 1;
                        return yield* realFs.lstat(targetPath);
                      }
                    }
                    return currentInfo;
                  });
                }
                return realFs.lstat(targetPath);
              },
              remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
                const [targetPath] = args;
                if (
                  targetPath.startsWith(externalDir) ||
                  path.basename(targetPath).startsWith(".toctou-swap.md.tmp-")
                ) {
                  attemptedExternalRemoves.push(targetPath);
                }
                return realFs.remove(...args);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Update topics/toctou-swap.md during dream",
              updates: [
                {
                  relPath: "topics/toctou-swap.md",
                  content: "# Dream updated toctou-swap content\n",
                  summary: "Dream toctou summary",
                  pinned: false,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "topics/toctou-swap.md",
            content: "# Initial tracked content\n",
            actorKind: "user",
          });

          const topicsDir = path.join(db.memoryDir(projectId), "topics");
          const trackedFile = path.join(topicsDir, "toctou-swap.md");

          // 1. reconcileProjectDiskUnlocked: corrupt disk, arm TOCTOU swap after temp staging.
          yield* nodeFs.writeFileString(trackedFile, "# Corrupted on disk\n");
          armSwapForFile = "toctou-swap.md";
          const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
          armSwapForFile = null;
          expect(Exit.isFailure(reconcileExit)).toBe(true);
          expect(swapCount).toBe(1);

          // 2. writeUnlocked: restore real topics/ dir, arm TOCTOU swap after temp staging.
          yield* nodeFs.remove(topicsDir, { force: true });
          yield* nodeFs.makeDirectory(topicsDir, { recursive: true });
          yield* nodeFs.writeFileString(trackedFile, "# Initial tracked content\n");
          armSwapForFile = "toctou-swap.md";
          const writeExit = yield* Effect.exit(
            memory.write({
              projectId,
              relPath: "topics/toctou-swap.md",
              content: "# Write attempt that must not reach externalDir\n",
              actorKind: "user",
            }),
          );
          armSwapForFile = null;
          expect(Exit.isFailure(writeExit)).toBe(true);
          expect(swapCount).toBe(2);

          // 3. applyRevertBatchUnlocked (revertDreamRun): restore real topics/ dir, run Dream, then
          //    arm TOCTOU swap after staging during revertDreamRun.
          yield* nodeFs.remove(topicsDir, { force: true });
          yield* nodeFs.makeDirectory(topicsDir, { recursive: true });
          yield* memory.reconcileProjectDisk(projectId);
          const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun.status).toBe("completed");

          armSwapForFile = "toctou-swap.md";
          const revertExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
          );
          armSwapForFile = null;
          expect(Exit.isFailure(revertExit)).toBe(true);
          expect(swapCount).toBe(3);

          // External target file AND ALL 3 temp-named victim files inside externalDir MUST survive
          // untouched — neither rename nor error cleanup traversed the swapped symlink!
          expect(attemptedExternalRemoves).toEqual([]);
          expect(yield* nodeFs.readFileString(externalTargetFile)).toBe(
            "# External target sentinel\n",
          );
          expect(externalVictimFiles).toHaveLength(3);
          for (const victimPath of externalVictimFiles) {
            expect(yield* nodeFs.readFileString(victimPath)).toBe(
              "# External temp-named victim sentinel (MUST NOT BE DELETED)\n",
            );
          }
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-6 Finding #2: duplicate (project_id, rel_path, revision) rows with identical created_at select the exact committed bytes matching hub_memory_files.sha256",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r6-dup-rev-",
        });
        const projectId = ProjectId.make("proj-r6-dup-revisions");

        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(ProjectDreamService.layerDefaultDreamExecutor),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const sha256Hex = yield* makeSha256Hasher;

          yield* hub.enable({ projectId, createCoordinatorThread: false });

          const committedContent = "# Committed Revision 9 Decisions\nExact committed bytes.\n";
          const wrongDuplicateContent =
            "# Wrong Duplicate Revision 9 Content (MUST NEVER BE SELECTED)\n";
          const committedHash = yield* sha256Hex(committedContent);
          const tiedTimestamp = "2026-01-10T00:00:00.000Z";

          // Seed duplicate (project_id, rel_path, revision) rows with identical created_at where
          // the OLDER rowid matches hub_memory_files.sha256 and the NEWER rowid has different bytes.
          yield* db.sql`
            INSERT INTO hub_memory_revisions (
              id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
            ) VALUES
              ('rev-dup-older-committed', ${projectId}, 'decisions.md', 9, ${committedContent}, 'Committed summary', 1, 'committed', NULL, 'user', ${tiedTimestamp}),
              ('rev-dup-newer-wrong', ${projectId}, 'decisions.md', 9, ${wrongDuplicateContent}, 'Wrong summary', 0, 'legacy-dup', NULL, 'user', ${tiedTimestamp})
          `;
          yield* db.sql`
            UPDATE hub_memory_files
            SET
              revision = 9,
              sha256 = ${committedHash},
              byte_size = ${Buffer.byteLength(committedContent, "utf8")},
              summary = 'Committed summary',
              pinned = 1,
              updated_at = ${tiedTimestamp}
            WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
          `;

          const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
          yield* nodeFs.writeFileString(decisionsPath, "# Stale Corrupted Disk Content\n");

          // 1. memory.read MUST pick the exact committed row matching hub_memory_files.sha256.
          const readResult = yield* memory.read(projectId, "decisions.md");
          expect(readResult.revision).toBe(9);
          expect(readResult.sha256).toBe(committedHash);
          expect(readResult.content).toBe(committedContent);

          // 2. reconcileProjectDisk MUST rewrite disk with the exact committed bytes, NOT the wrong duplicate.
          yield* memory.reconcileProjectDisk(projectId);
          expect(yield* nodeFs.readFileString(decisionsPath)).toBe(committedContent);

          // 3. memory.append (even with stale disk) MUST build on the exact committed bytes matching sha256.
          yield* nodeFs.writeFileString(decisionsPath, "# Corrupted Again Before Append\n");
          const appended = yield* memory.append({
            projectId,
            relPath: "decisions.md",
            text: "Appended onto exact committed revision.",
            reason: "Verify append uses sha256-matched revision",
            actorKind: "user",
          });
          const expectedAppended = `${committedContent}\nAppended onto exact committed revision.`;
          expect(appended.revision).toBe(10);
          expect(appended.content).toBe(expectedAppended);
          expect(appended.content).not.toContain("Wrong Duplicate");
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(expectedAppended);
          expect(yield* nodeFs.readFileString(decisionsPath)).toBe(expectedAppended);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-7 Finding #1: exclusive temp-file open failure (EEXIST) never deletes a pre-existing file, and parent dir (dev, ino) replacement blocks rename and cleanup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r7-eexist-",
        });
        const projectId = ProjectId.make("proj-r7-eexist-ownership");

        const queuedUuids: Array<string> = [];
        let plantPreexistingOnReadPath: {
          readonly readSuffix: string;
          readonly preExistingPath: string;
          readonly sentinel: string;
        } | null = null;
        let armInodeSwapForFile: string | null = null;
        let inodeSwapCount = 0;
        let replacementDirVictimPath: string | null = null;
        const topicsSuffix = `${path.sep}topics`;

        const deterministicRandomLayer = Layer.effect(
          SecureRandom.SecureRandom,
          Effect.gen(function* () {
            const realRandom = yield* SecureRandom.SecureRandom;
            return {
              ...realRandom,
              uuidV4: () => {
                const next = queuedUuids.shift();
                return next !== undefined ? Effect.succeed(next) : realRandom.uuidV4();
              },
            };
          }),
        ).pipe(Layer.provide(NodeCrypto.layer));

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              readFile: (targetPath: string) => {
                if (
                  plantPreexistingOnReadPath !== null &&
                  targetPath.endsWith(plantPreexistingOnReadPath.readSuffix)
                ) {
                  const planted = plantPreexistingOnReadPath;
                  plantPreexistingOnReadPath = null;
                  return Effect.gen(function* () {
                    const bytes = yield* realFs.readFile(targetPath);
                    yield* realFs.writeFileString(planted.preExistingPath, planted.sentinel);
                    return bytes;
                  });
                }
                return realFs.readFile(targetPath);
              },
              lstat: (targetPath: string) => {
                if (armInodeSwapForFile !== null && targetPath.endsWith(topicsSuffix)) {
                  const prefix = `.${armInodeSwapForFile}.tmp-`;
                  return Effect.gen(function* () {
                    const currentInfo = yield* realFs.lstat(targetPath);
                    if (currentInfo.type === "Directory") {
                      const entries = yield* realFs.readDirectory(targetPath);
                      const stagedTempName = entries.find((entry) => entry.startsWith(prefix));
                      if (stagedTempName !== undefined) {
                        armInodeSwapForFile = null;
                        // Replace topics/ with a brand-new real directory (different inode!)
                        // inside memory/ containing a foreign file with the exact same temp name.
                        yield* realFs.remove(targetPath, { recursive: true, force: true });
                        yield* realFs.makeDirectory(targetPath, { recursive: false });
                        const victimPath = path.join(targetPath, stagedTempName);
                        yield* realFs.writeFileString(
                          victimPath,
                          "# Foreign file inside replaced directory (MUST NOT BE DELETED)\n",
                        );
                        replacementDirVictimPath = victimPath;
                        inodeSwapCount += 1;
                        return yield* realFs.lstat(targetPath);
                      }
                    }
                    return currentInfo;
                  });
                }
                return realFs.lstat(targetPath);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Update decisions.md during dream",
              updates: [
                {
                  relPath: "decisions.md",
                  content: "# Dream consolidated decisions\n",
                  summary: "Dream summary",
                  pinned: false,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer, deterministicRandomLayer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const memoryRoot = db.memoryDir(projectId);

          // 1. writeUnlocked: pre-create the exact staged tempPath so O_CREAT|O_EXCL fails with EEXIST.
          const writeUuid = "11111111-1111-4111-8111-111111111111";
          const writePreexisting = path.join(memoryRoot, `.decisions.md.tmp-${writeUuid}`);
          const writeSentinel = "# Pre-existing temp collision for write (MUST SURVIVE)\n";
          yield* nodeFs.writeFileString(writePreexisting, writeSentinel);
          queuedUuids.push(writeUuid);

          const writeExit = yield* Effect.exit(
            memory.write({
              projectId,
              relPath: "decisions.md",
              content: "# Should fail with EEXIST without removing preexisting temp\n",
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(writeExit)).toBe(true);
          expect(yield* nodeFs.readFileString(writePreexisting)).toBe(writeSentinel);
          yield* nodeFs.remove(writePreexisting, { force: true });

          // 2. applyRevertBatchUnlocked (revertDreamRun): run a clean Dream, then pre-create the
          //    exact staged tempPath before revertDreamRun so O_CREAT|O_EXCL fails with EEXIST.
          const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun.status).toBe("completed");

          const revertUuid = "22222222-2222-4222-8222-222222222222";
          const revertPreexisting = path.join(memoryRoot, `.decisions.md.tmp-${revertUuid}`);
          const revertSentinel = "# Pre-existing temp collision for revert batch (MUST SURVIVE)\n";
          yield* nodeFs.writeFileString(revertPreexisting, revertSentinel);
          queuedUuids.push(revertUuid);

          const revertExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
          );
          expect(Exit.isFailure(revertExit)).toBe(true);
          expect(yield* nodeFs.readFileString(revertPreexisting)).toBe(revertSentinel);
          yield* nodeFs.remove(revertPreexisting, { force: true });

          // 3. reconcileProjectDiskUnlocked: corrupt decisions.md on disk and plant the colliding
          //    tempPath right after orphan cleanup and immediately before staging.
          const decisionsPath = path.join(memoryRoot, "decisions.md");
          yield* nodeFs.writeFileString(decisionsPath, "# Corrupted on disk\n");
          const reconcileUuid = "33333333-3333-4333-8333-333333333333";
          const reconcilePreexisting = path.join(memoryRoot, `.decisions.md.tmp-${reconcileUuid}`);
          const reconcileSentinel = "# Pre-existing temp collision for reconcile (MUST SURVIVE)\n";
          plantPreexistingOnReadPath = {
            readSuffix: `${path.sep}decisions.md`,
            preExistingPath: reconcilePreexisting,
            sentinel: reconcileSentinel,
          };
          queuedUuids.push(reconcileUuid);

          const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
          expect(Exit.isFailure(reconcileExit)).toBe(true);
          expect(yield* nodeFs.readFileString(reconcilePreexisting)).toBe(reconcileSentinel);
          yield* nodeFs.remove(reconcilePreexisting, { force: true });

          // 4. Parent directory (dev, ino) replacement inside memory/: replacing topics/ with a new
          //    real directory between staging and pre-rename blocks BOTH rename AND cleanup.
          yield* memory.write({
            projectId,
            relPath: "topics/inode-check.md",
            content: "# Initial inode check content\n",
            actorKind: "user",
          });
          armInodeSwapForFile = "inode-check.md";
          const inodeSwapExit = yield* Effect.exit(
            memory.write({
              projectId,
              relPath: "topics/inode-check.md",
              content: "# Updated content that must fail on parent dir inode change\n",
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(inodeSwapExit)).toBe(true);
          expect(inodeSwapCount).toBe(1);
          expect(replacementDirVictimPath).not.toBeNull();
          expect(yield* nodeFs.readFileString(replacementDirVictimPath!)).toBe(
            "# Foreign file inside replaced directory (MUST NOT BE DELETED)\n",
          );
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-7 Finding #2: dream revert verifies beforeSha256 across duplicate historical revisions and fails closed when expected SHA-256 has no match",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r7-sha256-",
        });
        const projectId = ProjectId.make("proj-r7-sha256-revert");

        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Consolidate decisions.md after duplicate historical revision 9",
              updates: [
                {
                  relPath: "decisions.md",
                  content: "# Dream Revision 10 Decisions\n",
                  summary: "Dream summary rev 10",
                  pinned: false,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const sha256Hex = yield* makeSha256Hasher;

          yield* hub.enable({ projectId, createCoordinatorThread: false });

          const preDreamExactContent =
            "# Exact Pre-Dream Revision 9 Decisions\nMust be restored verbatim.\n";
          const wrongHistoricalDuplicate =
            "# Wrong Historical Revision 9 Duplicate (MUST NEVER BE RESTORED)\n";
          const preDreamSha256 = yield* sha256Hex(preDreamExactContent);
          const tiedTimestamp = "2026-01-12T00:00:00.000Z";

          // Seed duplicate historical (project_id, rel_path, revision=9) rows with identical
          // created_at where the OLDER rowid holds the exact pre-dream bytes and the NEWER rowid
          // holds wrong duplicate bytes.
          yield* db.sql`
            INSERT INTO hub_memory_revisions (
              id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
            ) VALUES
              ('rev-r7-older-exact', ${projectId}, 'decisions.md', 9, ${preDreamExactContent}, 'Exact pre-dream summary', 1, 'committed', NULL, 'user', ${tiedTimestamp}),
              ('rev-r7-newer-wrong', ${projectId}, 'decisions.md', 9, ${wrongHistoricalDuplicate}, 'Wrong duplicate summary', 0, 'legacy-dup', NULL, 'user', ${tiedTimestamp})
          `;
          yield* db.sql`
            UPDATE hub_memory_files
            SET
              revision = 9,
              sha256 = ${preDreamSha256},
              byte_size = ${Buffer.byteLength(preDreamExactContent, "utf8")},
              summary = 'Exact pre-dream summary',
              pinned = 1,
              updated_at = ${tiedTimestamp}
            WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
          `;
          const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
          yield* nodeFs.writeFileString(decisionsPath, preDreamExactContent);

          // 1. Trigger a dream run -> must capture beforeRevision=9 AND beforeSha256=preDreamSha256.
          const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun.status).toBe("completed");
          expect(dreamRun.revisions).toHaveLength(1);
          expect(dreamRun.revisions[0]!.beforeRevision).toBe(9);
          expect(dreamRun.revisions[0]!.beforeSha256).toBe(preDreamSha256);
          expect(dreamRun.revisions[0]!.afterRevision).toBe(10);
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(
            "# Dream Revision 10 Decisions\n",
          );

          // 2. Revert the dream run -> MUST use beforeSha256 to restore the OLDER rowid's exact
          //    pre-dream bytes instead of the NEWER wrong duplicate row!
          const reverted = yield* dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id });
          expect(reverted.status).toBe("reverted");
          const afterRevert = yield* memory.read(projectId, "decisions.md");
          expect(afterRevert.content).toBe(preDreamExactContent);
          expect(afterRevert.sha256).toBe(preDreamSha256);
          expect(afterRevert.summary).toBe("Exact pre-dream summary");
          expect(afterRevert.pinned).toBe(true);
          expect(yield* nodeFs.readFileString(decisionsPath)).toBe(preDreamExactContent);

          // 3. Fail-closed in revertUnlocked when expectedTargetSha256 has no matching revision row.
          const badExpectedSha = "0".repeat(64);
          const revertBadExplicitExit = yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: 9,
              expectedTargetSha256: badExpectedSha,
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(revertBadExplicitExit)).toBe(true);
          if (Exit.isFailure(revertBadExplicitExit)) {
            expect(Cause.squash(revertBadExplicitExit.cause)).toBeInstanceOf(
              ProjectHubConflictError,
            );
          }

          // 4. Fail-closed in revertDreamRun (applyRevertBatchUnlocked) when a dream run's
          //    recorded beforeSha256 matches no candidate revision row.
          const dreamRun2 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun2.status).toBe("completed");
          const tamperedRevisions = dreamRun2.revisions.map((entry) => ({
            ...entry,
            beforeSha256: "f".repeat(64),
          }));
          yield* db.sql`
            UPDATE hub_dream_runs
            SET revisions_json = ${JSON.stringify(tamperedRevisions)}
            WHERE id = ${dreamRun2.id}
          `;
          const badDreamRevertExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRun2.id }),
          );
          expect(Exit.isFailure(badDreamRevertExit)).toBe(true);
          if (Exit.isFailure(badDreamRevertExit)) {
            expect(Cause.squash(badDreamRevertExit.cause)).toBeInstanceOf(ProjectHubConflictError);
          }
          // Dream run remains completed (atomic abort before any SQLite or disk mutation).
          const runsAfterFailedRevert = yield* dreams.listRuns(projectId);
          expect(runsAfterFailedRevert.find((r) => r.id === dreamRun2.id)?.status).toBe(
            "completed",
          );

          // 5. Fail-closed in BOTH revertUnlocked AND applyRevertBatchUnlocked when targeting the
          //    current revision whose hub_memory_files.sha256 matches no revision row.
          const currentRev = (yield* memory.read(projectId, "decisions.md")).revision;
          yield* db.sql`
            UPDATE hub_memory_files
            SET sha256 = ${"e".repeat(64)}
            WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
          `;
          const revertCurrentMismatchExit = yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: currentRev,
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(revertCurrentMismatchExit)).toBe(true);
          if (Exit.isFailure(revertCurrentMismatchExit)) {
            expect(Cause.squash(revertCurrentMismatchExit.cause)).toBeInstanceOf(
              ProjectHubConflictError,
            );
          }

          const batchCurrentMismatchExit = yield* Effect.exit(
            memory.withWriteLock((locked) =>
              locked.applyRevertBatch({
                projectId,
                operations: [
                  {
                    kind: "revert",
                    relPath: "decisions.md",
                    targetRevision: currentRev,
                    expectedRevision: currentRev,
                    actorKind: "user",
                  },
                ],
                onInTransaction: () => Effect.succeed("should-not-commit"),
              }),
            ),
          );
          expect(Exit.isFailure(batchCurrentMismatchExit)).toBe(true);
          if (Exit.isFailure(batchCurrentMismatchExit)) {
            expect(Cause.squash(batchCurrentMismatchExit.cause)).toBeInstanceOf(
              ProjectHubConflictError,
            );
          }
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-8 Finding #1: replacing a staged temp file with a different regular file (same parent dir, different ino) rejects rename and cleanup unlink with ProjectHubStorageError and leaves replacement untouched",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r8-temp-ino-",
        });
        const projectId = ProjectId.make("proj-r8-temp-ino");

        let armTempInodeSwapForFile: string | null = null;
        let replacementSentinel = "";
        let swapCount = 0;
        let swappedTempPath: string | null = null;
        let swappedReplacementIno: bigint | null = null;
        let swappedTempLstatCalls = 0;
        const attemptedSwappedRenames: Array<string> = [];
        const attemptedSwappedRemoves: Array<string> = [];

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              lstat: (targetPath: string) => {
                if (
                  armTempInodeSwapForFile !== null &&
                  path.basename(targetPath).startsWith(`.${armTempInodeSwapForFile}.tmp-`)
                ) {
                  const sentinel = replacementSentinel;
                  armTempInodeSwapForFile = null;
                  return Effect.gen(function* () {
                    const origInfo = yield* realFs.lstat(targetPath);
                    // Stage a sibling file while targetPath still holds its original inode, then
                    // rename it over targetPath so the OS guarantees a strictly different inode
                    // inside the exact same parent directory.
                    const siblingSwapPath = `${targetPath}.swap-src`;
                    yield* realFs.writeFileString(siblingSwapPath, sentinel);
                    yield* realFs.rename(siblingSwapPath, targetPath);
                    const replacedInfo = yield* realFs.lstat(targetPath);
                    expect(replacedInfo.type).toBe("File");
                    expect(replacedInfo.ino).not.toEqual(origInfo.ino);
                    swappedTempPath = targetPath;
                    swappedReplacementIno =
                      replacedInfo.ino._tag === "Some" ? replacedInfo.ino.value : null;
                    swappedTempLstatCalls = 1;
                    swapCount += 1;
                    return replacedInfo;
                  });
                }
                if (swappedTempPath !== null && targetPath === swappedTempPath) {
                  swappedTempLstatCalls += 1;
                }
                return realFs.lstat(targetPath);
              },
              rename: (oldPath: string, newPath: string) => {
                if (swappedTempPath !== null && oldPath === swappedTempPath) {
                  attemptedSwappedRenames.push(oldPath);
                }
                return realFs.rename(oldPath, newPath);
              },
              remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
                const [targetPath] = args;
                if (swappedTempPath !== null && targetPath === swappedTempPath) {
                  attemptedSwappedRemoves.push(targetPath);
                }
                return realFs.remove(...args);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Update topics/ino-swap.md during dream",
              updates: [
                {
                  relPath: "topics/ino-swap.md",
                  content: "# Dream updated ino-swap content\n",
                  summary: "Dream summary",
                  pinned: false,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "topics/ino-swap.md",
            content: "# Initial tracked content\n",
            actorKind: "user",
          });

          const trackedFile = path.join(db.memoryDir(projectId), "topics", "ino-swap.md");

          const verifyReplacementUntouched = Effect.fn("test.verifyReplacementUntouched")(
            function* (exit: Exit.Exit<unknown, unknown>, expectedSentinel: string) {
              expect(Exit.isFailure(exit)).toBe(true);
              if (Exit.isFailure(exit)) {
                const err = Cause.squash(exit.cause);
                expect(err).toBeInstanceOf(ProjectHubStorageError);
                if (isProjectHubStorageError(err)) {
                  expect(String(err.cause)).toContain("changed identity (dev/ino mismatch)");
                }
              }
              expect(swappedTempLstatCalls).toBeGreaterThanOrEqual(2);
              expect(attemptedSwappedRenames).toEqual([]);
              expect(attemptedSwappedRemoves).toEqual([]);
              expect(swappedTempPath).not.toBeNull();
              expect(yield* nodeFs.readFileString(swappedTempPath!)).toBe(expectedSentinel);
              const postInfo = yield* nodeFs.lstat(swappedTempPath!);
              expect(postInfo.ino._tag === "Some" ? postInfo.ino.value : null).toBe(
                swappedReplacementIno,
              );
              // Clean up our synthetic replacement before the next sub-case.
              yield* nodeFs.remove(swappedTempPath!, { force: true });
              swappedTempPath = null;
              swappedReplacementIno = null;
              swappedTempLstatCalls = 0;
            },
          );

          // 1. writeUnlocked: swap staged temp file with a different regular file (same parent dir, different ino).
          replacementSentinel = "# Replacement regular file during writeUnlocked (MUST SURVIVE)\n";
          armTempInodeSwapForFile = "ino-swap.md";
          const writeExit = yield* Effect.exit(
            memory.write({
              projectId,
              relPath: "topics/ino-swap.md",
              content: "# Write whose staged temp was replaced\n",
              actorKind: "user",
            }),
          );
          expect(swapCount).toBe(1);
          yield* verifyReplacementUntouched(writeExit, replacementSentinel);

          // 2. reconcileProjectDiskUnlocked: corrupt live file, then swap staged temp file with a different regular file.
          yield* nodeFs.writeFileString(trackedFile, "# Corrupted on disk\n");
          replacementSentinel =
            "# Replacement regular file during reconcileProjectDiskUnlocked (MUST SURVIVE)\n";
          armTempInodeSwapForFile = "ino-swap.md";
          const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
          expect(swapCount).toBe(2);
          yield* verifyReplacementUntouched(reconcileExit, replacementSentinel);

          // 3. applyRevertBatchUnlocked (revertDreamRun): heal disk, run Dream, then swap staged temp file during revert.
          yield* memory.reconcileProjectDisk(projectId);
          const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun.status).toBe("completed");
          replacementSentinel =
            "# Replacement regular file during applyRevertBatchUnlocked (MUST SURVIVE)\n";
          armTempInodeSwapForFile = "ino-swap.md";
          const revertExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
          );
          expect(swapCount).toBe(3);
          yield* verifyReplacementUntouched(revertExit, replacementSentinel);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-8 Finding #2: beforeRevisionId restores exact summary/pinned across same-bytes duplicates, while ambiguous legacy/manual duplicates fail closed and unambiguous legacy runs still revert",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r8-rev-id-",
        });
        const projectId = ProjectId.make("proj-r8-before-revision-id");

        let dreamCounter = 0;
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () => {
            dreamCounter += 1;
            return Effect.succeed({
              summary: `Dream consolidation #${dreamCounter}`,
              updates: [
                {
                  relPath: "decisions.md",
                  content: `# Dream Consolidated Decisions #${dreamCounter}\n`,
                  summary: `Dream summary #${dreamCounter}`,
                  pinned: false,
                },
              ],
            });
          },
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const sha256Hex = yield* makeSha256Hasher;

          yield* hub.enable({ projectId, createCoordinatorThread: false });

          const sameBytesContent = "# Same-Bytes Revision 9 Decisions\nIdentical bytes.\n";
          const sameBytesSha = yield* sha256Hex(sameBytesContent);
          const tiedTimestamp = "2026-01-15T00:00:00.000Z";

          // Seed TWO historical rows at revision=9 with IDENTICAL content bytes and created_at,
          // where the OLDER rowid has exact pre-dream (summary, pinned=1) and the NEWER rowid has
          // wrong (summary, pinned=0).
          yield* db.sql`
            INSERT INTO hub_memory_revisions (
              id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
            ) VALUES
              ('rev-r8-exact-meta', ${projectId}, 'decisions.md', 9, ${sameBytesContent}, 'Exact pre-dream summary', 1, 'committed', NULL, 'user', ${tiedTimestamp}),
              ('rev-r8-wrong-meta', ${projectId}, 'decisions.md', 9, ${sameBytesContent}, 'Wrong duplicate summary', 0, 'legacy-dup', NULL, 'user', ${tiedTimestamp})
          `;
          yield* db.sql`
            UPDATE hub_memory_files
            SET
              revision = 9,
              sha256 = ${sameBytesSha},
              byte_size = ${Buffer.byteLength(sameBytesContent, "utf8")},
              summary = 'Exact pre-dream summary',
              pinned = 1,
              updated_at = ${tiedTimestamp}
            WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
          `;
          yield* nodeFs.writeFileString(
            path.join(db.memoryDir(projectId), "decisions.md"),
            sameBytesContent,
          );

          // 1. Dream run persists exact beforeRevisionId alongside beforeSha256 and reverts cleanly,
          //    restoring exact summary & pinned despite the newer same-bytes duplicate!
          const dreamRun1 = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRun1.status).toBe("completed");
          expect(dreamRun1.revisions).toHaveLength(1);
          expect(dreamRun1.revisions[0]!.beforeRevision).toBe(9);
          expect(dreamRun1.revisions[0]!.beforeRevisionId).toBe("rev-r8-exact-meta");
          expect(dreamRun1.revisions[0]!.beforeSha256).toBe(sameBytesSha);

          const reverted1 = yield* dreams.revertDreamRun({
            projectId,
            dreamRunId: dreamRun1.id,
          });
          expect(reverted1.status).toBe("reverted");
          const afterRevert1 = yield* memory.read(projectId, "decisions.md");
          expect(afterRevert1.content).toBe(sameBytesContent);
          expect(afterRevert1.summary).toBe("Exact pre-dream summary");
          expect(afterRevert1.pinned).toBe(true);

          // 2. Tampering beforeRevisionId to a missing UUID fails closed with ProjectHubConflictError.
          const dreamRunMissingId = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRunMissingId.status).toBe("completed");
          yield* db.sql`
            UPDATE hub_dream_runs
            SET revisions_json = ${JSON.stringify(
              dreamRunMissingId.revisions.map((entry) => ({
                ...entry,
                beforeRevisionId: "rev-does-not-exist",
              })),
            )}
            WHERE id = ${dreamRunMissingId.id}
          `;
          const missingIdExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRunMissingId.id }),
          );
          expect(Exit.isFailure(missingIdExit)).toBe(true);
          if (Exit.isFailure(missingIdExit)) {
            expect(Cause.squash(missingIdExit.cause)).toBeInstanceOf(ProjectHubConflictError);
          }

          // 3. Legacy Dream run (without beforeRevisionId) targeting revision=9 with same-bytes
          //    duplicates that disagree on summary/pinned MUST fail closed with ProjectHubConflictError.
          yield* db.sql`
            UPDATE hub_dream_runs
            SET revisions_json = ${JSON.stringify(
              dreamRunMissingId.revisions.map((entry) => ({
                relPath: entry.relPath,
                revisionId: entry.revisionId,
                beforeRevision: 9,
                beforeSha256: sameBytesSha,
                afterRevision: entry.afterRevision,
              })),
            )}
            WHERE id = ${dreamRunMissingId.id}
          `;
          const legacyAmbiguousExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRunMissingId.id }),
          );
          expect(Exit.isFailure(legacyAmbiguousExit)).toBe(true);
          if (Exit.isFailure(legacyAmbiguousExit)) {
            const err = Cause.squash(legacyAmbiguousExit.cause);
            expect(err).toBeInstanceOf(ProjectHubConflictError);
            expect(String(err)).toContain("ambiguous duplicate revision rows");
          }

          // 4. Manual memory.revert on duplicate rows disagreeing on summary, pinned, or content
          //    MUST fail closed with ProjectHubConflictError.
          const manualAmbiguousMetaExit = yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: 9,
              expectedTargetSha256: sameBytesSha,
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(manualAmbiguousMetaExit)).toBe(true);
          if (Exit.isFailure(manualAmbiguousMetaExit)) {
            const err = Cause.squash(manualAmbiguousMetaExit.cause);
            expect(err).toBeInstanceOf(ProjectHubConflictError);
            expect(String(err)).toContain("ambiguous duplicate revision rows");
          }

          // Duplicate rows disagreeing ONLY on pinned:
          yield* db.sql`
            INSERT INTO hub_memory_revisions (
              id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
            ) VALUES
              ('rev-r8-pin-a', ${projectId}, 'decisions.md', 50, '# Same Content\n', 'Same Summary', 1, 'a', NULL, 'user', ${tiedTimestamp}),
              ('rev-r8-pin-b', ${projectId}, 'decisions.md', 50, '# Same Content\n', 'Same Summary', 0, 'b', NULL, 'user', ${tiedTimestamp})
          `;
          const manualAmbiguousPinExit = yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: 50,
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(manualAmbiguousPinExit)).toBe(true);
          if (Exit.isFailure(manualAmbiguousPinExit)) {
            expect(Cause.squash(manualAmbiguousPinExit.cause)).toBeInstanceOf(
              ProjectHubConflictError,
            );
          }

          // Duplicate rows disagreeing on content (without expectedTargetSha256):
          yield* db.sql`
            INSERT INTO hub_memory_revisions (
              id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
            ) VALUES
              ('rev-r8-content-a', ${projectId}, 'decisions.md', 51, '# Content A\n', 'Same Summary', 1, 'a', NULL, 'user', ${tiedTimestamp}),
              ('rev-r8-content-b', ${projectId}, 'decisions.md', 51, '# Content B\n', 'Same Summary', 1, 'b', NULL, 'user', ${tiedTimestamp})
          `;
          const manualAmbiguousContentExit = yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: 51,
              actorKind: "user",
            }),
          );
          expect(Exit.isFailure(manualAmbiguousContentExit)).toBe(true);
          if (Exit.isFailure(manualAmbiguousContentExit)) {
            expect(Cause.squash(manualAmbiguousContentExit.cause)).toBeInstanceOf(
              ProjectHubConflictError,
            );
          }

          // 5. Unambiguous legacy Dream runs (without beforeRevisionId or beforeSha256) still revert
          //    cleanly for BOTH (a) a single historical row and (b) identical duplicate rows.
          const cleanWrite = yield* memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Clean Unambiguous Pre-Dream\n",
            summary: "Clean summary",
            pinned: true,
            actorKind: "user",
          });
          const dreamRunSingle = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRunSingle.status).toBe("completed");
          // Strip BOTH beforeRevisionId and beforeSha256 to simulate a legacy Dream run.
          yield* db.sql`
            UPDATE hub_dream_runs
            SET revisions_json = ${JSON.stringify(
              dreamRunSingle.revisions.map((entry) => ({
                relPath: entry.relPath,
                revisionId: entry.revisionId,
                beforeRevision: entry.beforeRevision,
                afterRevision: entry.afterRevision,
              })),
            )}
            WHERE id = ${dreamRunSingle.id}
          `;
          const revertedSingle = yield* dreams.revertDreamRun({
            projectId,
            dreamRunId: dreamRunSingle.id,
          });
          expect(revertedSingle.status).toBe("reverted");
          const afterSingle = yield* memory.read(projectId, "decisions.md");
          expect(afterSingle.content).toBe(cleanWrite.content);
          expect(afterSingle.summary).toBe("Clean summary");
          expect(afterSingle.pinned).toBe(true);

          // Now insert an exact identical duplicate of afterSingle's revision row and verify a legacy
          // Dream run (without beforeRevisionId or beforeSha256) STILL reverts cleanly!
          yield* db.sql`
            INSERT INTO hub_memory_revisions (
              id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
            ) VALUES (
              'rev-r8-identical-dup', ${projectId}, 'decisions.md', ${afterSingle.revision},
              ${afterSingle.content}, ${afterSingle.summary}, ${afterSingle.pinned ? 1 : 0},
              'identical-dup', NULL, 'user', ${tiedTimestamp}
            )
          `;
          const dreamRunIdentical = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(dreamRunIdentical.status).toBe("completed");
          yield* db.sql`
            UPDATE hub_dream_runs
            SET revisions_json = ${JSON.stringify(
              dreamRunIdentical.revisions.map((entry) => ({
                relPath: entry.relPath,
                revisionId: entry.revisionId,
                beforeRevision: entry.beforeRevision,
                afterRevision: entry.afterRevision,
              })),
            )}
            WHERE id = ${dreamRunIdentical.id}
          `;
          const revertedIdentical = yield* dreams.revertDreamRun({
            projectId,
            dreamRunId: dreamRunIdentical.id,
          });
          expect(revertedIdentical.status).toBe("reverted");
          const afterIdentical = yield* memory.read(projectId, "decisions.md");
          expect(afterIdentical.content).toBe(afterSingle.content);
          expect(afterIdentical.summary).toBe("Clean summary");
          expect(afterIdentical.pinned).toBe(true);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-9 Finding #1: triggerDream end-to-end preserves pre-existing EEXIST and replaced temp files across persistFailure -> reconcileProjectDisk with pinned temp FD",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r9-temp-pin-",
        });
        const projectId = ProjectId.make("proj-r9-temp-pin");

        const queuedUuids: Array<string> = [];
        let armTempReplaceForFile: string | null = null;
        let replacementSentinel = "";
        let replacedTempPath: string | null = null;
        let replacedTempIno: bigint | null = null;
        let replaceCount = 0;
        let replacedTempLstatCalls = 0;
        const attemptedReplacedRenames: Array<string> = [];
        const attemptedReplacedRemoves: Array<string> = [];
        const attemptedEexistRemoves: Array<string> = [];
        let protectedEexistPath: string | null = null;
        const fdLifecycleEvents: Array<string> = [];

        openObserver.onOpen = (openPath, handle) => {
          if (
            armTempReplaceForFile !== null &&
            path.basename(openPath).startsWith(`.${armTempReplaceForFile}.tmp-`)
          ) {
            fdLifecycleEvents.push("open");
            const originalClose = handle.close.bind(handle);
            handle.close = async () => {
              fdLifecycleEvents.push("close");
              return originalClose();
            };
          }
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            openObserver.onOpen = undefined;
          }),
        );

        const deterministicRandomLayer = Layer.effect(
          SecureRandom.SecureRandom,
          Effect.gen(function* () {
            const realRandom = yield* SecureRandom.SecureRandom;
            return {
              ...realRandom,
              uuidV4: () => {
                const next = queuedUuids.shift();
                return next !== undefined ? Effect.succeed(next) : realRandom.uuidV4();
              },
            };
          }),
        ).pipe(Layer.provide(NodeCrypto.layer));

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              lstat: (targetPath: string) => {
                if (
                  armTempReplaceForFile !== null &&
                  path.basename(targetPath).startsWith(`.${armTempReplaceForFile}.tmp-`)
                ) {
                  const sentinel = replacementSentinel;
                  armTempReplaceForFile = null;
                  return Effect.gen(function* () {
                    const origInfo = yield* realFs.lstat(targetPath);
                    // Unlink the staged temp path and immediately create a fresh regular file at
                    // the EXACT same path. Because the staged FileHandle stays OPEN and pinned in
                    // the kernel inode table, the filesystem cannot recycle origInfo.ino.
                    yield* realFs.remove(targetPath, { force: true });
                    yield* realFs.writeFileString(targetPath, sentinel);
                    const replacedInfo = yield* realFs.lstat(targetPath);
                    expect(replacedInfo.type).toBe("File");
                    expect(replacedInfo.ino).not.toEqual(origInfo.ino);
                    replacedTempPath = targetPath;
                    replacedTempIno =
                      replacedInfo.ino._tag === "Some" ? replacedInfo.ino.value : null;
                    replacedTempLstatCalls = 1;
                    replaceCount += 1;
                    fdLifecycleEvents.push("lstat-pre-rename");
                    return replacedInfo;
                  });
                }
                if (replacedTempPath !== null && targetPath === replacedTempPath) {
                  replacedTempLstatCalls += 1;
                  fdLifecycleEvents.push("lstat-cleanup");
                }
                return realFs.lstat(targetPath);
              },
              rename: (oldPath: string, newPath: string) => {
                if (replacedTempPath !== null && oldPath === replacedTempPath) {
                  attemptedReplacedRenames.push(oldPath);
                }
                return realFs.rename(oldPath, newPath);
              },
              remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
                const [targetPath] = args;
                if (replacedTempPath !== null && targetPath === replacedTempPath) {
                  attemptedReplacedRemoves.push(targetPath);
                }
                if (protectedEexistPath !== null && targetPath === protectedEexistPath) {
                  attemptedEexistRemoves.push(targetPath);
                }
                return realFs.remove(...args);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Update MEMORY.md then decisions.md during dream",
              updates: [
                {
                  relPath: "MEMORY.md",
                  content: "# Dream updated MEMORY.md\n",
                  summary: "Dream memory index",
                  pinned: true,
                },
                {
                  relPath: "decisions.md",
                  content: "# Dream updated decisions.md\n",
                  summary: "Dream decisions summary",
                  pinned: false,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer, deterministicRandomLayer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const memoryRoot = db.memoryDir(projectId);
          const memBefore = yield* memory.read(projectId, "MEMORY.md");
          const decBefore = yield* memory.read(projectId, "decisions.md");

          // 1. Pre-existing file at the 2nd Dream write's staged temp path causes EEXIST during
          //    triggerDream -> persistFailure rolls back MEMORY.md AND runs reconcileProjectDisk ->
          //    pre-existing temp file MUST survive completely untouched!
          const dreamRunUuid1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
          const firstWriteUuid1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
          const eexistWriteUuid = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
          const eexistTempPath = path.join(memoryRoot, `.decisions.md.tmp-${eexistWriteUuid}`);
          const eexistSentinel = "# Pre-existing EEXIST file during triggerDream (MUST SURVIVE)\n";
          yield* nodeFs.writeFileString(eexistTempPath, eexistSentinel);
          protectedEexistPath = eexistTempPath;
          queuedUuids.push(dreamRunUuid1, firstWriteUuid1, eexistWriteUuid);

          const eexistDream = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(eexistDream.status).toBe("failed");
          expect(eexistDream.revisions).toEqual([]);
          expect(attemptedEexistRemoves).toEqual([]);
          expect(yield* nodeFs.readFileString(eexistTempPath)).toBe(eexistSentinel);
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memBefore.content);
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decBefore.content);

          // Also verify dotted and non-dotted temp file patterns survive direct reconcileProjectDisk.
          const dottedTmpPath = path.join(memoryRoot, ".decisions.md.tmp.external");
          const plainTmpPath = path.join(memoryRoot, "decisions.md.tmp-external");
          yield* nodeFs.writeFileString(dottedTmpPath, "# dotted temp\n");
          yield* nodeFs.writeFileString(plainTmpPath, "# plain temp\n");
          yield* memory.reconcileProjectDisk(projectId);
          expect(yield* nodeFs.readFileString(eexistTempPath)).toBe(eexistSentinel);
          expect(yield* nodeFs.readFileString(dottedTmpPath)).toBe("# dotted temp\n");
          expect(yield* nodeFs.readFileString(plainTmpPath)).toBe("# plain temp\n");
          protectedEexistPath = null;
          yield* nodeFs.remove(eexistTempPath, { force: true });
          yield* nodeFs.remove(dottedTmpPath, { force: true });
          yield* nodeFs.remove(plainTmpPath, { force: true });

          // 2. Staged temp file replaced by a different regular file under the same parent during
          //    triggerDream -> rejected by pre-rename validation AND guarded safeRemoveTempFile ->
          //    persistFailure rolls back both files AND runs reconcileProjectDisk ->
          //    replacement regular file MUST survive completely untouched!
          replacementSentinel = "# Replaced temp file during triggerDream (MUST SURVIVE)\n";
          armTempReplaceForFile = "decisions.md";

          const replacedDream = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(replacedDream.status).toBe("failed");
          expect(replacedDream.errorMessage).toContain("memory.commitFile");
          expect(replacedDream.revisions).toEqual([]);
          expect(replaceCount).toBe(1);
          expect(replacedTempLstatCalls).toBeGreaterThanOrEqual(2);
          expect(attemptedReplacedRenames).toEqual([]);
          expect(attemptedReplacedRemoves).toEqual([]);
          // Verify handle.close() ran strictly AFTER both pre-rename validation and guarded cleanup validation.
          expect(fdLifecycleEvents[0]).toBe("open");
          expect(fdLifecycleEvents.indexOf("lstat-pre-rename")).toBeGreaterThan(0);
          expect(fdLifecycleEvents.indexOf("lstat-cleanup")).toBeGreaterThan(
            fdLifecycleEvents.indexOf("lstat-pre-rename"),
          );
          expect(fdLifecycleEvents.indexOf("close")).toBeGreaterThan(
            fdLifecycleEvents.indexOf("lstat-cleanup"),
          );
          expect(replacedTempPath).not.toBeNull();
          expect(yield* nodeFs.readFileString(replacedTempPath!)).toBe(replacementSentinel);
          const postReplaceInfo = yield* nodeFs.lstat(replacedTempPath!);
          expect(postReplaceInfo.ino._tag === "Some" ? postReplaceInfo.ino.value : null).toBe(
            replacedTempIno,
          );
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memBefore.content);
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decBefore.content);
          expect(yield* nodeFs.readFileString(path.join(memoryRoot, "decisions.md"))).toBe(
            decBefore.content,
          );
          yield* nodeFs.remove(replacedTempPath!, { force: true });
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-9 Finding #2: legacy pre-v3 T-206 transfer import restores exact pre-Dream summary and pinned on both revertDreamRun and rollbackPartialDreamWrites",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r9-prev3-src-",
        });
        const destRoot = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r9-prev3-dst-",
        });
        const sourceProjectId = ProjectId.make("proj-r9-prev3-src");
        const destProjectId = ProjectId.make("proj-r9-prev3-dst");

        let failSecondDreamRename = false;
        const buildTargetStack = () => {
          const faultFs = Layer.effect(
            FileSystem.FileSystem,
            Effect.gen(function* () {
              const realFs = yield* FileSystem.FileSystem;
              return {
                ...realFs,
                rename: (oldPath: string, newPath: string) => {
                  if (failSecondDreamRename && newPath.endsWith("legacy-empty.md")) {
                    failSecondDreamRename = false;
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "rename",
                        pathOrDescriptor: newPath,
                        description: "simulated partial dream rename failure on 2nd file",
                      }),
                    );
                  }
                  return realFs.rename(oldPath, newPath);
                },
              } satisfies FileSystem.FileSystem;
            }),
          );
          const baseFs = Layer.mergeAll(
            NodeServices.layer,
            faultFs.pipe(Layer.provide(NodeServices.layer)),
          );
          const dbLayer = ProjectHubDb.layerAtDir(destRoot);
          const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
          const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
          const core = Layer.mergeAll(
            ProjectMemoryService.layer,
            ProjectArtifactService.layer,
            ProjectBoardService.layer,
            ProjectTimerService.layer,
            ProjectOutboxService.layer,
            ProjectHubTransferService.layer,
          ).pipe(Layer.provideMerge(inboxLayer));
          const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Dream flips summary and pinned on imported pre-v3 files",
                updates: [
                  {
                    relPath: "decisions.md",
                    content: "# Dream Overwritten Decisions\n",
                    summary: "Dream overwritten summary",
                    pinned: false,
                  },
                  {
                    relPath: "topics/legacy-empty.md",
                    content: "# Dream Overwritten Empty-Summary Topic\n",
                    summary: "Dream added summary",
                    pinned: true,
                  },
                ],
              }),
          });
          const dreamLayer = ProjectDreamService.layer.pipe(
            Layer.provide(execLayer),
            Layer.provideMerge(core),
          );
          const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
            Layer.provideMerge(dreamLayer),
          );
          return ProjectHubService.layer.pipe(
            Layer.provideMerge(rotationLayer),
            Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
          );
        };

        // Step 1: Seed a source hub and export a T-206 bundle, then strip summary/pinned from
        // payload.memoryRevisions (and recompute canonical bundleSha256) to produce an authentic
        // legacy pre-v3 T-206 transfer bundle.
        const legacyPreV3Bundle = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const digester = yield* Digest.Digest;

          yield* hub.enable({ projectId: sourceProjectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId: sourceProjectId,
            relPath: "decisions.md",
            content: "# Original Pre-v3 Decisions\nKeep summary and pinned=true.\n",
            summary: "Original pre-v3 decision summary",
            pinned: true,
            actorKind: "user",
          });
          yield* memory.write({
            projectId: sourceProjectId,
            relPath: "topics/legacy-empty.md",
            content: "# Original Pre-v3 Empty Summary Topic\n",
            summary: "",
            pinned: false,
            actorKind: "user",
          });

          const rawBundle = yield* hub.exportBundle(sourceProjectId);
          const preV3Payload = {
            ...rawBundle.payload,
            memoryRevisions: rawBundle.payload.memoryRevisions.map(
              ({ summary: _s, pinned: _p, ...rest }) => rest,
            ),
          };
          const envelope = {
            formatVersion: rawBundle.formatVersion,
            exportedAt: rawBundle.exportedAt,
            sourceProjectId: rawBundle.sourceProjectId,
            payload: preV3Payload,
          };
          const digest = yield* digester.digest(
            Digest.sha256,
            new TextEncoder().encode(ProjectHubTransferService.canonicalJsonStringify(envelope)),
          );
          return {
            ...envelope,
            bundleSha256: Hex.encode(digest),
          };
        }).pipe(
          Effect.provide(
            ProjectHubLayer.layerTest(sourceRoot).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

        // Step 2: Import the legacy pre-v3 bundle into destination DB, confirm hub_memory_revisions
        // has summary=NULL and pinned=NULL while hub_memory_files retains committed summary/pinned,
        // then verify BOTH explicit revertDreamRun AND partial-write rollback restore exact metadata.
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.importBundle(destProjectId, legacyPreV3Bundle);

          const importedDec = yield* memory.read(destProjectId, "decisions.md");
          const importedTopic = yield* memory.read(destProjectId, "topics/legacy-empty.md");
          expect(importedDec.summary).toBe("Original pre-v3 decision summary");
          expect(importedDec.pinned).toBe(true);
          expect(importedTopic.summary).toBe("");
          expect(importedTopic.pinned).toBe(false);

          const importedRevMeta = yield* db.sql<{
            readonly rel_path: string;
            readonly summary: string | null;
            readonly pinned: number | null;
          }>`
            SELECT rel_path, summary, pinned FROM hub_memory_revisions
            WHERE project_id = ${destProjectId}
              AND rel_path IN ('decisions.md', 'topics/legacy-empty.md')
          `;
          expect(importedRevMeta.length).toBeGreaterThanOrEqual(2);
          for (const row of importedRevMeta) {
            expect(row.summary).toBeNull();
            expect(row.pinned).toBeNull();
          }

          // Case A: Partial-write rollback (rollbackPartialDreamWrites) when 2nd Dream file fails
          // rename MUST restore decisions.md's exact pre-Dream summary and pinned=true!
          failSecondDreamRename = true;
          const failedRun = yield* dreams.triggerDream({
            projectId: destProjectId,
            trigger: "manual",
          });
          expect(failedRun.status).toBe("failed");
          expect(failedRun.revisions).toEqual([]);

          const decAfterRollback = yield* memory.read(destProjectId, "decisions.md");
          const topicAfterRollback = yield* memory.read(destProjectId, "topics/legacy-empty.md");
          expect(decAfterRollback.content).toBe(importedDec.content);
          expect(decAfterRollback.summary).toBe("Original pre-v3 decision summary");
          expect(decAfterRollback.pinned).toBe(true);
          expect(topicAfterRollback.content).toBe(importedTopic.content);
          expect(topicAfterRollback.summary).toBe("");
          expect(topicAfterRollback.pinned).toBe(false);

          // Reset the latest revision rows back to NULL summary/pinned to exercise Case B directly
          // against pre-v3 NULL revision rows as well!
          yield* db.sql`
            UPDATE hub_memory_revisions
            SET summary = NULL, pinned = NULL
            WHERE project_id = ${destProjectId}
              AND rel_path IN ('decisions.md', 'topics/legacy-empty.md')
          `;

          // Case B: Successful Dream modifies BOTH files' summary and pinned, persists
          // beforeSummary & beforePinned in revisions_json, and explicit revertDreamRun restores
          // exact pre-Dream summary and pinned on BOTH files!
          const dreamRun = yield* dreams.triggerDream({
            projectId: destProjectId,
            trigger: "manual",
          });
          expect(dreamRun.status).toBe("completed");
          expect(dreamRun.revisions).toHaveLength(2);
          const decRevEntry = dreamRun.revisions.find((r) => r.relPath === "decisions.md");
          const topicRevEntry = dreamRun.revisions.find(
            (r) => r.relPath === "topics/legacy-empty.md",
          );
          expect(decRevEntry?.beforeSummary).toBe("Original pre-v3 decision summary");
          expect(decRevEntry?.beforePinned).toBe(true);
          expect(topicRevEntry?.beforeSummary).toBe("");
          expect(topicRevEntry?.beforePinned).toBe(false);

          const decDuringDream = yield* memory.read(destProjectId, "decisions.md");
          const topicDuringDream = yield* memory.read(destProjectId, "topics/legacy-empty.md");
          expect(decDuringDream.summary).toBe("Dream overwritten summary");
          expect(decDuringDream.pinned).toBe(false);
          expect(topicDuringDream.summary).toBe("Dream added summary");
          expect(topicDuringDream.pinned).toBe(true);

          const reverted = yield* dreams.revertDreamRun({
            projectId: destProjectId,
            dreamRunId: dreamRun.id,
          });
          expect(reverted.status).toBe("reverted");

          const decAfterRevert = yield* memory.read(destProjectId, "decisions.md");
          const topicAfterRevert = yield* memory.read(destProjectId, "topics/legacy-empty.md");
          expect(decAfterRevert.content).toBe(importedDec.content);
          expect(decAfterRevert.summary).toBe("Original pre-v3 decision summary");
          expect(decAfterRevert.pinned).toBe(true);
          expect(topicAfterRevert.content).toBe(importedTopic.content);
          expect(topicAfterRevert.summary).toBe("");
          expect(topicAfterRevert.pinned).toBe(false);
          expect(
            yield* nodeFs.readFileString(path.join(db.memoryDir(destProjectId), "decisions.md")),
          ).toBe(importedDec.content);
          expect(
            yield* nodeFs.readFileString(
              path.join(db.memoryDir(destProjectId), "topics/legacy-empty.md"),
            ),
          ).toBe(importedTopic.content);
        }).pipe(Effect.provide(buildTargetStack()));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-10 Finding #1: case-insensitive temp/staging classification skips files and directories before type branching and uses empty-dir-only rmdir",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r10-case-dir-",
        });
        const projectId = ProjectId.make("proj-r10-case-dir");

        const queuedUuids: Array<string> = [];
        const attemptedProtectedRemoves: Array<string> = [];
        const protectedPaths = new Set<string>();
        let racyEmptyDirPath: string | null = null;
        let injectedLateFile = false;

        const deterministicRandomLayer = Layer.effect(
          SecureRandom.SecureRandom,
          Effect.gen(function* () {
            const realRandom = yield* SecureRandom.SecureRandom;
            return {
              ...realRandom,
              uuidV4: () => {
                const next = queuedUuids.shift();
                return next !== undefined ? Effect.succeed(next) : realRandom.uuidV4();
              },
            };
          }),
        ).pipe(Layer.provide(NodeCrypto.layer));

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              readDirectory: (targetPath: string) =>
                Effect.gen(function* () {
                  const entries = yield* realFs.readDirectory(targetPath);
                  // Simulate a concurrent arrival inside an apparently empty directory right
                  // after readDirectory returns [] and immediately before rmdir executes.
                  if (
                    racyEmptyDirPath !== null &&
                    targetPath === racyEmptyDirPath &&
                    entries.length === 0 &&
                    !injectedLateFile
                  ) {
                    injectedLateFile = true;
                    yield* realFs.writeFileString(
                      path.join(targetPath, "late-arrival.md"),
                      "# Appeared right before rmdir (MUST SURVIVE)\n",
                    );
                  }
                  return entries;
                }),
              remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
                const [targetPath] = args;
                if (protectedPaths.has(targetPath.toLowerCase())) {
                  attemptedProtectedRemoves.push(targetPath);
                }
                return realFs.remove(...args);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const execLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
          consolidate: () =>
            Effect.succeed({
              summary: "Update MEMORY.md then decisions.md",
              updates: [
                {
                  relPath: "MEMORY.md",
                  content: "# Dream updated MEMORY.md\n",
                  summary: "Dream memory index",
                  pinned: true,
                },
                {
                  relPath: "decisions.md",
                  content: "# Dream updated decisions.md\n",
                  summary: "Dream decisions",
                  pinned: false,
                },
              ],
            }),
        });
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(execLayer),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer, deterministicRandomLayer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const memoryRoot = db.memoryDir(projectId);
          const memBefore = yield* memory.read(projectId, "MEMORY.md");
          const decBefore = yield* memory.read(projectId, "decisions.md");

          // Probe whether this volume is case-insensitive (e.g. macOS APFS/HFS+).
          const probeLower = path.join(rootDir, ".case-probe");
          const probeUpper = path.join(rootDir, ".CASE-PROBE");
          yield* nodeFs.writeFileString(probeLower, "probe");
          const isCaseInsensitiveFs = yield* nodeFs.exists(probeUpper);
          yield* nodeFs.remove(probeLower, { force: true });

          // 1. Pre-existing case-variant uppercase staging file rejected by O_EXCL during
          //    triggerDream -> persists untouched across persistFailure -> reconcileProjectDisk!
          const dreamRunUuid = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
          const firstWriteUuid = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
          const collidingUuid = "ffffffff-ffff-4fff-8fff-fffffffffff1";
          const upperTempPath = path.join(
            memoryRoot,
            `.DECISIONS.MD.TMP-${collidingUuid.toUpperCase()}`,
          );
          const lowerTempPath = path.join(memoryRoot, `.decisions.md.tmp-${collidingUuid}`);
          const upperSentinel = "# Uppercase pre-existing EEXIST file (MUST SURVIVE)\n";
          yield* nodeFs.writeFileString(upperTempPath, upperSentinel);
          protectedPaths.add(upperTempPath.toLowerCase());
          if (!isCaseInsensitiveFs) {
            // On case-sensitive filesystems (e.g. Linux ext4), also seed the exact lowercase path
            // so O_EXCL rejects the 2nd Dream write while both case variants remain protected.
            yield* nodeFs.writeFileString(lowerTempPath, "# Lowercase EEXIST trigger\n");
          }
          queuedUuids.push(dreamRunUuid, firstWriteUuid, collidingUuid);

          const failedDream = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(failedDream.status).toBe("failed");
          expect(failedDream.revisions).toEqual([]);
          expect(attemptedProtectedRemoves).toEqual([]);
          expect(yield* nodeFs.readFileString(upperTempPath)).toBe(upperSentinel);
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memBefore.content);
          expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decBefore.content);

          // Also verify other uppercase staging patterns (.TMP, .TMP., .RESTORE-) survive reconcileProjectDisk.
          const upperDotTmp = path.join(memoryRoot, ".MEMORY.MD.TMP");
          const upperDottedTmp = path.join(memoryRoot, ".MEMORY.MD.TMP.EXT");
          const upperRestore = path.join(memoryRoot, ".MEMORY.MD.RESTORE-999");
          yield* nodeFs.writeFileString(upperDotTmp, "# upper .TMP\n");
          yield* nodeFs.writeFileString(upperDottedTmp, "# upper .TMP.\n");
          yield* nodeFs.writeFileString(upperRestore, "# upper .RESTORE-\n");

          // 2. Pre-existing empty directories at staging temp names (both root-level and nested
          //    inside a non-authoritative parent directory) MUST survive reconcileProjectDisk,
          //    while ordinary empty orphan directories are still removed.
          const rootTempEmptyDir = path.join(memoryRoot, ".decisions.md.tmp-empty-dir");
          const nestedParentDir = path.join(memoryRoot, "nested-holder");
          const nestedUpperTempEmptyDir = path.join(nestedParentDir, ".NOTE.MD.TMP-EMPTY-DIR");
          const nestedUpperRestoreEmptyDir = path.join(
            nestedParentDir,
            ".NOTE.MD.RESTORE-EMPTY-DIR",
          );
          const ordinaryEmptyOrphanDir = path.join(memoryRoot, "ordinary-empty-orphan");
          yield* nodeFs.makeDirectory(rootTempEmptyDir, { recursive: true });
          yield* nodeFs.makeDirectory(nestedUpperTempEmptyDir, { recursive: true });
          yield* nodeFs.makeDirectory(nestedUpperRestoreEmptyDir, { recursive: true });
          yield* nodeFs.makeDirectory(ordinaryEmptyOrphanDir, { recursive: true });

          // 3. Concurrent arrival inside an empty orphan directory right before rmdir MUST NOT
          //    be recursively wiped (NodeFSP.rmdir fails with ENOTEMPTY and preserves both).
          const racyDir = path.join(memoryRoot, "racy-empty-dir");
          yield* nodeFs.makeDirectory(racyDir, { recursive: true });
          racyEmptyDirPath = racyDir;

          yield* memory.reconcileProjectDisk(projectId);

          expect(yield* nodeFs.readFileString(upperTempPath)).toBe(upperSentinel);
          expect(yield* nodeFs.readFileString(upperDotTmp)).toBe("# upper .TMP\n");
          expect(yield* nodeFs.readFileString(upperDottedTmp)).toBe("# upper .TMP.\n");
          expect(yield* nodeFs.readFileString(upperRestore)).toBe("# upper .RESTORE-\n");
          expect((yield* nodeFs.lstat(rootTempEmptyDir)).type).toBe("Directory");
          expect((yield* nodeFs.lstat(nestedParentDir)).type).toBe("Directory");
          expect((yield* nodeFs.lstat(nestedUpperTempEmptyDir)).type).toBe("Directory");
          expect((yield* nodeFs.lstat(nestedUpperRestoreEmptyDir)).type).toBe("Directory");
          expect(yield* nodeFs.exists(ordinaryEmptyOrphanDir)).toBe(false);
          expect(injectedLateFile).toBe(true);
          expect(yield* nodeFs.readFileString(path.join(racyDir, "late-arrival.md"))).toBe(
            "# Appeared right before rmdir (MUST SURVIVE)\n",
          );
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-10 Finding #2: interrupting reconcileProjectDisk while repair rename is in flight waits for rename before closing staged FD, skips cleanup unlink, and holds writeMutex",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r10-reconcile-interrupt-",
        });
        const projectId = ProjectId.make("proj-r10-reconcile-interrupt");

        const renameStarted = yield* Deferred.make<void>();
        const releaseRename = yield* Deferred.make<void>();
        const mutexAcquired = yield* Deferred.make<void>();
        const events: Array<string> = [];
        let stagedTempPath: string | null = null;
        let stagedHandleClosed = false;
        let interceptRepair = false;
        const attemptedTempRemoves: Array<string> = [];

        openObserver.onOpen = (openPath, handle) => {
          if (interceptRepair && path.basename(openPath).startsWith(".decisions.md.tmp-")) {
            stagedTempPath = openPath;
            events.push("open");
            const originalClose = handle.close.bind(handle);
            handle.close = async () => {
              stagedHandleClosed = true;
              events.push("close");
              return originalClose();
            };
          }
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            openObserver.onOpen = undefined;
          }),
        );

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              rename: (oldPath: string, newPath: string) => {
                if (
                  interceptRepair &&
                  stagedTempPath !== null &&
                  oldPath === stagedTempPath &&
                  newPath.endsWith("decisions.md")
                ) {
                  return Effect.gen(function* () {
                    events.push("rename:start");
                    yield* Deferred.succeed(renameStarted, undefined);
                    yield* Deferred.await(releaseRename);
                    yield* realFs.rename(oldPath, newPath);
                    events.push("rename:resolved");
                  });
                }
                return realFs.rename(oldPath, newPath);
              },
              remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
                const [targetPath] = args;
                if (stagedTempPath !== null && targetPath === stagedTempPath) {
                  attemptedTempRemoves.push(targetPath);
                }
                return realFs.remove(...args);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(
            Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
              consolidate: () => Effect.succeed({ summary: "noop", updates: [] }),
            }),
          ),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const committed = yield* memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Committed Decisions Content\nAuthoritative SQLite revision.\n",
            actorKind: "user",
          });

          // Corrupt decisions.md on disk so reconcileProjectDisk must stage + rename repair.
          const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
          yield* nodeFs.writeFileString(decisionsPath, "# Corrupted on-disk copy\n");

          interceptRepair = true;
          const reconcileFiber = yield* Effect.forkChild(memory.reconcileProjectDisk(projectId));
          yield* Deferred.await(renameStarted);

          // Queue a concurrent write-lock waiter while repair rename is in flight.
          const mutexWaiterFiber = yield* Effect.forkChild(
            memory.withWriteLock(() =>
              Effect.gen(function* () {
                events.push("mutex:acquired");
                yield* Deferred.succeed(mutexAcquired, undefined);
              }),
            ),
          );

          // Interrupt reconcileProjectDisk while rename is still pending.
          const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(reconcileFiber));

          // Yield several turns: uninterruptible region MUST keep rename alive, FD open,
          // cleanup unlink unexecuted, and writeMutex held!
          for (let i = 0; i < 10; i++) {
            yield* Effect.yieldNow;
          }
          expect(stagedHandleClosed).toBe(false);
          expect(attemptedTempRemoves).toEqual([]);
          expect(yield* Deferred.isDone(mutexAcquired)).toBe(false);
          expect(events).toEqual(["open", "rename:start"]);

          // Now resolve the in-flight rename callback and wait for shutdown + mutex handoff.
          yield* Deferred.succeed(releaseRename, undefined);
          yield* Fiber.join(interruptFiber);
          const reconcileExit = yield* Fiber.await(reconcileFiber);
          yield* Fiber.join(mutexWaiterFiber);

          expect(Exit.isFailure(reconcileExit)).toBe(true);
          if (Exit.isFailure(reconcileExit)) {
            expect(Cause.hasInterrupts(reconcileExit.cause)).toBe(true);
          }
          expect(stagedHandleClosed).toBe(true);
          expect(attemptedTempRemoves).toEqual([]);
          expect(events).toEqual([
            "open",
            "rename:start",
            "rename:resolved",
            "close",
            "mutex:acquired",
          ]);
          expect(yield* nodeFs.readFileString(decisionsPath)).toBe(committed.content);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-11 Finding #1: ProjectDreamService normalizes legacy SQLite revisions, filters invalid rows so ProjectHubSnapshot always encodes cleanly, and fails closed on revertDreamRun",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r11-decode-",
        });
        const projectId = ProjectId.make("proj-r11-decode");

        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const rev1 = (yield* memory.history(projectId, "MEMORY.md")).find(
            (entry) => entry.revision === 1,
          )!;
          const rev2 = yield* memory.append({
            projectId,
            relPath: "MEMORY.md",
            text: "- Dream summary line.",
            reason: "Dream update",
            actorKind: "dream",
          });
          const createdNull = yield* memory.write({
            projectId,
            relPath: "topics/legacy-created-null.md",
            content: "# Legacy created with null fromRevision\n",
            reason: "Dream creation",
            actorKind: "dream",
          });
          const createdZero = yield* memory.write({
            projectId,
            relPath: "topics/legacy-created-zero.md",
            content: "# Legacy created with zero fromRevision\n",
            reason: "Dream creation",
            actorKind: "dream",
          });

          // 1. Pre-existing legacy row with resolvable (MEMORY.md, 1 -> 2).
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message,
              started_at, completed_at, reverted_at
            ) VALUES (
              'dream-legacy-ok', ${projectId}, 'idle', 'completed',
              ${JSON.stringify({ instanceId: "codex", model: "gpt-6.2-sol" })},
              'Legacy resolvable row',
              ${JSON.stringify(["MEMORY.md"])},
              ${JSON.stringify([{ relPath: "MEMORY.md", fromRevision: 1, toRevision: 2 }])},
              NULL,
              '2026-11-27T02:00:00.000Z',
              '2026-11-27T02:01:00.000Z',
              NULL
            )
          `;

          // 1b. Pre-existing legacy creation row with explicit null and 0 sentinels.
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message,
              started_at, completed_at, reverted_at
            ) VALUES (
              'dream-legacy-create', ${projectId}, 'idle', 'completed',
              ${JSON.stringify({ instanceId: "codex", model: "gpt-6.2-sol" })},
              'Legacy explicit creation sentinels',
              ${JSON.stringify(["topics/legacy-created-null.md", "topics/legacy-created-zero.md"])},
              ${JSON.stringify([
                { relPath: "topics/legacy-created-null.md", fromRevision: null, toRevision: 1 },
                { relPath: "topics/legacy-created-zero.md", fromRevision: 0, toRevision: 1 },
              ])},
              NULL,
              '2026-11-27T01:55:00.000Z',
              '2026-11-27T01:56:00.000Z',
              NULL
            )
          `;

          // 1c. Pre-existing legacy row omitting fromRevision while MEMORY.md is at revision 2.
          //     MUST NOT be treated as file creation and MUST fail closed on revertDreamRun.
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message,
              started_at, completed_at, reverted_at
            ) VALUES (
              'dream-missing-from-rev', ${projectId}, 'idle', 'completed',
              ${JSON.stringify({ instanceId: "codex", model: "gpt-6.2-sol" })},
              'Legacy row missing fromRevision',
              ${JSON.stringify(["MEMORY.md"])},
              ${JSON.stringify([{ relPath: "MEMORY.md", toRevision: 2 }])},
              NULL,
              '2026-11-27T01:45:00.000Z',
              '2026-11-27T01:46:00.000Z',
              NULL
            )
          `;

          // 2. Pre-existing malformed / unresolvable rows (missing revisionId, unresolvable legacy, corrupt JSON).
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message,
              started_at, completed_at, reverted_at
            ) VALUES (
              'dream-malformed-entries', ${projectId}, 'idle', 'completed',
              ${JSON.stringify({ bogus: true })},
              'Malformed entries row',
              ${JSON.stringify(["MEMORY.md", "   ", 42])},
              ${JSON.stringify([
                { relPath: "MEMORY.md", beforeRevision: 1, afterRevision: 2 },
                { relPath: "MEMORY.md", fromRevision: 1, toRevision: 99 },
                { garbage: true },
              ])},
              NULL,
              '2026-11-27T01:30:00.000Z',
              '2026-11-27T01:31:00.000Z',
              NULL
            )
          `;
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message,
              started_at, completed_at, reverted_at
            ) VALUES (
              'dream-corrupt-json', ${projectId}, 'invalid_trigger', 'completed',
              '{corrupt',
              'Corrupt json row',
              '{corrupt',
              '{corrupt',
              NULL,
              '2026-11-27T01:00:00.000Z',
              '2026-11-27T01:01:00.000Z',
              NULL
            )
          `;

          // getSnapshot + Schema.encodeSync(ProjectHubSnapshot) MUST succeed cleanly!
          const snapshot = yield* hub.getSnapshot(projectId);
          const encoded = encodeProjectHubSnapshot(snapshot);
          const encodedRuns = encoded.recentDreamRuns ?? [];
          expect(encodedRuns).toHaveLength(5);

          const legacyOk = encodedRuns.find((r) => r.id === "dream-legacy-ok");
          expect(legacyOk?.revisionIds).toEqual([rev2.revisionId]);
          expect(legacyOk?.revisions).toEqual([
            expect.objectContaining({
              relPath: "MEMORY.md",
              revisionId: rev2.revisionId,
              beforeRevision: 1,
              beforeRevisionId: rev1.id,
              afterRevision: 2,
            }),
          ]);

          const legacyCreate = encodedRuns.find((r) => r.id === "dream-legacy-create");
          expect(legacyCreate?.revisionIds).toEqual([
            createdNull.revisionId,
            createdZero.revisionId,
          ]);
          expect(legacyCreate?.revisions).toEqual([
            expect.objectContaining({
              relPath: "topics/legacy-created-null.md",
              revisionId: createdNull.revisionId,
              beforeRevision: null,
              afterRevision: 1,
            }),
            expect.objectContaining({
              relPath: "topics/legacy-created-zero.md",
              revisionId: createdZero.revisionId,
              beforeRevision: null,
              afterRevision: 1,
            }),
          ]);

          const missingFromRev = encodedRuns.find((r) => r.id === "dream-missing-from-rev");
          expect(missingFromRev?.revisionIds).toEqual([]);
          expect(missingFromRev?.revisions).toEqual([]);

          const malformed = encodedRuns.find((r) => r.id === "dream-malformed-entries");
          expect(malformed?.modelSelection).toBeNull();
          expect(malformed?.changedPaths).toEqual(["MEMORY.md"]);
          expect(malformed?.revisionIds).toEqual([]);
          expect(malformed?.revisions).toEqual([]);

          const corrupt = encodedRuns.find((r) => r.id === "dream-corrupt-json");
          expect(corrupt?.trigger).toBe("manual");
          expect(corrupt?.modelSelection).toBeNull();
          expect(corrupt?.changedPaths).toEqual([]);
          expect(corrupt?.revisionIds).toEqual([]);
          expect(corrupt?.revisions).toEqual([]);

          // Attempting to revert a row omitting fromRevision MUST fail closed without deleting MEMORY.md!
          const revertMissingFromExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: "dream-missing-from-rev" }),
          );
          expect(Exit.isFailure(revertMissingFromExit)).toBe(true);
          if (Exit.isFailure(revertMissingFromExit)) {
            const err = Cause.squash(revertMissingFromExit.cause) as { _tag?: string };
            expect(err._tag).toBe("ProjectHubValidationError");
          }
          expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(2);

          // Explicit legacy creation sentinels (fromRevision: null and 0) still revert cleanly!
          const revertedCreate = yield* dreams.revertDreamRun({
            projectId,
            dreamRunId: "dream-legacy-create",
          });
          expect(revertedCreate.status).toBe("reverted");
          expect(
            Exit.isFailure(
              yield* Effect.exit(memory.read(projectId, "topics/legacy-created-null.md")),
            ),
          ).toBe(true);
          expect(
            Exit.isFailure(
              yield* Effect.exit(memory.read(projectId, "topics/legacy-created-zero.md")),
            ),
          ).toBe(true);

          // Attempting to revert a row with invalid/unresolvable revisions MUST fail closed!
          const revertMalformedExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: "dream-malformed-entries" }),
          );
          expect(Exit.isFailure(revertMalformedExit)).toBe(true);
          if (Exit.isFailure(revertMalformedExit)) {
            const err = Cause.squash(revertMalformedExit.cause) as { _tag?: string };
            expect(err._tag).toBe("ProjectHubValidationError");
          }

          const revertCorruptExit = yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: "dream-corrupt-json" }),
          );
          expect(Exit.isFailure(revertCorruptExit)).toBe(true);
          if (Exit.isFailure(revertCorruptExit)) {
            const err = Cause.squash(revertCorruptExit.cause) as { _tag?: string };
            expect(err._tag).toBe("ProjectHubValidationError");
          }
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Round-11 Finding #2: interrupting reconcileProjectDisk during walkMemoryDir NodeFSP.rmdir or orphan-file fs.remove holds writeMutex until the dispatched removal settles",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-r11-walk-interrupt-",
        });
        const projectId = ProjectId.make("proj-r11-walk-interrupt");

        // Shared gate state for Subcase B (orphan-file fs.remove)
        let gatedRemovePath: string | null = null;
        let removeStarted: Deferred.Deferred<void> | null = null;
        let releaseRemove: Deferred.Deferred<void> | null = null;
        let removeEvents: Array<string> = [];

        const faultFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const realFs = yield* FileSystem.FileSystem;
            return {
              ...realFs,
              remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
                const [targetPath] = args;
                if (
                  gatedRemovePath !== null &&
                  targetPath === gatedRemovePath &&
                  removeStarted !== null &&
                  releaseRemove !== null
                ) {
                  const started = removeStarted;
                  const release = releaseRemove;
                  return Effect.gen(function* () {
                    removeEvents.push("remove:start");
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                    yield* realFs.remove(...args);
                    removeEvents.push("remove:resolved");
                  });
                }
                return realFs.remove(...args);
              },
            } satisfies FileSystem.FileSystem;
          }),
        );

        const baseFs = Layer.mergeAll(
          NodeServices.layer,
          faultFs.pipe(Layer.provide(NodeServices.layer)),
        );
        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(inboxLayer));
        const dreamLayer = ProjectDreamService.layer.pipe(
          Layer.provide(
            Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
              consolidate: () => Effect.succeed({ summary: "noop", updates: [] }),
            }),
          ),
          Layer.provideMerge(core),
        );
        const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
          Layer.provide(
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ),
          Layer.provideMerge(dreamLayer),
        );
        const stack = ProjectHubService.layer.pipe(
          Layer.provideMerge(rotationLayer),
          Layer.provideMerge(Layer.mergeAll(baseFs, NodeCrypto.layer)),
        );

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            rmdirObserver.onRmdir = undefined;
          }),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          const memoryRoot = db.memoryDir(projectId);

          // Subcase A: Gate NodeFSP.rmdir on an empty orphan directory + interrupt reconcileProjectDisk.
          const orphanEmptyDir = path.join(memoryRoot, "orphan-empty-dir");
          yield* nodeFs.makeDirectory(orphanEmptyDir, { recursive: true });

          const rmdirEvents: Array<string> = [];
          const rmdirMutexAcquired = yield* Deferred.make<void>();
          let markRmdirStarted: (() => void) | undefined;
          const rmdirStartedPromise = new Promise<void>((resolve) => {
            markRmdirStarted = resolve;
          });
          let releaseRmdirGate: (() => void) | undefined;
          const rmdirGatePromise = new Promise<void>((resolve) => {
            releaseRmdirGate = resolve;
          });

          rmdirObserver.onRmdir = async (targetPath, runActual) => {
            if (targetPath === orphanEmptyDir) {
              rmdirEvents.push("rmdir:start");
              markRmdirStarted?.();
              await rmdirGatePromise;
              await runActual();
              rmdirEvents.push("rmdir:resolved");
              return;
            }
            await runActual();
          };

          const rmdirReconcileFiber = yield* Effect.forkChild(
            memory.reconcileProjectDisk(projectId),
          );
          yield* Effect.promise(() => rmdirStartedPromise);

          const rmdirWaiterFiber = yield* Effect.forkChild(
            memory.withWriteLock(() =>
              Effect.gen(function* () {
                rmdirEvents.push("mutex:acquired");
                yield* Deferred.succeed(rmdirMutexAcquired, undefined);
              }),
            ),
          );

          const rmdirInterruptFiber = yield* Effect.forkChild(Fiber.interrupt(rmdirReconcileFiber));

          for (let i = 0; i < 10; i += 1) {
            yield* Effect.yieldNow;
          }
          expect(yield* Deferred.isDone(rmdirMutexAcquired)).toBe(false);
          expect(rmdirEvents).toEqual(["rmdir:start"]);

          releaseRmdirGate?.();
          yield* Fiber.join(rmdirInterruptFiber);
          const rmdirExit = yield* Fiber.await(rmdirReconcileFiber);
          yield* Fiber.join(rmdirWaiterFiber);
          rmdirObserver.onRmdir = undefined;

          expect(Exit.isFailure(rmdirExit)).toBe(true);
          if (Exit.isFailure(rmdirExit)) {
            expect(Cause.hasInterrupts(rmdirExit.cause)).toBe(true);
          }
          expect(rmdirEvents).toEqual(["rmdir:start", "rmdir:resolved", "mutex:acquired"]);
          expect(yield* nodeFs.exists(orphanEmptyDir)).toBe(false);

          // Subcase B: Gate orphan-file fs.remove + interrupt reconcileProjectDisk.
          const orphanFilePath = path.join(memoryRoot, "orphan-untracked.md");
          yield* nodeFs.writeFileString(orphanFilePath, "# Orphan file to remove\n");

          removeEvents = [];
          removeStarted = yield* Deferred.make<void>();
          releaseRemove = yield* Deferred.make<void>();
          gatedRemovePath = orphanFilePath;
          const removeMutexAcquired = yield* Deferred.make<void>();

          const removeReconcileFiber = yield* Effect.forkChild(
            memory.reconcileProjectDisk(projectId),
          );
          yield* Deferred.await(removeStarted);

          const removeWaiterFiber = yield* Effect.forkChild(
            memory.withWriteLock(() =>
              Effect.gen(function* () {
                removeEvents.push("mutex:acquired");
                yield* Deferred.succeed(removeMutexAcquired, undefined);
              }),
            ),
          );

          const removeInterruptFiber = yield* Effect.forkChild(
            Fiber.interrupt(removeReconcileFiber),
          );

          for (let i = 0; i < 10; i += 1) {
            yield* Effect.yieldNow;
          }
          expect(yield* Deferred.isDone(removeMutexAcquired)).toBe(false);
          expect(removeEvents).toEqual(["remove:start"]);

          yield* Deferred.succeed(releaseRemove, undefined);
          yield* Fiber.join(removeInterruptFiber);
          const removeExit = yield* Fiber.await(removeReconcileFiber);
          yield* Fiber.join(removeWaiterFiber);
          gatedRemovePath = null;

          expect(Exit.isFailure(removeExit)).toBe(true);
          if (Exit.isFailure(removeExit)) {
            expect(Cause.hasInterrupts(removeExit.cause)).toBe(true);
          }
          expect(removeEvents).toEqual(["remove:start", "remove:resolved", "mutex:acquired"]);
          expect(yield* nodeFs.exists(orphanFilePath)).toBe(false);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const assertOpenAiStrictJsonSchema = (node: unknown, path = "$"): void => {
  expect(node).toBeTypeOf("object");
  expect(node).not.toBeNull();
  const schema = node as Record<string, unknown>;

  if (schema.type === "object" || schema.properties !== undefined) {
    expect(schema.additionalProperties, `${path}.additionalProperties`).toBe(false);
    expect(schema.properties, `${path}.properties`).toBeTypeOf("object");
    const propertyKeys = Object.keys(schema.properties as Record<string, unknown>);
    expect(Array.isArray(schema.required), `${path}.required must be an array`).toBe(true);
    expect([...(schema.required as ReadonlyArray<string>)].toSorted(), `${path}.required`).toEqual(
      [...propertyKeys].toSorted(),
    );
    for (const [key, propSchema] of Object.entries(schema.properties as Record<string, unknown>)) {
      assertOpenAiStrictJsonSchema(propSchema, `${path}.properties.${key}`);
    }
  }

  if (schema.items !== undefined) {
    assertOpenAiStrictJsonSchema(schema.items, `${path}.items`);
  }

  if (Array.isArray(schema.anyOf)) {
    for (let i = 0; i < schema.anyOf.length; i += 1) {
      assertOpenAiStrictJsonSchema(schema.anyOf[i], `${path}.anyOf[${i}]`);
    }
  }

  if (schema.$defs !== undefined && typeof schema.$defs === "object" && schema.$defs !== null) {
    for (const [defName, defSchema] of Object.entries(schema.$defs as Record<string, unknown>)) {
      assertOpenAiStrictJsonSchema(defSchema, `${path}.$defs.${defName}`);
    }
  }
};

it("Friction #8: DreamConsolidationOutputSchema produces an OpenAI/Codex strict-compatible JSON Schema", () => {
  const jsonSchema = toJsonSchemaObject(ProjectDreamService.DreamConsolidationOutputSchema) as {
    readonly type: string;
    readonly additionalProperties: boolean;
    readonly required: ReadonlyArray<string>;
    readonly properties: {
      readonly updates: {
        readonly items: {
          readonly additionalProperties: boolean;
          readonly required: ReadonlyArray<string>;
          readonly properties: {
            readonly summary: unknown;
            readonly reason: unknown;
          };
        };
      };
    };
  };

  assertOpenAiStrictJsonSchema(jsonSchema);
  expect(jsonSchema.type).toBe("object");
  expect(jsonSchema.required).toEqual(["summary", "updates", "proposedTasks"]);
  expect(jsonSchema.properties.updates.items.required).toEqual([
    "relPath",
    "content",
    "summary",
    "reason",
  ]);
  expect(jsonSchema.properties.updates.items.properties.summary).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
  expect(jsonSchema.properties.updates.items.properties.reason).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});

it.effect(
  "Friction #8: null summary/reason updates decode cleanly and preserve existing file summary without writing 'null'",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-null-fields-",
        });
        const configuredSelection: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        };
        const rawLlmJson = JSON.stringify({
          summary: "Consolidated with nullable metadata fields",
          updates: [
            {
              relPath: "decisions.md",
              content:
                "# Architectural & Product Decisions\n\n- Keep strict JSON Schema outputs.\n",
              summary: null,
              reason: null,
            },
          ],
          proposedTasks: null,
        });

        const capturedPrompts: Array<string> = [];
        const mockTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: ((request) =>
            Effect.gen(function* () {
              expect(request.outputSchema).toBe(ProjectDreamService.DreamConsolidationOutputSchema);
              capturedPrompts.push(request.prompt);
              return yield* decodeDreamConsolidationReply(rawLlmJson).pipe(Effect.orDie);
            })) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });

        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(mockTextGeneration),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;

          const projectId = ProjectId.make("proj-dream-null-fields");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Decisions\n\n- Initial decision.\n",
            summary: "Authoritative architectural decisions log",
            actorKind: "user",
          });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: configuredSelection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          const run = yield* hub.triggerDream({ projectId });
          expect(run.status).toBe("completed");
          expect(run.changedPaths).toEqual(["decisions.md"]);
          expect(capturedPrompts[0]).toContain('"summary": string | null');
          expect(capturedPrompts[0]).toContain('"reason": string | null');

          const decisionsAfter = yield* memory.read(projectId, "decisions.md");
          expect(decisionsAfter.content).toContain("Keep strict JSON Schema outputs.");
          expect(decisionsAfter.summary).toBe("Authoritative architectural decisions log");
          expect(decisionsAfter.summary).not.toBe("null");

          const history = yield* memory.history(projectId, "decisions.md");
          expect(history[0]?.reason).toBe(`Dream consolidation (${run.id})`);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Friction #8: failed Dream run preserves underlying TextGenerationError detail in hub_dream_runs.error_message",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-error-detail-",
        });
        const configuredSelection: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        };
        const providerDetail =
          "Codex CLI command failed: Invalid schema for response_format: 'required' must include every key in properties";

        const mockTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: (() =>
            Effect.fail(
              new TextGenerationError({
                operation: "generatePrContent",
                detail: `${String.fromCharCode(27)}[31m${providerDetail}${String.fromCharCode(27)}[0m\n  extra context`,
              }),
            )) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });

        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(mockTextGeneration),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          const projectId = ProjectId.make("proj-dream-error-detail");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: configuredSelection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          const run = yield* hub.triggerDream({ projectId });
          expect(run.status).toBe("failed");
          expect(run.errorMessage).toBe(`dream.executor.llm: ${providerDetail} extra context`);

          const listed = yield* dreams.listRuns(projectId);
          expect(listed[0]?.errorMessage).toBe(run.errorMessage);
        }).pipe(Effect.provide(stack));

        // Also verify overly long provider diagnostics are sanitized and capped at 500 chars.
        const longDetail = `Codex CLI failed: ${"x".repeat(700)}`;
        const rootDirLong = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-error-cap-",
        });
        const mockLongError = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: (() =>
            Effect.fail(
              new TextGenerationError({
                operation: "generatePrContent",
                detail: longDetail,
              }),
            )) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });
        const stackLong = ProjectHubLayer.layerTest(rootDirLong).pipe(
          Layer.provide(mockLongError),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const projectId = ProjectId.make("proj-dream-error-cap");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: configuredSelection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          const run = yield* hub.triggerDream({ projectId });
          expect(run.status).toBe("failed");
          expect(run.errorMessage).not.toBeNull();
          expect(run.errorMessage!.startsWith("dream.executor.llm: Codex CLI failed:")).toBe(true);
          expect(run.errorMessage!.endsWith("...")).toBe(true);
          expect(run.errorMessage!.length).toBeLessThanOrEqual(500);
        }).pipe(Effect.provide(stackLong));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("T-306: preserves Open User Requests across dropped, truncated, fenced, indented, and budget-capped updates while allowing intact updates", () => {
  const prevWithFences = [
    "# Project Memory Index",
    "",
    "```md",
    "## Open User Requests",
    "- Fake heading inside a code fence must be ignored.",
    "```",
    "",
    "    ## Open User Requests",
    "    - 4-space indented code block heading must be ignored.",
    "",
    "   ## Open User Requests (Pinned Across Rotations) ##",
    "- [P0] Ship Dreaming v2 with zero DB migrations.",
    "~~~md",
    "## Not a section boundary inside tilde fence",
    "~~~",
    "### Sub-notes",
    "- Keep minimal 10-locale i18n diffs.",
    "",
    "## Next Section",
    "- Unrelated note.",
  ].join("\n");

  const extracted = ProjectDreamService.extractOpenUserRequestsBlock(prevWithFences);
  expect(extracted).not.toBeNull();
  expect(extracted!.body).toContain("[P0] Ship Dreaming v2 with zero DB migrations.");
  expect(extracted!.body).toContain("## Not a section boundary inside tilde fence");
  expect(extracted!.body).toContain("Keep minimal 10-locale i18n diffs.");
  expect(extracted!.body).not.toContain("Fake heading inside a code fence");
  expect(extracted!.body).not.toContain("4-space indented code block heading");
  expect(extracted!.body).not.toContain("Unrelated note.");

  // 1. Missing heading -> restored verbatim.
  const dropped = ProjectDreamService.preserveOpenUserRequestsInMemory(
    prevWithFences,
    "# Project Memory Index\n\n## Key Files\n- `decisions.md`\n",
  );
  expect(dropped.preserved).toBe(true);
  expect(dropped.content).toContain(extracted!.fullSection);

  // 2. Truncated heading (empty body or truncation suffix or strict prefix) -> restored verbatim.
  const emptySection = ProjectDreamService.preserveOpenUserRequestsInMemory(
    prevWithFences,
    "# Project Memory Index\n\n## Open User Requests\n\n## Key Files\n- `decisions.md`\n",
  );
  expect(emptySection.preserved).toBe(true);
  expect(emptySection.content).toContain("[P0] Ship Dreaming v2 with zero DB migrations.");

  const truncatedMarker = ProjectDreamService.preserveOpenUserRequestsInMemory(
    prevWithFences,
    "# Project Memory Index\n\n## Open User Requests\n- [P0] Ship Dreaming v2...\n...[truncated]\n",
  );
  expect(truncatedMarker.preserved).toBe(true);
  expect(truncatedMarker.content).toContain("Keep minimal 10-locale i18n diffs.");

  const simplePrev = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- Request A",
    "- Request B",
  ].join("\n");
  const strictPrefix = ProjectDreamService.preserveOpenUserRequestsInMemory(
    simplePrev,
    "# Project Memory Index\n\n## Open User Requests\n- Request A\n",
  );
  expect(strictPrefix.preserved).toBe(true);
  expect(strictPrefix.content).toContain("- Request B");

  // 3. Intact update -> kept intact without reverting to old content.
  const intactUpdate = ProjectDreamService.preserveOpenUserRequestsInMemory(
    simplePrev,
    "# Project Memory Index\n\n## Open User Requests\n- Request A\n- Request B (verified)\n- Request C\n",
  );
  expect(intactUpdate.preserved).toBe(false);
  expect(intactUpdate.content).toContain("- Request B (verified)");
  expect(intactUpdate.content).toContain("- Request C");

  // 4. Budget enforcement never truncates the pinned Open User Requests section.
  const largeIndex = `# Project Memory Index\n\n## Notes\n${"- Long note line about architecture.\n".repeat(40)}`;
  const budgeted = ProjectDreamService.enforceMemoryIndexBudgetPreservingOpenRequests(
    simplePrev,
    largeIndex,
    ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
  );
  expect(budgeted.preserved).toBe(true);
  expect(budgeted.content).toContain("## Open User Requests\n- Request A\n- Request B");
  expect(budgeted.content.length).toBeLessThanOrEqual(
    ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
  );
});

it.effect(
  "T-306: Dream run enforces Open User Requests invariant end-to-end when executor drops the section",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-dream-preserve-requests-",
        });
        const stack = ProjectHubLayer.layerTest(
          rootDir,
          undefined,
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Rewrote memory index without Open User Requests.",
                updates: [
                  {
                    relPath: "MEMORY.md",
                    content: "# Project Memory Index\n\n## Key Files\n- `decisions.md`\n",
                  },
                ],
              }),
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const projectId = ProjectId.make("proj-dream-preserve-requests");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: [
              "# Project Memory Index",
              "",
              "## Key Files",
              "- `decisions.md`",
              "",
              "## Open User Requests",
              "- Keep zero-migration invariant on ProjectHubDb.",
              "- Surface stale paths in Morning Brief.",
            ].join("\n"),
            actorKind: "coordinator",
          });

          const run = yield* hub.triggerDream({ projectId });
          expect(run.status).toBe("completed");
          expect(run.diagnostics?.preservedOpenUserRequests).toBe(true);

          const afterMemory = yield* memory.read(projectId, "MEMORY.md");
          expect(afterMemory.content).toContain("## Open User Requests");
          expect(afterMemory.content).toContain("Keep zero-migration invariant on ProjectHubDb.");
          expect(afterMemory.content).toContain("Surface stale paths in Morning Brief.");
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306: read-only code-drift checker detects missing repo paths, ignores non-repo noise, blocks symlink escapes, and surfaces drift in prompt, summary, and digest",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-drift-workspace-",
        });
        const outsideDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-drift-outside-",
        });
        const outsideSecret = path.join(outsideDir, "secret.txt");
        yield* nodeFs.writeFileString(outsideSecret, "do-not-expose");

        // Create real workspace files and an escaping symlink + an internal valid symlink.
        yield* nodeFs.makeDirectory(path.join(workspaceRoot, "apps/server/src/projectHub"), {
          recursive: true,
        });
        yield* nodeFs.makeDirectory(path.join(workspaceRoot, "docs/internals"), {
          recursive: true,
        });
        yield* nodeFs.writeFileString(
          path.join(workspaceRoot, "apps/server/src/projectHub/RealService.ts"),
          "export const ok = true;\n",
        );
        yield* nodeFs.writeFileString(
          path.join(workspaceRoot, "docs/internals/01_arch.md"),
          "# Arch\n",
        );
        yield* nodeFs.symlink(
          path.join(workspaceRoot, "docs/internals/01_arch.md"),
          path.join(workspaceRoot, "docs/arch-alias.md"),
        );
        yield* nodeFs.symlink(outsideSecret, path.join(workspaceRoot, "docs/escape-file.md"));
        yield* nodeFs.symlink(outsideDir, path.join(workspaceRoot, "docs/escape-dir"));

        // Direct extraction unit checks.
        const extracted = ProjectDreamCodeDrift.extractWorkspacePathCitations(
          [
            "See `apps/server/src/projectHub/RealService.ts:42` and [missing](packages/contracts/src/removed.ts#L10-L20).",
            "Ignore `https://github.com/t3/code/blob/main/apps/server/src/foo.ts`, `apps/server/src/*.ts`, `apps/server/src/<name>.ts`, `path/to/example.ts`, `local/remote`, `topics/arch.md`, `decisions/2026-11-28.md`.",
            "```ts",
            "// `apps/server/src/InsideCodeFence.ts` should be ignored",
            "```",
          ].join("\n"),
        );
        expect(extracted).toEqual([
          "apps/server/src/projectHub/RealService.ts",
          "packages/contracts/src/removed.ts",
        ]);

        // Direct containment checks.
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(
            workspaceRoot,
            "apps/server/src/projectHub/RealService.ts",
          ),
        ).toEqual({ status: "exists" });
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(
            workspaceRoot,
            "docs/arch-alias.md",
          ),
        ).toEqual({ status: "exists" });
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(
            workspaceRoot,
            "packages/contracts/src/removed.ts",
          ),
        ).toEqual({ status: "missing" });
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(
            workspaceRoot,
            "docs/escape-file.md",
          ),
        ).toEqual({ status: "escaped" });
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(
            workspaceRoot,
            "docs/escape-dir/secret.txt",
          ),
        ).toEqual({ status: "escaped" });
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(
            workspaceRoot,
            "../../etc/passwd",
          ),
        ).toEqual({ status: "invalid" });
        expect(
          yield* ProjectDreamCodeDrift.verifyWorkspaceRelativePath(workspaceRoot, "/etc/passwd"),
        ).toEqual({ status: "invalid" });

        // End-to-end Dream run with ProjectService providing workspaceRoot.
        const hubRoot = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-drift-hub-",
        });
        const projectId = ProjectId.make("proj-dream-drift");
        const capturedInputs: Array<ProjectDreamService.ProjectDreamInput> = [];

        const mockProjectService = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id,
                    title: "Drift Test",
                    workspaceRoot,
                    trackedFolders: [],
                    scripts: [],
                    createdAt: "2026-11-28T00:00:00.000Z" as never,
                    updatedAt: "2026-11-28T00:00:00.000Z" as never,
                    deletedAt: null,
                  } as never)
                : Option.none(),
            ),
        });

        const stack = ProjectHubLayer.layerTest(
          hubRoot,
          undefined,
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: (input) =>
              Effect.sync(() => {
                capturedInputs.push(input);
                return {
                  summary: "Heuristic fallback run completed.",
                  updates: [],
                };
              }),
          }),
        ).pipe(
          Layer.provide(mockProjectService),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: [
              "# Project Memory Index",
              "- Valid: `apps/server/src/projectHub/RealService.ts`",
              "- Valid alias: `docs/arch-alias.md`",
              "- Missing: `apps/server/src/projectHub/DeletedService.ts`",
              "- Escape: `docs/escape-file.md`",
            ].join("\n"),
            actorKind: "coordinator",
          });
          yield* memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Decisions\n- Migrated `scripts/retired-tool.sh`.\n",
            actorKind: "coordinator",
          });

          const run = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
            nowIso: "2026-11-28T03:00:00.000Z",
          });
          expect(run.status).toBe("completed");

          // Input prompt payload received exact stale/escaped paths (never the external target!).
          expect(capturedInputs).toHaveLength(1);
          const inputDriftPaths = (capturedInputs[0]?.codeDriftFindings ?? []).map(
            (f) => f.citedPath,
          );
          expect(inputDriftPaths).toEqual([
            "apps/server/src/projectHub/DeletedService.ts",
            "docs/escape-file.md",
            "scripts/retired-tool.sh",
          ]);
          expect(run.summary).not.toContain(outsideSecret);
          expect(run.summary).toContain("apps/server/src/projectHub/DeletedService.ts");
          expect(run.diagnostics?.codeDriftCount).toBe(3);
          expect(run.diagnostics?.codeDriftPaths).toEqual(inputDriftPaths);

          // Morning Brief digest Outbox message surfaces the stale paths too.
          const outboxMessages = yield* outbox.list(projectId);
          expect(outboxMessages).toHaveLength(1);
          expect(outboxMessages[0]?.level).toBe("digest");
          expect(outboxMessages[0]?.title).toBe("Nightly Dream Brief");
          expect(outboxMessages[0]?.body).toContain("apps/server/src/projectHub/DeletedService.ts");
          expect(outboxMessages[0]?.body).not.toContain(outsideSecret);

          // Persisted diagnostics survive listRuns hydration.
          const listed = yield* dreams.listRuns(projectId);
          expect(listed[0]?.diagnostics?.codeDriftCount).toBe(3);
          expect(listed[0]?.diagnostics?.codeDriftPaths).toEqual(inputDriftPaths);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306: Nightly/Morning Brief digests stay silent on quiet runs, wait quietly during T-311 Quiet Hours, deduplicate per day, and surface in Catch-Up Brief",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-brief-quiet-hours-",
        });
        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;

          const projectId = ProjectId.make("proj-dream-brief");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            attentionPolicy: {
              mode: "balanced",
              digestIntervalMinutes: 60,
              dedupeWindowMinutes: 60,
              quietHours: {
                enabled: true,
                startHour: 22,
                endHour: 7,
                timezone: "UTC",
              },
            },
          });

          // 1. Quiet Dream run (no tasks/episodic/artifacts/drift) emits ZERO outbox messages.
          yield* TestClock.setTime(Date.parse("2026-11-28T02:30:00.000Z"));
          const quietRun = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
          });
          expect(quietRun.status).toBe("completed");
          expect(quietRun.changedPaths).toEqual([]);
          expect(quietRun.diagnostics?.briefOutboxMessageId).toBeNull();
          expect(yield* outbox.list(projectId)).toHaveLength(0);

          // 2. Meaningful 03:00 overnight scheduled Dream emits a single pending digest deferred to 07:00 UTC.
          yield* TestClock.setTime(Date.parse("2026-11-28T02:45:00.000Z"));
          const task = yield* board.createTask({
            projectId,
            title: "Ship overnight benchmark pipeline",
          });
          const claimed = yield* board.claimTask({ projectId, taskId: task.id });
          yield* board.completeTask({
            projectId,
            taskId: task.id,
            leaseToken: claimed!.leaseToken,
            resultSummary: "Benchmarks ran with 0 regressions.",
          });

          yield* TestClock.setTime(Date.parse("2026-11-28T03:00:00.000Z"));
          const overnightRun = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
          });
          expect(overnightRun.status).toBe("completed");
          expect(overnightRun.changedPaths.length).toBeGreaterThan(0);
          expect(overnightRun.diagnostics?.briefOutboxMessageId).not.toBeNull();

          const afterFirst = yield* outbox.list(projectId);
          expect(afterFirst).toHaveLength(1);
          expect(afterFirst[0]?.level).toBe("digest");
          expect(afterFirst[0]?.status).toBe("pending");
          expect(afterFirst[0]?.title).toBe("Nightly Dream Brief");
          expect(afterFirst[0]?.deliverAfter).toBe("2026-11-28T07:00:00.000Z");
          expect(afterFirst[0]?.dedupeKey).toBe("dream:brief:2026-11-28");

          // 3. Second Dream run on the same night while first brief is pending coalesces new findings
          // into the existing pending brief instead of dropping them or emitting a second brief.
          yield* TestClock.setTime(Date.parse("2026-11-28T03:15:00.000Z"));
          const task2 = yield* board.createTask({
            projectId,
            title: "Second overnight cleanup",
          });
          const claimed2 = yield* board.claimTask({ projectId, taskId: task2.id });
          yield* board.completeTask({
            projectId,
            taskId: task2.id,
            leaseToken: claimed2!.leaseToken,
            resultSummary: "Cleaned temp artifacts.",
          });

          yield* TestClock.setTime(Date.parse("2026-11-28T03:30:00.000Z"));
          const repeatRun = yield* dreams.triggerDream({
            projectId,
            trigger: "idle",
          });
          expect(repeatRun.status).toBe("completed");
          expect(repeatRun.diagnostics?.briefOutboxMessageId).toBe(afterFirst[0]?.id);

          const allOutbox = yield* outbox.list(projectId);
          const pendingDigests = allOutbox.filter((m) => m.status === "pending");
          const suppressedDigests = allOutbox.filter((m) => m.status === "suppressed");
          expect(pendingDigests).toHaveLength(1);
          expect(suppressedDigests).toHaveLength(0);
          expect(pendingDigests[0]?.id).toBe(afterFirst[0]?.id);
          expect(pendingDigests[0]?.body).toContain("1 completed task(s)");

          // 4. At 07:30 UTC (after Quiet Hours end), flushing delivers the single coalesced brief cleanly.
          yield* TestClock.setTime(Date.parse("2026-11-28T07:30:00.000Z"));
          const flushed = yield* outbox.flushPendingDigests("2026-11-28T07:30:00.000Z", projectId);
          expect(flushed.deliveredDigestBatches).toBe(1);
          expect(flushed.deliveredMessages).toHaveLength(1);
          expect(flushed.deliveredMessages[0]?.title).toBe("Nightly Dream Brief");
          expect(flushed.deliveredMessages[0]?.status).toBe("delivered");

          // 4b. A third Dream run > 60 minutes later on the SAME UTC date is suppressed (full-day dedupe).
          yield* TestClock.setTime(Date.parse("2026-11-28T10:15:00.000Z"));
          const taskSameDayLate = yield* board.createTask({
            projectId,
            title: "Late morning same-day task",
          });
          const claimedLate = yield* board.claimTask({ projectId, taskId: taskSameDayLate.id });
          yield* board.completeTask({
            projectId,
            taskId: taskSameDayLate.id,
            leaseToken: claimedLate!.leaseToken,
            resultSummary: "Same-day follow-up completed.",
          });
          yield* TestClock.setTime(Date.parse("2026-11-28T10:30:00.000Z"));
          const lateSameDayRun = yield* dreams.triggerDream({
            projectId,
            trigger: "idle",
          });
          expect(lateSameDayRun.status).toBe("completed");
          expect(lateSameDayRun.diagnostics?.briefOutboxMessageId).toBeNull();
          const afterLateRun = yield* outbox.list(projectId);
          expect(afterLateRun.filter((m) => m.status === "delivered")).toHaveLength(1);
          expect(afterLateRun.filter((m) => m.status === "pending")).toHaveLength(0);
          expect(afterLateRun.filter((m) => m.status === "suppressed")).toHaveLength(1);

          // 5. Verify T-311 acknowledgeUserVisit surfaces coalesced pending Dream brief inside Catch-Up Brief.
          yield* hub.updateConfig({
            projectId,
            attentionPolicy: {
              dndEnabled: true,
              dndPausedUntil: null,
            },
          });
          yield* TestClock.setTime(Date.parse("2026-11-29T03:00:00.000Z"));
          const task3 = yield* board.createTask({
            projectId,
            title: "Morning polish under DND",
          });
          const claimed3 = yield* board.claimTask({ projectId, taskId: task3.id });
          yield* board.completeTask({
            projectId,
            taskId: task3.id,
            leaseToken: claimed3!.leaseToken,
            resultSummary: "Polished badges.",
          });
          yield* TestClock.setTime(Date.parse("2026-11-29T03:10:00.000Z"));
          const dndRun = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
          });
          expect(dndRun.status).toBe("completed");

          yield* TestClock.setTime(Date.parse("2026-11-29T04:00:00.000Z"));
          const task4 = yield* board.createTask({
            projectId,
            title: "Second DND milestone",
          });
          const claimed4 = yield* board.claimTask({ projectId, taskId: task4.id });
          yield* board.completeTask({
            projectId,
            taskId: task4.id,
            leaseToken: claimed4!.leaseToken,
            resultSummary: "Added second DND update.",
          });
          yield* TestClock.setTime(Date.parse("2026-11-29T04:10:00.000Z"));
          const dndRun2 = yield* dreams.triggerDream({
            projectId,
            trigger: "idle",
          });
          expect(dndRun2.status).toBe("completed");
          expect(dndRun2.diagnostics?.briefOutboxMessageId).toBe(
            dndRun.diagnostics?.briefOutboxMessageId,
          );

          yield* TestClock.setTime(Date.parse("2026-11-29T08:00:00.000Z"));
          const visit = yield* hub.acknowledgeUserVisit({ projectId });
          expect(visit.wasSuppressed).toBe(true);
          expect(visit.brief).not.toBeNull();
          const dreamBriefs = visit.brief!.unreadOutbox.filter(
            (item) => item.title === "Nightly Dream Brief",
          );
          expect(dreamBriefs).toHaveLength(1);
          expect(dreamBriefs[0]?.body).toContain("Memory updated");
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306: weekly episodic rollups condense daily logs older than 7 days without deleting raw history and revert cleanly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-weekly-rollup-",
        });
        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          const projectId = ProjectId.make("proj-dream-weekly");
          yield* hub.enable({ projectId, createCoordinatorThread: false });

          // Two daily files from 2026-W46 (> 7 days before 2026-11-28) and one recent daily file (< 7 days).
          yield* memory.write({
            projectId,
            relPath: "episodic/2026-11-10.md",
            content: "# 2026-11-10\n- Shipped initial SQLite WAL layer.\n",
            actorKind: "coordinator",
          });
          yield* memory.write({
            projectId,
            relPath: "episodic/2026-11-12.md",
            content: "# 2026-11-12\n- Benchmarked memory search latency.\n",
            actorKind: "coordinator",
          });
          yield* memory.write({
            projectId,
            relPath: "episodic/2026-11-25.md",
            content: "# 2026-11-25\n- Recent log stays unrolled.\n",
            actorKind: "coordinator",
          });

          const run1 = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
            nowIso: "2026-11-28T03:00:00.000Z",
          });
          expect(run1.status).toBe("completed");
          expect(run1.diagnostics?.weeklyRollupPaths).toEqual(["episodic/weekly/2026-W46.md"]);
          expect(run1.changedPaths).toContain("episodic/weekly/2026-W46.md");

          const weeklyFile = yield* memory.read(projectId, "episodic/weekly/2026-W46.md");
          expect(weeklyFile.content).toContain("Weekly Episodic Rollup (2026-W46)");
          expect(weeklyFile.content).toContain("Shipped initial SQLite WAL layer.");
          expect(weeklyFile.content).toContain("Benchmarked memory search latency.");
          expect(weeklyFile.content).not.toContain("Recent log stays unrolled.");

          // Raw daily files are NEVER deleted!
          expect((yield* memory.read(projectId, "episodic/2026-11-10.md")).content).toContain(
            "Shipped initial SQLite WAL layer.",
          );
          expect((yield* memory.read(projectId, "episodic/2026-11-12.md")).content).toContain(
            "Benchmarked memory search latency.",
          );

          // Second run with no changes is idempotent (does not rewrite the weekly rollup).
          const run2 = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
            nowIso: "2026-11-28T04:00:00.000Z",
          });
          expect(run2.status).toBe("completed");
          expect(run2.diagnostics?.weeklyRollupPaths).toEqual([]);

          // Reverting run1 removes the created weekly rollup cleanly while preserving raw daily files.
          const reverted = yield* dreams.revertDreamRun({ projectId, dreamRunId: run1.id });
          expect(reverted.status).toBe("reverted");
          const filesAfterRevert = yield* memory.list(projectId);
          expect(
            filesAfterRevert.some((file) => file.relPath === "episodic/weekly/2026-W46.md"),
          ).toBe(false);
          expect(filesAfterRevert.some((file) => file.relPath === "episodic/2026-11-10.md")).toBe(
            true,
          );
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306: Dream task proposals are capped at 3, deduplicated against open/canceled dream tasks, created in waiting status with zero auto-claim and zero Coordinator wake",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-proposed-tasks-",
        });
        const dispatchedPrompts: Array<{ projectId: string; prompt: string }> = [];
        const stack = ProjectHubLayer.layerTest(
          rootDir,
          Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
            wakeCoordinator: ({ projectId, prompt }) =>
              Effect.sync(() => {
                dispatchedPrompts.push({ projectId, prompt });
                return { runId: RunId.make(`run-${dispatchedPrompts.length}`) };
              }),
          }),
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Identified candidate follow-up improvements.",
                updates: [],
                proposedTasks: [
                  {
                    title: "Existing Open Task!",
                    description: "Duplicates an existing ready task by slug.",
                  },
                  {
                    title: "Audit memory retention policy",
                    description: "Review episodic retention limits.",
                    labels: ["area=memory"],
                  },
                  {
                    title: "audit memory retention policy",
                    description: "Duplicate inside the same Dream batch.",
                  },
                  {
                    title: "Add benchmark regression check",
                    description: "Verify latency bounds.",
                  },
                  {
                    title: "Document dream diagnostics",
                    description: "Keep runbook up to date.",
                  },
                  {
                    title: "Fourth task beyond cap",
                    description: "Must be skipped by MAX_PROPOSED_TASKS_PER_RUN = 3.",
                  },
                ],
              }),
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          const projectId = ProjectId.make("proj-dream-proposals");
          yield* hub.enable({ projectId, createCoordinatorThread: false });

          // Seed an existing open task whose slug collides with "Existing Open Task!".
          const existingOpen = yield* board.createTask({
            projectId,
            title: "existing open task",
          });
          // Claim existingOpen so we can also test claimTask() won't auto-claim dream proposals.
          yield* board.claimTask({ projectId, taskId: existingOpen.id });

          const run1 = yield* dreams.triggerDream({
            projectId,
            trigger: "idle",
            nowIso: "2026-11-28T10:00:00.000Z",
          });
          expect(run1.status).toBe("completed");
          expect(run1.diagnostics?.proposedTaskCount).toBe(3);

          const tasks = yield* board.listTasks(projectId);
          const proposed = tasks.filter((task) =>
            task.labels.includes(ProjectDreamService.DREAM_PROPOSED_TASK_LABEL),
          );
          expect(proposed.map((task) => task.title)).toEqual([
            "Audit memory retention policy",
            "Add benchmark regression check",
            "Document dream diagnostics",
          ]);
          for (const task of proposed) {
            expect(task.status).toBe("waiting");
            expect(task.priority).toBe(ProjectDreamService.DREAM_PROPOSED_TASK_PRIORITY);
            expect(task.labels).toContain("proposed-by=dream");
          }

          // Workers calling claimTask() MUST NOT auto-claim waiting Dream proposals.
          expect(yield* board.claimTask({ projectId })).toBeNull();
          // Zero Coordinator wakes and zero urgent alerts!
          expect(dispatchedPrompts).toHaveLength(0);
          const urgentOutbox = (yield* outbox.list(projectId)).filter((m) => m.level === "urgent");
          expect(urgentOutbox).toHaveLength(0);

          // Cancel one proposed task and rerun Dream: canceled Dream proposals must NOT be re-suggested!
          yield* board.updateTask({
            projectId,
            taskId: proposed[0]!.id,
            status: "canceled",
            force: true,
          });
          const run2 = yield* dreams.triggerDream({
            projectId,
            trigger: "idle",
            nowIso: "2026-11-28T12:00:00.000Z",
          });
          // Only "Fourth task beyond cap" is newly eligible; the 3 prior slugs (including canceled) stay deduped!
          expect(run2.diagnostics?.proposedTaskCount).toBe(1);
          const allProposed = (yield* board.listTasks(projectId)).filter((task) =>
            task.labels.includes(ProjectDreamService.DREAM_PROPOSED_TASK_LABEL),
          );
          expect(allProposed.map((task) => task.title)).toContain("Fourth task beyond cap");
          expect(
            allProposed.filter((task) => task.title === "Audit memory retention policy"),
          ).toHaveLength(1);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306: failed Dream runs redact secrets and record actionable structured error diagnostics hydrated via listRuns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-error-diagnostics-",
        });
        const selection: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        };

        // Direct classifier coverage across categories.
        expect(
          ProjectDreamService.classifyDreamErrorDiagnostic(
            "dream.executor.llm: 401 Unauthorized invalid api_key",
            selection,
          )?.category,
        ).toBe("auth");
        expect(
          ProjectDreamService.classifyDreamErrorDiagnostic(
            "dream.executor.llm: Invalid schema for response_format",
            selection,
          )?.category,
        ).toBe("schema");
        expect(
          ProjectDreamService.classifyDreamErrorDiagnostic(
            "dream.executor.llm: Request timed out after 30s",
            selection,
          )?.category,
        ).toBe("timeout");
        expect(
          ProjectDreamService.classifyDreamErrorDiagnostic(
            "dream.executor.llm: 429 rate limit exceeded",
            selection,
          )?.category,
        ).toBe("rate_limit");
        expect(
          ProjectDreamService.classifyDreamErrorDiagnostic(
            "dream.executor.llm: model 'gpt-legacy' not found (404)",
            selection,
          )?.category,
        ).toBe("model_unavailable");
        expect(
          ProjectDreamService.classifyDreamErrorDiagnostic(
            "dream.executor.llm: OpenAI is off. Turn it on in Settings → Providers.",
            selection,
          )?.category,
        ).toBe("provider_unavailable");

        // Secret redaction check on live failed Dream run.
        const mockAuthFailure = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: (() =>
            Effect.fail(
              new TextGenerationError({
                operation: "generatePrContent",
                detail:
                  "401 Unauthorized with Authorization: Bearer super_secret_token_999 and api_key=sk-proj-secretvalue1234567890",
              }),
            )) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });

        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(mockAuthFailure),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const projectId = ProjectId.make("proj-dream-secret-redact");

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: selection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          const failedRun = yield* hub.triggerDream({ projectId });
          expect(failedRun.status).toBe("failed");
          expect(failedRun.errorMessage).not.toContain("super_secret_token_999");
          expect(failedRun.errorMessage).not.toContain("sk-proj-secretvalue1234567890");
          expect(failedRun.errorMessage).toContain("[REDACTED]");
          expect(failedRun.diagnostics?.error).toEqual({
            provider: "codex",
            model: "gpt-5.3-codex",
            stage: "llm_generation",
            category: "auth",
            hint: "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
          });

          const listed = yield* dreams.listRuns(projectId);
          expect(listed[0]?.diagnostics?.error).toEqual(failedRun.diagnostics?.error);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("T-306 Round 1 (#1): repairs rewritten Open User Requests checklists that drop items and closes unclosed fences before appending under budget", () => {
  const prev = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- [ ] Keep zero-migration invariant on ProjectHubDb.",
    "- [ ] Surface stale code paths in Morning Brief.",
    "- [ ] Keep 10-locale i18n diffs minimal.",
  ].join("\n");

  // 1. Rewritten checklist drops the middle item while adding longer new items (not a prefix!).
  const rewrittenDroppingMiddle = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- [ ] Keep zero-migration invariant on ProjectHubDb.",
    "- [ ] Keep 10-locale i18n diffs minimal.",
    "- [ ] Brand new expanded checklist item that makes the body strictly longer than before.",
  ].join("\n");
  const repairedChecklist = ProjectDreamService.preserveOpenUserRequestsInMemory(
    prev,
    rewrittenDroppingMiddle,
  );
  expect(repairedChecklist.preserved).toBe(true);
  const extractedChecklist = ProjectDreamService.extractOpenUserRequestsBlock(
    repairedChecklist.content,
  );
  expect(extractedChecklist).not.toBeNull();
  expect(extractedChecklist!.body).toContain("Keep zero-migration invariant on ProjectHubDb.");
  expect(extractedChecklist!.body).toContain("Surface stale code paths in Morning Brief.");
  expect(extractedChecklist!.body).toContain("Keep 10-locale i18n diffs minimal.");

  // 2. Unclosed backtick fence in consolidated body must be closed before appending pinned section.
  const unclosedBacktick = [
    "# Project Memory Index",
    "",
    "```ts",
    "const brokenFenceWithoutClose = true;",
    "## Open User Requests",
    "- swallowed inside fence",
  ].join("\n");
  const fixedBacktick = ProjectDreamService.enforceMemoryIndexBudgetPreservingOpenRequests(
    prev,
    unclosedBacktick,
    ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
  );
  expect(fixedBacktick.preserved).toBe(true);
  const extractedAfterBacktick = ProjectDreamService.extractOpenUserRequestsBlock(
    fixedBacktick.content,
  );
  expect(extractedAfterBacktick).not.toBeNull();
  expect(extractedAfterBacktick!.body).toContain("Surface stale code paths in Morning Brief.");

  // 3. Budget cap cutting through an otherwise-valid tilde code fence must close the fence so the
  // appended pinned section stays extractable and within budget.
  const largeWithTildeFence = [
    "# Project Memory Index",
    "",
    "~~~~md",
    ...Array.from({ length: 40 }, (_, i) => `Long fenced line ${i}: ${"x".repeat(35)}`),
    "~~~~",
  ].join("\n");
  const fixedBudgetFence = ProjectDreamService.enforceMemoryIndexBudgetPreservingOpenRequests(
    prev,
    largeWithTildeFence,
    ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
  );
  expect(fixedBudgetFence.preserved).toBe(true);
  expect(fixedBudgetFence.content.length).toBeLessThanOrEqual(
    ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
  );
  const extractedAfterBudget = ProjectDreamService.extractOpenUserRequestsBlock(
    fixedBudgetFence.content,
  );
  expect(extractedAfterBudget).not.toBeNull();
  expect(extractedAfterBudget!.body).toContain("Keep zero-migration invariant on ProjectHubDb.");
  expect(extractedAfterBudget!.body).toContain("Surface stale code paths in Morning Brief.");
  expect(extractedAfterBudget!.body).toContain("Keep 10-locale i18n diffs minimal.");
});

it.effect(
  "T-306 Round 1 (#2): redacts JSON-quoted credentials on write and sanitizes legacy unsanitized error_message rows on read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-json-secret-redact-",
        });
        const selection: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        };
        const mockJsonSecretFailure = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: (() =>
            Effect.fail(
              new TextGenerationError({
                operation: "generatePrContent",
                detail:
                  '401 Unauthorized {"api_key": "json_secret_111", "apiKey": "camel_secret_222", "token": "tok_secret_333", "access_token": "acc_secret_444", "authorization": "Bearer bearer_secret_555", "password": "pw_secret_666", "secret": "raw_secret_777"}',
              }),
            )) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });

        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(mockJsonSecretFailure),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const db = yield* ProjectHubDb.ProjectHubDb;
          const projectId = ProjectId.make("proj-dream-json-secrets");

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: selection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          const failedRun = yield* hub.triggerDream({ projectId });
          expect(failedRun.status).toBe("failed");
          for (const leaked of [
            "json_secret_111",
            "camel_secret_222",
            "tok_secret_333",
            "acc_secret_444",
            "bearer_secret_555",
            "pw_secret_666",
            "raw_secret_777",
          ]) {
            expect(failedRun.errorMessage).not.toContain(leaked);
          }
          expect(failedRun.errorMessage).toContain("[REDACTED]");

          // Insert a legacy unsanitized row directly in SQLite and verify listRuns sanitizes it on read.
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
            ) VALUES (
              'dream-legacy-secret-row',
              ${projectId},
              'manual',
              'failed',
              NULL,
              '',
              '[]',
              '[]',
              '401 failed {"apiKey": "legacy_leaked_key_999", "access_token": "legacy_acc_888"}',
              '2026-11-28T01:00:00.000Z',
              '2026-11-28T01:00:01.000Z',
              NULL
            )
          `;

          const listed = yield* dreams.listRuns(projectId, 10);
          const legacyRun = listed.find((run) => run.id === "dream-legacy-secret-row");
          expect(legacyRun).toBeDefined();
          expect(legacyRun?.errorMessage).not.toContain("legacy_leaked_key_999");
          expect(legacyRun?.errorMessage).not.toContain("legacy_acc_888");
          expect(legacyRun?.errorMessage).toContain("[REDACTED]");
          expect(legacyRun?.diagnostics?.error?.category).toBe("auth");
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 Round 1 (#3): Git HEAD code-drift ignores untracked files, avoids false positives on local deletions, checks root-level repo files, and filters arbitrary-root links",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gitRepo = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-git-head-drift-",
        });

        const runGit = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make("git", ["-C", gitRepo, ...args], {
                  shell: false,
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                }),
              );
              const code = yield* child.exitCode;
              expect(Number(code)).toBe(0);
            }),
          );

        yield* runGit(["init"]);
        yield* runGit(["config", "user.email", "dream-test@example.com"]);
        yield* runGit(["config", "user.name", "Dream Test"]);

        // Committed files in HEAD (including root-level repo files).
        yield* nodeFs.makeDirectory(path.join(gitRepo, "apps/server/src"), { recursive: true });
        yield* nodeFs.writeFileString(path.join(gitRepo, "AGENTS.md"), "# Agents\n");
        yield* nodeFs.writeFileString(path.join(gitRepo, "README.md"), "# Readme\n");
        yield* nodeFs.writeFileString(path.join(gitRepo, "package.json"), "{}\n");
        yield* nodeFs.writeFileString(
          path.join(gitRepo, "apps/server/src/CommittedService.ts"),
          "export const v = 1;\n",
        );
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "initial commit"]);

        // 1. Delete a committed file locally on disk (uncommitted deletion) -> MUST NOT be a false positive!
        yield* nodeFs.remove(path.join(gitRepo, "apps/server/src/CommittedService.ts"));
        yield* nodeFs.remove(path.join(gitRepo, "README.md"));

        // 2. Create an untracked file on disk (not in HEAD) -> MUST NOT hide a stale citation!
        yield* nodeFs.writeFileString(
          path.join(gitRepo, "apps/server/src/UntrackedOnly.ts"),
          "export const untracked = true;\n",
        );

        const findings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "MEMORY.md",
              content: [
                "# Project Memory Index",
                "- Memory internal refs must be ignored: `INSTRUCTIONS.md`, `decisions.md`, `MEMORY.md`.",
                "- Committed root files (exist in HEAD even if README.md deleted locally): `AGENTS.md`, `README.md`, `package.json`.",
                "- Missing root files (not in HEAD): `TRADEMARK.md`, [Security](SECURITY.md#reporting).",
                "- Committed nested file deleted locally (exists in HEAD): `apps/server/src/CommittedService.ts`.",
                "- Untracked file only on disk (missing in HEAD): `apps/server/src/UntrackedOnly.ts`.",
                "- Non-repo / arbitrary-root links & identifiers must be ignored: `Effect.gen`, `app.t3.codes`, [ext](github.com/org/repo.ts), [noise](arbitrary-root/guide.md), `@t3tools/contracts/src/foo.ts`.",
              ].join("\n"),
            },
          ],
        });

        expect(findings.map((finding) => finding.citedPath)).toEqual([
          "SECURITY.md",
          "TRADEMARK.md",
          "apps/server/src/UntrackedOnly.ts",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 Round 1 (#5): reserves episodic/weekly/ namespace exclusively for the deterministic bounded rollup writer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-weekly-namespace-",
        });
        const stack = ProjectHubLayer.layerTest(
          rootDir,
          undefined,
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Attempted to write custom weekly rollups beyond cap.",
                updates: [
                  // Model tries to preempt canonical 2026-W46 rollup (mixed case) and write 5 extra weekly files.
                  {
                    relPath: "EPISODIC/WEEKLY/2026-W46.md",
                    content: "# Model forged rollup\n",
                  },
                  { relPath: "episodic/weekly/2026-W01.md", content: "# Forged 1\n" },
                  { relPath: "episodic/weekly/2026-W02.md", content: "# Forged 2\n" },
                  { relPath: "episodic/weekly/2026-W03.md", content: "# Forged 3\n" },
                  { relPath: "episodic/weekly/2026-W04.md", content: "# Forged 4\n" },
                  { relPath: "episodic/weekly/2026-W05.md", content: "# Forged 5\n" },
                  {
                    relPath: "decisions.md",
                    content: "# Decisions\n- Legitimate model update.\n",
                  },
                ],
              }),
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const projectId = ProjectId.make("proj-dream-weekly-reserved");

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* memory.write({
            projectId,
            relPath: "episodic/2026-11-10.md",
            content: "# 2026-11-10\n- Canonical daily note for W46.\n",
            actorKind: "coordinator",
          });

          const run = yield* dreams.triggerDream({
            projectId,
            trigger: "scheduled",
            nowIso: "2026-11-28T03:00:00.000Z",
          });
          expect(run.status).toBe("completed");
          expect(run.diagnostics?.weeklyRollupPaths).toEqual(["episodic/weekly/2026-W46.md"]);
          expect(run.changedPaths).toContain("decisions.md");
          expect(run.changedPaths).toContain("episodic/weekly/2026-W46.md");
          expect(run.changedPaths).not.toContain("episodic/weekly/2026-W01.md");

          const w46 = yield* memory.read(projectId, "episodic/weekly/2026-W46.md");
          expect(w46.content).toContain("Weekly Episodic Rollup (2026-W46)");
          expect(w46.content).toContain("Canonical daily note for W46.");
          expect(w46.content).not.toContain("Model forged rollup");

          const allFiles = yield* memory.list(projectId);
          const weeklyFiles = allFiles.filter((file) =>
            file.relPath.toLowerCase().startsWith("episodic/weekly/"),
          );
          expect(weeklyFiles.map((file) => file.relPath)).toEqual(["episodic/weekly/2026-W46.md"]);
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 Round 1 (#6): fails closed when board task lookup fails and never leaves orphaned proposals if Dream completion fails",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;

        // Part A: Board listTasks failure during proposal dedupe fails closed (skips proposal creation).
        const rootDirLookup = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-proposal-lookup-fail-",
        });
        const baseStackA = ProjectHubLayer.layerTest(
          rootDirLookup,
          undefined,
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Proposed a follow-up task.",
                updates: [],
                proposedTasks: [
                  {
                    title: "Existing open task that must not be duplicated",
                    description: "Should be skipped when board lookup fails.",
                  },
                ],
              }),
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const realBoard = yield* ProjectBoardService.ProjectBoardService;
          const projectId = ProjectId.make("proj-dream-lookup-fail");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* realBoard.createTask({
            projectId,
            title: "Existing open task that must not be duplicated",
          });

          let listCalls = 0;
          const failingBoard = ProjectBoardService.ProjectBoardService.of({
            ...realBoard,
            listTasks: (pid, filter) => {
              listCalls += 1;
              // Call 1 gathers completed tasks (filter.status === "completed"); call 2 is proposal dedupe (no filter).
              if (filter === undefined) {
                return Effect.fail(
                  new ProjectHubStorageError({
                    operation: "board.listTasks",
                    cause: new Error("simulated board lookup failure"),
                  }),
                );
              }
              return realBoard.listTasks(pid, filter);
            },
          });

          const dreamCtx = yield* Layer.build(
            Layer.fresh(ProjectDreamService.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ProjectBoardService.ProjectBoardService, failingBoard),
                  Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
                    consolidate: () =>
                      Effect.succeed({
                        summary: "Proposed a follow-up task.",
                        updates: [],
                        proposedTasks: [
                          {
                            title: "Existing open task that must not be duplicated",
                            description: "Should be skipped when board lookup fails.",
                          },
                        ],
                      }),
                  }),
                ),
              ),
            ),
          );
          const dreams = Context.get(dreamCtx, ProjectDreamService.ProjectDreamService);

          const run = yield* dreams.triggerDream({
            projectId,
            trigger: "manual",
            nowIso: "2026-11-28T10:00:00.000Z",
          });
          expect(listCalls).toBe(2);
          expect(run.status).toBe("completed");
          expect(run.diagnostics?.proposedTaskCount).toBe(0);

          const tasksAfter = yield* realBoard.listTasks(projectId);
          expect(
            tasksAfter.filter((task) =>
              task.labels.includes(ProjectDreamService.DREAM_PROPOSED_TASK_LABEL),
            ),
          ).toHaveLength(0);
          expect(tasksAfter).toHaveLength(1);
        }).pipe(Effect.provide(baseStackA));

        // Part B: If hub_dream_runs completion fails, rollback marks run failed with ZERO orphaned proposals.
        const rootDirCommit = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-proposal-commit-fail-",
        });
        const stackB = ProjectHubLayer.layerTest(
          rootDirCommit,
          undefined,
          undefined,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
            consolidate: () =>
              Effect.succeed({
                summary: "Updates and proposed tasks.",
                updates: [
                  {
                    relPath: "decisions.md",
                    content: "# Decisions\n- Transient update before completion failure.\n",
                  },
                ],
                proposedTasks: [
                  {
                    title: "Orphan candidate task",
                    description: "Must never be created when dream completion fails.",
                  },
                ],
              }),
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const db = yield* ProjectHubDb.ProjectHubDb;
          const projectId = ProjectId.make("proj-dream-commit-fail");
          yield* hub.enable({ projectId, createCoordinatorThread: false });

          // Inject a SQLite trigger that aborts marking any Dream run as completed.
          yield* db.sql`
            CREATE TRIGGER abort_dream_complete
            BEFORE UPDATE OF status ON hub_dream_runs
            WHEN NEW.status = 'completed'
            BEGIN
              SELECT RAISE(ABORT, 'simulated dream completion commit failure');
            END
          `;

          const failedExit = yield* dreams
            .triggerDream({
              projectId,
              trigger: "manual",
              nowIso: "2026-11-28T11:00:00.000Z",
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(failedExit)).toBe(true);

          // Run rolled back to failed, and ZERO proposed-by=dream tasks exist on the Board!
          const runs = yield* dreams.listRuns(projectId);
          expect(runs[0]?.status).toBe("failed");
          const boardTasks = yield* board.listTasks(projectId);
          expect(
            boardTasks.filter((task) =>
              task.labels.includes(ProjectDreamService.DREAM_PROPOSED_TASK_LABEL),
            ),
          ).toHaveLength(0);
        }).pipe(Effect.provide(stackB));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("T-306 Round 2 (#1): rejects pinned Open User Requests wrapped inside tilde or backtick code fences and restores real rendered checklist items", () => {
  const prev = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- [ ] Keep zero-migration invariant on ProjectHubDb.",
    "- [ ] Surface stale code paths in Morning Brief.",
    "- [ ] Keep 10-locale i18n diffs minimal.",
  ].join("\n");

  const tildeFencedCandidate = [
    "# Project Memory Index",
    "",
    "## Summary",
    "- Consolidated notes.",
    "",
    "## Open User Requests",
    "~~~md",
    "- [ ] Keep zero-migration invariant on ProjectHubDb.",
    "- [ ] Surface stale code paths in Morning Brief.",
    "- [ ] Keep 10-locale i18n diffs minimal.",
    "~~~",
  ].join("\n");

  const backtickFencedCandidate = [
    "# Project Memory Index",
    "",
    "## Summary",
    "- Consolidated notes.",
    "",
    "## Open User Requests",
    "   ````markdown",
    "- [ ] Keep zero-migration invariant on ProjectHubDb.",
    "- [ ] Surface stale code paths in Morning Brief.",
    "- [ ] Keep 10-locale i18n diffs minimal.",
    "   ````",
  ].join("\n");

  const orderedListNestedFenceCandidate = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "1. Archived requests:",
    "    ```md",
    "    - [ ] Keep zero-migration invariant on ProjectHubDb.",
    "    - [ ] Surface stale code paths in Morning Brief.",
    "    - [ ] Keep 10-locale i18n diffs minimal.",
    "    ```",
  ].join("\n");

  const indentedCodeCandidate = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "",
    "    - [ ] Keep zero-migration invariant on ProjectHubDb.",
    "    - [ ] Surface stale code paths in Morning Brief.",
    "    - [ ] Keep 10-locale i18n diffs minimal.",
  ].join("\n");

  const blockquoteCandidate = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "> - [ ] Keep zero-migration invariant on ProjectHubDb.",
    "> - [ ] Surface stale code paths in Morning Brief.",
    "> - [ ] Keep 10-locale i18n diffs minimal.",
  ].join("\n");

  for (const candidate of [
    tildeFencedCandidate,
    backtickFencedCandidate,
    orderedListNestedFenceCandidate,
    indentedCodeCandidate,
    blockquoteCandidate,
  ]) {
    const preserved = ProjectDreamService.preserveOpenUserRequestsInMemory(prev, candidate);
    expect(preserved.preserved).toBe(true);
    const preservedBlock = ProjectDreamService.extractOpenUserRequestsBlock(preserved.content);
    expect(preservedBlock).not.toBeNull();
    expect(preservedBlock!.body).not.toContain("~~~");
    expect(preservedBlock!.body).not.toContain("````");
    expect(preservedBlock!.body).not.toContain("```");
    expect(preservedBlock!.body).toBe(
      [
        "- [ ] Keep zero-migration invariant on ProjectHubDb.",
        "- [ ] Surface stale code paths in Morning Brief.",
        "- [ ] Keep 10-locale i18n diffs minimal.",
      ].join("\n"),
    );

    const budgeted = ProjectDreamService.enforceMemoryIndexBudgetPreservingOpenRequests(
      prev,
      candidate,
      ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
    );
    expect(budgeted.preserved).toBe(true);
    const budgetedBlock = ProjectDreamService.extractOpenUserRequestsBlock(budgeted.content);
    expect(budgetedBlock).not.toBeNull();
    expect(budgetedBlock!.body).not.toContain("~~~");
    expect(budgetedBlock!.body).not.toContain("````");
    expect(budgetedBlock!.body).not.toContain("```");
    expect(budgetedBlock!.body).toBe(
      [
        "- [ ] Keep zero-migration invariant on ProjectHubDb.",
        "- [ ] Surface stale code paths in Morning Brief.",
        "- [ ] Keep 10-locale i18n diffs minimal.",
      ].join("\n"),
    );
  }

  // Original containing a legitimate fenced snippet: keeping fenced context passes; un-fencing or
  // wrapping the outer checklist item restores original verbatim.
  const prevWithSnippet = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- [ ] Preserve exact CLI invocation:",
    "```bash",
    "vp run check:changed",
    "```",
  ].join("\n");

  const intactWithSnippet = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- [ ] Preserve exact CLI invocation: (still active)",
    "```bash",
    "vp run check:changed",
    "```",
  ].join("\n");
  expect(
    ProjectDreamService.preserveOpenUserRequestsInMemory(prevWithSnippet, intactWithSnippet)
      .preserved,
  ).toBe(false);

  const unfencedSnippetCandidate = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "- [ ] Preserve exact CLI invocation:",
    "vp run check:changed",
  ].join("\n");
  const restoredSnippet = ProjectDreamService.preserveOpenUserRequestsInMemory(
    prevWithSnippet,
    unfencedSnippetCandidate,
  );
  expect(restoredSnippet.preserved).toBe(true);
  expect(restoredSnippet.content).toContain("```bash\nvp run check:changed\n```");
});

it("T-306 Round 4 (#1): rejects pinned requests hidden by an over-indented nested fence closer or a raw HTML block", () => {
  const checklist = [
    "- [ ] Keep zero-migration invariant on ProjectHubDb.",
    "- [ ] Surface stale code paths in Morning Brief.",
    "- [ ] Keep 10-locale i18n diffs minimal.",
  ];
  const prev = ["# Project Memory Index", "", "## Open User Requests", ...checklist].join("\n");

  // The inner "```" is 7 columns past the list content, so CommonMark treats it as code text and
  // the checklist below it stays inside the fence until the real closer.
  const overIndentedCloserCandidate = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "1. Archived requests:",
    "   ```md",
    "          ```",
    ...checklist.map((line) => `   ${line}`),
    "   ```",
  ].join("\n");

  const htmlCommentCandidate = [
    "# Project Memory Index",
    "",
    "## Open User Requests",
    "<!--",
    ...checklist,
    "-->",
  ].join("\n");

  for (const candidate of [overIndentedCloserCandidate, htmlCommentCandidate]) {
    const preserved = ProjectDreamService.preserveOpenUserRequestsInMemory(prev, candidate);
    expect(preserved.preserved).toBe(true);
    expect(ProjectDreamService.extractOpenUserRequestsBlock(preserved.content)?.body).toBe(
      checklist.join("\n"),
    );

    const budgeted = ProjectDreamService.enforceMemoryIndexBudgetPreservingOpenRequests(
      prev,
      candidate,
      ProjectDreamService.MEMORY_INDEX_BUDGET_CHARS,
    );
    expect(budgeted.preserved).toBe(true);
    expect(ProjectDreamService.extractOpenUserRequestsBlock(budgeted.content)?.body).toBe(
      checklist.join("\n"),
    );
  }
});

it.effect(
  "T-306 Round 2 (#2): structurally redacts multi-value credential arrays, HTTP headers, and nested JSON credential objects on both write and historical read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-structured-secret-redact-",
        });
        const selection: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        };
        const rawLiveError = [
          '401 Unauthorized {"set-cookie": ["sid=secret1; HttpOnly", "csrf=secret2"], "credential": {"clientId": "cid_live_1", "nested": {"raw": "nested_secret_live_2"}}, "session": {"id": "sess_live_3", "tokens": ["tok_live_a", "tok_live_b"]}, "status": 401}',
          "Set-Cookie: sid=hdr_secret_1; Path=/; HttpOnly, csrf=hdr_secret_2; Secure",
          "Cookie: sid=hdr_cookie_1; csrf=hdr_cookie_2",
          "Authorization: Bearer hdr_bearer_secret_3 extra_sig",
          "X-Api-Key: hdr_xapikey_secret_4",
        ].join("\n");

        const mockStructuredSecretFailure = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: (() =>
            Effect.fail(
              new TextGenerationError({
                operation: "generatePrContent",
                detail: rawLiveError,
              }),
            )) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });

        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(mockStructuredSecretFailure),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const db = yield* ProjectHubDb.ProjectHubDb;
          const projectId = ProjectId.make("proj-dream-structured-secrets");

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: selection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          const failedRun = yield* hub.triggerDream({ projectId });
          expect(failedRun.status).toBe("failed");
          const leakedLiveSecrets = [
            "secret1",
            "secret2",
            "cid_live_1",
            "nested_secret_live_2",
            "sess_live_3",
            "tok_live_a",
            "tok_live_b",
            "hdr_secret_1",
            "hdr_secret_2",
            "hdr_cookie_1",
            "hdr_cookie_2",
            "hdr_bearer_secret_3",
            "extra_sig",
            "hdr_xapikey_secret_4",
          ];
          for (const secret of leakedLiveSecrets) {
            expect(failedRun.errorMessage).not.toContain(secret);
          }
          expect(failedRun.errorMessage).toContain('"set-cookie": "[REDACTED]"');
          expect(failedRun.errorMessage).toContain('"credential": "[REDACTED]"');
          expect(failedRun.errorMessage).toContain('"session": "[REDACTED]"');
          expect(failedRun.errorMessage).toContain('"status": 401');
          expect(failedRun.errorMessage).toContain("Set-Cookie: [REDACTED]");
          expect(failedRun.errorMessage).toContain("Cookie: [REDACTED]");
          expect(failedRun.errorMessage).toContain("Authorization: [REDACTED]");
          expect(failedRun.errorMessage).toContain("X-Api-Key: [REDACTED]");
          expect(failedRun.errorMessage).not.toContain("[REDACTED]]");
          expect(ProjectDreamService.redactSecretsFromErrorText(failedRun.errorMessage!)).toBe(
            failedRun.errorMessage,
          );

          // Flattened single-line Authorization / Proxy-Authorization headers with trailing
          // components (Digest, AWS SigV4, partially redacted legacy rows) must redact in full.
          const flattenedDigest = ProjectDreamService.redactSecretsFromErrorText(
            'HTTP 401 failed: Authorization: Digest username="alice", realm="api", nonce="nonce_secret_1", response="resp_secret_2"',
          );
          expect(flattenedDigest).toBe("HTTP 401 failed: Authorization: [REDACTED]");
          const flattenedSigV4 = ProjectDreamService.redactSecretsFromErrorText(
            "HTTP 403 failed: Proxy-Authorization: AWS4-HMAC-SHA256 Credential=AKIA1234567890123456/20261128/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=sig_secret_3",
          );
          expect(flattenedSigV4).toBe("HTTP 403 failed: Proxy-Authorization: [REDACTED]");
          const legacyPartiallyRedacted = ProjectDreamService.redactSecretsFromErrorText(
            'HTTP 401 failed: Authorization: [REDACTED] realm="api", response="legacy_tail_secret_4"',
          );
          expect(legacyPartiallyRedacted).toBe("HTTP 401 failed: Authorization: [REDACTED]");

          // R4 (#2): quoted Digest values containing `]`, partially redacted values followed by
          // colon-delimited fields, and a following credential header must all redact in full.
          expect(
            ProjectDreamService.redactSecretsFromErrorText(
              'HTTP 401 failed: Authorization: Digest username="a]lice", realm="api", nonce="nonce_secret_5", response="resp_secret_6"',
            ),
          ).toBe("HTTP 401 failed: Authorization: [REDACTED]");
          expect(
            ProjectDreamService.redactSecretsFromErrorText(
              "HTTP 401 failed: Authorization: [REDACTED], nonce: tail_secret_7, response: tail_secret_8",
            ),
          ).toBe("HTTP 401 failed: Authorization: [REDACTED]");
          expect(
            ProjectDreamService.redactSecretsFromErrorText(
              'HTTP 401 failed: Authorization: [REDACTED], "response": "tail_secret_9"',
            ),
          ).toBe("HTTP 401 failed: Authorization: [REDACTED]");
          expect(
            ProjectDreamService.redactSecretsFromErrorText(
              'HTTP 401 failed: Authorization: Digest response="d]igest_secret_10" Cookie: sid=cookie_secret_11',
            ),
          ).toBe("HTTP 401 failed: Authorization: [REDACTED] Cookie: [REDACTED]");
          expect(
            ProjectDreamService.redactSecretsFromErrorText(
              '{"detail": "Authorization: Digest username=\\"a]lice\\", response=\\"json_secret_12\\"", "status": 401}',
            ),
          ).toBe('{"detail": "Authorization: [REDACTED]');

          // Historical SQLite rows (both raw multi-value JSON/headers and escaped nested JSON)
          // must also be structurally redacted on read via listRuns.
          const legacyMultiValueError = [
            '401 failed {"set-cookie": ["sid=hist_secret1; HttpOnly", "csrf=hist_secret2"], "credential": {"nested": {"raw": "hist_nested_secret3"}}}',
            "Set-Cookie: sid=hist_hdr1; Path=/; HttpOnly, csrf=hist_hdr2; Secure",
            'HTTP 401 flattened Authorization: Digest username="alice", response="hist_digest_secret4"',
            'HTTP 401 flattened Authorization: Digest username="a]lice", response="hist_digest_secret5"',
            "HTTP 401 flattened Authorization: [REDACTED], nonce: hist_tail_secret6",
          ].join("\n");
          const legacyEscapedError =
            '401 failed {"body": "{\\"set-cookie\\": [\\"sid=esc_secret1; HttpOnly\\", \\"csrf=esc_secret2\\"], \\"credential\\": {\\"raw\\": \\"esc_nested3\\"}}", "status": 401}';

          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
            ) VALUES
              (
                'dream-legacy-structured-1',
                ${projectId},
                'manual',
                'failed',
                NULL,
                '',
                '[]',
                '[]',
                ${legacyMultiValueError},
                '2026-11-28T01:00:00.000Z',
                '2026-11-28T01:00:01.000Z',
                NULL
              ),
              (
                'dream-legacy-structured-2',
                ${projectId},
                'manual',
                'failed',
                NULL,
                '',
                '[]',
                '[]',
                ${legacyEscapedError},
                '2026-11-28T01:05:00.000Z',
                '2026-11-28T01:05:01.000Z',
                NULL
              )
          `;

          const listed = yield* dreams.listRuns(projectId, 10);
          const hist1 = listed.find((run) => run.id === "dream-legacy-structured-1");
          expect(hist1).toBeDefined();
          for (const secret of [
            "hist_secret1",
            "hist_secret2",
            "hist_nested_secret3",
            "hist_hdr1",
            "hist_hdr2",
            "hist_digest_secret4",
            "hist_digest_secret5",
            "hist_tail_secret6",
          ]) {
            expect(hist1?.errorMessage).not.toContain(secret);
          }
          expect(hist1?.errorMessage).toContain('"set-cookie": "[REDACTED]"');
          expect(hist1?.errorMessage).toContain('"credential": "[REDACTED]"');
          expect(hist1?.errorMessage).toContain("Set-Cookie: [REDACTED]");
          expect(hist1?.errorMessage).toContain("Authorization: [REDACTED]");

          const hist2 = listed.find((run) => run.id === "dream-legacy-structured-2");
          expect(hist2).toBeDefined();
          for (const secret of ["esc_secret1", "esc_secret2", "esc_nested3"]) {
            expect(hist2?.errorMessage).not.toContain(secret);
          }
          expect(hist2?.errorMessage).toContain('\\"set-cookie\\": \\"[REDACTED]\\"');
          expect(hist2?.errorMessage).toContain('\\"credential\\": \\"[REDACTED]\\"');
          expect(hist2?.errorMessage).toContain('"status": 401');
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 R5 (#2): Authorization redaction fails closed on JSON-escaped and backslash-terminated quotes on both write and historical read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const rootDir = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-auth-fail-closed-",
        });
        const selection: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        };
        const repros = [
          JSON.stringify({
            detail: String.raw`Authorization: Digest username="a\"]b", response="SYNTH_DIGEST_TAIL"`,
            status: 401,
          }),
          "HTTP 401 source=" +
            JSON.stringify("C:\\") +
            ' Authorization: Digest username="alice", response="SYNTH_NEW_TAIL"',
          JSON.stringify({ log: 'x\nAuthorization: Digest response="SYNTH_ESCAPED_NEWLINE"' }),
        ];
        const expectNoSynth = (text: string | null | undefined) => {
          expect(text).toContain("Authorization: [REDACTED]");
          expect(text).not.toContain("SYNTH_");
          const twice = ProjectDreamService.redactSecretsFromErrorText(text!);
          expect(twice).not.toContain("SYNTH_");
          expect(twice).toBe(text);
        };

        for (const repro of repros) {
          const once = ProjectDreamService.redactSecretsFromErrorText(repro);
          expectNoSynth(once);
        }

        let detail = repros[0]!;
        const mockFailure = Layer.mock(TextGeneration.TextGeneration)({
          runStructured: (() =>
            Effect.fail(
              new TextGenerationError({ operation: "generatePrContent", detail }),
            )) as NonNullable<TextGeneration.TextGeneration["Service"]["runStructured"]>,
        });
        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(mockFailure),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const db = yield* ProjectHubDb.ProjectHubDb;
          const projectId = ProjectId.make("proj-dream-auth-fail-closed");

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: selection,
              idleMinutes: 30,
              minEvents: 1,
            },
          });

          for (const repro of repros) {
            detail = repro;
            const failedRun = yield* hub.triggerDream({ projectId });
            expect(failedRun.status).toBe("failed");
            expectNoSynth(failedRun.errorMessage);
          }

          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
            ) VALUES
              ('dream-legacy-auth-r5-1', ${projectId}, 'manual', 'failed', NULL, '', '[]', '[]',
                ${repros[0]!}, '2026-11-28T02:00:00.000Z', '2026-11-28T02:00:01.000Z', NULL),
              ('dream-legacy-auth-r5-2', ${projectId}, 'manual', 'failed', NULL, '', '[]', '[]',
                ${repros[1]!}, '2026-11-28T02:05:00.000Z', '2026-11-28T02:05:01.000Z', NULL),
              ('dream-legacy-auth-r5-3', ${projectId}, 'manual', 'failed', NULL, '', '[]', '[]',
                ${repros[2]!}, '2026-11-28T02:10:00.000Z', '2026-11-28T02:10:01.000Z', NULL)
          `;
          const listed = yield* dreams.listRuns(projectId, 10);
          for (const id of [
            "dream-legacy-auth-r5-1",
            "dream-legacy-auth-r5-2",
            "dream-legacy-auth-r5-3",
          ]) {
            const run = listed.find((candidate) => candidate.id === id);
            expect(run).toBeDefined();
            expectNoSynth(run?.errorMessage);
          }
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 Round 2 (#3): detects removed non-allowlisted root files via both bare filename (Git history) and explicit ./ root-relative citation without prose false positives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gitRepo = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-removed-root-file-",
        });

        const runGit = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make("git", ["-C", gitRepo, ...args], {
                  shell: false,
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                }),
              );
              const code = yield* child.exitCode;
              expect(Number(code)).toBe(0);
            }),
          );

        yield* runGit(["init"]);
        yield* runGit(["config", "user.email", "dream-test@example.com"]);
        yield* runGit(["config", "user.name", "Dream Test"]);

        yield* nodeFs.writeFileString(path.join(gitRepo, "bootstrap.js"), "console.log('boot');\n");
        yield* nodeFs.writeFileString(path.join(gitRepo, "Justfile"), "build:\n\techo ok\n");
        yield* nodeFs.writeFileString(path.join(gitRepo, "Procfile"), "web: node index.js\n");
        yield* nodeFs.writeFileString(
          path.join(gitRepo, "still-here.ts"),
          "export const ok = true;\n",
        );
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "add root files"]);

        // Remove bootstrap.js and extensionless Justfile in a subsequent commit.
        yield* runGit(["rm", "bootstrap.js", "Justfile"]);
        yield* runGit(["commit", "-m", "remove bootstrap.js and Justfile"]);

        // 1. Bare root filename citations (`bootstrap.js` and extensionless `Justfile`) ->
        // verified via Git history and flagged, while live `Procfile` and prose tokens stay clean!
        const bareFindings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "MEMORY.md",
              content: [
                "# Project Memory Index",
                "- Entrypoint was `bootstrap.js`, task runner was `Justfile`, live runner is `Procfile`, and live helper is `still-here.ts`.",
                "- Non-existent prose/hostnames/memory files must NOT false-positive: `never-committed.js`, `status`, `MEMORY.md`, `decisions.md`, `app.t3.codes`, `Effect.gen`, `process.env`.",
              ].join("\n"),
            },
          ],
        });
        expect(bareFindings).toEqual([
          {
            citedPath: "Justfile",
            memoryRelPaths: ["MEMORY.md"],
          },
          {
            citedPath: "bootstrap.js",
            memoryRelPaths: ["MEMORY.md"],
          },
        ]);

        // 2. Explicit `./bootstrap.js` and `./never-committed.js` -> checked unconditionally!
        const dotSlashFindings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "decisions.md",
              content: [
                "# Decisions",
                "- Removed root entrypoint `./bootstrap.js`.",
                "- Explicit root path `./never-committed.js` and live `./still-here.ts`.",
              ].join("\n"),
            },
          ],
        });
        expect(dotSlashFindings).toEqual([
          {
            citedPath: "bootstrap.js",
            memoryRelPaths: ["decisions.md"],
          },
          {
            citedPath: "never-committed.js",
            memoryRelPaths: ["decisions.md"],
          },
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 Round 4 (#3, #4): flags root files added in merge commits and requires exact-case Git evidence for untyped root citations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodeFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gitRepo = yield* nodeFs.makeTempDirectoryScoped({
          prefix: "t3-dream-merge-root-file-",
        });

        const runGit = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make("git", ["-C", gitRepo, ...args], {
                  shell: false,
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                }),
              );
              const code = yield* child.exitCode;
              expect(Number(code)).toBe(0);
            }),
          );

        yield* runGit(["init"]);
        yield* runGit(["config", "user.email", "dream-test@example.com"]);
        yield* runGit(["config", "user.name", "Dream Test"]);

        yield* nodeFs.writeFileString(path.join(gitRepo, "Status"), "green\n");
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "base"]);

        yield* runGit(["checkout", "-b", "side"]);
        yield* nodeFs.writeFileString(path.join(gitRepo, "side.ts"), "export {};\n");
        yield* runGit(["add", "."]);
        yield* runGit(["commit", "-m", "side work"]);
        yield* runGit(["checkout", "-"]);

        // `Procfile` exists only because the merge commit itself adds it.
        yield* runGit(["merge", "--no-ff", "--no-commit", "side"]);
        yield* nodeFs.writeFileString(path.join(gitRepo, "Procfile"), "web: node index.js\n");
        yield* runGit(["add", "Procfile"]);
        yield* runGit(["commit", "-m", "merge side with Procfile"]);

        yield* runGit(["rm", "Procfile"]);
        yield* runGit(["commit", "-m", "remove Procfile"]);

        const findings = yield* ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
          workspaceRoot: gitRepo,
          memoryFiles: [
            {
              relPath: "MEMORY.md",
              content: [
                "# Project Memory Index",
                "- The web runner was `Procfile`; the live dashboard file is `Status`.",
                "- Pass the lowercase `status` flag to the CLI (never committed under that name).",
              ].join("\n"),
            },
          ],
        });
        expect(findings).toEqual([{ citedPath: "Procfile", memoryRelPaths: ["MEMORY.md"] }]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "projectHub.disable cancels and fences in-flight Dream consolidation so no shared memory is written afterward",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "t3-dream-disable-fence-" });
      }).pipe(Effect.provide(NodeServices.layer));

      const interruptibleEntered = yield* Deferred.make<void>();
      const interruptibleInterrupted = yield* Deferred.make<void>();
      const uninterruptibleEntered = yield* Deferred.make<void>();
      const releaseUninterruptible = yield* Deferred.make<void>();
      let mode: "interruptible" | "uninterruptible" = "interruptible";

      const dreamExecutorLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
        consolidate: () => {
          if (mode === "interruptible") {
            return Deferred.succeed(interruptibleEntered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(interruptibleInterrupted, undefined).pipe(Effect.asVoid),
              ),
              Effect.as({
                summary: "Should be interrupted before writing",
                updates: [
                  {
                    relPath: "topics/must-not-write.md",
                    content: "# Must not write after interrupt\n",
                  },
                ],
              }),
            );
          }
          return Effect.uninterruptible(
            Deferred.succeed(uninterruptibleEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseUninterruptible)),
              Effect.as({
                summary: "Returned after disable",
                updates: [
                  {
                    relPath: "MEMORY.md",
                    content: "# Corrupted post-disable write\n",
                  },
                  {
                    relPath: "topics/post-disable-leak.md",
                    content: "# Must never be written after disable\n",
                  },
                ],
              }),
            ),
          );
        },
      });

      const env = ProjectHubLayer.layerTest(rootDir, undefined, undefined, dreamExecutorLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const projectId = ProjectId.make("proj-dream-disable-fence");

          yield* hub.enable({
            projectId,
            goal: "Fence in-flight dreams on disable",
            createCoordinatorThread: false,
            dreamConfig: { enabled: true },
          });
          const memoryBefore = (yield* memory.read(projectId, "MEMORY.md")).content;

          // Case 1: Interruptible consolidation is interrupted immediately by hub.disable.
          mode = "interruptible";
          const run1Fiber = yield* Effect.forkChild(
            hub.triggerDream({ projectId, reason: "Race 1" }),
          );
          yield* Deferred.await(interruptibleEntered);

          yield* hub.disable({ projectId });
          yield* Deferred.await(interruptibleInterrupted);
          const run1Exit = yield* Fiber.await(run1Fiber);
          expect(Exit.isFailure(run1Exit)).toBe(true);
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryBefore);
          expect(
            (yield* memory.list(projectId)).some((f) => f.relPath === "topics/must-not-write.md"),
          ).toBe(false);

          // Case 2: Uninterruptible consolidation returns memory updates AFTER hub.disable returns.
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          mode = "uninterruptible";
          const run2Fiber = yield* Effect.forkChild(
            hub.triggerDream({ projectId, reason: "Race 2" }),
          );
          yield* Deferred.await(uninterruptibleEntered);

          yield* hub.disable({ projectId });
          yield* Deferred.succeed(releaseUninterruptible, undefined);
          const run2Exit = yield* Fiber.await(run2Fiber);
          expect(Exit.isFailure(run2Exit)).toBe(true);

          // Zero shared memory writes occurred after disable, and run status is safely settled.
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryBefore);
          expect(
            (yield* memory.list(projectId)).some(
              (f) => f.relPath === "topics/post-disable-leak.md",
            ),
          ).toBe(false);
          const runs = yield* dreams.listRuns(projectId);
          expect(runs).toHaveLength(2);
          expect(runs.every((r) => r.status === "failed" && r.changedPaths.length === 0)).toBe(
            true,
          );
        }).pipe(Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);
it.effect(
  "re-enabling a disabled Hub preserves queued Dreams and immediately wakes both pending inbox and queued Dreams",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "t3-dream-reenable-wake-" });
      }).pipe(Effect.provide(NodeServices.layer));

      const wokenPrompts: Array<string> = [];
      const wokenDeferred = yield* Deferred.make<string>();
      const dreamRanDeferred = yield* Deferred.make<string>();

      const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            wokenPrompts.push(prompt);
            yield* Deferred.succeed(wokenDeferred, prompt).pipe(Effect.ignore);
            return { runId: RunId.make(`run-reenable-${wokenPrompts.length}`) };
          }),
      });
      const dreamExecutor = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
        consolidate: (dreamInput) =>
          Deferred.succeed(dreamRanDeferred, dreamInput.reason ?? "").pipe(
            Effect.as({
              summary: "Consolidated queued dream immediately after re-enable.",
              updates: [],
            }),
          ),
      });
      const env = ProjectHubLayer.layerTest(rootDir, dispatcher, undefined, dreamExecutor).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          const projectId = ProjectId.make("proj-reenable-immediate");
          const existingCoord = ThreadId.make("thread-existing-coord-reenable");

          yield* hub.enable({
            projectId,
            goal: "Resume pending work immediately on re-enable",
            createCoordinatorThread: false,
            dreamConfig: { enabled: true },
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: existingCoord,
            inboxCoalesceMs: 5_000,
          });

          // Disable the Hub BEFORE starting runtime, then seed preexisting queued Dream + pending inbox event.
          yield* hub.disable({ projectId });
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
            ) VALUES (
              'queued-dream-preserved', ${projectId}, 'scheduled', 'queued', NULL, 'Nightly consolidation preserved',
              '[]', '[]', NULL, '2020-01-01T00:00:00.000Z', NULL, NULL
            )
          `;
          yield* inbox.enqueue({
            projectId,
            kind: "manual_wake",
            sourceType: "user",
            priority: 40,
            payload: { reason: "Retained inbox wake for existing Coordinator" },
          });

          // Processing queued dreams while disabled MUST preserve the queued row & its summary untouched.
          expect(yield* dreams.listProjectsWithQueued()).toEqual([]);
          expect(yield* dreams.processQueuedDreams("2020-01-01T00:01:00.000Z")).toEqual([]);
          const runsWhileDisabled = yield* dreams.listRuns(projectId);
          expect(runsWhileDisabled).toHaveLength(1);
          expect(runsWhileDisabled[0]!.status).toBe("queued");
          expect(runsWhileDisabled[0]!.summary).toBe("Nightly consolidation preserved");

          yield* runtime.start();
          yield* Effect.yieldNow;
          expect(wokenPrompts).toHaveLength(0);

          // Re-enable reusing the existing Coordinator thread (no new timer fire, no new inbox enqueue, no 5m sweep).
          const reenabled = yield* hub.enable({
            projectId,
            createCoordinatorThread: false,
          });
          expect(reenabled.enabled).toBe(true);
          expect(reenabled.coordinatorThreadId).toBe(existingCoord);

          // Both the preexisting pending inbox event and the preserved queued Dream resume immediately.
          const [prompt, dreamReason] = yield* Effect.all([
            Deferred.await(wokenDeferred),
            Deferred.await(dreamRanDeferred),
          ]);
          expect(prompt).toContain("Retained inbox wake for existing Coordinator");
          expect(dreamReason).toBe("Nightly consolidation preserved");

          // Let the dream run finish persisting completion before scope exits.
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const runsAfter = yield* dreams.listRuns(projectId);
          expect(runsAfter[0]!.status).toBe("completed");
        }).pipe(Effect.scoped, Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);

it.effect(
  "dream cancellation closes claim-time interruption and post-consolidation disable/re-enable gaps",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "t3-dream-r2-barriers-" });
      }).pipe(Effect.provide(NodeServices.layer));

      let phase:
        | "claim_barrier"
        | "claim_resume"
        | "post_consolidate_write"
        | "post_consolidate_complete" = "claim_barrier";
      let consolidateCalls = 0;

      const claimEntered = yield* Deferred.make<void>();
      const releaseClaim = yield* Deferred.make<void>();
      const resumedCompleted = yield* Deferred.make<string>();

      const beforeWriteEntered = yield* Deferred.make<void>();
      const releaseBeforeWrite = yield* Deferred.make<void>();

      const beforeCompleteLockEntered = yield* Deferred.make<void>();
      const releaseBeforeCompleteLock = yield* Deferred.make<void>();
      let interceptNextWriteLockForDream = false;

      const dreamExecutorLayer = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
        consolidate: (dreamInput) =>
          Effect.gen(function* () {
            consolidateCalls += 1;
            if (phase === "claim_resume") {
              yield* Deferred.succeed(resumedCompleted, dreamInput.reason ?? "").pipe(
                Effect.ignore,
              );
              return { summary: "Resumed queued dream after claim interrupt.", updates: [] };
            }
            if (phase === "post_consolidate_write") {
              return {
                summary: "Stale consolidation write that must not commit after disable/re-enable.",
                updates: [
                  {
                    relPath: "topics/stale-after-reenable.md",
                    content: "# Stale\n\nMust never land after disable->re-enable.\n",
                  },
                ],
              };
            }
            if (phase === "post_consolidate_complete") {
              interceptNextWriteLockForDream = true;
              return {
                summary:
                  "Stale no-op consolidation that must not complete after disable/re-enable.",
                updates: [],
              };
            }
            return { summary: "Unexpected consolidation during claim barrier.", updates: [] };
          }),
      });

      const dbLayer = ProjectHubDb.layerMemory(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
      const feedersLayer = ProjectHubEventFeeders.layer.pipe(
        Layer.provideMerge(inboxLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const rawMemoryLayer = ProjectMemoryService.layer.pipe(
        Layer.provideMerge(feedersLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const wrappedMemoryLayer = Layer.effect(
        ProjectMemoryService.ProjectMemoryService,
        Effect.gen(function* () {
          const real = yield* ProjectMemoryService.ProjectMemoryService;
          return ProjectMemoryService.ProjectMemoryService.of({
            ...real,
            list: (projectId) =>
              Effect.gen(function* () {
                if (phase === "claim_barrier") {
                  yield* Deferred.succeed(claimEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseClaim);
                }
                return yield* real.list(projectId);
              }),
            write: (input) =>
              Effect.gen(function* () {
                if (phase === "post_consolidate_write" && input.actorKind === "dream") {
                  yield* Deferred.succeed(beforeWriteEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseBeforeWrite);
                }
                return yield* real.write(input);
              }),
            withWriteLock: (fn) =>
              Effect.gen(function* () {
                if (phase === "post_consolidate_complete" && interceptNextWriteLockForDream) {
                  interceptNextWriteLockForDream = false;
                  yield* Deferred.succeed(beforeCompleteLockEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseBeforeCompleteLock);
                }
                return yield* real.withWriteLock(fn);
              }),
          });
        }),
      ).pipe(Layer.provide(rawMemoryLayer), Layer.provideMerge(feedersLayer));

      const baseServices = Layer.mergeAll(
        ProjectArtifactService.layer,
        ProjectBoardService.layer,
        ProjectTimerService.layer,
        ProjectOutboxService.layer,
      ).pipe(Layer.provideMerge(wrappedMemoryLayer), Layer.provide(NodeCrypto.layer));

      const dreamLayer = ProjectDreamService.layer.pipe(
        Layer.provide(dreamExecutorLayer),
        Layer.provideMerge(baseServices),
        Layer.provide(NodeCrypto.layer),
      );
      const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
        Layer.provide(ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort),
        Layer.provideMerge(dreamLayer),
      );
      const transferLayer = ProjectHubTransferService.layer.pipe(
        Layer.provideMerge(rotationLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const hubLayer = ProjectHubService.layer.pipe(
        Layer.provideMerge(transferLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const runtimeLayer = ProjectHubRuntime.layer.pipe(
        Layer.provide(ProjectHubRuntime.layerDefaultCoordinatorDispatcher),
        Layer.provideMerge(hubLayer),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          const projectId = ProjectId.make("proj-dream-r2-barriers");
          yield* hub.enable({
            projectId,
            goal: "Verify claim and post-consolidation dream cancellation barriers",
            createCoordinatorThread: false,
            dreamConfig: { enabled: true },
          });
          const memoryBefore = (yield* memory.read(projectId, "MEMORY.md")).content;

          // Barrier 1: interrupt right after SQL claim commits `running` and clears summary.
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id, project_id, trigger, status, model_selection_json, summary,
              changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
            ) VALUES (
              'queued-claim-barrier', ${projectId}, 'scheduled', 'queued', NULL, 'Preserve summary across claim interrupt',
              '[]', '[]', NULL, '2020-01-01T00:00:00.000Z', NULL, NULL
            )
          `;

          const workerFiber = yield* Effect.forkScoped(
            dreams.processQueuedDreamsForProject(projectId, "2020-01-01T00:01:00.000Z"),
          );
          yield* Deferred.await(claimEntered);

          // Confirm the SQL row is committed `running` with cleared summary before disable/interrupt.
          const rowAtClaim = yield* db.sql<{ readonly status: string; readonly summary: string }>`
            SELECT status, summary FROM hub_dream_runs WHERE id = 'queued-claim-barrier'
          `;
          expect(rowAtClaim[0]).toEqual({ status: "running", summary: "" });
          expect(consolidateCalls).toBe(0);

          yield* hub.disable({ projectId });
          yield* Fiber.interrupt(workerFiber);

          // Row must NOT stay stuck `running`; it is restored to `queued` with original summary.
          const rowAfterInterrupt = yield* db.sql<{
            readonly status: string;
            readonly summary: string;
          }>`
            SELECT status, summary FROM hub_dream_runs WHERE id = 'queued-claim-barrier'
          `;
          expect(rowAfterInterrupt[0]).toEqual({
            status: "queued",
            summary: "Preserve summary across claim interrupt",
          });
          expect(consolidateCalls).toBe(0);

          // Re-enabling wakes the requeued dream immediately via the runtime enable nudge.
          phase = "claim_resume";
          const completedSignal = yield* Effect.forkScoped(
            config.changes.pipe(
              Stream.filter((s) => s.projectId === projectId && s.area === "dreams"),
              Stream.mapEffect(() => dreams.listRuns(projectId)),
              Stream.filter((runs) =>
                runs.some((r) => r.id === "queued-claim-barrier" && r.status === "completed"),
              ),
              Stream.take(1),
              Stream.runDrain,
            ),
          );
          yield* runtime.start();
          yield* Effect.yieldNow;
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          expect(yield* Deferred.await(resumedCompleted)).toBe(
            "Preserve summary across claim interrupt",
          );
          yield* Fiber.join(completedSignal);

          // Barrier 2A: manual Dream paused between consolidation and memory write across disable -> re-enable.
          phase = "post_consolidate_write";
          const writeRaceFiber = yield* Effect.forkScoped(
            hub.triggerDream({ projectId, reason: "Post-consolidation write race" }),
          );
          yield* Deferred.await(beforeWriteEntered);

          yield* hub.disable({ projectId });
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* Deferred.succeed(releaseBeforeWrite, undefined);

          const writeRaceExit = yield* Fiber.await(writeRaceFiber);
          expect(Exit.isFailure(writeRaceExit)).toBe(true);
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryBefore);
          expect(
            (yield* memory.list(projectId)).some(
              (file) => file.relPath === "topics/stale-after-reenable.md",
            ),
          ).toBe(false);

          // Barrier 2B: manual Dream with empty updates paused between consolidation and markCompleted across disable -> re-enable.
          phase = "post_consolidate_complete";
          const completeRaceFiber = yield* Effect.forkScoped(
            hub.triggerDream({ projectId, reason: "Post-consolidation complete race" }),
          );
          yield* Deferred.await(beforeCompleteLockEntered);

          yield* hub.disable({ projectId });
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* Deferred.succeed(releaseBeforeCompleteLock, undefined);

          const completeRaceExit = yield* Fiber.await(completeRaceFiber);
          expect(Exit.isFailure(completeRaceExit)).toBe(true);

          const allRuns = yield* dreams.listRuns(projectId);
          expect(allRuns).toHaveLength(3);
          const failedRuns = allRuns.filter((r) => r.status === "failed");
          expect(failedRuns).toHaveLength(2);
          expect(
            failedRuns.every(
              (r) =>
                r.changedPaths.length === 0 &&
                r.errorMessage === "Cancelled because Project Hub was turned off.",
            ),
          ).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(runtimeLayer)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }),
);
