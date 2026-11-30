import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_HUB_MODEL_DEFAULTS,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  projectHubNightlyDreamTimerId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);

const provider = (instanceId: string, models: ReadonlyArray<string>, status = "ready") =>
  decodeServerProvider({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status,
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T00:00:00.000Z",
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  });

const makeEnv = (providers: ReadonlyArray<ServerProvider>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-defaults-" });
      return ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
          }),
        ),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const allReady = [
  provider("claudeAgent", ["claude-sonnet-5-5", "claude-opus-5-5"]),
  provider("codex", ["gpt-6.2-sol"]),
];

const dreamTimers = (hub: ProjectHubService.ProjectHubService["Service"], projectId: ProjectId) =>
  hub.timers.list(projectId).pipe(Effect.map((list) => list.filter((t) => t.kind === "dream")));

it.effect("a new Hub starts with the default models, Dreaming on, and one nightly dream", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-defaults");

    const config = yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(config.coordinatorModelSelection).toEqual(
      DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator,
    );
    expect(config.workerModelPreferences).toEqual({
      implementation: DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.implementation,
      review: DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.review,
    });
    expect(config.dreamConfig).toMatchObject({ enabled: true, modelSelection: null });

    const [nightly, ...extra] = yield* dreamTimers(hub, projectId);
    expect(extra).toEqual([]);
    expect(nightly).toMatchObject({
      id: projectHubNightlyDreamTimerId(projectId),
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "03:00" },
    });

    // Re-enabling is not a new Hub: the stored config and the single timer stay as they are.
    yield* hub.updateConfig({ projectId, workerModelPreferences: { implementation: null } });
    yield* hub.updateConfig({ projectId, enabled: false });
    const reenabled = yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(reenabled.workerModelPreferences.implementation).toBeNull();
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(1);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("a default model whose provider is not ready falls back to today's pick", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-defaults-fallback");

    const config = yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(config.coordinatorModelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    });
    expect(config.workerModelPreferences).toEqual({
      implementation: null,
      review: DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.review,
    });
  }).pipe(
    Effect.provide(
      makeEnv([
        provider("claudeAgent", ["claude-opus-5-5"], "error"),
        provider("codex", ["gpt-6.2-sol"]),
      ]),
    ),
  ),
);

it.effect("Dreaming adopts a hand-made dream timer and round-trips off and on without a copy", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-adopt");

    yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      dreamConfig: { enabled: false },
    });
    expect(yield* dreamTimers(hub, projectId)).toEqual([]);

    const stale = yield* hub.timers.create({
      projectId,
      kind: "dream",
      title: "Old nightly dream",
      promptHint: "",
      schedule: { type: "fixed_time", timeOfDay: "03:00" },
    });
    yield* hub.timers.cancel(projectId, stale.id);
    yield* TestClock.adjust("1 hour");
    const handMade = yield* hub.timers.create({
      projectId,
      kind: "dream",
      title: "Nightly dream",
      promptHint: "",
      schedule: { type: "fixed_time", timeOfDay: "03:00", timezone: "America/New_York" },
    });
    // Not daily, so not the nightly dream: the switch leaves it running.
    const weekly = yield* hub.timers.create({
      projectId,
      kind: "dream",
      title: "Weekly dream",
      promptHint: "",
      schedule: { type: "fixed_time", timeOfDay: "04:00", weekdays: [1] },
    });

    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: true } });
    const adopted = yield* dreamTimers(hub, projectId);
    expect(adopted).toHaveLength(3);
    expect(adopted.find((t) => t.id === handMade.id)).toMatchObject({
      enabled: true,
      schedule: handMade.schedule,
      nextFireAt: handMade.nextFireAt,
    });

    const enabledIds = () =>
      dreamTimers(hub, projectId).pipe(
        Effect.map((list) =>
          list
            .filter((t) => t.enabled)
            .map((t) => t.id)
            .toSorted(),
        ),
      );
    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: false } });
    expect(yield* enabledIds()).toEqual([weekly.id]);

    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: true } });
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(3);
    expect(yield* enabledIds()).toEqual([handMade.id, weekly.id].toSorted());

    // The time of day moves the adopted timer and keeps its own timezone.
    yield* hub.updateConfig({ projectId, nightlyDream: { timeOfDay: "05:30" } });
    const moved = (yield* dreamTimers(hub, projectId)).find((t) => t.id === handMade.id);
    expect(moved?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "05:30",
      timezone: "America/New_York",
    });

    // Other dream settings leave the timer alone; a bad time changes nothing.
    yield* hub.updateConfig({ projectId, dreamConfig: { idleMinutes: 90 } });
    const error = yield* Effect.flip(
      hub.updateConfig({
        projectId,
        dreamConfig: { minEvents: 9 },
        nightlyDream: { timeOfDay: "25:00" },
      }),
    );
    expect(error._tag).toBe("ProjectHubValidationError");
    expect((yield* hub.getConfig(projectId))?.dreamConfig.minEvents).toBe(5);
    expect(yield* enabledIds()).toHaveLength(2);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("the nightly dream switch alone creates, disables and re-enables the system timer", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-nightly-switch");
    const systemId = projectHubNightlyDreamTimerId(projectId);

    yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      dreamConfig: { enabled: false },
    });
    yield* hub.updateConfig({ projectId, nightlyDream: { enabled: true, timeOfDay: "02:15" } });
    yield* hub.updateConfig({ projectId, nightlyDream: { enabled: false } });
    expect(yield* dreamTimers(hub, projectId)).toMatchObject([
      { id: systemId, enabled: false, nextFireAt: null },
    ]);
    yield* hub.updateConfig({ projectId, nightlyDream: { enabled: true } });
    expect(yield* dreamTimers(hub, projectId)).toMatchObject([
      { id: systemId, enabled: true, schedule: { timeOfDay: "02:15" } },
    ]);
    // Idle dreaming stays as configured; the nightly switch only owns the timer.
    expect((yield* hub.getConfig(projectId))?.dreamConfig.enabled).toBe(false);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("bootstrap sets up one nightly dream, replays without a copy, and honors overrides", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-bootstrap-defaults");

    const first = yield* hub.bootstrapProject({
      projectId,
      goal: "Ship it",
      createCoordinatorThread: false,
      bootstrapKey: "boot-1",
    });
    expect(first.config.dreamConfig.enabled).toBe(true);
    expect(first.config.workerModelPreferences.review).toEqual(
      DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.review,
    );
    yield* hub.bootstrapProject({
      projectId,
      goal: "Ship it",
      createCoordinatorThread: false,
      bootstrapKey: "boot-1",
    });
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(1);

    const optedOut = ProjectId.make("proj-bootstrap-opt-out");
    const implementation = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    };
    const result = yield* hub.bootstrapProject({
      projectId: optedOut,
      createCoordinatorThread: false,
      workerModelPreferences: { implementation },
      dreamConfig: { enabled: false, minEvents: 3 },
    });
    expect(result.config.workerModelPreferences.implementation).toEqual(implementation);
    expect((yield* hub.getConfig(optedOut))?.dreamConfig).toMatchObject({
      enabled: false,
      minEvents: 3,
    });
    expect(yield* dreamTimers(hub, optedOut)).toEqual([]);
  }).pipe(Effect.provide(makeEnv(allReady))),
);
