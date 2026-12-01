import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
      assert.equal(environment.appUserModelId, "com.t3tools.t3code");
    }),
  );

  it.effect(
    "derives Windows appUserModelId from the packaged overlay appId or falls back to upstream default",
    () =>
      Effect.gen(function* () {
        const defaultProd = yield* makeEnvironment({ platform: "win32", isPackaged: true });
        assert.equal(defaultProd.appUserModelId, "com.t3tools.t3code");

        const defaultDev = yield* makeEnvironment(
          { platform: "win32", isPackaged: false },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );
        assert.equal(defaultDev.appUserModelId, "com.t3tools.t3code.dev");

        const brandedProd = yield* makeEnvironment({
          platform: "win32",
          isPackaged: true,
          personalOverlay: {
            mode: "replace",
            appId: "com.bglick13.projecthub",
            productName: "B3 Project Hub",
          },
        });
        assert.equal(brandedProd.appUserModelId, "com.bglick13.projecthub");

        const brandedDev = yield* makeEnvironment(
          {
            platform: "win32",
            isPackaged: false,
            personalOverlay: {
              mode: "replace",
              appId: "com.bglick13.projecthub",
              productName: "B3 Project Hub",
            },
          },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );
        assert.equal(brandedDev.appUserModelId, "com.bglick13.projecthub.dev");

        const overridden = yield* makeEnvironment(
          {
            platform: "win32",
            isPackaged: true,
            personalOverlay: {
              mode: "replace",
              appId: "com.bglick13.projecthub",
              productName: "B3 Project Hub",
            },
          },
          { T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.custom.override" },
        );
        assert.equal(overridden.appUserModelId, "com.custom.override");
      }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );

  it.effect(
    "preserves personalOverlayError when baked coexistence metadata has blank or control-containing userDataDir",
    () =>
      Effect.gen(function* () {
        const blankOverlayEnv = yield* makeEnvironment({
          isPackaged: true,
          personalOverlay: { productName: "T3 Project Hub", userDataDir: "   " },
        });
        assert.isTrue(Option.isSome(blankOverlayEnv.personalOverlayError));
        assert.isTrue(Option.isNone(blankOverlayEnv.personalOverlayUserDataDir));

        const controlOverlayEnv = yield* makeEnvironment({
          isPackaged: true,
          personalOverlay: { userDataDir: "t3code\u0000hub" },
        });
        assert.isTrue(Option.isSome(controlOverlayEnv.personalOverlayError));

        const absentOverlayEnv = yield* makeEnvironment({ isPackaged: true });
        assert.isTrue(Option.isNone(absentOverlayEnv.personalOverlayError));

        // Updater-only replacement overlay stays valid and preserves upstream ~/.t3 state dir.
        const replacementEnv = yield* makeEnvironment({
          isPackaged: true,
          personalOverlay: { mode: "replace", disableAutoUpdate: true },
        });
        assert.isTrue(Option.isNone(replacementEnv.personalOverlayError));
        assert.isTrue(Option.isNone(replacementEnv.personalOverlayBaseDirError));
        assert.equal(replacementEnv.disableAutoUpdateByBuild, true);
        assert.equal(replacementEnv.baseDir, "/Users/alice/.t3");
        assert.equal(replacementEnv.stateDir, "/Users/alice/.t3/userdata");
      }),
  );

  it.effect(
    "ignores colliding runtime T3CODE_HOME and records OfficialStateDirCollision when baked home or userdata symlinks to ~/.t3",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-env-coexist-" });
        const officialBase = path.join(fakeHome, ".t3");
        const officialUserdata = path.join(officialBase, "userdata");
        yield* fs.makeDirectory(officialUserdata, { recursive: true });

        const runtimeSymlink = path.join(fakeHome, "sneaky-runtime-t3");
        yield* fs.symlink(officialBase, runtimeSymlink);

        const overlay = {
          mode: "coexist" as const,
          productName: "T3 Project Hub",
          userDataDir: "t3code-project-hub",
          defaultBaseDir: "~/.t3-project-hub",
          urlScheme: "t3code-hub",
          disableAutoUpdate: true,
        };

        // Colliding runtime T3CODE_HOME falls back to validated baked personal defaultBaseDir.
        for (const collidingHome of [officialBase, "~/.t3", runtimeSymlink]) {
          const env = yield* makeEnvironment(
            { isPackaged: true, homeDirectory: fakeHome, personalOverlay: overlay },
            { T3CODE_HOME: collidingHome },
          );
          assert.isTrue(Option.isNone(env.personalOverlayBaseDirError));
          assert.equal(env.baseDir, path.join(fakeHome, ".t3-project-hub"));
          assert.equal(env.stateDir, path.join(fakeHome, ".t3-project-hub", "userdata"));
        }

        // Symlinked baked baseDir (~/.t3-project-hub -> ~/.t3) records OfficialStateDirCollision.
        yield* fs.symlink(officialBase, path.join(fakeHome, ".t3-project-hub"));
        const symlinkedHomeEnv = yield* makeEnvironment({
          isPackaged: true,
          homeDirectory: fakeHome,
          personalOverlay: overlay,
        });
        assert.isTrue(Option.isSome(symlinkedHomeEnv.personalOverlayBaseDirError));
        if (Option.isSome(symlinkedHomeEnv.personalOverlayBaseDirError)) {
          assert.equal(
            symlinkedHomeEnv.personalOverlayBaseDirError.value.category,
            "OfficialStateDirCollision",
          );
        }

        // Symlinked <bakedBaseDir>/userdata -> ~/.t3/userdata records OfficialStateDirCollision.
        const bakedDir = path.join(fakeHome, ".t3-project-hub-userdata-link");
        yield* fs.makeDirectory(bakedDir, { recursive: true });
        yield* fs.symlink(officialUserdata, path.join(bakedDir, "userdata"));
        const symlinkedUserdataEnv = yield* makeEnvironment({
          isPackaged: true,
          homeDirectory: fakeHome,
          personalOverlay: { ...overlay, defaultBaseDir: "~/.t3-project-hub-userdata-link" },
        });
        assert.isTrue(Option.isSome(symlinkedUserdataEnv.personalOverlayBaseDirError));
        if (Option.isSome(symlinkedUserdataEnv.personalOverlayBaseDirError)) {
          assert.equal(
            symlinkedUserdataEnv.personalOverlayBaseDirError.value.category,
            "OfficialStateDirCollision",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves relative coexistence T3CODE_HOME to an absolute path reused identically across Clerk and packaged server launch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-env-relative-" });
        const fakeHome = path.join(sandbox, "home");
        const otherCwd = path.join(sandbox, "other-cwd");
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });
        yield* fs.makeDirectory(otherCwd, { recursive: true });

        const overlay = {
          mode: "coexist" as const,
          productName: "T3 Project Hub",
          userDataDir: "t3code-project-hub",
          defaultBaseDir: "~/.t3-project-hub",
          urlScheme: "t3code-hub",
          disableAutoUpdate: true,
        };

        // When cwd !== homeDirectory and T3CODE_HOME is relative ".t3" / "./.t3", DesktopEnvironment resolves it
        // to the exact absolute <otherCwd>/.t3 so packaged backendCwd (= fakeHome) can never re-resolve ".t3" into ~/.t3.
        for (const relHome of [".t3", "./.t3"]) {
          const env = yield* makeEnvironment(
            { isPackaged: true, homeDirectory: fakeHome, cwd: otherCwd, personalOverlay: overlay },
            { T3CODE_HOME: relHome },
          );
          assert.isTrue(Option.isNone(env.personalOverlayBaseDirError));
          assert.equal(env.backendCwd, fakeHome);
          assert.isTrue(path.isAbsolute(env.baseDir));
          assert.equal(env.baseDir, path.join(otherCwd, ".t3"));
          assert.equal(env.stateDir, path.join(otherCwd, ".t3", "userdata"));
          // Clerk storage and backend bootstrap/env both derive from this exact absolute baseDir/stateDir.
          assert.equal(
            path.resolve(env.stateDir, "clerk"),
            path.join(otherCwd, ".t3", "userdata", "clerk"),
          );
          assert.equal(path.resolve(env.backendCwd, env.baseDir), path.join(otherCwd, ".t3"));
        }

        // When cwd === homeDirectory and T3CODE_HOME is relative ".t3" / "./.t3", it collides with ~/.t3
        // and falls back to the validated absolute baked personal defaultBaseDir.
        for (const relHome of [".t3", "./.t3"]) {
          const env = yield* makeEnvironment(
            { isPackaged: true, homeDirectory: fakeHome, cwd: fakeHome, personalOverlay: overlay },
            { T3CODE_HOME: relHome },
          );
          assert.isTrue(Option.isNone(env.personalOverlayBaseDirError));
          assert.isTrue(path.isAbsolute(env.baseDir));
          assert.equal(env.baseDir, path.join(fakeHome, ".t3-project-hub"));
          assert.equal(env.stateDir, path.join(fakeHome, ".t3-project-hub", "userdata"));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
