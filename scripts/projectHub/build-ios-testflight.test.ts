import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  DEFAULT_APPLE_TEAM_ID,
  DEFAULT_EAS_PROJECT_ID,
  DEFAULT_PERSONAL_HUB_APP_NAME,
  DEFAULT_PERSONAL_HUB_URL_SCHEME,
  resolveMobileAppIdentity,
} from "./mobile-ios-overlay.ts";
import {
  buildPersonalOverlayEnv,
  formatBuildIosTestFlightHelp,
  formatExportOptionsPlist,
  formatOverlaySummary,
  parseBuildIosTestFlightArgs,
  planIosTestFlightCommands,
  runBuildIosTestFlight,
  sanitizeXcodeName,
  validateAscCredentials,
  validateIosOutputDir,
  validatePersonalIconPath,
} from "./build-ios-testflight.ts";
import { formatPlannedCommand, runGitCapture } from "./fork-safety.ts";

it.layer(NodeServices.layer)("projectHub/build-ios-testflight", (it) => {
  it.effect("parses flags strictly and rejects unknown or malformed arguments", () =>
    Effect.sync(() => {
      assert.equal(parseBuildIosTestFlightArgs(["--help"]).kind, "help");
      assert.include(formatBuildIosTestFlightHelp(), "--bundle-id");

      const parsed = parseBuildIosTestFlightArgs([
        "--mode",
        "xcodebuild",
        "--bundle-id",
        "com.example.projecthub",
        "--team-id",
        "AB12CD34EF",
        "--app-name",
        "My Hub",
        "--scheme",
        "my-hub",
        "--version",
        "2.5.0",
        "--build-number",
        "42",
        "--output-dir",
        "/tmp/custom-ios-out",
        "--upload",
        "--upload-method",
        "altool",
        "--asc-api-key-path",
        "/tmp/AuthKey_ABC12345.p8",
        "--asc-api-key-id",
        "ABC1234567",
        "--asc-api-issuer-id",
        "11111111-2222-3333-4444-555555555555",
        "--dry-run",
      ]);

      assert.equal(parsed.kind, "options");
      if (parsed.kind === "options") {
        assert.equal(parsed.options.mode, "xcodebuild");
        assert.equal(parsed.options.bundleId, "com.example.projecthub");
        assert.equal(parsed.options.teamId, "AB12CD34EF");
        assert.equal(parsed.options.appName, "My Hub");
        assert.equal(parsed.options.scheme, "my-hub");
        assert.equal(parsed.options.version, "2.5.0");
        assert.equal(parsed.options.buildNumber, "42");
        assert.equal(parsed.options.upload, true);
        assert.equal(parsed.options.uploadMethod, "altool");
        assert.equal(parsed.options.dryRun, true);
      }

      assert.equal(parseBuildIosTestFlightArgs(["--mode", "invalid"]).kind, "error");
      assert.equal(parseBuildIosTestFlightArgs(["--upload-method", "ftp"]).kind, "error");
      assert.equal(parseBuildIosTestFlightArgs(["--bundle-id"]).kind, "error");
      assert.equal(parseBuildIosTestFlightArgs(["--unknown"]).kind, "error");
    }),
  );

  it.effect(
    "protects ~/.t3, ~/.t3/userdata, symlinks, and repository paths from --output-dir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-outdir-test-" });
        const fakeHome = path.join(tmp, "home");
        const fakeRepo = path.join(tmp, "repo");
        const safeOut = path.join(tmp, "out");
        const symlinkToLive = path.join(tmp, "sneaky-link");
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });
        yield* fs.makeDirectory(fakeRepo, { recursive: true });
        yield* fs.symlink(path.join(fakeHome, ".t3"), symlinkToLive);

        const safe = yield* validateIosOutputDir(safeOut, {
          repoRoot: fakeRepo,
          homeDir: fakeHome,
        });
        assert.equal(safe.ok, true);

        const liveHome = yield* validateIosOutputDir("~/.t3/ios-out", {
          repoRoot: fakeRepo,
          homeDir: fakeHome,
        });
        assert.equal(liveHome.ok, false);

        const liveSymlink = yield* validateIosOutputDir(path.join(symlinkToLive, "ios-out"), {
          repoRoot: fakeRepo,
          homeDir: fakeHome,
        });
        assert.equal(liveSymlink.ok, false);

        const insideRepo = yield* validateIosOutputDir(path.join(fakeRepo, "build"), {
          repoRoot: fakeRepo,
          homeDir: fakeHome,
        });
        assert.equal(insideRepo.ok, false);
      }),
  );

  it.effect("validates personal icon asset paths and rejects official T3 brand directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-icon-test-" });
      yield* fs.makeDirectory(path.join(tmp, "assets", "personal-hub"), { recursive: true });
      yield* fs.makeDirectory(path.join(tmp, "assets", "prod"), { recursive: true });
      yield* fs.makeDirectory(path.join(tmp, "apps", "mobile", "assets"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tmp, "assets", "personal-hub", "hub-ios-1024.png"),
        "png",
      );
      yield* fs.writeFileString(path.join(tmp, "assets", "prod", "black-ios-1024.png"), "png");
      yield* fs.writeFileString(path.join(tmp, "apps", "mobile", "assets", "icon.png"), "png");

      const validDefault = yield* validatePersonalIconPath(undefined, { repoRoot: tmp });
      assert.equal(validDefault.ok, true);
      assert.equal(validDefault.mobileRelativePath, "../../assets/personal-hub/hub-ios-1024.png");

      const rejectedProd = yield* validatePersonalIconPath("assets/prod/black-ios-1024.png", {
        repoRoot: tmp,
      });
      assert.equal(rejectedProd.ok, false);

      const rejectedMobileAssets = yield* validatePersonalIconPath("apps/mobile/assets/icon.png", {
        repoRoot: tmp,
      });
      assert.equal(rejectedMobileAssets.ok, false);

      const missing = yield* validatePersonalIconPath("assets/personal-hub/missing.png", {
        repoRoot: tmp,
      });
      assert.equal(missing.ok, false);
    }),
  );

  it.effect(
    "validates App Store Connect API key credentials and rejects keys inside the repo",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-asc-test-" });
        const repoRoot = path.join(tmp, "repo");
        const outsideDir = path.join(tmp, "private_keys");
        yield* fs.makeDirectory(repoRoot, { recursive: true });
        yield* fs.makeDirectory(outsideDir, { recursive: true });

        const goodKey = path.join(outsideDir, "AuthKey_ABCD1234EF.p8");
        const insideRepoKey = path.join(repoRoot, "AuthKey_ABCD1234EF.p8");
        yield* fs.writeFileString(goodKey, "DUMMY-TEST-KEY");
        yield* fs.writeFileString(insideRepoKey, "DUMMY-TEST-KEY");

        const ok = yield* validateAscCredentials(
          {
            upload: true,
            mode: "xcodebuild",
            ascApiKeyPath: goodKey,
            ascApiKeyId: "ABCD1234EF",
            ascApiIssuerId: "11111111-2222-3333-4444-555555555555",
          },
          {},
          { repoRoot },
        );
        assert.equal(ok.ok, true);
        assert.equal(ok.configured, true);

        const leakedInRepo = yield* validateAscCredentials(
          {
            upload: true,
            mode: "xcodebuild",
            ascApiKeyPath: insideRepoKey,
            ascApiKeyId: "ABCD1234EF",
            ascApiIssuerId: "11111111-2222-3333-4444-555555555555",
          },
          {},
          { repoRoot },
        );
        assert.equal(leakedInRepo.ok, false);
        assert.match(leakedInRepo.errors.join("\n"), /outside the repository/);

        const missingWhenUpload = yield* validateAscCredentials(
          {
            upload: true,
            mode: "xcodebuild",
            ascApiKeyPath: undefined,
            ascApiKeyId: undefined,
            ascApiIssuerId: undefined,
          },
          {},
          { repoRoot },
        );
        assert.equal(missingWhenUpload.ok, false);
      }),
  );

  it.effect(
    "scrubs secrets and official cloud vars by default and plans deterministic commands",
    () =>
      Effect.sync(() => {
        const parsed = parseBuildIosTestFlightArgs([
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--version",
          "2.5.0",
          "--build-number",
          "107",
          "--upload",
        ]);
        assert.equal(parsed.kind, "options");
        if (parsed.kind !== "options") return;

        const env = buildPersonalOverlayEnv({
          options: parsed.options,
          baseEnv: {
            PATH: "/usr/bin",
            EXPO_TOKEN: "secret-expo-token",
            T3CODE_DEV_AUTH_TOKEN: "secret-dev-token",
            T3CODE_RELAY_URL: "https://relay.t3.codes",
            EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_test",
            T3_MOBILE_IOS_BUNDLE_ID: "com.stale.legacy",
          },
          iconMobileRelativePath: "../../assets/personal-hub/hub-ios-1024.png",
        });

        assert.equal(env.EXPO_TOKEN, undefined);
        assert.equal(env.T3CODE_DEV_AUTH_TOKEN, undefined);
        assert.equal(env.T3CODE_RELAY_URL, undefined);
        assert.equal(env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY, undefined);
        assert.equal(env.T3_MOBILE_IOS_BUNDLE_ID, undefined);
        assert.equal(env.T3CODE_MOBILE_PERSONAL_OVERLAY, "1");
        assert.equal(env.T3CODE_MOBILE_IOS_BUNDLE_ID, "com.example.projecthub");
        assert.equal(env.T3CODE_MOBILE_APPLE_TEAM_ID, "AB12CD34EF");
        assert.equal(env.T3CODE_MOBILE_BUILD_NUMBER, "107");

        const identity = resolveMobileAppIdentity({
          variant: {
            appName: "T3 Code",
            scheme: "t3code",
            iosBundleIdentifier: "com.t3tools.t3code",
          },
          env,
        });
        assert.equal(identity.appName, DEFAULT_PERSONAL_HUB_APP_NAME);
        assert.equal(identity.scheme, DEFAULT_PERSONAL_HUB_URL_SCHEME);
        assert.equal(sanitizeXcodeName("My Personal Hub!"), "MyPersonalHub");

        const asc = {
          ok: true,
          configured: true,
          resolvedKeyPath: "/Users/me/.appstoreconnect/private_keys/AuthKey_ABCD1234EF.p8",
          keyId: "ABCD1234EF",
          issuerId: "11111111-2222-3333-4444-555555555555",
          errors: [],
        } as const;
        const steps = planIosTestFlightCommands({
          options: parsed.options,
          identity,
          outputDir: "/tmp/t3-hub-ios-testflight",
          asc,
        });
        assert.equal(steps.length, 3);
        assert.include(formatPlannedCommand(steps[0]!), "expo prebuild --clean --platform ios");
        assert.include(formatPlannedCommand(steps[1]!), "DEVELOPMENT_TEAM=AB12CD34EF");
        assert.include(formatPlannedCommand(steps[1]!), "MARKETING_VERSION=2.5.0");
        assert.include(formatPlannedCommand(steps[1]!), "CURRENT_PROJECT_VERSION=107");
        assert.include(formatPlannedCommand(steps[2]!), "-exportArchive");
        assert.include(formatPlannedCommand(steps[2]!), "-authenticationKeyID ABCD1234EF");

        const plist = formatExportOptionsPlist({ teamId: "AB12CD34EF", upload: true });
        assert.include(plist, "<string>upload</string>");
        assert.include(plist, "<string>AB12CD34EF</string>");

        const summary = formatOverlaySummary({
          identity,
          outputDir: "/tmp/t3-hub-ios-testflight",
          mode: "xcodebuild",
          keepCloudConfig: false,
          upload: true,
          asc,
        });
        assert.include(summary, "com.example.projecthub");
        assert.include(summary, "project-hub://");
      }),
  );

  it.effect(
    "performs zero filesystem side effects during --dry-run and fails closed on invalid config",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-dryrun-test-" });
        const repoRoot = path.join(tmp, "repo");
        const fakeHome = path.join(tmp, "home");
        const dryRunOut = path.join(tmp, "never-created-out");

        yield* fs.makeDirectory(path.join(repoRoot, "assets", "personal-hub"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoRoot, "apps", "mobile"), { recursive: true });
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });
        yield* fs.writeFileString(
          path.join(repoRoot, "assets", "personal-hub", "hub-ios-1024.png"),
          "png",
        );

        yield* runGitCapture(repoRoot, ["init"]);
        yield* runGitCapture(repoRoot, [
          "remote",
          "add",
          "origin",
          "https://github.com/pingdotgg/t3code.git",
        ]);
        yield* runGitCapture(repoRoot, ["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* runGitCapture(repoRoot, [
          "remote",
          "add",
          "fork",
          "https://github.com/bglick13/t3code-project-hub.git",
        ]);

        const okParsed = parseBuildIosTestFlightArgs([
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--version",
          "2.5.0",
          "--build-number",
          "10",
          "--output-dir",
          dryRunOut,
          "--dry-run",
        ]);
        assert.equal(okParsed.kind, "options");
        if (okParsed.kind !== "options") return;

        const exitCode = yield* runBuildIosTestFlight(okParsed.options, repoRoot, {
          homeDir: fakeHome,
        });
        assert.equal(exitCode, 0);
        assert.equal(yield* fs.exists(dryRunOut), false);

        // Fail closed when official Team ID or upstream EAS project is used
        const badTeamParsed = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-cloud",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          DEFAULT_APPLE_TEAM_ID,
          "--eas-project-id",
          DEFAULT_EAS_PROJECT_ID,
          "--output-dir",
          dryRunOut,
          "--dry-run",
        ]);
        assert.equal(badTeamParsed.kind, "options");
        if (badTeamParsed.kind !== "options") return;
        const failCode = yield* runBuildIosTestFlight(badTeamParsed.options, repoRoot, {
          homeDir: fakeHome,
        });
        assert.equal(failCode, 1);
        assert.equal(yield* fs.exists(dryRunOut), false);
      }),
  );
});
