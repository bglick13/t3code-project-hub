import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  ProjectId,
  RunId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ProjectCircuitBreakerService from "./ProjectCircuitBreakerService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import { nowEpochMs } from "./projectHubUtils.ts";

it("declares operate scope for projectHub.resetCircuitBreaker RPC", () => {
  expect(requiredScopeForRpcMethod(WS_METHODS.projectHubResetCircuitBreaker)).toBe(
    AuthOrchestrationOperateScope,
  );
});

it.effect(
  "exposes live circuit breaker state in ProjectHubSnapshot and resetCircuitBreaker immediately resumes a paused runtime drain",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-reset-1");
      const projectId = ProjectId.make("proj-breaker-reset");
      const coordinatorThreadId = ThreadId.make("thread-coord-breaker-reset");

      const dispatchedPrompts: Array<string> = [];
      const resumedWakeDeferred = yield* Deferred.make<string>();

      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            dispatchedPrompts.push(prompt);
            if (prompt.includes("DEFERRED_UNTIL_RESET")) {
              yield* Deferred.succeed(resumedWakeDeferred, prompt).pipe(Effect.ignore);
            }
            return { runId: RunId.make(`run-breaker-reset-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          // Missing config fails with ProjectHubNotFoundError.
          const missingExit = yield* Effect.exit(
            hub.resetCircuitBreaker({ projectId: ProjectId.make("proj-missing") }),
          );
          expect(Exit.isFailure(missingExit)).toBe(true);

          yield* hub.enable({
            projectId,
            goal: "Test circuit breaker UI inspection & reset",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          const initialSnapshot = yield* hub.getSnapshot(projectId);
          expect(initialSnapshot.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 50,
            tripped: false,
            cooldownUntil: null,
            tripReason: null,
            consecutiveFailures: 0,
            rapidWakesInWindow: 0,
          });

          // Configure a lower per-project maxWakesPerHour (10) to verify custom budget enforcement.
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 10 });
          const customBudgetSnapshot = yield* hub.getSnapshot(projectId);
          expect(customBudgetSnapshot.config?.maxWakesPerHour).toBe(10);
          expect(customBudgetSnapshot.circuitBreaker.maxWakesPerHour).toBe(10);

          yield* runtime.start();

          // Exhaust all 10 configured hourly wakes via the real runtime drain loop.
          for (let i = 0; i < 10; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `seed-${i}`,
              priority: 40,
              payload: { index: i },
            });
            yield* TestClock.adjust("1 seconds");
          }

          expect(dispatchedPrompts).toHaveLength(10);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // Enqueue 11th event -> circuit breaker trips and parks drain loop in breaker wait.
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "paused-11",
            priority: 40,
            payload: { marker: "DEFERRED_UNTIL_RESET" },
          });
          yield* TestClock.adjust("1 seconds");
          expect(dispatchedPrompts).toHaveLength(10);
          expect(yield* inbox.countPending(projectId)).toBe(1);

          const trippedSnapshot = yield* hub.getSnapshot(projectId);
          expect(trippedSnapshot.circuitBreaker.tripped).toBe(true);
          expect(trippedSnapshot.circuitBreaker.tripReason).toBe("hourly_budget");
          expect(trippedSnapshot.circuitBreaker.wakesInWindow).toBe(10);
          expect(trippedSnapshot.circuitBreaker.maxWakesPerHour).toBe(10);
          expect(trippedSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          // Urgent outbox alert includes exact auto-resume ETA and Reset & Resume wording.
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const alerts = yield* outbox.list(projectId);
          const breakerAlert = alerts.find((m) => m.level === "urgent");
          expect(breakerAlert).toBeDefined();
          expect(breakerAlert!.body).toContain("10 autonomous coordinator wakeups");
          expect(breakerAlert!.body).toContain("Auto-resumes in");
          expect(breakerAlert!.body).toContain(trippedSnapshot.circuitBreaker.cooldownUntil!);
          expect(breakerAlert!.body).toContain("Reset & Resume");

          // Reset circuit breaker WITHOUT advancing the 1-hour cooldown -> wakes sleeping drain loop immediately!
          const resetResult = yield* hub.resetCircuitBreaker({ projectId });
          expect(resetResult.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 10,
            tripped: false,
            cooldownUntil: null,
            tripReason: null,
            consecutiveFailures: 0,
            rapidWakesInWindow: 0,
          });
          expect(resetResult.resumedDrain).toBe(true);

          const resumedPrompt = yield* Deferred.await(resumedWakeDeferred);
          expect(resumedPrompt).toContain("DEFERRED_UNTIL_RESET");

          const postResetSnapshot = yield* hub.watchSnapshot(projectId).pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.circuitBreaker.wakesInWindow === 1 &&
                !snapshot.recentInbox.some((event) => event.status === "pending"),
            ),
            Stream.runHead,
            Effect.map((opt) => (opt._tag === "Some" ? opt.value : null)),
          );
          expect(postResetSnapshot).not.toBeNull();
          expect(dispatchedPrompts).toHaveLength(11);
          expect(yield* inbox.countPending(projectId)).toBe(0);
          expect(postResetSnapshot!.circuitBreaker.tripped).toBe(false);
          expect(postResetSnapshot!.circuitBreaker.wakesInWindow).toBe(1);
          expect(postResetSnapshot!.circuitBreaker.cooldownUntil).toBeNull();

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves a newer server lastDreamAt watermark when dreamConfig is saved with stale or null lastDreamAt",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-dream-watermark-1");
      const projectId = ProjectId.make("proj-dream-watermark");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;

          yield* hub.enable({
            projectId,
            goal: "Preserve dream watermark on concurrent saves",
            createCoordinatorThread: false,
          });

          const olderWatermark = "2026-11-28T14:00:00.000Z";
          const newerWatermark = "2026-11-28T15:30:00.000Z";
          yield* config.setDreamLastRunAt(projectId, newerWatermark);

          // Client holding an older snapshot saves dream settings -> must not rewind lastDreamAt.
          const afterStaleSave = yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: null,
              idleMinutes: 45,
              minEvents: 8,
              lastDreamAt: olderWatermark,
            },
          });
          expect(afterStaleSave.dreamConfig.enabled).toBe(true);
          expect(afterStaleSave.dreamConfig.idleMinutes).toBe(45);
          expect(afterStaleSave.dreamConfig.minEvents).toBe(8);
          expect(afterStaleSave.dreamConfig.lastDreamAt).toBe(newerWatermark);

          // Client holding a pre-dream null watermark also must not clear lastDreamAt.
          const afterNullSave = yield* hub.updateConfig({
            projectId,
            dreamConfig: {
              enabled: false,
              modelSelection: null,
              idleMinutes: 20,
              minEvents: 3,
              lastDreamAt: null,
            },
          });
          expect(afterNullSave.dreamConfig.enabled).toBe(false);
          expect(afterNullSave.dreamConfig.idleMinutes).toBe(20);
          expect(afterNullSave.dreamConfig.minEvents).toBe(3);
          expect(afterNullSave.dreamConfig.lastDreamAt).toBe(newerWatermark);

          const persisted = yield* hub.getConfig(projectId);
          expect(persisted?.dreamConfig.lastDreamAt).toBe(newerWatermark);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes a healthy circuit breaker snapshot automatically when the rolling 1h cooldown naturally expires",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-expiry-1");
      const projectId = ProjectId.make("proj-breaker-expiry");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const breaker = yield* ProjectCircuitBreakerService.ProjectCircuitBreakerService;

          yield* hub.enable({
            projectId,
            goal: "Verify natural cooldown expiry publishes snapshot updates",
            createCoordinatorThread: false,
          });

          // Trip the breaker across 20 wakes at t = 0..19s.
          for (let i = 0; i < ProjectCircuitBreakerService.MAX_WAKES_PER_HOUR; i += 1) {
            const nowMs = yield* nowEpochMs;
            yield* breaker.recordWake(projectId, nowMs);
            if (i + 1 < ProjectCircuitBreakerService.MAX_WAKES_PER_HOUR) {
              yield* TestClock.adjust("1 seconds");
            }
          }

          const tripped = yield* hub.getSnapshot(projectId);
          expect(tripped.circuitBreaker.tripped).toBe(true);
          expect(tripped.circuitBreaker.tripReason).toBe("hourly_budget");
          expect(tripped.circuitBreaker.wakesInWindow).toBe(50);
          expect(tripped.circuitBreaker.cooldownUntil).not.toBeNull();

          // Subscribe to live snapshots, then advance clock past the rolling 1h window without any new events.
          const recoveredFiber = yield* hub.watchSnapshot(projectId).pipe(
            Stream.filter((snapshot) => !snapshot.circuitBreaker.tripped),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          // Advance 60 minutes -> oldest wake ages out immediately at t=60m, emitting a healthy snapshot,
          // and all remaining wakes in the 0..49s burst expire by t=60m49s.
          yield* TestClock.adjust("60 minutes");
          const recoveredOpt = yield* Fiber.join(recoveredFiber);
          expect(recoveredOpt._tag).toBe("Some");
          if (recoveredOpt._tag === "Some") {
            expect(recoveredOpt.value.circuitBreaker.tripped).toBe(false);
            expect(recoveredOpt.value.circuitBreaker.cooldownUntil).toBeNull();
            expect(recoveredOpt.value.circuitBreaker.wakesInWindow).toBeLessThan(50);
          }

          yield* TestClock.adjust("1 minutes");
          const fullyExpired = yield* hub.getSnapshot(projectId);
          expect(fullyExpired.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 50,
            tripped: false,
            cooldownUntil: null,
            tripReason: null,
            consecutiveFailures: 0,
            rapidWakesInWindow: 0,
          });

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "exposes true per-status inboxCounts and keeps older pending backlog visible ahead of 40+ newer completed audit events",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-inbox-backlog-1");
      const projectId = ProjectId.make("proj-inbox-backlog");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({
            projectId,
            goal: "Ensure pending inbox events are never hidden by newer completed audit events",
            createCoordinatorThread: false,
          });

          const pendingIds: Array<string> = [];
          for (let i = 0; i < 3; i += 1) {
            const event = yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `older-pending-${i}`,
              priority: 20,
              payload: { index: i },
            });
            pendingIds.push(event.id);
            yield* TestClock.adjust("1 seconds");
          }

          // Record 45 newer completed audit events (> 40 snapshot cap).
          for (let i = 0; i < 45; i += 1) {
            yield* inbox.recordAuditEvent({
              projectId,
              kind: "dream_completed",
              sourceType: "system",
              sourceId: `audit-${i}`,
              payload: { auditIndex: i },
            });
            yield* TestClock.adjust("1 seconds");
          }

          const snapshot = yield* hub.getSnapshot(projectId);
          expect(snapshot.inboxCounts).toEqual({
            pending: 3,
            processing: 0,
            completed: 45,
            failed: 0,
            superseded: 0,
          });
          expect(snapshot.recentInbox).toHaveLength(40);
          const snapshotPendingIds = snapshot.recentInbox
            .filter((ev) => ev.status === "pending")
            .map((ev) => ev.id);
          expect(snapshotPendingIds).toHaveLength(3);
          for (const id of pendingIds) {
            expect(snapshotPendingIds).toContain(id);
          }

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "distinguishes healthy bursty swarm completions from runaway tight loops and consecutive wake failures, with exact auto-resume ETA and live limit raise",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-smart-breaker-1");
      const projectId = ProjectId.make("proj-smart-breaker");
      const coordinatorThreadId = ThreadId.make("thread-coord-smart-breaker");

      let shouldFailWake = false;
      const dispatchedPrompts: Array<string> = [];

      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            if (shouldFailWake) {
              return yield* new ProjectHubStorageError({
                operation: "coordinator.wake",
                cause: new Error("simulated provider error"),
              });
            }
            dispatchedPrompts.push(prompt);
            return { runId: RunId.make(`run-smart-breaker-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify smart circuit breaker tight-loop and failure guards",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          // 1. Healthy bursty swarm: 8 distinct task_completed events in 80s must NOT trip tight-loop guard.
          for (let i = 0; i < 8; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `task-swarm-${i}`,
              priority: 20,
              payload: { taskSeq: i + 1 },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("10 seconds");
          }
          const afterSwarmBurst = yield* hub.getSnapshot(projectId);
          expect(afterSwarmBurst.circuitBreaker.tripped).toBe(false);
          expect(afterSwarmBurst.circuitBreaker.tripReason).toBeNull();
          expect(afterSwarmBurst.circuitBreaker.wakesInWindow).toBe(8);
          expect(afterSwarmBurst.circuitBreaker.rapidWakesInWindow).toBe(0);

          // 2. Runaway tight loop: 5 rapid repeated wakes from the same broken timer within 3m trips tight_loop.
          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "timer_fired",
              sourceType: "timer",
              sourceId: "timer-flapping",
              priority: 40,
              payload: { attempt: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("15 seconds");
          }

          // Next event is paused by tight-loop guard and emits an urgent outbox alert with exact ETA.
          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: "timer-flapping",
            priority: 40,
            payload: { attempt: 5 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const tightLoopSnapshot = yield* hub.getSnapshot(projectId);
          expect(tightLoopSnapshot.circuitBreaker.tripped).toBe(true);
          expect(tightLoopSnapshot.circuitBreaker.tripReason).toBe("tight_loop");
          expect(tightLoopSnapshot.circuitBreaker.rapidWakesInWindow).toBe(5);
          expect(tightLoopSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          const alertsAfterTightLoop = yield* outbox.list(projectId);
          const tightLoopAlert = alertsAfterTightLoop.find((msg) =>
            msg.title.includes("tight-loop guard"),
          );
          expect(tightLoopAlert).toBeDefined();
          expect(tightLoopAlert!.body).toContain("Auto-resumes in");
          expect(tightLoopAlert!.body).toContain(tightLoopSnapshot.circuitBreaker.cooldownUntil!);

          // Auto-resumes cleanly once the 5-minute tight-loop cooldown elapses.
          yield* TestClock.adjust("5 minutes");
          const afterTightLoopCooldown = yield* hub.getSnapshot(projectId);
          expect(afterTightLoopCooldown.circuitBreaker.tripped).toBe(false);
          expect(afterTightLoopCooldown.circuitBreaker.tripReason).toBeNull();
          expect(afterTightLoopCooldown.circuitBreaker.rapidWakesInWindow).toBe(0);
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          // 3. Consecutive wake failures: 5 failed coordinator wakes trip consecutive_failures guard.
          shouldFailWake = true;
          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `fail-wake-${i}`,
              priority: 20,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
            yield* TestClock.adjust("5 seconds");
          }

          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "fail-wake-paused",
            priority: 20,
            payload: { index: 5 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const failureSnapshot = yield* hub.getSnapshot(projectId);
          expect(failureSnapshot.circuitBreaker.tripped).toBe(true);
          expect(failureSnapshot.circuitBreaker.tripReason).toBe("consecutive_failures");
          expect(failureSnapshot.circuitBreaker.consecutiveFailures).toBe(5);
          expect(failureSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          const failureAlert = (yield* outbox.list(projectId)).find((msg) =>
            msg.title.includes("repeated wake failures"),
          );
          expect(failureAlert).toBeDefined();
          expect(failureAlert!.body).toContain("5 consecutive coordinator wake failures");
          expect(failureAlert!.body).toContain(failureSnapshot.circuitBreaker.cooldownUntil!);

          // Reset clears consecutive failures immediately; raising maxWakesPerHour unblocks hourly trips.
          shouldFailWake = false;
          yield* hub.resetCircuitBreaker({ projectId });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          yield* hub.updateConfig({ projectId, maxWakesPerHour: 5 });
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `budget-cap-${i}`,
              priority: 20,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          }
          expect((yield* hub.getSnapshot(projectId)).circuitBreaker.tripped).toBe(true);

          // Raising maxWakesPerHour from 5 to 60 immediately clears hourly_budget trip.
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 60 });
          const raisedSnapshot = yield* hub.getSnapshot(projectId);
          expect(raisedSnapshot.circuitBreaker.maxWakesPerHour).toBe(60);
          expect(raisedSnapshot.circuitBreaker.tripped).toBe(false);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
