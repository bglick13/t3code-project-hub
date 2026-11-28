import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  readPackagedPersonalOverlaySync,
  resolvePersonalBaseDir,
  resolvePersonalUserDataDir,
  type DesktopPersonalOverlay,
} from "./DesktopPersonalOverlay.ts";
import { resolveUserDataPath } from "./DesktopUserData.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { makeHarness } from "../updates/updatesTestHarness.ts";

const baseInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.1.13",
  appPath: "/Applications/T3 Project Hub.app/Contents/Resources/app.asar",
  isPackaged: true,
  resourcesPath: "/Applications/T3 Project Hub.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const makeEnvironment = (
  personalOverlay?: DesktopPersonalOverlay,
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.DesktopEnvironment.pipe(
    Effect.provide(
      DesktopEnvironment.layer({
        ...baseInput,
        personalOverlay,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
        ),
      ),
    ),
  );

describe("DesktopPersonalOverlay", () => {
  it.effect("reads optional packaged personal overlay metadata and ignores invalid payloads", () =>
    Effect.sync(() => {
      const parsed = readPackagedPersonalOverlaySync(
        "/Applications/T3 Project Hub.app/Contents/Resources/app.asar",
        () =>
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              productName: "T3 Project Hub",
              userDataDir: "t3code-project-hub",
              defaultBaseDir: "~/.t3-project-hub",
              urlScheme: "t3code-hub",
              disableAutoUpdate: true,
            },
          }),
      );
      assert.deepStrictEqual(parsed, {
        productName: "T3 Project Hub",
        userDataDir: "t3code-project-hub",
        defaultBaseDir: "~/.t3-project-hub",
        urlScheme: "t3code-hub",
        disableAutoUpdate: true,
      });

      assert.equal(
        readPackagedPersonalOverlaySync("/app.asar", () => JSON.stringify({ name: "t3code" })),
        undefined,
      );
      assert.equal(
        readPackagedPersonalOverlaySync("/app.asar", () => "{not-json"),
        undefined,
      );
    }),
  );

  it.effect("resolves isolated userData and baseDir while letting runtime env override", () =>
    Effect.gen(function* () {
      const overlay: DesktopPersonalOverlay = {
        productName: "T3 Project Hub",
        userDataDir: "t3code-project-hub",
        defaultBaseDir: "~/.t3-project-hub",
        disableAutoUpdate: true,
      };

      const packagedEnv = yield* makeEnvironment(overlay);
      assert.equal(packagedEnv.displayName, "T3 Project Hub");
      assert.equal(packagedEnv.baseDir, "/Users/alice/.t3-project-hub");
      assert.equal(packagedEnv.stateDir, "/Users/alice/.t3-project-hub/userdata");
      assert.equal(Option.getOrUndefined(packagedEnv.userDataDirOverride), "t3code-project-hub");
      assert.equal(packagedEnv.disableAutoUpdateByBuild, true);

      const isolatedUserData = yield* resolveUserDataPath(packagedEnv).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodePath.layerPosix)),
      );
      assert.equal(isolatedUserData, "/Users/alice/Library/Application Support/t3code-project-hub");

      // Runtime env vars override baked personal defaults cleanly.
      const overriddenEnv = yield* makeEnvironment(overlay, {
        T3CODE_HOME: "/tmp/custom-hub-home",
        T3CODE_DESKTOP_USER_DATA_DIR: "/tmp/custom-electron-profile",
      });
      assert.equal(overriddenEnv.baseDir, "/tmp/custom-hub-home");
      assert.equal(overriddenEnv.stateDir, "/tmp/custom-hub-home/userdata");
      const overriddenUserData = yield* resolveUserDataPath(overriddenEnv).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodePath.layerPosix)),
      );
      assert.equal(overriddenUserData, "/tmp/custom-electron-profile");
    }),
  );

  it.effect("rejects directory traversal in userDataDir overrides and unsafe tilde baseDirs", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(
        resolvePersonalUserDataDir({
          appDataDirectory: "/Users/alice/Library/Application Support",
          override: "../escaped",
          isAbsolute: path.isAbsolute,
          joinPath: path.join,
          resolvePath: path.resolve,
        }),
        undefined,
      );
      assert.equal(
        resolvePersonalBaseDir({
          homeDirectory: "/Users/alice",
          joinPath: path.join,
          defaultBaseDir: "~bob/.t3",
        }),
        undefined,
      );

      const fs = yield* FileSystem.FileSystem;
      const appDataDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-userdata-safe-" });
      const fallback = yield* resolveUserDataPath({
        appDataDirectory,
        isDevelopment: false,
        platform: "darwin",
        userDataDirOverride: Option.some("../escaped"),
      });
      assert.equal(fallback, path.join(appDataDirectory, "t3code-v2"));

      // When a baked personal overlay profile exists, an invalid runtime env override MUST fall
      // back to the baked personal overlay profile (never Nightly's t3code-v2).
      const overlay: DesktopPersonalOverlay = {
        productName: "T3 Project Hub",
        userDataDir: "t3code-project-hub",
        defaultBaseDir: "~/.t3-project-hub",
        urlScheme: "t3code-hub",
        disableAutoUpdate: true,
      };
      for (const invalidRuntimeOverride of ["../escaped", ".", "./"]) {
        const envWithBadOverride = yield* makeEnvironment(overlay, {
          T3CODE_DESKTOP_USER_DATA_DIR: invalidRuntimeOverride,
        });
        assert.equal(
          Option.getOrUndefined(envWithBadOverride.personalOverlayUrlScheme),
          "t3code-hub",
        );
        const resolved = yield* resolveUserDataPath(envWithBadOverride).pipe(
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodePath.layerPosix)),
        );
        assert.equal(
          resolved,
          "/Users/alice/Library/Application Support/t3code-project-hub",
          `expected invalid runtime override "${invalidRuntimeOverride}" to preserve baked profile`,
        );
      }

      // If the baked personal overlay userDataDir itself is invalid, fail closed instead of touching t3code-v2.
      const corruptedBakedExit = yield* Effect.exit(
        resolveUserDataPath({
          appDataDirectory,
          isDevelopment: false,
          platform: "darwin",
          userDataDirOverride: Option.some("../escaped"),
          personalOverlayUserDataDir: Option.some("../corrupted-baked"),
        }),
      );
      assert.equal(Exit.isFailure(corruptedBakedExit), true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "disables auto-updates when disableAutoUpdateByBuild is true even if mock updates and policy feed exist",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          policy: {
            mode: "auto",
            feedUrl: "https://updates.example.com",
            allowNightly: true,
            message: null,
          },
          personalOverlay: {
            disableAutoUpdate: true,
          },
        });
        yield* Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          const state = yield* updates.getState;
          assert.equal(state.enabled, false);
          assert.equal(state.status, "disabled");
          assert.equal(state.message, "Automatic updates are disabled for this personal build.");
          assert.equal(harness.feedUrls().length, 0);
          assert.equal(harness.checkCount(), 0);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
});
