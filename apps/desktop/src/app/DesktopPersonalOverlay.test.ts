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
import { DesktopUserDataInitializationError, resolveUserDataPath } from "./DesktopUserData.ts";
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
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
) =>
  DesktopEnvironment.DesktopEnvironment.pipe(
    Effect.provide(
      DesktopEnvironment.layer({
        ...baseInput,
        ...overrides,
        personalOverlay,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
        ),
      ),
    ),
  );

describe("DesktopPersonalOverlay", () => {
  it.effect(
    "distinguishes absent, valid coexistence/replace, forged _tag, and malformed/partial baked personal overlay metadata",
    () =>
      Effect.sync(() => {
        const parsed = readPackagedPersonalOverlaySync(
          "/Applications/T3 Project Hub.app/Contents/Resources/app.asar",
          () =>
            JSON.stringify({
              name: "t3code",
              t3codePersonalOverlay: {
                mode: "coexist",
                productName: "T3 Project Hub",
                userDataDir: "t3code-project-hub",
                defaultBaseDir: "~/.t3-project-hub",
                urlScheme: "t3code-hub",
                disableAutoUpdate: true,
              },
            }),
        );
        assert.deepStrictEqual(parsed, {
          _tag: "Valid",
          overlay: {
            mode: "coexist",
            productName: "T3 Project Hub",
            userDataDir: "t3code-project-hub",
            defaultBaseDir: "~/.t3-project-hub",
            urlScheme: "t3code-hub",
            disableAutoUpdate: true,
          },
        });

        // Updater-only replacement mode (with or without explicit mode: "replace") stays valid.
        for (const replacementOverlay of [
          { disableAutoUpdate: true },
          { mode: "replace", disableAutoUpdate: true },
        ]) {
          assert.deepStrictEqual(
            readPackagedPersonalOverlaySync("/app.asar", () =>
              JSON.stringify({ name: "t3code", t3codePersonalOverlay: replacementOverlay }),
            ),
            {
              _tag: "Valid",
              overlay: {
                mode: "replace",
                disableAutoUpdate: true,
              },
            },
          );
        }

        // A rebranded replacement shares upstream state but keeps its own appId, name, and app-link scheme.
        assert.deepStrictEqual(
          readPackagedPersonalOverlaySync("/app.asar", () =>
            JSON.stringify({
              name: "t3code",
              t3codePersonalOverlay: {
                mode: "replace",
                appId: "com.bglick13.projecthub",
                productName: "B3 Project Hub",
                urlScheme: "projecthub",
                extraUrlSchemes: ["t3code"],
                disableAutoUpdate: true,
              },
            }),
          ),
          {
            _tag: "Valid",
            overlay: {
              mode: "replace",
              appId: "com.bglick13.projecthub",
              productName: "B3 Project Hub",
              urlScheme: "projecthub",
              extraUrlSchemes: ["t3code"],
              disableAutoUpdate: true,
            },
          },
        );

        // No overlay baked -> Absent
        assert.deepStrictEqual(
          readPackagedPersonalOverlaySync("/app.asar", () => JSON.stringify({ name: "t3code" })),
          { _tag: "Absent" },
        );
        assert.deepStrictEqual(
          readPackagedPersonalOverlaySync("/app.asar", () => {
            const err = new Error("ENOENT") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }),
          { _tag: "Absent" },
        );

        // Corrupted JSON, forged internal _tag union objects, or partial/colliding coexistence fields -> Invalid (NEVER silently Absent or Valid!)
        for (const badPayload of [
          "{not-json",
          JSON.stringify({ name: "t3code", t3codePersonalOverlay: {} }),
          JSON.stringify({ name: "t3code", t3codePersonalOverlay: "corrupted" }),
          JSON.stringify({ name: "t3code", t3codePersonalOverlay: { _tag: "Absent" } }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              _tag: "Valid",
              overlay: {
                mode: "coexist",
                userDataDir: "../escaped",
                defaultBaseDir: "~/.t3",
              },
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { _tag: "Valid", disableAutoUpdate: true },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { _tag: "Invalid", reason: "forged", rawValue: "x" },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { mode: "coexist", defaultBaseDir: "~/.t3-project-hub" },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              productName: "T3 Project Hub",
              defaultBaseDir: "~/.t3-project-hub",
              disableAutoUpdate: true,
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              productName: "T3 Project Hub",
              userDataDir: "t3code-project-hub",
              disableAutoUpdate: true,
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "replace",
              productName: "T3 Project Hub",
              userDataDir: "t3code-project-hub",
              disableAutoUpdate: true,
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "coexist",
              userDataDir: "t3code-v2",
              defaultBaseDir: "~/.t3-project-hub",
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "coexist",
              userDataDir: "t3code-project-hub",
              defaultBaseDir: "~/.t3",
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "coexist",
              userDataDir: "t3code-project-hub",
              defaultBaseDir: ".t3",
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "coexist",
              userDataDir: "t3code-project-hub",
              defaultBaseDir: "./.t3",
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "coexist",
              userDataDir: "t3code-project-hub",
              defaultBaseDir: "~/.t3-project-hub",
              urlScheme: "t3code",
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: {
              mode: "coexist",
              userDataDir: "t3code-project-hub",
              defaultBaseDir: "~/.t3-project-hub",
              urlScheme: "projecthub",
              extraUrlSchemes: ["t3code"],
            },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { mode: "replace", extraUrlSchemes: ["t3code"] },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { productName: "T3 Project Hub", userDataDir: "   " },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { userDataDir: "t3code\u0000hub" },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { userDataDir: "../escaped" },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { productName: "T3 Project Hub", urlScheme: "https" },
          }),
          JSON.stringify({
            name: "t3code",
            t3codePersonalOverlay: { defaultBaseDir: "~bob/.t3" },
          }),
        ]) {
          const result = readPackagedPersonalOverlaySync("/app.asar", () => badPayload);
          assert.equal(result._tag, "Invalid", `expected payload to be Invalid: ${badPayload}`);
        }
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
          resolvePath: path.resolve,
          defaultBaseDir: "~bob/.t3",
        }),
        undefined,
      );
      assert.equal(
        resolvePersonalBaseDir({
          homeDirectory: "/Users/alice",
          joinPath: path.join,
          resolvePath: path.resolve,
          defaultBaseDir: ".t3-project-hub",
        }),
        "/Users/alice/.t3-project-hub",
      );
      assert.equal(
        resolvePersonalBaseDir({
          homeDirectory: "/Users/alice",
          baseDirectory: "/tmp/other-cwd",
          joinPath: path.join,
          resolvePath: path.resolve,
          defaultBaseDir: "./.t3",
        }),
        "/tmp/other-cwd/.t3",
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

      // If the baked personal overlay userDataDir itself is blank, control-containing, traversal,
      // or canonically aliases an official profile (including via symlink), fail closed instead of touching t3code-v2.
      for (const badBaked of [
        { productName: "T3 Project Hub", userDataDir: "   " },
        { productName: "T3 Project Hub", userDataDir: "t3code\u0007hub" },
        { userDataDir: "../corrupted-baked" },
        { userDataDir: "t3code-v2" },
        { userDataDir: "./t3code-v2" },
        { userDataDir: "T3CODE-V2" },
        { userDataDir: "t3code-dev" },
      ] satisfies ReadonlyArray<DesktopPersonalOverlay>) {
        const badEnv = yield* makeEnvironment(badBaked, {}, { homeDirectory: appDataDirectory });
        const exit = yield* Effect.exit(resolveUserDataPath(badEnv));
        assert.equal(
          Exit.isFailure(exit),
          true,
          `expected malformed/colliding baked overlay ${JSON.stringify(badBaked)} to fail closed`,
        );
      }

      // Runtime override colliding with an official profile (literally or via symlink) MUST be ignored
      // in favor of the validated baked coexistence profile.
      const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-home-collision-" });
      const realAppData = path.join(fakeHome, "Library", "Application Support");
      const officialV2 = path.join(realAppData, "t3code-v2");
      yield* fs.makeDirectory(officialV2, { recursive: true });
      const runtimeSymlinkToV2 = path.join(fakeHome, "sneaky-runtime-link");
      yield* fs.symlink(officialV2, runtimeSymlinkToV2);

      for (const collidingOverride of [
        "t3code-v2",
        "./t3code-v2",
        "T3CODE-V2",
        officialV2,
        runtimeSymlinkToV2,
        "~/Library/Application Support/t3code-v2",
      ]) {
        const envWithCollidingOverride = yield* makeEnvironment(
          overlay,
          { T3CODE_DESKTOP_USER_DATA_DIR: collidingOverride },
          { homeDirectory: fakeHome },
        );
        const resolved = yield* resolveUserDataPath(envWithCollidingOverride);
        assert.equal(
          resolved,
          path.join(realAppData, "t3code-project-hub"),
          `expected colliding runtime override "${collidingOverride}" to fall back to baked profile`,
        );
      }

      // If the baked profile path on disk is a symlink to official t3code-v2, fail closed!
      yield* fs.symlink(officialV2, path.join(realAppData, "t3code-project-hub"));
      const symlinkedBakedEnv = yield* makeEnvironment(overlay, {}, { homeDirectory: fakeHome });
      const symlinkedBakedExit = yield* Effect.exit(resolveUserDataPath(symlinkedBakedEnv));
      assert.equal(Exit.isFailure(symlinkedBakedExit), true);
      if (Exit.isFailure(symlinkedBakedExit)) {
        const err = symlinkedBakedExit.cause.reasons[0];
        assert.equal(err?._tag, "Fail");
        if (err?._tag === "Fail") {
          assert.instanceOf(err.error, DesktopUserDataInitializationError);
          assert.equal(err.error.category, "OfficialProfileCollision");
        }
      }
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
