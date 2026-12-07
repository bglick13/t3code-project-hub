import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  deriveBuildVersionFromTag,
  evaluateBrandedDesktopSkipBuildEnv,
  evaluateConnectEnv,
  evaluateDesktopUpdaterEnv,
  formatDevboxStatePreservationGuide,
  formatMilestoneTagCommands,
  formatTrademarkReminder,
  parseBuildPersonalReleaseArgs,
  planPersonalReleaseCommands,
  resolveDesktopOverlaySetEnv,
  resolveDesktopRustTargets,
  resolveDesktopUpdaterUnsetEnv,
  runBuildPersonalRelease,
  validatePersonalReleaseTag,
  validatePersonalReleaseTagWithGit,
  validateReleaseOutputDir,
  validateStagingBaseDir,
} from "./build-personal-release.ts";
import { manifestSha256, MARKER_FILE, readManifest } from "./brand-overlay.ts";
import { resolvePersonalDesktopBuildOverlay } from "./desktop-packaging-overlay.ts";
import {
  formatPlannedCommand,
  OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
  OFFICIAL_T3_TELEMETRY_KEY,
  runGitCapture,
} from "./fork-safety.ts";

it.layer(NodeServices.layer)("projectHub/build-personal-release", (it) => {
  it.effect("parses targets, flags, and rejects invalid arguments", () =>
    Effect.sync(() => {
      const defaults = parseBuildPersonalReleaseArgs([]);
      assert.equal(defaults.kind, "options");
      if (defaults.kind === "options") {
        assert.equal(defaults.options.target, "check");
        assert.equal(defaults.options.arch, "arm64");
        assert.equal(defaults.options.dryRun, false);
      }

      const dmg = parseBuildPersonalReleaseArgs([
        "--target",
        "desktop-dmg",
        "--tag",
        "hub-v1.0.0",
        "--arch",
        "universal",
        "--dry-run",
      ]);
      assert.equal(dmg.kind, "options");
      if (dmg.kind === "options") {
        assert.equal(dmg.options.target, "desktop-dmg");
        assert.equal(dmg.options.tag, "hub-v1.0.0");
        assert.equal(dmg.options.arch, "universal");
        assert.equal(dmg.options.dryRun, true);
      }

      const devbox = parseBuildPersonalReleaseArgs([
        "--target",
        "devbox-server",
        "--home-dir",
        "/tmp/t3-staging",
        "--skip-connect-env",
      ]);
      assert.equal(devbox.kind, "options");
      if (devbox.kind === "options") {
        assert.equal(devbox.options.target, "devbox-server");
        assert.equal(devbox.options.baseDir, "/tmp/t3-staging");
        assert.equal(devbox.options.skipConnectEnv, true);
      }

      assert.equal(parseBuildPersonalReleaseArgs(["--help"]).kind, "help");
      assert.equal(parseBuildPersonalReleaseArgs(["--target", "ios"]).kind, "error");
      assert.equal(parseBuildPersonalReleaseArgs(["--arch", "mips"]).kind, "error");
      assert.equal(parseBuildPersonalReleaseArgs(["--bogus"]).kind, "error");
    }),
  );

  it.effect("validates T3 Connect .env configuration and macOS passkey caveats", () =>
    Effect.sync(() => {
      const official = evaluateConnectEnv(
        {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_test",
          T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client-id",
          T3CODE_RELAY_URL: "https://relay.t3.codes",
        },
        { target: "desktop-dmg", skipConnectEnv: false },
      );
      assert.equal(official.mode, "official-t3-connect");
      assert.deepStrictEqual(official.errors, []);
      assert.deepStrictEqual(official.warnings, []);

      const officialWithPersonalTeam = evaluateConnectEnv(
        {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_test",
          T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client-id",
          T3CODE_RELAY_URL: "https://relay.t3.codes",
          T3CODE_APPLE_TEAM_ID: "PERSONAL12",
        },
        { target: "desktop-dmg", skipConnectEnv: false },
      );
      assert.equal(officialWithPersonalTeam.mode, "official-t3-connect");
      assert.equal(officialWithPersonalTeam.warnings.length, 1);
      assert.match(officialWithPersonalTeam.warnings[0]!, /ARK85ZXQ4Z/);

      const partial = evaluateConnectEnv(
        { T3CODE_RELAY_URL: "https://relay.t3.codes" },
        { target: "devbox-server", skipConnectEnv: false },
      );
      assert.equal(partial.mode, "partial");
      assert.equal(partial.errors.length, 1);

      const disabledWarn = evaluateConnectEnv(
        {},
        { target: "devbox-server", skipConnectEnv: false },
      );
      assert.equal(disabledWarn.mode, "disabled");
      assert.equal(disabledWarn.warnings.length, 1);

      const disabledSkipped = evaluateConnectEnv(
        {},
        { target: "devbox-server", skipConnectEnv: true },
      );
      assert.equal(disabledSkipped.mode, "disabled");
      assert.deepStrictEqual(disabledSkipped.warnings, []);
    }),
  );

  it.effect(
    "preserves validated private updater feed env while blocking upstream pingdotgg/t3code feeds",
    () =>
      Effect.sync(() => {
        const blocked = evaluateDesktopUpdaterEnv(
          { T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
          false,
        );
        assert.equal(blocked.ok, false);
        assert.match(blocked.errors[0]!, /pingdotgg\/t3code/);
        assert.deepStrictEqual(
          resolveDesktopUpdaterUnsetEnv(
            { T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
            false,
          ),
          ["T3CODE_DESKTOP_UPDATE_REPOSITORY"],
        );

        const privateForkEnv = {
          T3CODE_DESKTOP_UPDATE_REPOSITORY: "pangramlabs/t3code-project-hub",
        };
        const privateFork = evaluateDesktopUpdaterEnv(privateForkEnv, false);
        assert.equal(privateFork.ok, true);
        assert.deepStrictEqual(privateFork.errors, []);
        assert.equal(resolveDesktopUpdaterUnsetEnv(privateForkEnv, false), undefined);

        // Private update repo alongside upstream GITHUB_REPOSITORY strips only GITHUB_REPOSITORY
        const mixedEnv = {
          T3CODE_DESKTOP_UPDATE_REPOSITORY: "pangramlabs/t3code-project-hub",
          GITHUB_REPOSITORY: "pingdotgg/t3code",
        };
        assert.equal(evaluateDesktopUpdaterEnv(mixedEnv, false).ok, true);
        assert.deepStrictEqual(resolveDesktopUpdaterUnsetEnv(mixedEnv, false), [
          "GITHUB_REPOSITORY",
        ]);

        const dmgParsed = parseBuildPersonalReleaseArgs([
          "--target",
          "desktop-dmg",
          "--arch",
          "arm64",
        ]);
        assert.equal(dmgParsed.kind, "options");
        if (dmgParsed.kind === "options") {
          // Validated private updater feed is preserved (not stripped!)
          assert.deepStrictEqual(
            planPersonalReleaseCommands(dmgParsed.options, privateForkEnv).map(
              formatPlannedCommand,
            ),
            ["vp run dist:desktop:dmg:arm64"],
          );
          // Mixed env strips only upstream GITHUB_REPOSITORY while preserving private update repo
          assert.deepStrictEqual(
            planPersonalReleaseCommands(dmgParsed.options, mixedEnv).map(formatPlannedCommand),
            ["env -u GITHUB_REPOSITORY vp run dist:desktop:dmg:arm64"],
          );
          // Unmanaged env needs no env -u stripping
          assert.deepStrictEqual(
            planPersonalReleaseCommands(dmgParsed.options, {}).map(formatPlannedCommand),
            ["vp run dist:desktop:dmg:arm64"],
          );
        }

        const unmanaged = evaluateDesktopUpdaterEnv({}, false);
        assert.equal(unmanaged.ok, true);
        assert.equal(unmanaged.warnings.length, 1);

        // Full GitHub URLs and .git-suffixed slugs are rejected because build-desktop-artifact expects bare owner/repo
        for (const nonBare of [
          "https://github.com/pangramlabs/t3code-project-hub",
          "https://github.com/pangramlabs/t3code-project-hub.git",
          "git@github.com:pangramlabs/t3code-project-hub.git",
          "pangramlabs/t3code-project-hub.git",
        ]) {
          const rejected = evaluateDesktopUpdaterEnv(
            { T3CODE_DESKTOP_UPDATE_REPOSITORY: nonBare },
            false,
          );
          assert.equal(rejected.ok, false, `expected ${nonBare} to be rejected`);
          assert.match(rejected.errors[0]!, /bare "owner\/repo"/);
          assert.match(rejected.errors[0]!, /pangramlabs\/t3code-project-hub/);
        }

        const rejectedGithubRepoUrl = evaluateDesktopUpdaterEnv(
          { GITHUB_REPOSITORY: "https://github.com/pangramlabs/t3code-project-hub" },
          false,
        );
        assert.equal(rejectedGithubRepoUrl.ok, false);
        assert.match(rejectedGithubRepoUrl.errors[0]!, /bare "owner\/repo"/);
      }),
  );

  it.effect("validates Git tag ref rules statically and via git check-ref-format", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tag-check-" });
      yield* runGitCapture(sandbox, ["init", "-b", "main"]);

      for (const goodSemverTag of [
        "hub-v1.0.0",
        "hub-v2.0.0",
        "hub-v2.0.0-rc.1",
        "hub-v2.0.0-0a.1+build.01",
      ]) {
        const result = yield* validatePersonalReleaseTagWithGit(sandbox, goodSemverTag);
        assert.equal(result.ok, true, `expected ${goodSemverTag} to pass`);
        assert.deepStrictEqual(result.warnings, []);
      }
      assert.equal(deriveBuildVersionFromTag("hub-v2.0.0-0a.1+build.01"), "2.0.0-0a.1+build.01");

      const unprefixedTag = yield* validatePersonalReleaseTagWithGit(sandbox, "v1.0.0");
      assert.equal(unprefixedTag.ok, true);
      assert.equal(unprefixedTag.warnings.length, 1);

      for (const badTag of [
        "hub v1",
        "-hub-v1",
        "hub..v1",
        "hub-v1.lock",
        ".hub-v1",
        "hub-v1.",
        "hub@{1}",
        "hub-v",
        "hub-v2",
        "hub-v2.0",
        "hub-vfoo",
        "hub-v2.0.0-",
        "hub-v2.0.0+",
        "hub-V2.0.0",
        "hub-v01.0.0",
        "hub-v2.01.0",
        "hub-v2.0.00",
        "hub-v2.0.0-01",
        "hub-v2.0.0-rc.01",
      ]) {
        assert.equal(validatePersonalReleaseTag(badTag).ok, false, `expected ${badTag} to fail`);
        assert.equal(deriveBuildVersionFromTag(badTag), undefined);
        assert.equal(
          (yield* validatePersonalReleaseTagWithGit(sandbox, badTag)).ok,
          false,
          `expected git check to reject ${badTag}`,
        );
      }

      assert.deepStrictEqual(formatMilestoneTagCommands("fork", "hub-v1.0.0"), [
        "git tag -a hub-v1.0.0 -m 'Personal fork milestone hub-v1.0.0'",
        "git push fork refs/tags/hub-v1.0.0",
      ]);
    }),
  );

  it.effect(
    "rejects --base-dir pointing to live ~/.t3 or ~/.t3/userdata including via symlink aliases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-basedir-guard-" });
        const fakeHome = path.join(sandbox, "home");
        const liveT3 = path.join(fakeHome, ".t3");
        const liveUserdata = path.join(liveT3, "userdata");
        yield* fs.makeDirectory(liveUserdata, { recursive: true });

        const symlinkToLive = path.join(sandbox, "link-to-live-t3");
        yield* fs.symlink(liveT3, symlinkToLive);
        const symlinkToUserdata = path.join(sandbox, "link-to-userdata");
        yield* fs.symlink(liveUserdata, symlinkToUserdata);

        for (const forbidden of [
          "~/.t3",
          "~/.t3/userdata",
          "~/.t3/userdata/nested",
          "~/.t3/..staging",
          "~/.t3/..staging/userdata",
          path.join(liveT3, "..staging", "userdata"),
          liveT3,
          liveUserdata,
          symlinkToLive,
          path.join(symlinkToLive, "future-subdir"),
          symlinkToUserdata,
        ]) {
          const result = yield* validateStagingBaseDir(forbidden, {
            cwd: sandbox,
            homeDir: fakeHome,
          });
          assert.equal(result.ok, false, `expected ${forbidden} to be rejected`);
          assert.match(result.errors[0]!, /must never point to live/);
        }

        for (const safeCandidate of [
          path.join(sandbox, "isolated-staging"),
          "~/.t3-staging",
          path.join(fakeHome, ".t3-staging"),
        ]) {
          const okResult = yield* validateStagingBaseDir(safeCandidate, {
            cwd: sandbox,
            homeDir: fakeHome,
          });
          assert.equal(okResult.ok, true, `expected ${safeCandidate} to be allowed`);
          assert.deepStrictEqual(okResult.errors, []);
        }

        // Safe-looking base directory whose `userdata` entry symlinks to live ~/.t3/userdata MUST be rejected
        const poisonedBase = path.join(sandbox, "safe-looking-base");
        yield* fs.makeDirectory(poisonedBase, { recursive: true });
        yield* fs.symlink(liveUserdata, path.join(poisonedBase, "userdata"));
        const poisonedUserdataResult = yield* validateStagingBaseDir(poisonedBase, {
          cwd: sandbox,
          homeDir: fakeHome,
        });
        assert.equal(poisonedUserdataResult.ok, false);
        assert.match(poisonedUserdataResult.errors[0]!, /must never point to live/);

        // Dangling <baseDir>/userdata symlink pointing to a not-yet-created ~/.t3/userdata MUST also be rejected
        const futureHome = path.join(sandbox, "future-home");
        const danglingBase = path.join(sandbox, "dangling-base");
        yield* fs.makeDirectory(danglingBase, { recursive: true });
        yield* fs.symlink(
          path.join(futureHome, ".t3", "userdata"),
          path.join(danglingBase, "userdata"),
        );
        const danglingResult = yield* validateStagingBaseDir(danglingBase, {
          cwd: sandbox,
          homeDir: futureHome,
        });
        assert.equal(danglingResult.ok, false);
        assert.match(danglingResult.errors[0]!, /must never point to live/);

        // Omitting --base-dir (undefined) MUST still validate the default staging base path
        const poisonedDefaultResult = yield* validateStagingBaseDir(undefined, {
          cwd: sandbox,
          homeDir: fakeHome,
          defaultBaseDir: poisonedBase,
        });
        assert.equal(poisonedDefaultResult.ok, false);
        assert.match(poisonedDefaultResult.errors[0]!, /must never point to live/);
      }),
  );

  it.effect(
    "plans release commands, shell-quotes staging guidance, and uses project-hub/project-hub.sqlite path",
    () =>
      Effect.sync(() => {
        assert.deepStrictEqual(resolveDesktopRustTargets("arm64"), ["aarch64-apple-darwin"]);
        assert.deepStrictEqual(resolveDesktopRustTargets("x64"), ["x86_64-apple-darwin"]);
        assert.deepStrictEqual(resolveDesktopRustTargets("universal"), [
          "aarch64-apple-darwin",
          "x86_64-apple-darwin",
        ]);

        const checkParsed = parseBuildPersonalReleaseArgs(["--target", "check"]);
        assert.equal(checkParsed.kind, "options");
        if (checkParsed.kind === "options") {
          assert.deepStrictEqual(
            planPersonalReleaseCommands(checkParsed.options).map(formatPlannedCommand),
            [
              "vp run i18n:check",
              "env -u T3CODE_PORT -u T3CODE_DEV_AUTH_TOKEN -u VITE_DEV_SERVER_URL vp run check:changed",
            ],
          );
        }

        const devboxParsed = parseBuildPersonalReleaseArgs(["--target", "devbox-server"]);
        assert.equal(devboxParsed.kind, "options");
        if (devboxParsed.kind === "options") {
          assert.deepStrictEqual(
            planPersonalReleaseCommands(devboxParsed.options).map(formatPlannedCommand),
            ["vp run --filter t3 build"],
          );
        }

        assert.match(formatTrademarkReminder(), /TRADEMARK\.md/);

        const trickyBaseDir = "/tmp/hub staging/$(whoami);'quoted'";
        const guide = formatDevboxStatePreservationGuide(trickyBaseDir);
        assert.match(
          guide,
          /--base-dir '\/tmp\/hub staging\/\$\(whoami\);'\\''quoted'\\''' --port 3779/,
        );
        assert.match(guide, /project-hub\/project-hub\.sqlite/);
        assert.match(guide, /userdata\/project-hub\//);
        assert.match(guide, /separate staging checkout/i);
      }),
  );

  it.effect(
    "fails preflight loudly when git status fails or --base-dir aliases live ~/.t3/userdata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-release-preflight-" });

        // Non-git directory -> git status exits nonzero -> preflight MUST fail loudly
        const nonGitDir = path.join(sandbox, "not-a-git-repo");
        yield* fs.makeDirectory(nonGitDir, { recursive: true });
        const nonGitOk = yield* runBuildPersonalRelease(
          {
            target: "devbox-server",
            tag: "hub-v1.0.0",
            arch: "arm64",
            baseDir: undefined,
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: false,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
          },
          nonGitDir,
        );
        assert.equal(nonGitOk, false);

        // Valid git repo with safe remotes, but --base-dir symlinked to live ~/.t3 -> MUST fail
        const fakeHome = path.join(sandbox, "home");
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });
        const linkToLive = path.join(sandbox, "sneaky-link");
        yield* fs.symlink(path.join(fakeHome, ".t3", "userdata"), linkToLive);

        const repoDir = path.join(sandbox, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* runGitCapture(repoDir, ["init", "-b", "main"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "origin",
          "https://github.com/pingdotgg/t3code.git",
        ]);
        yield* runGitCapture(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "fork",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        const liveBaseDirRejected = yield* runBuildPersonalRelease(
          {
            target: "devbox-server",
            tag: "hub-v1.0.0",
            arch: "arm64",
            baseDir: linkToLive,
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
          },
          repoDir,
          { homeDir: fakeHome },
        );
        assert.equal(liveBaseDirRejected, false);

        const safeBaseDirAllowed = yield* runBuildPersonalRelease(
          {
            target: "devbox-server",
            tag: "hub-v1.0.0",
            arch: "arm64",
            baseDir: path.join(sandbox, "safe-staging"),
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
          },
          repoDir,
          { homeDir: fakeHome },
        );
        assert.equal(safeBaseDirAllowed, true);

        // Omitting --base-dir when the default staging base has a poisoned userdata symlink MUST fail preflight
        const poisonedDefaultDir = path.join(sandbox, "default-staging");
        yield* fs.makeDirectory(poisonedDefaultDir, { recursive: true });
        yield* fs.symlink(
          path.join(fakeHome, ".t3", "userdata"),
          path.join(poisonedDefaultDir, "userdata"),
        );
        const poisonedDefaultRejected = yield* runBuildPersonalRelease(
          {
            target: "devbox-server",
            tag: "hub-v1.0.0",
            arch: "arm64",
            baseDir: undefined,
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
          },
          repoDir,
          { homeDir: fakeHome, defaultBaseDir: poisonedDefaultDir },
        );
        assert.equal(poisonedDefaultRejected, false);
      }),
  );

  it.effect(
    "plans macOS coexistence overlay, signing flags, and rejects unsafe coexistence paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-macos-coexist-" });
        const fakeHome = path.join(sandbox, "home");
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });

        const parsed = parseBuildPersonalReleaseArgs([
          "--target",
          "desktop-dmg",
          "--arch",
          "arm64",
          "--coexist",
          "--signing",
          "developer-id",
          "--build-version",
          "0.1.13-hub.1",
          "--output-dir",
          "/tmp/hub-release",
          "--dry-run",
        ]);
        assert.equal(parsed.kind, "options");
        if (parsed.kind === "options") {
          assert.equal(parsed.options.coexist, true);
          assert.equal(parsed.options.signing, "developer-id");
          assert.equal(parsed.options.buildVersion, "0.1.13-hub.1");
          assert.equal(parsed.options.outputDir, "/tmp/hub-release");

          const planned = planPersonalReleaseCommands(parsed.options, {
            T3CODE_DESKTOP_UPDATE_REPOSITORY: "pangramlabs/t3code-project-hub",
          });
          assert.equal(planned.length, 1);
          const cmd = formatPlannedCommand(planned[0]!);
          assert.match(cmd, /-u T3CODE_DESKTOP_UPDATE_REPOSITORY/);
          assert.match(cmd, /T3CODE_DESKTOP_APP_ID=com\.bglick13\.t3code\.projecthub/);
          assert.match(cmd, /'T3CODE_DESKTOP_PRODUCT_NAME=T3 Project Hub'/);
          assert.match(cmd, /T3CODE_DESKTOP_USER_DATA_DIR=t3code-project-hub/);
          assert.match(cmd, /'T3CODE_DESKTOP_DEFAULT_BASE_DIR=~\/\.t3-project-hub'/);
          assert.match(cmd, /T3CODE_DESKTOP_URL_SCHEME=t3code-hub/);
          assert.match(cmd, /T3CODE_DESKTOP_DISABLE_AUTO_UPDATE=1/);
          assert.match(cmd, /--signed/);
          assert.match(cmd, /--build-version 0\.1\.13-hub\.1/);
          assert.match(cmd, /--output-dir \/tmp\/hub-release/);
        }

        // Ad-hoc mode scrubs inherited signing env vars and derives --build-version from hub-v* tags.
        assert.equal(deriveBuildVersionFromTag("hub-v2.0.0"), "2.0.0");
        assert.equal(deriveBuildVersionFromTag("hub-v2.0.0-rc.1"), "2.0.0-rc.1");
        assert.equal(deriveBuildVersionFromTag("hub-snapshot"), undefined);
        const adHocTagParsed = parseBuildPersonalReleaseArgs([
          "--target",
          "desktop-dmg",
          "--arch",
          "arm64",
          "--coexist",
          "--signing",
          "ad-hoc",
          "--tag",
          "hub-v2.0.0",
        ]);
        assert.equal(adHocTagParsed.kind, "options");
        if (adHocTagParsed.kind === "options") {
          const plannedAdHoc = planPersonalReleaseCommands(adHocTagParsed.options, {
            T3CODE_DESKTOP_SIGNED: "true",
            T3CODE_SIGNED_BUILD: "1",
            CSC_LINK: "file:///cert.p12",
            CSC_KEY_PASSWORD: "secret",
            APPLE_API_KEY: "key",
          });
          assert.equal(plannedAdHoc.length, 1);
          const step = plannedAdHoc[0]!;
          assert.ok(step.unsetEnv?.includes("T3CODE_DESKTOP_SIGNED"));
          assert.ok(step.unsetEnv?.includes("T3CODE_SIGNED_BUILD"));
          assert.ok(step.unsetEnv?.includes("CSC_LINK"));
          assert.ok(step.unsetEnv?.includes("CSC_KEY_PASSWORD"));
          assert.ok(step.unsetEnv?.includes("APPLE_API_KEY"));
          assert.ok(!step.args.includes("--signed"));
          const versionIdx = step.args.indexOf("--build-version");
          assert.notEqual(versionIdx, -1);
          assert.equal(step.args[versionIdx + 1], "2.0.0");
        }

        // --output-dir rejects live ~/.t3, ~/.t3/userdata, whitespace-padded live paths,
        // inherited T3CODE_DESKTOP_OUTPUT_DIR, and symlinks pointing into live state.
        const outputSymlinkToLive = path.join(sandbox, "output-link-to-live");
        yield* fs.symlink(path.join(fakeHome, ".t3"), outputSymlinkToLive);
        for (const forbiddenOut of [
          "~/.t3",
          " ~/.t3 ",
          "~/.t3/userdata",
          "  ~/.t3/userdata  ",
          "~/.t3/release",
          path.join(fakeHome, ".t3"),
          `  ${path.join(fakeHome, ".t3", "userdata")}  `,
          path.join(fakeHome, ".t3", "userdata"),
          outputSymlinkToLive,
          path.join(outputSymlinkToLive, "nested"),
        ]) {
          const report = yield* validateReleaseOutputDir(forbiddenOut, {
            cwd: sandbox,
            homeDir: fakeHome,
            env: {},
          });
          assert.equal(report.ok, false, `expected --output-dir ${forbiddenOut} to be rejected`);
          assert.match(report.errors[0]!, /must never target live/);
        }
        const envLiveReport = yield* validateReleaseOutputDir(undefined, {
          cwd: sandbox,
          homeDir: fakeHome,
          env: { T3CODE_DESKTOP_OUTPUT_DIR: `  ${path.join(fakeHome, ".t3", "release")}  ` },
        });
        assert.equal(envLiveReport.ok, false);
        assert.match(envLiveReport.errors[0]!, /T3CODE_DESKTOP_OUTPUT_DIR/);
        assert.match(envLiveReport.errors[0]!, /must never target live/);

        const safeOut = yield* validateReleaseOutputDir(path.join(sandbox, "release-out"), {
          cwd: sandbox,
          homeDir: fakeHome,
          env: {},
        });
        assert.equal(safeOut.ok, true);

        // Planning with T3CODE_DESKTOP_OUTPUT_DIR or effectiveOutputDir forwards --output-dir and unsets env var.
        const envOutParsed = parseBuildPersonalReleaseArgs([
          "--target",
          "desktop-dmg",
          "--arch",
          "arm64",
        ]);
        assert.equal(envOutParsed.kind, "options");
        if (envOutParsed.kind === "options") {
          const plannedWithEnvOut = planPersonalReleaseCommands(envOutParsed.options, {
            T3CODE_DESKTOP_OUTPUT_DIR: "  /tmp/hub-env-release  ",
          });
          assert.equal(plannedWithEnvOut.length, 1);
          const step = plannedWithEnvOut[0]!;
          assert.ok(step.unsetEnv?.includes("T3CODE_DESKTOP_OUTPUT_DIR"));
          const outIdx = step.args.indexOf("--output-dir");
          assert.notEqual(outIdx, -1);
          assert.equal(step.args[outIdx + 1], "/tmp/hub-env-release");
        }

        assert.equal(parseBuildPersonalReleaseArgs(["--signing", "bogus"]).kind, "error");

        const repoDir = path.join(sandbox, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* runGitCapture(repoDir, ["init", "-b", "main"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "origin",
          "https://github.com/pingdotgg/t3code.git",
        ]);
        yield* runGitCapture(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "fork",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        // Coexistence build pointing --app-base-dir at live ~/.t3 MUST fail preflight
        const liveAppBaseRejected = yield* runBuildPersonalRelease(
          {
            target: "desktop-dmg",
            tag: "hub-v1.0.0",
            arch: "arm64",
            baseDir: path.join(sandbox, "staging"),
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
            coexist: true,
            appBaseDir: "~/.t3",
          },
          repoDir,
          { homeDir: fakeHome },
        );
        assert.equal(liveAppBaseRejected, false);

        // Coexistence build reusing upstream userData dir aliases, whitespace-padded live outputDir,
        // official appId/urlScheme, or invalid hub-v* tags MUST fail preflight
        for (const badOverride of [
          { userDataDir: "t3code-v2" },
          { userDataDir: "./t3code-v2" },
          { userDataDir: path.join(fakeHome, "Library", "Application Support", "t3code-v2") },
          { appId: "com.t3tools.t3code.nightly" },
          { urlScheme: "t3code" },
          { outputDir: "~/.t3/userdata" },
          { outputDir: "  ~/.t3/userdata  " },
          { tag: "hub-v2" },
          { tag: "hub-vfoo" },
          { tag: "hub-v2.0.0-" },
        ]) {
          const rejected = yield* runBuildPersonalRelease(
            {
              target: "desktop-dmg",
              tag: "hub-v1.0.0",
              arch: "arm64",
              baseDir: path.join(sandbox, "staging"),
              forkRemote: "fork",
              upstreamRemote: "origin",
              dryRun: true,
              allowDirty: true,
              allowUpstreamUpdater: false,
              skipConnectEnv: true,
              coexist: true,
              ...badOverride,
            },
            repoDir,
            { homeDir: fakeHome },
          );
          assert.equal(
            rejected,
            false,
            `expected ${JSON.stringify(badOverride)} to fail preflight`,
          );
        }

        // Inherited T3CODE_DESKTOP_OUTPUT_DIR pointing under ~/.t3 MUST fail preflight even when --output-dir is omitted.
        const envOutputDirRejected = yield* runBuildPersonalRelease(
          {
            target: "desktop-dmg",
            tag: "hub-v2.0.0",
            arch: "arm64",
            baseDir: path.join(sandbox, "staging"),
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
            coexist: true,
          },
          repoDir,
          {
            homeDir: fakeHome,
            env: {
              HOME: fakeHome,
              T3CODE_DESKTOP_OUTPUT_DIR: path.join(fakeHome, ".t3", "userdata"),
            },
          },
        );
        assert.equal(envOutputDirRejected, false);

        // A default `release` symlink in the repo pointing under ~/.t3 MUST fail preflight when --output-dir is omitted.
        yield* fs.symlink(path.join(fakeHome, ".t3"), path.join(repoDir, "release"));
        const defaultReleaseSymlinkRejected = yield* runBuildPersonalRelease(
          {
            target: "desktop-dmg",
            tag: "hub-v2.0.0",
            arch: "arm64",
            baseDir: path.join(sandbox, "staging"),
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
            coexist: true,
          },
          repoDir,
          { homeDir: fakeHome, env: { HOME: fakeHome } },
        );
        assert.equal(defaultReleaseSymlinkRejected, false);
      }),
  );

  it.effect(
    "uses OS-backed home resolution when HOME/USERPROFILE are absent and fails closed if no home directory can be resolved",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-os-home-fallback-" });
        const osHome = path.join(sandbox, "os-home");
        yield* fs.makeDirectory(path.join(osHome, ".t3", "userdata"), { recursive: true });

        // With HOME and USERPROFILE unset, OS-backed HostProcess.HomeDirectory STILL blocks ~/.t3.
        const osBaseBlocked = yield* validateStagingBaseDir(path.join(osHome, ".t3"), {
          cwd: sandbox,
          env: {},
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, osHome));
        assert.equal(osBaseBlocked.ok, false);
        assert.match(osBaseBlocked.errors[0]!, /must never point to live/);

        const osOutputBlocked = yield* validateReleaseOutputDir(
          path.join(osHome, ".t3", "userdata"),
          {
            cwd: sandbox,
            env: {},
          },
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, osHome));
        assert.equal(osOutputBlocked.ok, false);
        assert.match(osOutputBlocked.errors[0]!, /must never target live/);

        // When HOME, USERPROFILE, and OS home resolution are all unavailable, fail closed (never silently skip live-state protection).
        const noHomeBase = yield* validateStagingBaseDir(path.join(sandbox, "staging"), {
          cwd: sandbox,
          env: {},
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, ""));
        assert.equal(noHomeBase.ok, false);
        assert.match(noHomeBase.errors[0]!, /no home directory could be resolved/i);

        const noHomeOutput = yield* validateReleaseOutputDir(path.join(sandbox, "release-out"), {
          cwd: sandbox,
          env: {},
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, ""));
        assert.equal(noHomeOutput.ok, false);
        assert.match(noHomeOutput.errors[0]!, /no home directory could be resolved/i);

        const repoDir = path.join(sandbox, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* runGitCapture(repoDir, ["init", "-b", "main"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "origin",
          "https://github.com/pingdotgg/t3code.git",
        ]);
        yield* runGitCapture(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "fork",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        const noHomePreflight = yield* runBuildPersonalRelease(
          {
            target: "desktop-dmg",
            tag: "hub-v2.0.0",
            arch: "arm64",
            baseDir: path.join(sandbox, "staging"),
            outputDir: path.join(sandbox, "release-out"),
            forkRemote: "fork",
            upstreamRemote: "origin",
            dryRun: true,
            allowDirty: true,
            allowUpstreamUpdater: false,
            skipConnectEnv: true,
            coexist: true,
          },
          repoDir,
          { env: {} },
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, ""));
        assert.equal(noHomePreflight, false);
      }),
  );

  it.effect("--branded takes the desktop identity from brand/brand.json", () =>
    Effect.sync(() => {
      const parsed = parseBuildPersonalReleaseArgs(["--target", "desktop-dmg", "--branded"]);
      assert.equal(parsed.kind, "options");
      if (parsed.kind !== "options") return;
      assert.equal(parsed.options.branded, true);
      assert.deepStrictEqual(resolveDesktopOverlaySetEnv(parsed.options), {
        T3CODE_DESKTOP_COEXIST: "0",
        T3CODE_DESKTOP_APP_ID: "com.bglick13.projecthub",
        T3CODE_DESKTOP_PRODUCT_NAME: "B3 Project Hub",
        T3CODE_DESKTOP_URL_SCHEME: "projecthub",
        T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
      });
      assert.equal(parseBuildPersonalReleaseArgs(["--flavor", "personal"]).kind, "error");
      assert.equal(parseBuildPersonalReleaseArgs(["--flavor", "public"]).kind, "error");
    }),
  );

  it.effect("--branded clears stale coexist and extra-scheme overlay env left in the shell", () =>
    Effect.sync(() => {
      const parsed = parseBuildPersonalReleaseArgs([
        "--target",
        "desktop-dmg",
        "--branded",
        "--arch",
        "arm64",
      ]);
      assert.equal(parsed.kind, "options");
      if (parsed.kind !== "options") return;
      const shellEnv = {
        HOME: "/Users/dev",
        T3CODE_DESKTOP_COEXIST: "1",
        T3CODE_DESKTOP_USER_DATA_DIR: "projecthub",
        T3CODE_DESKTOP_DEFAULT_BASE_DIR: "~/.projecthub",
        T3CODE_DESKTOP_EXTRA_URL_SCHEMES: "t3code",
      };
      const [build] = planPersonalReleaseCommands(parsed.options, shellEnv);
      const childEnv: Record<string, string | undefined> = { ...shellEnv, ...build?.setEnv };
      for (const key of build?.unsetEnv ?? []) delete childEnv[key];
      const resolved = resolvePersonalDesktopBuildOverlay(childEnv);
      assert.equal(resolved?.mode, "replace");
      assert.deepStrictEqual(resolved?.urlSchemes, ["projecthub"]);
      assert.equal(childEnv.T3CODE_DESKTOP_USER_DATA_DIR, undefined);
      assert.equal(childEnv.T3CODE_DESKTOP_DEFAULT_BASE_DIR, undefined);
      assert.equal(childEnv.T3CODE_DESKTOP_EXTRA_URL_SCHEMES, undefined);
    }),
  );

  it.effect(
    "--branded Connect env check fails closed on official T3 config and accepts b3hub.dev defaults",
    () =>
      Effect.sync(() => {
        const officialT3ClerkKey = `pk_live_${btoa("clerk.t3.codes$")}`;
        const officialT3Env = {
          T3CODE_RELAY_URL: "https://relay.t3.codes",
          T3CODE_CLERK_PUBLISHABLE_KEY: officialT3ClerkKey,
          T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
          T3CODE_HOSTED_APP_URL: "https://app.t3.codes",
        };
        const hubDefaultsEnv = {
          T3CODE_RELAY_URL: "https://relay.b3hub.dev",
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsuYjNodWIuZGV2JA",
          T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "tcEQtgT1bQtW6QSl",
          T3CODE_HOSTED_APP_URL: "https://app.b3hub.dev",
        };

        const rejectedOfficial = evaluateConnectEnv(officialT3Env, {
          target: "desktop-dmg",
          skipConnectEnv: false,
          branded: true,
        });
        assert.equal(rejectedOfficial.mode, "official-t3-connect");
        const officialErrors = rejectedOfficial.errors.join("\n");
        assert.match(officialErrors, /is T3's relay/u);
        assert.match(officialErrors, /is T3's Clerk instance/u);
        assert.match(officialErrors, /is T3's OAuth client/u);
        assert.match(officialErrors, /is T3's hosted app/u);

        const acceptedHub = evaluateConnectEnv(hubDefaultsEnv, {
          target: "desktop-dmg",
          skipConnectEnv: false,
          branded: true,
        });
        assert.equal(acceptedHub.mode, "custom-relay");
        assert.deepStrictEqual(acceptedHub.errors, []);
        assert.deepStrictEqual(acceptedHub.warnings, []);

        const acceptedHubWithTelemetry = evaluateConnectEnv(
          {
            ...hubDefaultsEnv,
            T3CODE_TELEMETRY_KEY: "phc_ourProjectKey123",
            T3CODE_TELEMETRY_HOST: "https://us.i.posthog.com",
          },
          { target: "desktop-dmg", skipConnectEnv: false, branded: true },
        );
        assert.deepStrictEqual(acceptedHubWithTelemetry.errors, []);

        for (const [override, pattern] of [
          [{ T3CODE_RELAY_URL: "https://nightly-relay.t3.codes" }, /is T3's relay/u],
          [
            { T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("nightly.t3.codes$")}` },
            /is T3's Clerk instance/u,
          ],
          [
            { T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID },
            /is T3's OAuth client/u,
          ],
          [{ T3CODE_HOSTED_APP_URL: "https://app.t3.codes" }, /is T3's hosted app/u],
          [{ VITE_HOSTED_APP_URL: "https://nightly.app.t3.codes" }, /is T3's hosted app/u],
          [{ VITE_HOSTED_APP_URL: "https://other.b3hub.dev" }, /Conflicting hosted app URLs/u],
          [
            {
              T3CODE_TELEMETRY_KEY: OFFICIAL_T3_TELEMETRY_KEY,
              T3CODE_TELEMETRY_HOST: "https://us.i.posthog.com",
            },
            /is T3's ingest key/u,
          ],
          [
            {
              T3CODE_TELEMETRY_KEY: "phc_ourKey",
              T3CODE_TELEMETRY_HOST: "https://ingest.t3.codes",
            },
            /is T3's ingest/u,
          ],
          [
            {
              T3CODE_POSTHOG_KEY: OFFICIAL_T3_TELEMETRY_KEY,
              T3CODE_POSTHOG_HOST: "https://ingest.t3.codes",
            },
            /is T3's ingest/u,
          ],
        ] as ReadonlyArray<readonly [Record<string, string>, RegExp]>) {
          const report = evaluateConnectEnv(
            { ...hubDefaultsEnv, ...override },
            { target: "desktop-dmg", skipConnectEnv: false, branded: true },
          );
          assert.match(
            report.errors.join("\n"),
            pattern,
            `expected ${JSON.stringify(override)} to fail closed`,
          );
        }

        const missingBranded = evaluateConnectEnv(
          {},
          { target: "desktop-dmg", skipConnectEnv: false, branded: true },
        );
        assert.equal(missingBranded.mode, "disabled");
        assert.equal(missingBranded.warnings.length, 1);
        assert.notMatch(missingBranded.warnings[0]!, /official T3 Connect/iu);
        assert.match(missingBranded.warnings[0]!, /B3 Project Hub relay/u);

        const hubRelayWithoutHostedApp = {
          T3CODE_RELAY_URL: "https://relay.b3hub.dev",
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsuYjNodWIuZGV2JA",
          T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "tcEQtgT1bQtW6QSl",
        };
        for (const [vercelOverride, pattern] of [
          [{ VERCEL_URL: "app.t3.codes" }, /VERCEL_URL.*is T3's hosted app/u],
          [
            { VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "app.t3.codes" },
            /VERCEL_PROJECT_PRODUCTION_URL.*is T3's hosted app/u,
          ],
          [
            { VERCEL_PROJECT_PRODUCTION_URL: "app.t3.codes" },
            /VERCEL_PROJECT_PRODUCTION_URL.*is T3's hosted app/u,
          ],
          [{ VERCEL_URL: "https://app.t3.codes" }, /VERCEL_URL/u],
        ] as ReadonlyArray<readonly [Record<string, string>, RegExp]>) {
          const report = evaluateConnectEnv(
            { ...hubRelayWithoutHostedApp, ...vercelOverride },
            { target: "desktop-dmg", skipConnectEnv: false, branded: true },
          );
          assert.match(
            report.errors.join("\n"),
            pattern,
            `expected ${JSON.stringify(vercelOverride)} to fail closed when hosted-app env vars are unset`,
          );
        }

        const acceptedVercelHub = evaluateConnectEnv(
          {
            ...hubRelayWithoutHostedApp,
            VERCEL_ENV: "production",
            VERCEL_PROJECT_PRODUCTION_URL: "app.b3hub.dev",
            VERCEL_URL: "preview.b3hub.dev",
          },
          { target: "desktop-dmg", skipConnectEnv: false, branded: true },
        );
        assert.deepStrictEqual(acceptedVercelHub.errors, []);

        const explicitHostedAppOverridesVercel = evaluateConnectEnv(
          {
            ...hubDefaultsEnv,
            VERCEL_ENV: "production",
            VERCEL_PROJECT_PRODUCTION_URL: "app.t3.codes",
            VERCEL_URL: "app.t3.codes",
          },
          { target: "desktop-dmg", skipConnectEnv: false, branded: true },
        );
        assert.deepStrictEqual(explicitHostedAppOverridesVercel.errors, []);
      }),
  );

  it.effect(
    "--branded desktop builds reject truthy T3CODE_DESKTOP_SKIP_BUILD and scrub it from child env",
    () =>
      Effect.sync(() => {
        for (const truthyValue of ["1", "true", "yes", "on", "y", "TRUE", "enabled"]) {
          const errors = evaluateBrandedDesktopSkipBuildEnv({
            T3CODE_DESKTOP_SKIP_BUILD: truthyValue,
          });
          assert.equal(
            errors.length,
            1,
            `expected T3CODE_DESKTOP_SKIP_BUILD=${truthyValue} to be rejected`,
          );
          assert.match(errors[0]!, /T3CODE_DESKTOP_SKIP_BUILD.*not allowed for --branded/u);
        }
        for (const falsyValue of [undefined, "", "  ", "0", "false", "no", "off", "n", "FALSE"]) {
          assert.deepStrictEqual(
            evaluateBrandedDesktopSkipBuildEnv({ T3CODE_DESKTOP_SKIP_BUILD: falsyValue }),
            [],
            `expected T3CODE_DESKTOP_SKIP_BUILD=${String(falsyValue)} to be accepted`,
          );
        }

        const parsed = parseBuildPersonalReleaseArgs([
          "--target",
          "desktop-dmg",
          "--branded",
          "--arch",
          "arm64",
        ]);
        assert.equal(parsed.kind, "options");
        if (parsed.kind !== "options") return;
        const [build] = planPersonalReleaseCommands(parsed.options, {
          HOME: "/Users/dev",
          T3CODE_DESKTOP_SKIP_BUILD: "0",
        });
        assert.include(build?.unsetEnv ?? [], "T3CODE_DESKTOP_SKIP_BUILD");
      }),
  );

  it.effect(
    "--branded preflight rejects official T3 .env values and accepts b3hub.dev defaults",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-branded-connect-" });
        const fakeHome = path.join(sandbox, "home");
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });

        const repoDir = path.join(sandbox, "repo");
        yield* fs.makeDirectory(path.join(repoDir, "brand"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoDir, "packages/shared/src"), { recursive: true });
        yield* fs.writeFileString(path.join(repoDir, ".gitignore"), ".env\n");
        yield* fs.copyFile(
          path.resolve(import.meta.dirname, "../../packages/shared/src/forkNotice.ts"),
          path.join(repoDir, "packages/shared/src/forkNotice.ts"),
        );
        yield* fs.writeFileString(
          path.join(repoDir, "brand/brand.json"),
          JSON.stringify({
            shortName: "Project Hub",
            urls: {
              repository: "https://github.com/pangramlabs/t3code-project-hub",
              releases: "https://github.com/pangramlabs/t3code-project-hub/releases",
            },
            releaseRepository: "pangramlabs/t3code-project-hub",
            localeVariants: {},
            scopes: [],
            exclude: [],
            modelFacing: [],
            protect: [],
            sentinels: [],
            patches: [],
            desktop: {
              mode: "replace",
              appId: "com.bglick13.projecthub",
              urlSchemes: ["projecthub"],
            },
          }),
        );
        const gtConfig = JSON.stringify({
          defaultLocale: "en",
          locales: [],
          files: { gt: { output: "src/i18n/translations/[locale].json" } },
        });
        for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
          yield* fs.makeDirectory(path.join(repoDir, app, "src/i18n/translations"), {
            recursive: true,
          });
          yield* fs.writeFileString(path.join(repoDir, app, "gt.config.json"), gtConfig);
          yield* fs.writeFileString(
            path.join(repoDir, app, "src/i18n/translations/en.json"),
            "{}\n",
          );
        }

        yield* runGitCapture(repoDir, ["init", "-b", "main"]);
        yield* runGitCapture(repoDir, ["config", "user.email", "test@example.com"]);
        yield* runGitCapture(repoDir, ["config", "user.name", "Test"]);
        yield* runGitCapture(repoDir, ["add", "."]);
        yield* runGitCapture(repoDir, ["commit", "-m", "init"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "origin",
          "https://github.com/pingdotgg/t3code.git",
        ]);
        yield* runGitCapture(repoDir, ["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* runGitCapture(repoDir, [
          "remote",
          "add",
          "fork",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        const head = (yield* runGitCapture(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* fs.writeFileString(
          path.join(repoDir, MARKER_FILE),
          JSON.stringify({
            manifestSha256: manifestSha256(readManifest(repoDir)),
            baseCommit: head,
            touched: [],
            contentSha256: {},
            counts: {},
            identifierShaped: [],
          }),
        );

        const baseOptions = {
          target: "devbox-server" as const,
          tag: undefined,
          arch: "arm64" as const,
          baseDir: path.join(sandbox, "staging"),
          forkRemote: "fork",
          upstreamRemote: "origin",
          dryRun: true,
          allowDirty: false,
          allowUpstreamUpdater: false,
          skipConnectEnv: false,
          branded: true,
        };

        // Old official T3 .env values MUST fail --branded preflight.
        yield* fs.writeFileString(
          path.join(repoDir, ".env"),
          [
            `T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_${btoa("clerk.t3.codes$")}`,
            "T3CODE_CLERK_JWT_TEMPLATE=t3-relay",
            `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=${OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID}`,
            "T3CODE_RELAY_URL=https://relay.t3.codes",
            "T3CODE_HOSTED_APP_URL=https://app.t3.codes",
            "",
          ].join("\n"),
        );
        const officialOk = yield* runBuildPersonalRelease(baseOptions, repoDir, {
          homeDir: fakeHome,
          env: { HOME: fakeHome },
        });
        assert.equal(officialOk, false);

        // Our b3hub.dev defaults MUST pass --branded preflight cleanly.
        yield* fs.writeFileString(
          path.join(repoDir, ".env"),
          [
            "T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_Y2xlcmsuYjNodWIuZGV2JA",
            "T3CODE_CLERK_JWT_TEMPLATE=t3-relay",
            "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=tcEQtgT1bQtW6QSl",
            "T3CODE_RELAY_URL=https://relay.b3hub.dev",
            "T3CODE_HOSTED_APP_URL=https://app.b3hub.dev",
            "",
          ].join("\n"),
        );
        const hubOk = yield* runBuildPersonalRelease(baseOptions, repoDir, {
          homeDir: fakeHome,
          env: { HOME: fakeHome },
        });
        assert.equal(hubOk, true);

        // --branded desktop-dmg and check preflight MUST reject T3CODE_DESKTOP_SKIP_BUILD truthy variants.
        for (const skipBuildValue of ["1", "true", "yes", "on", "y"]) {
          const skipDmgOk = yield* runBuildPersonalRelease(
            { ...baseOptions, target: "desktop-dmg" },
            repoDir,
            {
              homeDir: fakeHome,
              env: { HOME: fakeHome, T3CODE_DESKTOP_SKIP_BUILD: skipBuildValue },
            },
          ).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
          assert.equal(
            skipDmgOk,
            false,
            `expected --branded desktop-dmg to reject T3CODE_DESKTOP_SKIP_BUILD=${skipBuildValue}`,
          );

          const skipCheckOk = yield* runBuildPersonalRelease(
            { ...baseOptions, target: "check" },
            repoDir,
            {
              homeDir: fakeHome,
              env: { HOME: fakeHome, T3CODE_DESKTOP_SKIP_BUILD: skipBuildValue },
            },
          );
          assert.equal(
            skipCheckOk,
            false,
            `expected --branded check to reject T3CODE_DESKTOP_SKIP_BUILD=${skipBuildValue}`,
          );
        }

        // Explicitly disabled T3CODE_DESKTOP_SKIP_BUILD=0 passes --branded desktop-dmg dry-run preflight.
        const noSkipDmgOk = yield* runBuildPersonalRelease(
          { ...baseOptions, target: "desktop-dmg" },
          repoDir,
          {
            homeDir: fakeHome,
            env: { HOME: fakeHome, T3CODE_DESKTOP_SKIP_BUILD: "0" },
          },
        ).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
        assert.equal(noSkipDmgOk, true);
      }),
  );
});
