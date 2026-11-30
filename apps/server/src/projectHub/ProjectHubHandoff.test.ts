import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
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

// The same transfer service, except its tombstone write fails like a crash before the commit.
const transferWithFailingTombstone = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    // Fresh, or the memoized service from the test env (with the real config) is reused.
    return Layer.fresh(ProjectHubTransferService.layer).pipe(
      Layer.provide(
        Layer.succeed(ProjectHubConfigService.ProjectHubConfigService, {
          ...config,
          markHandedOff: () =>
            Effect.fail(new ProjectHubStorageError({ operation: "test.crash", cause: "injected" })),
        }),
      ),
      Layer.provide(NodeCrypto.layer),
    );
  }),
);

it.effect(
  "a handoff publishes its bundle only after the tombstone commits, and a retry finishes it",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
      const projectId = ProjectId.make("proj-handoff-publish");
      const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-out-" });
      const outFile = path.join(outDir, "bundle.json");

      yield* hub.enable({ projectId, goal: "Move me", createCoordinatorThread: false });

      // Crash before the tombstone commits: nothing is published and the Hub still runs here.
      const beforeCommit = yield* Effect.flip(
        Effect.gen(function* () {
          const failing = yield* ProjectHubTransferService.ProjectHubTransferService;
          return yield* failing.exportProjectHubBundleToFile(projectId, outFile, {
            handoffTo: "vps-west",
          });
        }).pipe(Effect.provide(transferWithFailingTombstone)),
      );
      expect(beforeCommit._tag).toBe("ProjectHubStorageError");
      expect(yield* fs.readDirectory(outDir)).toEqual([]);
      expect((yield* config.get(projectId))?.enabled).toBe(true);
      expect((yield* config.get(projectId))?.handoffTombstone).toBeNull();

      // Crash after the commit, before publication (the rename onto a directory fails).
      yield* fs.makeDirectory(path.join(outFile, "blocker"), { recursive: true });
      const beforePublish = yield* Effect.flip(
        transfer.exportProjectHubBundleToFile(projectId, outFile, { handoffTo: "vps-west" }),
      );
      expect(beforePublish._tag).toBe("ProjectHubStorageError");
      const tombstoned = yield* config.get(projectId);
      expect(tombstoned?.enabled).toBe(false);
      expect(tombstoned?.handoffTombstone?.movedTo).toBe("vps-west");
      expect(yield* fs.readDirectory(outDir)).toEqual(["bundle.json"]);

      // Retrying to the same destination publishes a bundle the destination imports enabled.
      yield* fs.remove(outFile, { recursive: true });
      const finished = yield* transfer.exportProjectHubBundleToFile(projectId, outFile, {
        handoffTo: "vps-west",
      });
      expect(finished.handoffTombstone).toEqual(tombstoned?.handoffTombstone);
      expect(yield* fs.readDirectory(outDir)).toEqual(["bundle.json"]);
      const published = yield* ProjectHubTransferService.validateProjectHubBundleFile(outFile).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(published.bundle.payload.config.enabled).toBe(true);
      expect(published.bundle.payload.config.goal).toBe("Move me");

      // A second handoff to another destination is refused and leaves the bundle alone.
      const elsewhere = yield* Effect.flip(
        transfer.exportProjectHubBundleToFile(projectId, path.join(outDir, "other.json"), {
          handoffTo: "laptop",
        }),
      );
      expect(elsewhere._tag).toBe("ProjectHubConflictError");
      expect(elsewhere.message).toContain("already moved to environment 'vps-west'");
      const concurrent = yield* Effect.flip(config.markHandedOff({ projectId, movedTo: "laptop" }));
      expect(concurrent._tag).toBe("ProjectHubConflictError");
      expect(yield* fs.readDirectory(outDir)).toEqual(["bundle.json"]);
      expect((yield* config.get(projectId))?.handoffTombstone?.movedTo).toBe("vps-west");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("publish"))),
);

it.effect("import --overwrite onto a handed-off Hub keeps it tombstoned unless confirmed", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
    const projectId = ProjectId.make("proj-handoff-import");

    yield* hub.enable({ projectId, goal: "Round trip", createCoordinatorThread: false });
    const bundle = yield* transfer.exportProjectHubBundle(projectId);
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });

    const kept = yield* transfer.importProjectHubBundle(projectId, bundle, {
      overwrite: true,
      createCoordinatorThread: true,
    });
    expect(kept.handoffTombstone?.movedTo).toBe("vps-west");
    expect(kept.coordinatorLaunchStatus).toBe("skipped");
    const afterKept = yield* config.get(projectId);
    expect(afterKept?.enabled).toBe(false);
    expect(afterKept?.handoffTombstone?.movedTo).toBe("vps-west");
    expect(config.isEnabledSync(projectId)).toBe(false);

    const wrong = yield* Effect.flip(
      transfer.importProjectHubBundle(projectId, bundle, {
        overwrite: true,
        confirmMovedTo: "laptop",
      }),
    );
    expect(wrong._tag).toBe("ProjectHubConflictError");
    expect((yield* config.get(projectId))?.handoffTombstone?.movedTo).toBe("vps-west");

    const confirmed = yield* transfer.importProjectHubBundle(projectId, bundle, {
      overwrite: true,
      confirmMovedTo: "vps-west",
    });
    expect(confirmed.handoffTombstone).toBeNull();
    const afterConfirmed = yield* config.get(projectId);
    expect(afterConfirmed?.enabled).toBe(true);
    expect(afterConfirmed?.handoffTombstone).toBeNull();

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("import"))),
);

it.effect("isDisabledHubCoordinator reads the persisted Hub state", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const projectId = ProjectId.make("proj-handoff-coordinator");
    const coordinator = ThreadId.make("thread-coordinator");

    yield* config.upsert({ projectId, enabled: true, coordinatorThreadId: coordinator });
    expect(yield* config.isDisabledHubCoordinator(coordinator)).toBe(false);
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });
    expect(yield* config.isDisabledHubCoordinator(coordinator)).toBe(true);
    expect(yield* config.isDisabledHubCoordinator(ThreadId.make("thread-other"))).toBe(false);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("coordinator"))),
);
