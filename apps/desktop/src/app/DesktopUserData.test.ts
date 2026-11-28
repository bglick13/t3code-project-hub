import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import {
  clearStaleGpuCaches,
  DesktopUserDataInitializationError,
  resolveCoexistenceBaseDir,
  resolveUserDataPath,
  validatePersonalStateDir,
} from "./DesktopUserData.ts";
import { readPackagedPersonalOverlaySync } from "./DesktopPersonalOverlay.ts";

it.effect.each(["t3code", "T3 Code (Alpha)"])(
  "preserves Windows credential keys from %s without copying browser databases",
  (sourceName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-profile-" });
      const source = path.join(directory, sourceName);
      const destination = path.join(directory, "t3code-v2");
      const state = '{"os_crypt":{"encrypted_key":"test-encrypted-key"}}';
      yield* fs.makeDirectory(path.join(directory, "T3 Code (Alpha)"), { recursive: true });
      yield* fs.makeDirectory(path.join(source, "IndexedDB"), { recursive: true });
      yield* fs.writeFileString(path.join(source, "Local State"), state);
      yield* fs.writeFileString(path.join(source, "IndexedDB", "LOCK"), "V1 owns this database");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(yield* fs.readFileString(path.join(destination, "Local State")), state);
      assert.equal(yield* fs.readFileString(path.join(source, "Local State")), state);
      assert.isFalse(yield* fs.exists(path.join(destination, "IndexedDB")));
      yield* fs.writeFileString(path.join(destination, "Local State"), "existing V2 state");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(
        yield* fs.readFileString(path.join(destination, "Local State")),
        "existing V2 state",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const gpuCacheDirectories = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

it.effect.each([
  { profile: "written by Electron 44.10.0", marker: "44.10.0" },
  { profile: "with no recorded Electron version", marker: undefined },
])("clears GPU caches $profile once when Electron 44.10.1 starts", ({ marker }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-gpu-cache-" });
    for (const name of gpuCacheDirectories) {
      yield* fs.makeDirectory(path.join(userDataPath, name), { recursive: true });
      yield* fs.writeFileString(path.join(userDataPath, name, "data_0"), "44.10.0 shaders");
    }
    yield* fs.makeDirectory(path.join(userDataPath, "Local Storage"), { recursive: true });
    yield* fs.writeFileString(path.join(userDataPath, "Local Storage", "LOCK"), "profile");
    yield* fs.writeFileString(path.join(userDataPath, "Local State"), "profile");
    if (marker !== undefined) {
      yield* fs.writeFileString(path.join(userDataPath, "gpu-cache-electron-version"), marker);
    }

    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

    const survivingCaches: Array<string> = [];
    for (const name of gpuCacheDirectories) {
      if (yield* fs.exists(path.join(userDataPath, name))) survivingCaches.push(name);
    }
    assert.deepStrictEqual(survivingCaches, []);
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "Local Storage", "LOCK")),
      "profile",
    );
    assert.equal(yield* fs.readFileString(path.join(userDataPath, "Local State")), "profile");

    yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
    yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
      "44.10.1 shaders",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps GPU caches built on the first launch of a fresh install", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appData = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-fresh-" });
    const userDataPath = path.join(appData, "t3code-v2");

    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
    yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
    yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
    yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

    assert.equal(
      yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
      "44.10.1 shaders",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("retries on the next launch when a GPU cache cannot be removed", () =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    const fileSystem = FileSystem.makeNoop({
      remove: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
            pathOrDescriptor: path,
          }),
        ),
      writeFileString: (path) =>
        Effect.sync(() => {
          writes.push(path);
        }),
    });

    yield* clearStaleGpuCaches({ userDataPath: "/profile", electronVersion: "44.10.1" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    assert.deepStrictEqual(writes, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects colliding runtime overrides in coexistence mode and fails closed on symlinked or invalid baked profiles",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDataDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-coexist-userdata-",
      });
      const officialV2 = path.join(appDataDirectory, "t3code-v2");
      yield* fs.makeDirectory(officialV2, { recursive: true });

      const runtimeLink = path.join(appDataDirectory, "runtime-alias-to-v2");
      yield* fs.symlink(officialV2, runtimeLink);

      // Colliding runtime overrides (literal and symlink) fall back to the validated baked profile.
      for (const override of ["t3code-v2", "./t3code-v2", runtimeLink]) {
        const resolved = yield* resolveUserDataPath({
          appDataDirectory,
          isDevelopment: false,
          platform: "darwin",
          userDataDirOverride: Option.some(override),
          personalOverlayUserDataDir: Option.some("t3code-project-hub"),
        });
        assert.equal(resolved, path.join(appDataDirectory, "t3code-project-hub"));
      }

      // Symlinked baked profile pointing to official t3code-v2 fails closed with DesktopUserDataInitializationError.
      const bakedLink = path.join(appDataDirectory, "baked-symlink-to-v2");
      yield* fs.symlink(officialV2, bakedLink);
      const bakedCollisionExit = yield* Effect.exit(
        resolveUserDataPath({
          appDataDirectory,
          isDevelopment: false,
          platform: "darwin",
          personalOverlayUserDataDir: Option.some("baked-symlink-to-v2"),
        }),
      );
      assert.isTrue(Exit.isFailure(bakedCollisionExit));

      // Malformed baked overlay error (including forged _tag or partial coexistence metadata) fails closed even when a valid runtime override is present.
      for (const badPackagedJson of [
        JSON.stringify({ name: "t3code", t3codePersonalOverlay: { _tag: "Absent" } }),
        JSON.stringify({
          name: "t3code",
          t3codePersonalOverlay: {
            mode: "coexist",
            productName: "T3 Project Hub",
            defaultBaseDir: "~/.t3-project-hub",
          },
        }),
      ]) {
        const parsed = readPackagedPersonalOverlaySync("/app.asar", () => badPackagedJson);
        assert.equal(parsed._tag, "Invalid");
        const overlayErrorExit = yield* Effect.exit(
          resolveUserDataPath({
            appDataDirectory,
            isDevelopment: false,
            platform: "darwin",
            userDataDirOverride: Option.some("t3code-safe-override"),
            personalOverlayError:
              parsed._tag === "Invalid" ? Option.some(parsed.reason) : Option.none(),
          }),
        );
        assert.isTrue(Exit.isFailure(overlayErrorExit));
        if (Exit.isFailure(overlayErrorExit)) {
          const reason = overlayErrorExit.cause.reasons[0];
          assert.equal(reason?._tag, "Fail");
          if (reason?._tag === "Fail") {
            assert.instanceOf(reason.error, DesktopUserDataInitializationError);
            assert.equal(reason.error.category, "InvalidPersonalOverlay");
          }
        }
      }

      // Updater-only replacement overlay has no personalOverlayUserDataDir and preserves upstream t3code-v2.
      const replacement = readPackagedPersonalOverlaySync("/app.asar", () =>
        JSON.stringify({
          name: "t3code",
          t3codePersonalOverlay: { mode: "replace", disableAutoUpdate: true },
        }),
      );
      assert.equal(replacement._tag, "Valid");
      const replacementUserData = yield* resolveUserDataPath({
        appDataDirectory,
        isDevelopment: false,
        platform: "darwin",
        personalOverlayUserDataDir:
          replacement._tag === "Valid"
            ? Option.fromUndefinedOr(replacement.overlay.userDataDir)
            : Option.none(),
        personalOverlayError: Option.none(),
      });
      assert.equal(replacementUserData, path.join(appDataDirectory, "t3code-v2"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "guards coexistence baseDir and userdata canonically against symlinks to official ~/.t3 and ~/.t3/userdata",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coexist-home-" });
      const officialBase = path.join(fakeHome, ".t3");
      const officialUserdata = path.join(officialBase, "userdata");
      yield* fs.makeDirectory(officialUserdata, { recursive: true });

      // Colliding runtime T3CODE_HOME (literal, tilde, symlinked home, or symlinked userdata child) is ignored in favor of baked defaultBaseDir.
      const runtimeSymlinkToOfficial = path.join(fakeHome, "runtime-link-to-t3");
      yield* fs.symlink(officialBase, runtimeSymlinkToOfficial);
      const runtimeWithSymlinkedUserdata = path.join(fakeHome, "runtime-poisoned-userdata");
      yield* fs.makeDirectory(runtimeWithSymlinkedUserdata, { recursive: true });
      yield* fs.symlink(officialUserdata, path.join(runtimeWithSymlinkedUserdata, "userdata"));

      for (const badRuntime of [
        officialBase,
        "~/.t3",
        "~/.t3/userdata",
        runtimeSymlinkToOfficial,
        runtimeWithSymlinkedUserdata,
      ]) {
        const resolution = yield* resolveCoexistenceBaseDir({
          homeDirectory: fakeHome,
          platform: "darwin",
          runtimeT3Home: Option.some(badRuntime),
          personalOverlayDefaultBaseDir: Option.some("~/.t3-project-hub"),
        });
        assert.deepStrictEqual(resolution, {
          _tag: "Ok",
          effectiveT3Home: Option.some(path.join(fakeHome, ".t3-project-hub")),
        });
      }

      // Symlinked baked baseDir (~/.t3-project-hub -> ~/.t3) fails closed.
      const symlinkedBakedBase = path.join(fakeHome, ".t3-symlinked-baked");
      yield* fs.symlink(officialBase, symlinkedBakedBase);
      const bakedHomeResolution = yield* resolveCoexistenceBaseDir({
        homeDirectory: fakeHome,
        platform: "darwin",
        runtimeT3Home: Option.none(),
        personalOverlayDefaultBaseDir: Option.some("~/.t3-symlinked-baked"),
      });
      assert.equal(bakedHomeResolution._tag, "Invalid");
      if (bakedHomeResolution._tag === "Invalid") {
        assert.equal(bakedHomeResolution.category, "OfficialStateDirCollision");
      }

      const bakedHomeValidateExit = yield* Effect.exit(
        validatePersonalStateDir({
          homeDirectory: fakeHome,
          platform: "darwin",
          baseDir: symlinkedBakedBase,
          stateDir: path.join(symlinkedBakedBase, "userdata"),
          personalOverlayDefaultBaseDir: Option.some("~/.t3-symlinked-baked"),
        }),
      );
      assert.isTrue(Exit.isFailure(bakedHomeValidateExit));
      if (Exit.isFailure(bakedHomeValidateExit)) {
        const reason = bakedHomeValidateExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, DesktopUserDataInitializationError);
          assert.equal(reason.error.category, "OfficialStateDirCollision");
        }
      }

      // Symlinked <bakedBaseDir>/userdata -> ~/.t3/userdata (including dangling symlink) fails closed.
      const bakedWithSymlinkedUserdata = path.join(fakeHome, ".t3-project-hub-linked-userdata");
      yield* fs.makeDirectory(bakedWithSymlinkedUserdata, { recursive: true });
      yield* fs.symlink(officialUserdata, path.join(bakedWithSymlinkedUserdata, "userdata"));
      const bakedUserdataExit = yield* Effect.exit(
        validatePersonalStateDir({
          homeDirectory: fakeHome,
          platform: "darwin",
          baseDir: bakedWithSymlinkedUserdata,
          stateDir: path.join(bakedWithSymlinkedUserdata, "userdata"),
          personalOverlayDefaultBaseDir: Option.some("~/.t3-project-hub-linked-userdata"),
        }),
      );
      assert.isTrue(Exit.isFailure(bakedUserdataExit));
      if (Exit.isFailure(bakedUserdataExit)) {
        const reason = bakedUserdataExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, DesktopUserDataInitializationError);
          assert.equal(reason.error.category, "OfficialStateDirCollision");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolves relative coexistence baseDirs to exact absolute paths before validation and prevents child-cwd ~/.t3 collisions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coexist-relative-" });
      const fakeHome = path.join(sandbox, "home");
      const otherCwd = path.join(sandbox, "other-cwd");
      const officialBase = path.join(fakeHome, ".t3");
      yield* fs.makeDirectory(path.join(officialBase, "userdata"), { recursive: true });
      yield* fs.makeDirectory(otherCwd, { recursive: true });

      // Relative baked defaultBaseDir (".t3" / "./.t3") anchors to homeDirectory and fails closed even when cwd !== homeDirectory.
      for (const badBakedRelative of [".t3", "./.t3", ".t3/userdata"]) {
        const res = yield* resolveCoexistenceBaseDir({
          homeDirectory: fakeHome,
          cwd: otherCwd,
          platform: "darwin",
          runtimeT3Home: Option.none(),
          personalOverlayDefaultBaseDir: Option.some(badBakedRelative),
        });
        assert.equal(
          res._tag,
          "Invalid",
          `expected baked "${badBakedRelative}" to collide with ~/.t3`,
        );
        if (res._tag === "Invalid") {
          assert.equal(res.category, "OfficialStateDirCollision");
        }
      }

      // Relative non-official baked defaultBaseDir resolves to an absolute path anchored to homeDirectory.
      const safeBakedRelative = yield* resolveCoexistenceBaseDir({
        homeDirectory: fakeHome,
        cwd: otherCwd,
        platform: "darwin",
        runtimeT3Home: Option.none(),
        personalOverlayDefaultBaseDir: Option.some(".t3-project-hub"),
      });
      assert.deepStrictEqual(safeBakedRelative, {
        _tag: "Ok",
        effectiveT3Home: Option.some(path.join(fakeHome, ".t3-project-hub")),
      });

      // Relative runtime T3CODE_HOME (".t3" / "./.t3") when cwd === homeDirectory collides with ~/.t3 and falls back to baked absolute dir.
      for (const relRuntime of [".t3", "./.t3"]) {
        const collidingWhenCwdIsHome = yield* resolveCoexistenceBaseDir({
          homeDirectory: fakeHome,
          cwd: fakeHome,
          platform: "darwin",
          runtimeT3Home: Option.some(relRuntime),
          personalOverlayDefaultBaseDir: Option.some("~/.t3-project-hub"),
        });
        assert.deepStrictEqual(collidingWhenCwdIsHome, {
          _tag: "Ok",
          effectiveT3Home: Option.some(path.join(fakeHome, ".t3-project-hub")),
        });
      }

      // Relative runtime T3CODE_HOME (".t3" / "./.t3") when cwd !== homeDirectory returns the EXACT absolute <otherCwd>/.t3
      // (never raw ".t3" that a server child with cwd=homeDirectory would re-resolve to ~/.t3!).
      for (const relRuntime of [".t3", "./.t3"]) {
        const resolvedOther = yield* resolveCoexistenceBaseDir({
          homeDirectory: fakeHome,
          cwd: otherCwd,
          platform: "darwin",
          runtimeT3Home: Option.some(relRuntime),
          personalOverlayDefaultBaseDir: Option.some("~/.t3-project-hub"),
        });
        assert.deepStrictEqual(resolvedOther, {
          _tag: "Ok",
          effectiveT3Home: Option.some(path.join(otherCwd, ".t3")),
        });
        if (resolvedOther._tag === "Ok" && Option.isSome(resolvedOther.effectiveT3Home)) {
          assert.isTrue(path.isAbsolute(resolvedOther.effectiveT3Home.value));
          assert.notEqual(resolvedOther.effectiveT3Home.value, officialBase);
        }
      }

      // If <otherCwd>/.t3 is a symlink to <fakeHome>/.t3, relative runtime T3CODE_HOME=".t3" is STILL caught and falls back.
      yield* fs.symlink(officialBase, path.join(otherCwd, ".t3"));
      const symlinkedRelative = yield* resolveCoexistenceBaseDir({
        homeDirectory: fakeHome,
        cwd: otherCwd,
        platform: "darwin",
        runtimeT3Home: Option.some(".t3"),
        personalOverlayDefaultBaseDir: Option.some("~/.t3-project-hub"),
      });
      assert.deepStrictEqual(symlinkedRelative, {
        _tag: "Ok",
        effectiveT3Home: Option.some(path.join(fakeHome, ".t3-project-hub")),
      });

      // validatePersonalStateDir rejects un-resolved relative baseDir/stateDir in coexistence mode.
      const relativeStateExit = yield* Effect.exit(
        validatePersonalStateDir({
          homeDirectory: fakeHome,
          platform: "darwin",
          baseDir: ".t3",
          stateDir: ".t3/userdata",
          personalOverlayDefaultBaseDir: Option.some("~/.t3-project-hub"),
        }),
      );
      assert.isTrue(Exit.isFailure(relativeStateExit));
      if (Exit.isFailure(relativeStateExit)) {
        const reason = relativeStateExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, DesktopUserDataInitializationError);
          assert.equal(reason.error.category, "InvalidPersonalBaseDir");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
