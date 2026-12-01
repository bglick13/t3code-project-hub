/**
 * Emits `onboarding.first_turn.started` and `onboarding.first_turn.completed` at most once
 * per install without requiring any database schema migration.
 *
 * @module FirstTurnTracker
 */
import type { AnalyticsTurnTerminalStatus } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

const MILESTONES_FILENAME = "telemetry-milestones.json";

const MilestoneStateSchema = Schema.Struct({
  firstTurnStarted: Schema.Boolean,
  firstTurnCompleted: Schema.Boolean,
});
type MilestoneState = typeof MilestoneStateSchema.Type;

const decodeMilestones = Schema.decodeUnknownOption(Schema.fromJsonString(MilestoneStateSchema));
const encodeMilestones = Schema.encodeSync(Schema.fromJsonString(MilestoneStateSchema));

const ALLOWED_START_KEYS = new Set([
  "surface",
  "connectionMethod",
  "clientOs",
  "clientDeviceType",
  "webDeployment",
]);

function sanitizeStartProperties(
  properties: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (properties === undefined) return {};
  return Object.fromEntries(
    Object.entries(properties).filter(
      ([key, value]) => ALLOWED_START_KEYS.has(key) && value !== undefined,
    ),
  );
}

export class FirstTurnTracker extends Context.Reference<{
  readonly recordTurnStarted: (
    properties?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void>;
  readonly recordTurnCompleted: (input: {
    readonly terminalStatus: AnalyticsTurnTerminalStatus;
    readonly provider: string;
  }) => Effect.Effect<void>;
}>("t3/telemetry/FirstTurnTracker", {
  defaultValue: () => ({
    recordTurnStarted: () => Effect.void,
    recordTurnCompleted: () => Effect.void,
  }),
}) {}

const make = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const filePath = path.join(serverConfig.stateDir, MILESTONES_FILENAME);
  const stateRef = yield* Ref.make<MilestoneState | null>(null);
  const lock = yield* Semaphore.make(1);

  const readExistingRunCount = Effect.gen(function* () {
    if (Option.isNone(sqlOpt)) return 0;
    const rows = yield* sqlOpt.value<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs
    `.pipe(Effect.orElseSucceed(() => []));
    return Number(rows[0]?.count ?? 0);
  });

  const persistState = (state: MilestoneState) =>
    writeFileStringAtomically({
      filePath,
      contents: encodeMilestones(state),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.ignoreCause,
    );

  const loadStateLocked = Effect.gen(function* () {
    const cached = yield* Ref.get(stateRef);
    if (cached !== null) return cached;

    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isSome(raw)) {
      const decoded = decodeMilestones(raw.value);
      if (Option.isSome(decoded)) {
        yield* Ref.set(stateRef, decoded.value);
        return decoded.value;
      }
    }

    // An upgraded install that already has historical runs should not emit a spurious first turn.
    const existingRuns = yield* readExistingRunCount;
    const initial: MilestoneState =
      existingRuns > 1
        ? { firstTurnStarted: true, firstTurnCompleted: true }
        : { firstTurnStarted: false, firstTurnCompleted: false };
    yield* Ref.set(stateRef, initial);
    if (existingRuns > 1) {
      yield* persistState(initial);
    }
    return initial;
  });

  const recordTurnStarted = Effect.fn("FirstTurnTracker.recordTurnStarted")(function* (
    properties?: Readonly<Record<string, unknown>>,
  ) {
    const cached = yield* Ref.get(stateRef);
    if (cached?.firstTurnStarted === true) return;
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* loadStateLocked;
          if (current.firstTurnStarted) return;
          const next: MilestoneState = { ...current, firstTurnStarted: true };
          yield* Ref.set(stateRef, next);
          yield* persistState(next);
          yield* analytics.record(
            "onboarding.first_turn.started",
            sanitizeStartProperties(properties),
          );
        }),
      )
      .pipe(Effect.ignoreCause);
  });

  const recordTurnCompleted = Effect.fn("FirstTurnTracker.recordTurnCompleted")(function* (input: {
    readonly terminalStatus: AnalyticsTurnTerminalStatus;
    readonly provider: string;
  }) {
    const cached = yield* Ref.get(stateRef);
    if (cached?.firstTurnCompleted === true) return;
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* loadStateLocked;
          if (current.firstTurnCompleted) return;
          const next: MilestoneState = { ...current, firstTurnCompleted: true };
          yield* Ref.set(stateRef, next);
          yield* persistState(next);
          yield* analytics.record("onboarding.first_turn.completed", {
            terminalStatus: input.terminalStatus,
            provider: input.provider,
          });
        }),
      )
      .pipe(Effect.ignoreCause);
  });

  return { recordTurnStarted, recordTurnCompleted };
});

export const layer = Layer.effect(FirstTurnTracker, make);
