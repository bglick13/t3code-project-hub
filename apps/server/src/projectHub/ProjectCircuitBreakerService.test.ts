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
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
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
            maxWakesPerHour: 20,
            tripped: false,
            cooldownUntil: null,
          });

          yield* runtime.start();

          // Exhaust all 20 hourly wakes via the real runtime drain loop.
          for (let i = 0; i < 20; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "timer_fired",
              sourceType: "timer",
              sourceId: `seed-${i}`,
              priority: 40,
              payload: { index: i },
            });
            yield* TestClock.adjust("1 seconds");
          }

          expect(dispatchedPrompts).toHaveLength(20);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // Enqueue 21st event -> circuit breaker trips and parks drain loop in breaker wait.
          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: "paused-21",
            priority: 40,
            payload: { marker: "DEFERRED_UNTIL_RESET" },
          });
          yield* TestClock.adjust("1 seconds");
          expect(dispatchedPrompts).toHaveLength(20);
          expect(yield* inbox.countPending(projectId)).toBe(1);

          const trippedSnapshot = yield* hub.getSnapshot(projectId);
          expect(trippedSnapshot.circuitBreaker.tripped).toBe(true);
          expect(trippedSnapshot.circuitBreaker.wakesInWindow).toBe(20);
          expect(trippedSnapshot.circuitBreaker.maxWakesPerHour).toBe(20);
          expect(trippedSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          // Reset circuit breaker WITHOUT advancing the 1-hour cooldown -> wakes sleeping drain loop immediately!
          const resetResult = yield* hub.resetCircuitBreaker({ projectId });
          expect(resetResult.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 20,
            tripped: false,
            cooldownUntil: null,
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
          expect(dispatchedPrompts).toHaveLength(21);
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
          expect(tripped.circuitBreaker.wakesInWindow).toBe(20);
          expect(tripped.circuitBreaker.cooldownUntil).not.toBeNull();

          // Subscribe to live snapshots, then advance clock past the rolling 1h window without any new events.
          const recoveredFiber = yield* hub.watchSnapshot(projectId).pipe(
            Stream.filter((snapshot) => !snapshot.circuitBreaker.tripped),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          // Advance 60 minutes -> oldest wake ages out immediately at t=60m, emitting a healthy snapshot,
          // and all remaining wakes in the 0..19s burst expire by t=60m19s.
          yield* TestClock.adjust("60 minutes");
          const recoveredOpt = yield* Fiber.join(recoveredFiber);
          expect(recoveredOpt._tag).toBe("Some");
          if (recoveredOpt._tag === "Some") {
            expect(recoveredOpt.value.circuitBreaker.tripped).toBe(false);
            expect(recoveredOpt.value.circuitBreaker.cooldownUntil).toBeNull();
            expect(recoveredOpt.value.circuitBreaker.wakesInWindow).toBeLessThan(20);
          }

          const fullyExpired = yield* hub.getSnapshot(projectId);
          expect(fullyExpired.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 20,
            tripped: false,
            cooldownUntil: null,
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
