import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as FirstTurnTracker from "./FirstTurnTracker.ts";

interface RecordedEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>> | undefined;
}

const makeTestLayer = (recorded: Array<RecordedEvent>) => {
  const analyticsLayer = Layer.succeed(
    AnalyticsService.AnalyticsService,
    AnalyticsService.AnalyticsService.of({
      record: (event, properties) =>
        Effect.sync(() => {
          recorded.push({ event, properties });
          return true;
        }),
      flush: Effect.void,
      recordOwners: () => Effect.void,
    }),
  );
  return FirstTurnTracker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        analyticsLayer,
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-first-turn-" }),
      ),
    ),
  );
};

it.layer(NodeServices.layer)("FirstTurnTracker", (it) => {
  it.effect("emits first_turn.started and first_turn.completed once and strips non-enum keys", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedEvent> = [];
      const layer = makeTestLayer(recorded);
      yield* Effect.gen(function* () {
        const tracker = yield* FirstTurnTracker.FirstTurnTracker;
        yield* tracker.recordTurnStarted({
          surface: "desktop",
          connectionMethod: "ssh",
          threadId: "secret-thread-id",
          prompt: "do not leak",
        });
        yield* tracker.recordTurnStarted({ surface: "web", connectionMethod: "relay" });
        yield* tracker.recordTurnCompleted({
          terminalStatus: "completed",
          provider: "claudeAgent",
        });
        yield* tracker.recordTurnCompleted({
          terminalStatus: "failed",
          provider: "codex",
        });
      }).pipe(Effect.provide(layer));

      assert.deepEqual(recorded, [
        {
          event: "onboarding.first_turn.started",
          properties: { surface: "desktop", connectionMethod: "ssh" },
        },
        {
          event: "onboarding.first_turn.completed",
          properties: { terminalStatus: "completed", provider: "claudeAgent" },
        },
      ]);
    }),
  );
});
