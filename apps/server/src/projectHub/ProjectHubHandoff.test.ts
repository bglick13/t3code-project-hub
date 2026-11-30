import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return ProjectHubLayer.layerTest(
        path.join(NodeOS.tmpdir(), `t3-project-hub-handoff-${suffix}-${process.pid}`),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("a handed-off Hub stays disabled until re-enabled with confirmMovedTo", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const projectId = ProjectId.make("proj-handoff");

    yield* hub.enable({ projectId, goal: "Move me", createCoordinatorThread: false });
    const tombstoned = yield* config.markHandedOff({ projectId, movedTo: " vps-west " });
    expect(tombstoned.enabled).toBe(false);
    expect(tombstoned.handoffTombstone?.movedTo).toBe("vps-west");
    expect(config.isEnabledSync(projectId)).toBe(false);
    expect((yield* config.listSummaries())[0]?.handoffTombstone?.movedTo).toBe("vps-west");

    // Unrelated config edits keep the tombstone and leave the Hub off.
    const edited = yield* hub.updateConfig({ projectId, goal: "Still here" });
    expect(edited.enabled).toBe(false);
    expect(edited.handoffTombstone?.movedTo).toBe("vps-west");

    for (const attempt of [
      hub.enable({ projectId, createCoordinatorThread: false }),
      hub.enable({ projectId, createCoordinatorThread: false, confirmMovedTo: "laptop" }),
      hub.updateConfig({ projectId, enabled: true }),
    ]) {
      const error = yield* Effect.flip(attempt);
      expect(error._tag).toBe("ProjectHubConflictError");
      expect(error.message).toContain("moved to environment 'vps-west'");
    }
    expect((yield* config.get(projectId))?.enabled).toBe(false);

    const reenabled = yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      confirmMovedTo: "vps-west",
    });
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.handoffTombstone).toBeNull();
    expect((yield* config.get(projectId))?.handoffTombstone).toBeNull();
    expect(config.isEnabledSync(projectId)).toBe(true);

    // A plain disable/enable cycle needs no confirmation once the tombstone is cleared.
    yield* hub.updateConfig({ projectId, enabled: false });
    expect((yield* hub.updateConfig({ projectId, enabled: true })).enabled).toBe(true);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("reenable"))),
);

it.effect("timers on a disabled Hub do not fire until it is re-enabled", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const timers = yield* ProjectTimerService.ProjectTimerService;
    const projectId = ProjectId.make("proj-handoff-timers");

    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* timers.create({
      projectId,
      kind: "followup",
      title: "Check build",
      promptHint: "Verify build passed",
      schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
    });
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });

    expect(yield* timers.fireDueTimers("2020-01-01T00:05:00.000Z")).toHaveLength(0);

    yield* hub.updateConfig({ projectId, enabled: true, confirmMovedTo: "vps-west" });
    expect(yield* timers.fireDueTimers("2020-01-01T00:06:00.000Z")).toHaveLength(1);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("timers"))),
);

it.effect("markHandedOff fails for a project without a Hub", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;

    const error = yield* Effect.flip(
      config.markHandedOff({ projectId: ProjectId.make("proj-missing"), movedTo: "vps-west" }),
    );
    expect(error._tag).toBe("ProjectHubNotFoundError");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("missing"))),
);
