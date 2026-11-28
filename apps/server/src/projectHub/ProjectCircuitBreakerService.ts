import {
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  type ProjectHubCircuitBreakerState,
  type ProjectHubResetCircuitBreakerResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import { isoFromEpochMs, nowEpochMs } from "./projectHubUtils.ts";

export const MAX_WAKES_PER_HOUR = DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR;
export const WAKE_WINDOW_MS = 60 * 60_000;

export type CircuitBreakerResumeHandler = (projectId: ProjectId) => Effect.Effect<boolean>;

export class ProjectCircuitBreakerService extends Context.Service<
  ProjectCircuitBreakerService,
  {
    readonly getState: (projectId: ProjectId) => Effect.Effect<ProjectHubCircuitBreakerState>;
    readonly getCooldownMs: (projectId: ProjectId, nowMs: number) => number | null;
    readonly recordWake: (projectId: ProjectId, nowMs: number) => Effect.Effect<void>;
    readonly reset: (projectId: ProjectId) => Effect.Effect<ProjectHubResetCircuitBreakerResult>;
    readonly registerResumeHandler: (
      handler: CircuitBreakerResumeHandler,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/projectHub/ProjectCircuitBreakerService") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const expiryFibers = yield* FiberMap.make<ProjectId>();
  const wakeTimestamps = new Map<ProjectId, number[]>();
  let activeResumeHandler: CircuitBreakerResumeHandler | null = null;

  const pruneHistory = (projectId: ProjectId, nowMs: number): number[] => {
    const history = (wakeTimestamps.get(projectId) ?? []).filter(
      (ts) => nowMs - ts < WAKE_WINDOW_MS,
    );
    if (history.length === 0) {
      wakeTimestamps.delete(projectId);
    } else {
      wakeTimestamps.set(projectId, history);
    }
    return history;
  };

  const stateFromHistory = (
    history: ReadonlyArray<number>,
    nowMs: number,
  ): ProjectHubCircuitBreakerState => {
    const tripped = history.length >= MAX_WAKES_PER_HOUR;
    const cooldownUntil =
      tripped && history.length > 0
        ? isoFromEpochMs(Math.max(nowMs + 1, Math.min(...history) + WAKE_WINDOW_MS))
        : null;
    return {
      wakesInWindow: history.length,
      maxWakesPerHour: MAX_WAKES_PER_HOUR,
      tripped,
      cooldownUntil,
    };
  };

  // Publishes circuit_breaker change signals as rolling-window wake timestamps age out.
  const scheduleExpiryWatcher = (projectId: ProjectId): Effect.Effect<void> => {
    const watchLoop = Effect.gen(function* () {
      while (true) {
        const nowMs = yield* nowEpochMs;
        const history = pruneHistory(projectId, nowMs);
        if (history.length === 0) {
          return;
        }
        const oldestTs = Math.min(...history);
        const delayMs = Math.max(1, oldestTs + WAKE_WINDOW_MS - nowMs);
        yield* Effect.sleep(Duration.millis(delayMs));
        const afterMs = yield* nowEpochMs;
        pruneHistory(projectId, afterMs);
        yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
      }
    }).pipe(Effect.ignoreCause);
    return FiberMap.run(expiryFibers, projectId)(watchLoop).pipe(Effect.asVoid);
  };

  const getState: ProjectCircuitBreakerService["Service"]["getState"] = Effect.fn(
    "ProjectCircuitBreakerService.getState",
  )(function* (projectId) {
    const nowMs = yield* nowEpochMs;
    const history = pruneHistory(projectId, nowMs);
    return stateFromHistory(history, nowMs);
  });

  const getCooldownMs: ProjectCircuitBreakerService["Service"]["getCooldownMs"] = (
    projectId,
    nowMs,
  ) => {
    const history = pruneHistory(projectId, nowMs);
    if (history.length < MAX_WAKES_PER_HOUR) return null;
    const oldestTs = Math.min(...history);
    return Math.max(1, oldestTs + WAKE_WINDOW_MS - nowMs);
  };

  const recordWake: ProjectCircuitBreakerService["Service"]["recordWake"] = Effect.fn(
    "ProjectCircuitBreakerService.recordWake",
  )(function* (projectId, nowMs) {
    const history = pruneHistory(projectId, nowMs);
    history.push(nowMs);
    wakeTimestamps.set(projectId, history);
    yield* scheduleExpiryWatcher(projectId);
    yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
  });

  const reset: ProjectCircuitBreakerService["Service"]["reset"] = Effect.fn(
    "ProjectCircuitBreakerService.reset",
  )(function* (projectId) {
    wakeTimestamps.delete(projectId);
    yield* FiberMap.remove(expiryFibers, projectId);
    const resumedDrain =
      activeResumeHandler !== null
        ? yield* activeResumeHandler(projectId).pipe(Effect.orElseSucceed(() => false))
        : false;
    yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
    return {
      circuitBreaker: {
        wakesInWindow: 0,
        maxWakesPerHour: MAX_WAKES_PER_HOUR,
        tripped: false,
        cooldownUntil: null,
      },
      resumedDrain,
    };
  });

  const registerResumeHandler: ProjectCircuitBreakerService["Service"]["registerResumeHandler"] =
    Effect.fn("ProjectCircuitBreakerService.registerResumeHandler")(function* (handler) {
      activeResumeHandler = handler;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (activeResumeHandler === handler) {
            activeResumeHandler = null;
          }
        }),
      );
    });

  return ProjectCircuitBreakerService.of({
    getState,
    getCooldownMs,
    recordWake,
    reset,
    registerResumeHandler,
  });
});

export const layer = Layer.effect(ProjectCircuitBreakerService, make);
