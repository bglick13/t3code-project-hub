import {
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  type ProjectHubCircuitBreakerState,
  type ProjectHubResetCircuitBreakerResult,
  type ProjectId,
  type ProjectInboxEvent,
  type ProjectInboxEventKind,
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
const TIGHT_LOOP_WINDOW_MS = 3 * 60_000;
export const TIGHT_LOOP_THRESHOLD = 5;
export const CONSECUTIVE_FAILURE_THRESHOLD = 5;
const TIGHT_LOOP_COOLDOWN_MS = 5 * 60_000;

const CHURN_INBOX_EVENT_KINDS: ReadonlySet<ProjectInboxEventKind> = new Set([
  "task_failed",
  "thread_failed",
  "lease_expired",
  "task_blocked",
]);

const HUMAN_INBOX_EVENT_KINDS: ReadonlySet<ProjectInboxEventKind> = new Set([
  "user_message",
  "manual_wake",
]);

export interface RecordWakeOptions {
  readonly failed?: boolean | undefined;
  readonly tightLoopKey?: string | null | undefined;
}

export interface CircuitBreakerCheckResult {
  readonly state: ProjectHubCircuitBreakerState;
  readonly cooldownRemainingMs: number | null;
}

export function classifyInboxBatchTightLoopKey(
  events: ReadonlyArray<Pick<ProjectInboxEvent, "kind" | "sourceId">>,
): string | null {
  if (events.length === 0) return null;
  if (events.some((event) => HUMAN_INBOX_EVENT_KINDS.has(event.kind))) {
    return null;
  }
  if (events.every((event) => CHURN_INBOX_EVENT_KINDS.has(event.kind))) {
    return "churn";
  }
  const first = events[0]!;
  const firstSource = first.sourceId?.trim() ?? "";
  if (
    firstSource.length > 0 &&
    events.every(
      (event) => event.kind === first.kind && (event.sourceId?.trim() ?? "") === firstSource,
    )
  ) {
    return `${first.kind}:${firstSource}`;
  }
  return null;
}

export function formatBreakerCooldownDuration(remainingMs: number): string {
  const clampedMs = Math.max(1_000, remainingMs);
  const totalSeconds = Math.ceil(clampedMs / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.ceil(clampedMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

export type CircuitBreakerResumeHandler = (projectId: ProjectId) => Effect.Effect<boolean>;

interface ProjectBreakerRecord {
  wakeTimestamps: number[];
  consecutiveFailures: number;
  tightLoopKey: string | null;
  tightLoopTimestamps: number[];
  guardTripReason: "tight_loop" | "consecutive_failures" | null;
  guardCooldownUntilMs: number | null;
}

export class ProjectCircuitBreakerService extends Context.Service<
  ProjectCircuitBreakerService,
  {
    readonly getState: (projectId: ProjectId) => Effect.Effect<ProjectHubCircuitBreakerState>;
    readonly getCooldownMs: (
      projectId: ProjectId,
      nowMs: number,
      overrideMaxWakesPerHour?: number,
    ) => number | null;
    readonly checkTrip: (
      projectId: ProjectId,
      nowMs: number,
      overrideMaxWakesPerHour?: number,
    ) => CircuitBreakerCheckResult;
    readonly recordWake: (
      projectId: ProjectId,
      nowMs: number,
      options?: RecordWakeOptions,
    ) => Effect.Effect<void>;
    readonly onConfigUpdated: (projectId: ProjectId) => Effect.Effect<void>;
    readonly reset: (projectId: ProjectId) => Effect.Effect<ProjectHubResetCircuitBreakerResult>;
    readonly registerResumeHandler: (
      handler: CircuitBreakerResumeHandler,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/projectHub/ProjectCircuitBreakerService") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const expiryFibers = yield* FiberMap.make<ProjectId>();
  const records = new Map<ProjectId, ProjectBreakerRecord>();
  let activeResumeHandler: CircuitBreakerResumeHandler | null = null;

  const pruneRecord = (projectId: ProjectId, nowMs: number): ProjectBreakerRecord | null => {
    const record = records.get(projectId);
    if (record === undefined) return null;

    record.wakeTimestamps = record.wakeTimestamps.filter((ts) => nowMs - ts < WAKE_WINDOW_MS);

    if (record.guardCooldownUntilMs !== null && nowMs >= record.guardCooldownUntilMs) {
      record.guardCooldownUntilMs = null;
      record.guardTripReason = null;
      record.consecutiveFailures = 0;
      record.tightLoopKey = null;
      record.tightLoopTimestamps = [];
    } else {
      record.tightLoopTimestamps = record.tightLoopTimestamps.filter(
        (ts) => nowMs - ts < TIGHT_LOOP_WINDOW_MS,
      );
      if (record.tightLoopTimestamps.length === 0) {
        record.tightLoopKey = null;
      }
    }

    if (
      record.wakeTimestamps.length === 0 &&
      record.consecutiveFailures === 0 &&
      record.tightLoopTimestamps.length === 0 &&
      record.guardCooldownUntilMs === null
    ) {
      records.delete(projectId);
      return null;
    }
    return record;
  };

  const evaluateState = (
    projectId: ProjectId,
    nowMs: number,
    maxWakesPerHour: number,
  ): CircuitBreakerCheckResult => {
    const record = pruneRecord(projectId, nowMs);
    const wakesInWindow = record?.wakeTimestamps.length ?? 0;
    const hourlyTripped = wakesInWindow >= maxWakesPerHour;
    const hourlyCooldownUntilMs =
      hourlyTripped && record !== null && record.wakeTimestamps.length > 0
        ? Math.max(nowMs + 1, Math.min(...record.wakeTimestamps) + WAKE_WINDOW_MS)
        : null;

    const guardTripped =
      record !== null &&
      record.guardCooldownUntilMs !== null &&
      record.guardCooldownUntilMs > nowMs &&
      record.guardTripReason !== null;
    const guardCooldownUntilMs = guardTripped ? record.guardCooldownUntilMs : null;

    const tripped = hourlyTripped || guardTripped;
    const cooldownUntilMs =
      hourlyCooldownUntilMs !== null && guardCooldownUntilMs !== null
        ? Math.max(hourlyCooldownUntilMs, guardCooldownUntilMs)
        : (hourlyCooldownUntilMs ?? guardCooldownUntilMs);
    const tripReason = guardTripped
      ? record.guardTripReason
      : hourlyTripped
        ? ("hourly_budget" as const)
        : null;

    const rawRapidCount = record?.tightLoopTimestamps.length ?? 0;
    const rapidWakesInWindow =
      record !== null && (record.tightLoopKey === "churn" || rawRapidCount >= 2)
        ? rawRapidCount
        : 0;

    const state: ProjectHubCircuitBreakerState = {
      wakesInWindow,
      maxWakesPerHour,
      tripped,
      cooldownUntil: cooldownUntilMs !== null ? isoFromEpochMs(cooldownUntilMs) : null,
      tripReason,
      consecutiveFailures: record?.consecutiveFailures ?? 0,
      rapidWakesInWindow,
    };

    return {
      state,
      cooldownRemainingMs: cooldownUntilMs !== null ? Math.max(1, cooldownUntilMs - nowMs) : null,
    };
  };

  const nextExpiryEpochMs = (record: ProjectBreakerRecord): number | null => {
    let nextMs: number | null = null;
    const consider = (candidate: number | null) => {
      if (candidate === null) return;
      if (nextMs === null || candidate < nextMs) {
        nextMs = candidate;
      }
    };
    if (record.wakeTimestamps.length > 0) {
      consider(Math.min(...record.wakeTimestamps) + WAKE_WINDOW_MS);
    }
    if (record.tightLoopTimestamps.length > 0) {
      consider(Math.min(...record.tightLoopTimestamps) + TIGHT_LOOP_WINDOW_MS);
    }
    consider(record.guardCooldownUntilMs);
    return nextMs;
  };

  // Publishes circuit_breaker change signals as rolling-window wake timestamps and guard cooldowns age out.
  const scheduleExpiryWatcher = (projectId: ProjectId): Effect.Effect<void> => {
    const watchLoop = Effect.gen(function* () {
      while (true) {
        const nowMs = yield* nowEpochMs;
        const record = pruneRecord(projectId, nowMs);
        if (record === null) {
          return;
        }
        const nextMs = nextExpiryEpochMs(record);
        if (nextMs === null) {
          return;
        }
        const delayMs = Math.max(1, nextMs - nowMs);
        yield* Effect.sleep(Duration.millis(delayMs));
        const afterMs = yield* nowEpochMs;
        pruneRecord(projectId, afterMs);
        yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
      }
    }).pipe(Effect.ignoreCause);
    return FiberMap.run(expiryFibers, projectId)(watchLoop).pipe(Effect.asVoid);
  };

  const getState: ProjectCircuitBreakerService["Service"]["getState"] = Effect.fn(
    "ProjectCircuitBreakerService.getState",
  )(function* (projectId) {
    const nowMs = yield* nowEpochMs;
    const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
    const maxWakesPerHour =
      config?.maxWakesPerHour ?? configService.getMaxWakesPerHourSync(projectId);
    return evaluateState(projectId, nowMs, maxWakesPerHour).state;
  });

  const checkTrip: ProjectCircuitBreakerService["Service"]["checkTrip"] = (
    projectId,
    nowMs,
    overrideMaxWakesPerHour,
  ) => {
    const maxWakesPerHour =
      overrideMaxWakesPerHour ?? configService.getMaxWakesPerHourSync(projectId);
    return evaluateState(projectId, nowMs, maxWakesPerHour);
  };

  const getCooldownMs: ProjectCircuitBreakerService["Service"]["getCooldownMs"] = (
    projectId,
    nowMs,
    overrideMaxWakesPerHour,
  ) => checkTrip(projectId, nowMs, overrideMaxWakesPerHour).cooldownRemainingMs;

  const recordWake: ProjectCircuitBreakerService["Service"]["recordWake"] = Effect.fn(
    "ProjectCircuitBreakerService.recordWake",
  )(function* (projectId, nowMs, options) {
    let record = pruneRecord(projectId, nowMs);
    if (record === null) {
      record = {
        wakeTimestamps: [],
        consecutiveFailures: 0,
        tightLoopKey: null,
        tightLoopTimestamps: [],
        guardTripReason: null,
        guardCooldownUntilMs: null,
      };
      records.set(projectId, record);
    }

    record.wakeTimestamps.push(nowMs);

    if (options?.failed === true) {
      record.consecutiveFailures += 1;
      if (record.consecutiveFailures >= CONSECUTIVE_FAILURE_THRESHOLD) {
        record.guardTripReason = "consecutive_failures";
        record.guardCooldownUntilMs = Math.max(
          record.guardCooldownUntilMs ?? 0,
          nowMs + TIGHT_LOOP_COOLDOWN_MS,
        );
      }
    } else {
      record.consecutiveFailures = 0;
      const tightLoopKey = options?.tightLoopKey?.trim() ?? "";
      if (tightLoopKey.length > 0) {
        if (record.tightLoopKey === tightLoopKey) {
          record.tightLoopTimestamps.push(nowMs);
        } else {
          record.tightLoopKey = tightLoopKey;
          record.tightLoopTimestamps = [nowMs];
        }
        if (record.tightLoopTimestamps.length >= TIGHT_LOOP_THRESHOLD) {
          record.guardTripReason = "tight_loop";
          record.guardCooldownUntilMs = Math.max(
            record.guardCooldownUntilMs ?? 0,
            nowMs + TIGHT_LOOP_COOLDOWN_MS,
          );
        }
      } else {
        record.tightLoopKey = null;
        record.tightLoopTimestamps = [];
      }
    }

    yield* scheduleExpiryWatcher(projectId);
    yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
  });

  const onConfigUpdated: ProjectCircuitBreakerService["Service"]["onConfigUpdated"] = Effect.fn(
    "ProjectCircuitBreakerService.onConfigUpdated",
  )(function* (projectId) {
    const nowMs = yield* nowEpochMs;
    const maxWakesPerHour = configService.getMaxWakesPerHourSync(projectId);
    const checked = evaluateState(projectId, nowMs, maxWakesPerHour);
    if (!checked.state.tripped && activeResumeHandler !== null) {
      yield* activeResumeHandler(projectId).pipe(Effect.ignore);
    }
    yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
  });

  const reset: ProjectCircuitBreakerService["Service"]["reset"] = Effect.fn(
    "ProjectCircuitBreakerService.reset",
  )(function* (projectId) {
    records.delete(projectId);
    yield* FiberMap.remove(expiryFibers, projectId);
    const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
    const maxWakesPerHour =
      config?.maxWakesPerHour ?? configService.getMaxWakesPerHourSync(projectId);
    const resumedDrain =
      activeResumeHandler !== null
        ? yield* activeResumeHandler(projectId).pipe(Effect.orElseSucceed(() => false))
        : false;
    yield* configService.notifyChange({ projectId, area: "circuit_breaker" });
    return {
      circuitBreaker: {
        wakesInWindow: 0,
        maxWakesPerHour,
        tripped: false,
        cooldownUntil: null,
        tripReason: null,
        consecutiveFailures: 0,
        rapidWakesInWindow: 0,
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
    checkTrip,
    recordWake,
    onConfigUpdated,
    reset,
    registerResumeHandler,
  });
});

export const layer = Layer.effect(ProjectCircuitBreakerService, make);
