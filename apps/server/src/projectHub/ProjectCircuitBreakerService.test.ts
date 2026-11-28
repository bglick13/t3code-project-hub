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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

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
