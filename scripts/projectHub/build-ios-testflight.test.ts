import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  DEFAULT_APPLE_TEAM_ID,
  DEFAULT_EAS_PROJECT_ID,
  DEFAULT_EXPO_SLUG,
  DEFAULT_PERSONAL_HUB_APP_NAME,
  DEFAULT_PERSONAL_HUB_ICON_PATH,
  DEFAULT_PERSONAL_HUB_URL_SCHEME,
  OFFICIAL_T3_ASC_APP_ID,
  resolveMobileAppIdentity,
} from "./mobile-ios-overlay.ts";
import {
  PERSONAL_EAS_SUBMIT_PROFILE,
  buildEasSubmitArgs,
  buildPersonalOverlayEnv,
  discoverIosXcodeWorkspace,
  formatBuildIosTestFlightHelp,
  formatEasRemoteVersionWarning,
  formatExportOptionsPlist,
  formatOverlaySummary,
  formatPersonalEasSubmitConfig,
  brandOverlayProblem,
  compareNumericVersions,
  iosSdkProblems,
  isValidIosSdkVersion,
  parseBuildIosTestFlightArgs,
  parseEasBuildIdFromJson,
  parseVtoolShowBuild,
  planIosTestFlightCommands,
  keepCloudConfigProblems,
  pushEntitlementProblems,
  runBuildIosTestFlight,
  sanitizeXcodeName,
  validateAscCredentials,
  validateIosOutputChildPaths,
  validateIosOutputDir,
  validatePersonalAscAppId,
  validatePersonalIconPath,
  verifyArchivedAppIosSdk,
  verifyExportedIpaPushEntitlements,
  verifySingleExportedIpa,
} from "./build-ios-testflight.ts";
import { formatPlannedCommand, runGitCapture } from "./fork-safety.ts";

it.layer(NodeServices.layer)("projectHub/build-ios-testflight", (it) => {
  it("builds an app only from a tree with the brand overlay", () => {
    for (const mode of ["xcodebuild", "eas-local", "eas-cloud"] as const) {
      assert.match(brandOverlayProblem(mode, false) ?? "", /brand-overlay\.ts apply/);
      assert.equal(brandOverlayProblem(mode, true), null);
    }
    // Prebuild writes the native project and builds no app.
    assert.equal(brandOverlayProblem("prebuild-only", false), null);
  });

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
        assert.equal(parsed.options.requirePushEntitlements, false);
      }

      const withEntitlements = parseBuildIosTestFlightArgs(["--require-push-entitlements"]);
      assert.equal(
        withEntitlements.kind === "options" && withEntitlements.options.requirePushEntitlements,
        true,
      );

      const withMinSdk = parseBuildIosTestFlightArgs(["--min-ios-sdk", "27.1"]);
      assert.equal(withMinSdk.kind === "options" && withMinSdk.options.minIosSdk, "27.1");
      assert.include(formatBuildIosTestFlightHelp(), "--min-ios-sdk");
      assert.equal(parseBuildIosTestFlightArgs(["--min-ios-sdk", "27"]).kind, "error");
      assert.equal(parseBuildIosTestFlightArgs(["--min-ios-sdk", "ios27.1"]).kind, "error");
      assert.equal(parseBuildIosTestFlightArgs(["--min-ios-sdk"]).kind, "error");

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
        assert.equal(env.T3CODE_MOBILE_DISABLE_CLOUD_CONFIG, "1");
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
        assert.include(summary, "projecthub://");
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
          "https://github.com/pangramlabs/t3code-project-hub.git",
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

        // Export re-signs the archive, so a push-checked upload exports locally, checks the
        // IPA, then uploads it with altool; xcodebuild's upload destination would skip the check.
        const keyDir = path.join(tmp, "keys");
        yield* fs.makeDirectory(keyDir, { recursive: true });
        yield* fs.writeFileString(path.join(keyDir, "AuthKey_ABCD1234EF.p8"), "key");
        const pushUploadArgs = [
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
          "--asc-api-key-path",
          path.join(keyDir, "AuthKey_ABCD1234EF.p8"),
          "--asc-api-key-id",
          "ABCD1234EF",
          "--asc-api-issuer-id",
          "11111111-2222-3333-4444-555555555555",
          "--upload",
          "--require-push-entitlements",
          "--dry-run",
        ];
        for (const [extra, expected] of [
          [[], 1],
          [["--upload-method", "xcodebuild"], 1],
          [["--upload-method", "altool"], 0],
        ] as const) {
          const parsed = parseBuildIosTestFlightArgs([...pushUploadArgs, ...extra]);
          assert.equal(parsed.kind, "options");
          if (parsed.kind !== "options") return;
          assert.equal(
            yield* runBuildIosTestFlight(parsed.options, repoRoot, { homeDir: fakeHome }),
            expected,
            extra.join(" ") || "default upload method",
          );
        }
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

  it.effect(
    "enforces EAS submit safety, rejects prebuild-only --upload, rejects official Ping ascAppId, and pins build IDs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-eas-safety-test-" });
        const repoRoot = path.join(tmp, "repo");
        const fakeHome = path.join(tmp, "home");
        const outDir = path.join(tmp, "out");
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
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        // Reject --upload in prebuild-only mode.
        const prebuildUpload = parseBuildIosTestFlightArgs([
          "--mode",
          "prebuild-only",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--output-dir",
          outDir,
          "--upload",
          "--dry-run",
        ]);
        assert.equal(prebuildUpload.kind, "options");
        if (prebuildUpload.kind !== "options") return;
        assert.equal(
          yield* runBuildIosTestFlight(prebuildUpload.options, repoRoot, { homeDir: fakeHome }),
          1,
        );

        // --require-push-entitlements checks the xcodebuild export, so other modes reject it.
        const prebuildArgs = [
          "--mode",
          "prebuild-only",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--output-dir",
          outDir,
          "--dry-run",
        ];
        const prebuildOk = parseBuildIosTestFlightArgs(prebuildArgs);
        const prebuildEntitlements = parseBuildIosTestFlightArgs([
          ...prebuildArgs,
          "--require-push-entitlements",
        ]);
        assert.equal(prebuildOk.kind, "options");
        assert.equal(prebuildEntitlements.kind, "options");
        if (prebuildOk.kind !== "options" || prebuildEntitlements.kind !== "options") return;
        assert.equal(
          yield* runBuildIosTestFlight(prebuildOk.options, repoRoot, { homeDir: fakeHome }),
          0,
        );
        assert.equal(
          yield* runBuildIosTestFlight(prebuildEntitlements.options, repoRoot, {
            homeDir: fakeHome,
          }),
          1,
        );

        const prebuildMinSdk = parseBuildIosTestFlightArgs([
          ...prebuildArgs,
          "--min-ios-sdk",
          "27.1",
        ]);
        assert.equal(prebuildMinSdk.kind, "options");
        if (prebuildMinSdk.kind !== "options") return;
        assert.equal(
          yield* runBuildIosTestFlight(prebuildMinSdk.options, repoRoot, {
            homeDir: fakeHome,
          }),
          1,
        );

        // Reject official Ping ascAppId from eas.json.
        assert.equal(validatePersonalAscAppId(OFFICIAL_T3_ASC_APP_ID, true).ok, false);
        assert.equal(validatePersonalAscAppId(undefined, true).ok, false);
        assert.equal(validatePersonalAscAppId("1234567890", true).ok, true);

        const officialAscApp = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-cloud",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--expo-owner",
          "my-expo-handle",
          "--eas-project-id",
          "11111111-2222-3333-4444-555555555555",
          "--asc-app-id",
          OFFICIAL_T3_ASC_APP_ID,
          "--eas-env-configured",
          "--output-dir",
          outDir,
          "--upload",
          "--dry-run",
        ]);
        assert.equal(officialAscApp.kind, "options");
        if (officialAscApp.kind !== "options") return;
        assert.equal(
          yield* runBuildIosTestFlight(officialAscApp.options, repoRoot, { homeDir: fakeHome }),
          1,
        );

        // Reject eas-local without personal --eas-project-id / --expo-owner.
        const easLocalMissingProject = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-local",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--output-dir",
          outDir,
          "--dry-run",
        ]);
        assert.equal(easLocalMissingProject.kind, "options");
        if (easLocalMissingProject.kind !== "options") return;
        assert.equal(
          yield* runBuildIosTestFlight(easLocalMissingProject.options, repoRoot, {
            homeDir: fakeHome,
          }),
          1,
        );

        // Plan eas-cloud + --upload with --json and pinned --id (never --latest).
        const easCloudUpload = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-cloud",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--expo-owner",
          "my-expo-handle",
          "--eas-project-id",
          "11111111-2222-3333-4444-555555555555",
          "--asc-app-id",
          "9876543210",
          "--eas-env-configured",
          "--output-dir",
          outDir,
          "--upload",
          "--dry-run",
        ]);
        assert.equal(easCloudUpload.kind, "options");
        if (easCloudUpload.kind !== "options") return;
        assert.equal(
          yield* runBuildIosTestFlight(easCloudUpload.options, repoRoot, { homeDir: fakeHome }),
          0,
        );

        const identity = resolveMobileAppIdentity({
          variant: {
            appName: "T3 Code",
            scheme: "t3code",
            iosBundleIdentifier: "com.t3tools.t3code",
          },
          env: buildPersonalOverlayEnv({
            options: easCloudUpload.options,
            baseEnv: {},
            iconMobileRelativePath: DEFAULT_PERSONAL_HUB_ICON_PATH,
          }),
        });
        const cloudSteps = planIosTestFlightCommands({
          options: easCloudUpload.options,
          identity,
          outputDir: outDir,
          asc: {
            ok: true,
            configured: false,
            resolvedKeyPath: undefined,
            keyId: undefined,
            issuerId: undefined,
            errors: [],
          },
          ascAppId: "9876543210",
          easBuildId: "eas-build-uuid-1234",
        });
        assert.equal(cloudSteps.length, 2);
        assert.include(formatPlannedCommand(cloudSteps[0]!), "--wait --json");
        const cloudSubmitCmd = formatPlannedCommand(cloudSteps[1]!);
        assert.include(cloudSubmitCmd, `--profile ${PERSONAL_EAS_SUBMIT_PROFILE}`);
        assert.include(cloudSubmitCmd, "--id eas-build-uuid-1234");
        assert.include(cloudSubmitCmd, "--non-interactive");
        assert.notInclude(cloudSubmitCmd, "--latest");
        assert.notInclude(cloudSubmitCmd, "--asc-app-id");
        assert.notInclude(cloudSubmitCmd, "--apple-team-id");
        assert.notInclude(cloudSubmitCmd, "--asc-api-key-path");
        assert.notInclude(cloudSubmitCmd, "--asc-api-key-id");
        assert.notInclude(cloudSubmitCmd, "--asc-api-key-issuer-id");
        assert.include(cloudSteps[1]!.cwd ?? "", outDir);

        // Verify isolated personal submit config holds ascAppId, appleTeamId, and optional ASC API key fields.
        const submitConfig = formatPersonalEasSubmitConfig({
          identity,
          ascAppId: "9876543210",
          asc: {
            ok: true,
            configured: true,
            resolvedKeyPath: "/Users/me/.appstoreconnect/private_keys/AuthKey_ABCD1234EF.p8",
            keyId: "ABCD1234EF",
            issuerId: "11111111-2222-3333-4444-555555555555",
            errors: [],
          },
        });
        assert.deepEqual(
          (
            submitConfig.easJson as {
              readonly submit: Record<string, { readonly ios: Record<string, string> }>;
            }
          ).submit[PERSONAL_EAS_SUBMIT_PROFILE]?.ios,
          {
            ascAppId: "9876543210",
            appleTeamId: "AB12CD34EF",
            bundleIdentifier: "com.example.projecthub",
            ascApiKeyPath: "/Users/me/.appstoreconnect/private_keys/AuthKey_ABCD1234EF.p8",
            ascApiKeyId: "ABCD1234EF",
            ascApiKeyIssuerId: "11111111-2222-3333-4444-555555555555",
          },
        );
        assert.deepEqual(
          (
            submitConfig.appJson as {
              readonly expo: {
                readonly owner: string;
                readonly extra: { readonly eas: { readonly projectId: string } };
              };
            }
          ).expo.extra.eas.projectId,
          "11111111-2222-3333-4444-555555555555",
        );

        // Verify buildEasSubmitArgs only emits supported EAS CLI flags.
        const validSubmitFlags = new Set([
          "submit",
          "--platform",
          "--profile",
          "--id",
          "--path",
          "--non-interactive",
        ]);
        for (const args of [
          buildEasSubmitArgs({ target: { kind: "id", buildId: "b-1" } }),
          buildEasSubmitArgs({ target: { kind: "path", ipaPath: "/tmp/app.ipa" } }),
        ]) {
          for (const token of args) {
            if (token.startsWith("-")) {
              assert.isTrue(validSubmitFlags.has(token), `Unexpected EAS submit flag: ${token}`);
            }
          }
        }

        // Parse build ID from JSON formats.
        assert.equal(parseEasBuildIdFromJson('{"id":"b-123"}'), "b-123");
        assert.equal(parseEasBuildIdFromJson('[{"id":"b-456"}]'), "b-456");
        assert.equal(parseEasBuildIdFromJson('Starting build...\n{"id":"b-789"}\n'), "b-789");
        assert.equal(parseEasBuildIdFromJson("no json here"), undefined);

        // Plan eas-local + --upload with --path and isolated personal submit profile (zero unsupported flags).
        const easLocalUpload = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-local",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--expo-owner",
          "my-expo-handle",
          "--eas-project-id",
          "11111111-2222-3333-4444-555555555555",
          "--asc-app-id",
          "9876543210",
          "--output-dir",
          outDir,
          "--upload",
          "--dry-run",
        ]);
        assert.equal(easLocalUpload.kind, "options");
        if (easLocalUpload.kind !== "options") return;
        const localSteps = planIosTestFlightCommands({
          options: easLocalUpload.options,
          identity,
          outputDir: outDir,
          asc: {
            ok: true,
            configured: false,
            resolvedKeyPath: undefined,
            keyId: undefined,
            issuerId: undefined,
            errors: [],
          },
          ascAppId: "9876543210",
        });
        assert.equal(localSteps.length, 2);
        const localSubmitCmd = formatPlannedCommand(localSteps[1]!);
        assert.include(localSubmitCmd, `--profile ${PERSONAL_EAS_SUBMIT_PROFILE}`);
        assert.include(localSubmitCmd, "--path");
        assert.include(localSubmitCmd, "--non-interactive");
        assert.notInclude(localSubmitCmd, "--latest");
        assert.notInclude(localSubmitCmd, "--asc-app-id");
        assert.notInclude(localSubmitCmd, "--apple-team-id");
        assert.include(localSteps[1]!.cwd ?? "", outDir);

        // Both eas-local and eas-cloud must state that EAS remote auto-increment controls the embedded IPA build number.
        const easLocalSummary = formatOverlaySummary({
          identity: { ...identity, iosBuildNumber: "202611281027" },
          outputDir: outDir,
          mode: "eas-local",
          keepCloudConfig: false,
          upload: true,
          asc: {
            ok: true,
            configured: false,
            resolvedKeyPath: undefined,
            keyId: undefined,
            issuerId: undefined,
            errors: [],
          },
          ascAppId: "9876543210",
        });
        assert.include(easLocalSummary, "EAS remote auto-increment");
        assert.notInclude(easLocalSummary, "(202611281027)");

        const easCloudSummary = formatOverlaySummary({
          identity: { ...identity, iosBuildNumber: "202611281027" },
          outputDir: outDir,
          mode: "eas-cloud",
          keepCloudConfig: false,
          upload: true,
          asc: {
            ok: true,
            configured: false,
            resolvedKeyPath: undefined,
            keyId: undefined,
            issuerId: undefined,
            errors: [],
          },
          ascAppId: "9876543210",
        });
        assert.include(easCloudSummary, "EAS remote auto-increment");
        assert.notInclude(easCloudSummary, "(202611281027)");

        const helpText = formatBuildIosTestFlightHelp();
        assert.include(helpText, "EAS remote build numbering");
        assert.include(helpText, "seeds an uninitialized remote counter");

        // Remote counter warning MUST scope eas build:version:get/set to apps/mobile + personal
        // overlay env vars and never print the upstream owner or EAS project ID.
        const easLocalWarning = formatEasRemoteVersionWarning({
          mode: "eas-local",
          explicitBuildNumber: "202611281027",
          identity,
        });
        assert.include(easLocalWarning, "from apps/mobile");
        assert.include(easLocalWarning, "T3CODE_MOBILE_PERSONAL_OVERLAY=1");
        assert.include(easLocalWarning, "T3CODE_MOBILE_IOS_BUNDLE_ID=com.example.projecthub");
        assert.include(easLocalWarning, "T3CODE_MOBILE_APPLE_TEAM_ID=AB12CD34EF");
        assert.include(easLocalWarning, "T3CODE_MOBILE_EXPO_OWNER=my-expo-handle");
        assert.include(
          easLocalWarning,
          "T3CODE_MOBILE_EAS_PROJECT_ID=11111111-2222-3333-4444-555555555555",
        );
        assert.include(easLocalWarning, "eas build:version:get --platform ios");
        assert.include(easLocalWarning, "eas build:version:set --platform ios");
        assert.notInclude(easLocalWarning, "pingdotgg");
        assert.notInclude(easLocalWarning, DEFAULT_EAS_PROJECT_ID);

        const fallbackWarning = formatEasRemoteVersionWarning({
          mode: "eas-cloud",
          explicitBuildNumber: undefined,
          identity: {
            ...identity,
            expoOwner: "pingdotgg",
            easProjectId: DEFAULT_EAS_PROJECT_ID,
          },
        });
        assert.include(fallbackWarning, "T3CODE_MOBILE_EXPO_OWNER=<your-expo-handle>");
        assert.include(
          fallbackWarning,
          "T3CODE_MOBILE_EAS_PROJECT_ID=<your-personal-eas-project-uuid>",
        );
        assert.notInclude(fallbackWarning, "pingdotgg");
        assert.notInclude(fallbackWarning, DEFAULT_EAS_PROJECT_ID);
      }),
  );

  it.effect(
    "rejects symlinked ExportOptions.plist or child output paths pointing at the repo or ~/.t3",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-child-symlink-test-" });
        const repoRoot = path.join(tmp, "repo");
        const fakeHome = path.join(tmp, "home");
        const outDir = path.join(tmp, "out");
        const repoTarget = path.join(repoRoot, "ExportOptions.plist");
        const liveTarget = path.join(fakeHome, ".t3", "userdata", "pwned");

        yield* fs.makeDirectory(path.join(repoRoot, "assets", "personal-hub"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoRoot, "apps", "mobile"), { recursive: true });
        yield* fs.makeDirectory(path.join(fakeHome, ".t3", "userdata"), { recursive: true });
        yield* fs.makeDirectory(outDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(repoRoot, "assets", "personal-hub", "hub-ios-1024.png"),
          "png",
        );

        // Symlink ExportOptions.plist inside --output-dir -> repo target (even dangling!).
        yield* fs.symlink(repoTarget, path.join(outDir, "ExportOptions.plist"));
        const repoLinkReport = yield* validateIosOutputChildPaths({
          outputDir: outDir,
          xcodeName: "ProjectHub",
          repoRoot,
          homeDir: fakeHome,
        });
        assert.equal(repoLinkReport.ok, false);
        assert.match(repoLinkReport.errors.join("\n"), /Refusing symlinked output path/);

        // Replace with symlinked archive path -> ~/.t3/userdata.
        yield* fs.remove(path.join(outDir, "ExportOptions.plist"));
        yield* fs.symlink(liveTarget, path.join(outDir, "ProjectHub.xcarchive"));
        const homeLinkReport = yield* validateIosOutputChildPaths({
          outputDir: outDir,
          xcodeName: "ProjectHub",
          repoRoot,
          homeDir: fakeHome,
        });
        assert.equal(homeLinkReport.ok, false);
        assert.match(homeLinkReport.errors.join("\n"), /Refusing symlinked output path/);
      }),
  );

  it.effect(
    "requires exactly one verified regular non-symlink .ipa inside a fresh export directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-export-ipa-test-" });
        const outDir = path.join(tmp, "out");
        const outsideIpa = path.join(tmp, "outside.ipa");
        yield* fs.makeDirectory(outDir, { recursive: true });
        yield* fs.writeFileString(outsideIpa, "outside-ipa-bytes");

        // 0 IPAs -> rejected.
        const emptyExport = path.join(outDir, "export-empty");
        yield* fs.makeDirectory(emptyExport, { recursive: true });
        const zeroResult = yield* verifySingleExportedIpa({
          exportDir: emptyExport,
          outputDir: outDir,
        });
        assert.equal(zeroResult.ok, false);
        if (!zeroResult.ok) assert.match(zeroResult.error, /found 0/);

        // >1 IPAs -> rejected.
        const multiExport = path.join(outDir, "export-multi");
        yield* fs.makeDirectory(multiExport, { recursive: true });
        yield* fs.writeFileString(path.join(multiExport, "One.ipa"), "a");
        yield* fs.writeFileString(path.join(multiExport, "Two.ipa"), "b");
        const multiResult = yield* verifySingleExportedIpa({
          exportDir: multiExport,
          outputDir: outDir,
        });
        assert.equal(multiResult.ok, false);
        if (!multiResult.ok) assert.match(multiResult.error, /found 2/);

        // Symlinked IPA -> rejected even when sole entry.
        const symlinkIpaExport = path.join(outDir, "export-symlink-ipa");
        yield* fs.makeDirectory(symlinkIpaExport, { recursive: true });
        yield* fs.symlink(outsideIpa, path.join(symlinkIpaExport, "ProjectHub.ipa"));
        const symlinkIpaResult = yield* verifySingleExportedIpa({
          exportDir: symlinkIpaExport,
          outputDir: outDir,
        });
        assert.equal(symlinkIpaResult.ok, false);
        if (!symlinkIpaResult.ok) assert.match(symlinkIpaResult.error, /Refusing symlinked IPA/);

        // Directory masquerading as .ipa -> rejected.
        const dirIpaExport = path.join(outDir, "export-dir-ipa");
        yield* fs.makeDirectory(path.join(dirIpaExport, "ProjectHub.ipa"), { recursive: true });
        const dirIpaResult = yield* verifySingleExportedIpa({
          exportDir: dirIpaExport,
          outputDir: outDir,
        });
        assert.equal(dirIpaResult.ok, false);
        if (!dirIpaResult.ok) assert.match(dirIpaResult.error, /expected a regular file/);

        // Symlinked export directory -> rejected.
        const realOutsideDir = path.join(tmp, "outside-export");
        yield* fs.makeDirectory(realOutsideDir, { recursive: true });
        yield* fs.writeFileString(path.join(realOutsideDir, "ProjectHub.ipa"), "ipa");
        const symlinkExportDir = path.join(outDir, "export-symlink-dir");
        yield* fs.symlink(realOutsideDir, symlinkExportDir);
        const symlinkDirResult = yield* verifySingleExportedIpa({
          exportDir: symlinkExportDir,
          outputDir: outDir,
        });
        assert.equal(symlinkDirResult.ok, false);
        if (!symlinkDirResult.ok) {
          assert.match(symlinkDirResult.error, /Refusing symlinked export directory/);
        }

        // Single regular non-symlink .ipa inside fresh export dir -> accepted.
        const validExport = path.join(outDir, "export-valid");
        yield* fs.makeDirectory(validExport, { recursive: true });
        const validIpa = path.join(validExport, "ProjectHub.ipa");
        yield* fs.writeFileString(validIpa, "valid-ipa-bytes");
        const validResult = yield* verifySingleExportedIpa({
          exportDir: validExport,
          outputDir: outDir,
        });
        assert.equal(validResult.ok, true);
        if (validResult.ok) {
          assert.equal(validResult.ipaPath, yield* fs.realPath(validIpa));
        }
      }),
  );

  it.effect(
    "transliterates accented names, discovers actual .xcworkspace, separates .icon from splash PNG, and validates altool AuthKey filename",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-workspace-test-" });
        const repoRoot = path.join(tmp, "repo");
        const iosDir = path.join(repoRoot, "apps", "mobile", "ios");
        const workspaceDir = path.join(iosDir, "CafeHub.xcworkspace");
        const schemeDir = path.join(iosDir, "CafeHub.xcodeproj", "xcshareddata", "xcschemes");
        const iconBundleDir = path.join(repoRoot, "assets", "personal-hub", "CafeHub.icon");
        const keysDir = path.join(tmp, "keys");

        yield* fs.makeDirectory(workspaceDir, { recursive: true });
        yield* fs.makeDirectory(schemeDir, { recursive: true });
        yield* fs.makeDirectory(iconBundleDir, { recursive: true });
        yield* fs.makeDirectory(keysDir, { recursive: true });
        yield* fs.writeFileString(path.join(schemeDir, "CafeHub.xcscheme"), "<Scheme/>");

        assert.equal(sanitizeXcodeName("Café Hub"), "CafeHub");
        const discovered = yield* discoverIosXcodeWorkspace(iosDir, sanitizeXcodeName("Café Hub"));
        assert.equal(discovered.ok, true);
        if (discovered.ok) {
          assert.equal(discovered.workspace.workspaceRelativePath, "ios/CafeHub.xcworkspace");
          assert.equal(discovered.workspace.scheme, "CafeHub");
        }

        // .icon directory maps to T3CODE_MOBILE_IOS_ICON_PATH only; splash stays raster PNG.
        const iconReport = yield* validatePersonalIconPath("assets/personal-hub/CafeHub.icon", {
          repoRoot,
        });
        assert.equal(iconReport.ok, true);
        assert.equal(iconReport.isIconBundle, true);

        const parsedIcon = parseBuildIosTestFlightArgs([
          "--bundle-id",
          "com.example.cafehub",
          "--team-id",
          "AB12CD34EF",
          "--app-name",
          "Café Hub",
        ]);
        assert.equal(parsedIcon.kind, "options");
        if (parsedIcon.kind !== "options") return;
        const iconEnv = buildPersonalOverlayEnv({
          options: parsedIcon.options,
          baseEnv: {},
          iconMobileRelativePath: iconReport.mobileRelativePath!,
        });
        assert.equal(iconEnv.T3CODE_MOBILE_IOS_ICON_PATH, "../../assets/personal-hub/CafeHub.icon");
        assert.equal(iconEnv.T3CODE_MOBILE_ICON_PATH, DEFAULT_PERSONAL_HUB_ICON_PATH);
        assert.equal(iconEnv.T3CODE_MOBILE_SPLASH_ICON_PATH, DEFAULT_PERSONAL_HUB_ICON_PATH);

        // altool upload rejects mismatched .p8 filename in preflight.
        const badKey = path.join(keysDir, "my-key.p8");
        const goodKey = path.join(keysDir, "AuthKey_ABCD1234EF.p8");
        yield* fs.writeFileString(badKey, "KEY");
        yield* fs.writeFileString(goodKey, "KEY");

        const mismatchedAltool = yield* validateAscCredentials(
          {
            upload: true,
            mode: "xcodebuild",
            uploadMethod: "altool",
            ascApiKeyPath: badKey,
            ascApiKeyId: "ABCD1234EF",
            ascApiIssuerId: "11111111-2222-3333-4444-555555555555",
          },
          {},
          { repoRoot },
        );
        assert.equal(mismatchedAltool.ok, false);
        assert.match(mismatchedAltool.errors.join("\n"), /AuthKey_ABCD1234EF\.p8/);

        const matchedAltool = yield* validateAscCredentials(
          {
            upload: true,
            mode: "xcodebuild",
            uploadMethod: "altool",
            ascApiKeyPath: goodKey,
            ascApiKeyId: "ABCD1234EF",
            ascApiIssuerId: "11111111-2222-3333-4444-555555555555",
          },
          {},
          { repoRoot },
        );
        assert.equal(matchedAltool.ok, true);
      }),
  );

  it.effect(
    "supports optional --expo-slug and T3CODE_MOBILE_EXPO_SLUG while keeping t3-code as default",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-expo-slug-test-" });
        const repoRoot = path.join(tmp, "repo");
        const fakeHome = path.join(tmp, "home");
        const dryRunOut = path.join(tmp, "out");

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
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        assert.include(formatBuildIosTestFlightHelp(), "--expo-slug");

        // Default slug remains "t3-code" when unset and is omitted from EAS counter warning scopedEnv.
        const defaultParsed = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-local",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--expo-owner",
          "my-expo-handle",
          "--eas-project-id",
          "11111111-2222-3333-4444-555555555555",
        ]);
        assert.equal(defaultParsed.kind, "options");
        if (defaultParsed.kind !== "options") return;
        assert.equal(defaultParsed.options.expoSlug, undefined);

        const defaultEnv = buildPersonalOverlayEnv({
          options: defaultParsed.options,
          baseEnv: {},
          iconMobileRelativePath: DEFAULT_PERSONAL_HUB_ICON_PATH,
        });
        assert.equal(defaultEnv.T3CODE_MOBILE_EXPO_SLUG, undefined);

        const defaultIdentity = resolveMobileAppIdentity({
          variant: {
            appName: "T3 Code",
            scheme: "t3code",
            iosBundleIdentifier: "com.t3tools.t3code",
          },
          env: defaultEnv,
        });
        assert.equal(defaultIdentity.expoSlug, DEFAULT_EXPO_SLUG);
        const defaultSubmitConfig = formatPersonalEasSubmitConfig({
          identity: defaultIdentity,
          ascAppId: "9876543210",
          asc: {
            ok: true,
            configured: false,
            resolvedKeyPath: undefined,
            keyId: undefined,
            issuerId: undefined,
            errors: [],
          },
        });
        assert.equal(
          (defaultSubmitConfig.appJson as { readonly expo: { readonly slug: string } }).expo.slug,
          "t3-code",
        );
        const defaultWarning = formatEasRemoteVersionWarning({
          mode: "eas-local",
          explicitBuildNumber: undefined,
          identity: defaultIdentity,
        });
        assert.notInclude(defaultWarning, "T3CODE_MOBILE_EXPO_SLUG=");

        // CLI --expo-slug overrides env vars and propagates to build env, submit app.json, and warning.
        const customParsed = parseBuildIosTestFlightArgs([
          "--mode",
          "eas-local",
          "--bundle-id",
          "com.example.projecthub",
          "--team-id",
          "AB12CD34EF",
          "--expo-owner",
          "my-expo-handle",
          "--expo-slug",
          "project-hub",
          "--eas-project-id",
          "11111111-2222-3333-4444-555555555555",
          "--output-dir",
          dryRunOut,
          "--dry-run",
        ]);
        assert.equal(customParsed.kind, "options");
        if (customParsed.kind !== "options") return;
        assert.equal(customParsed.options.expoSlug, "project-hub");

        const customEnv = buildPersonalOverlayEnv({
          options: customParsed.options,
          baseEnv: {
            T3_MOBILE_EXPO_SLUG: "stale-legacy-slug",
          },
          iconMobileRelativePath: DEFAULT_PERSONAL_HUB_ICON_PATH,
        });
        assert.equal(customEnv.T3CODE_MOBILE_EXPO_SLUG, "project-hub");
        assert.equal(customEnv.T3_MOBILE_EXPO_SLUG, undefined);

        const customIdentity = resolveMobileAppIdentity({
          variant: {
            appName: "T3 Code",
            scheme: "t3code",
            iosBundleIdentifier: "com.t3tools.t3code",
          },
          env: customEnv,
        });
        assert.equal(customIdentity.expoSlug, "project-hub");

        const customSubmitConfig = formatPersonalEasSubmitConfig({
          identity: customIdentity,
          ascAppId: "9876543210",
          asc: {
            ok: true,
            configured: false,
            resolvedKeyPath: undefined,
            keyId: undefined,
            issuerId: undefined,
            errors: [],
          },
        });
        assert.equal(
          (customSubmitConfig.appJson as { readonly expo: { readonly slug: string } }).expo.slug,
          "project-hub",
        );

        const customWarning = formatEasRemoteVersionWarning({
          mode: "eas-local",
          explicitBuildNumber: undefined,
          identity: customIdentity,
        });
        assert.include(customWarning, "T3CODE_MOBILE_EXPO_SLUG=project-hub");

        // Fallback to T3CODE_MOBILE_EXPO_SLUG / T3_MOBILE_EXPO_SLUG from env when CLI flag omitted.
        const envFallback = buildPersonalOverlayEnv({
          options: defaultParsed.options,
          baseEnv: { T3CODE_MOBILE_EXPO_SLUG: "env-hub" },
          iconMobileRelativePath: DEFAULT_PERSONAL_HUB_ICON_PATH,
        });
        assert.equal(envFallback.T3CODE_MOBILE_EXPO_SLUG, "env-hub");

        const legacyFallback = buildPersonalOverlayEnv({
          options: defaultParsed.options,
          baseEnv: { T3_MOBILE_EXPO_SLUG: "legacy-hub" },
          iconMobileRelativePath: DEFAULT_PERSONAL_HUB_ICON_PATH,
        });
        assert.equal(legacyFallback.T3CODE_MOBILE_EXPO_SLUG, "legacy-hub");
        assert.equal(legacyFallback.T3_MOBILE_EXPO_SLUG, undefined);

        // Valid custom slug passes dry-run; invalid slug fails closed.
        assert.equal(
          yield* runBuildIosTestFlight(customParsed.options, repoRoot, { homeDir: fakeHome }),
          0,
        );

        for (const invalidSlug of ["project hub", "owner/project-hub"]) {
          const invalidParsed = parseBuildIosTestFlightArgs([
            "--mode",
            "eas-local",
            "--bundle-id",
            "com.example.projecthub",
            "--team-id",
            "AB12CD34EF",
            "--expo-owner",
            "my-expo-handle",
            "--expo-slug",
            invalidSlug,
            "--eas-project-id",
            "11111111-2222-3333-4444-555555555555",
            "--output-dir",
            dryRunOut,
            "--dry-run",
          ]);
          assert.equal(invalidParsed.kind, "options");
          if (invalidParsed.kind !== "options") return;
          assert.equal(
            yield* runBuildIosTestFlight(invalidParsed.options, repoRoot, { homeDir: fakeHome }),
            1,
          );
        }
      }),
  );

  it.effect("requires production aps-environment and the App Group in the exported app", () =>
    Effect.gen(function* () {
      const group = "group.com.bglick13.projecthub";
      assert.deepEqual(
        pushEntitlementProblems(
          {
            "aps-environment": "production",
            "com.apple.security.application-groups": [group],
          },
          group,
        ),
        [],
      );

      const missingPush = pushEntitlementProblems(
        { "com.apple.security.application-groups": [group] },
        group,
      );
      assert.equal(missingPush.length, 1);
      assert.include(missingPush[0], "aps-environment missing");

      // A development-signed app passes an archive check but cannot get TestFlight push.
      const development = pushEntitlementProblems(
        { "aps-environment": "development", "com.apple.security.application-groups": [group] },
        group,
      );
      assert.equal(development.length, 1);
      assert.include(development[0], '"development", not "production"');

      const wrongGroup = pushEntitlementProblems(
        {
          "aps-environment": "production",
          "com.apple.security.application-groups": ["group.com.t3tools.t3code"],
        },
        group,
      );
      assert.equal(wrongGroup.length, 1);
      assert.include(wrongGroup[0], `(group.com.t3tools.t3code) do not include ${group}`);

      assert.equal(pushEntitlementProblems(undefined, group).length, 2);
      assert.equal(pushEntitlementProblems({ "aps-environment": "" }, group).length, 2);

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-entitlements-test-" });
      const notZip = path.join(tmp, "Project Hub.ipa");
      yield* fs.writeFileString(notZip, "not a zip");
      const unreadable = yield* verifyExportedIpaPushEntitlements({
        ipaPath: notZip,
        appGroupId: group,
      });
      assert.equal(unreadable.length, 1);
      assert.include(unreadable[0], "unzip could not read");
    }),
  );

  it.effect("--keep-cloud-config accepts only a self-hosted relay and Clerk", () =>
    Effect.sync(() => {
      const ours = {
        T3CODE_RELAY_URL: "https://relay.example.dev",
        T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("clerk.relay.example.dev$")}`,
      };
      assert.deepEqual(keepCloudConfigProblems(ours), []);
      for (const relay of [
        "https://relay.t3.codes",
        "https://RELAY.T3.CODES",
        "https://relay.t3.codes.",
        "https://relay.t3.codes:443/",
        "https://user@relay.t3.codes",
        "https://relay.example.dev/v1",
        "http://relay.example.dev",
        "",
      ]) {
        const problems = keepCloudConfigProblems({ ...ours, T3CODE_RELAY_URL: relay });
        assert.equal(problems.length, 1, relay);
        assert.include(problems[0], "needs T3CODE_RELAY_URL to be a self-hosted relay");
      }
      for (const frontendApi of [
        "clerk.t3.codes",
        "clerk.t3.codes:443",
        "CLERK.T3.CODES",
        "clerk.t3.codes.",
      ]) {
        const t3Clerk = keepCloudConfigProblems({
          ...ours,
          T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa(`${frontendApi}$`)}`,
        });
        assert.equal(t3Clerk.length, 1, frontendApi);
        assert.include(t3Clerk[0], "is T3's Clerk instance", frontendApi);
      }
      for (const key of ["", "pk_live_notbase64!", `pk_live_${btoa("clerk.example.dev/x$")}`]) {
        const invalid = keepCloudConfigProblems({ ...ours, T3CODE_CLERK_PUBLISHABLE_KEY: key });
        assert.equal(invalid.length, 1, key);
        assert.include(invalid[0], "is not a Clerk publishable key", key);
      }
    }),
  );

  it.effect(
    "validates archived app iOS SDK via vtool -show-build and rejects older or non-iOS SDKs",
    () =>
      Effect.gen(function* () {
        assert.equal(isValidIosSdkVersion("27.1"), true);
        assert.equal(isValidIosSdkVersion("27.1.2"), true);
        assert.equal(isValidIosSdkVersion("27"), false);
        assert.equal(isValidIosSdkVersion("n/a"), false);

        assert.equal(compareNumericVersions("27.1", "27.1"), 0);
        assert.equal(compareNumericVersions("27.1.0", "27.1"), 0);
        assert.equal(compareNumericVersions("27.1.1", "27.1"), 1);
        assert.equal(compareNumericVersions("27.10", "27.2"), 1);
        assert.equal(compareNumericVersions("28.0", "27.1"), 1);
        assert.equal(compareNumericVersions("27.0", "27.1"), -1);
        assert.equal(compareNumericVersions("26.6", "27.1"), -1);

        const sdk271 = [
          "/tmp/ios/ProjectHub.xcarchive/Products/Applications/ProjectHub.app/ProjectHub:",
          "Load command 10",
          "      cmd LC_BUILD_VERSION",
          "  cmdsize 32",
          " platform IOS",
          "    minos 16.0",
          "      sdk 27.1",
          "   ntools 1",
          "     tool LD",
          "  version 1167.4.1",
        ].join("\n");
        assert.deepEqual(parseVtoolShowBuild(sdk271), [
          { cmd: "LC_BUILD_VERSION", platform: "IOS", sdk: "27.1" },
        ]);
        assert.deepEqual(iosSdkProblems(sdk271, "27.1"), {
          ok: true,
          sdkVersions: ["27.1"],
          problems: [],
        });

        // Xcode 26.6 / 27.0 compile out T3LayoutMetricsView's iOS 27.1 Duo APIs.
        const sdk266 = sdk271.replace("sdk 27.1", "sdk 26.6");
        const stale266 = iosSdkProblems(sdk266, "27.1");
        assert.equal(stale266.ok, false);
        assert.include(stale266.problems[0], "iOS SDK 26.6, older than required minimum 27.1");

        const sdk270 = sdk271.replace("sdk 27.1", "sdk 27.0");
        const stale270 = iosSdkProblems(sdk270, "27.1");
        assert.equal(stale270.ok, false);
        assert.include(stale270.problems[0], "iOS SDK 27.0, older than required minimum 27.1");

        // Simulator or missing SDK must also fail closed.
        const simulator = iosSdkProblems(
          sdk271.replace("platform IOS", "platform IOSSIMULATOR"),
          "27.1",
        );
        assert.equal(simulator.ok, false);
        assert.include(simulator.problems[0], 'platform "IOSSIMULATOR"');

        const missingSdk = iosSdkProblems(sdk271.replace("sdk 27.1", "sdk n/a"), "27.1");
        assert.equal(missingSdk.ok, false);
        assert.include(missingSdk.problems[0], 'invalid or missing iOS SDK "n/a"');

        const emptyOutput = iosSdkProblems("/tmp/app:", "27.1");
        assert.equal(emptyOutput.ok, false);
        assert.include(emptyOutput.problems[0], "no build version load commands");

        // Universal binary: fails if any slice was built with an older SDK.
        const mixedFat = [sdk271, sdk266].join("\n");
        const fatResult = iosSdkProblems(mixedFat, "27.1");
        assert.equal(fatResult.ok, false);
        assert.equal(fatResult.problems.length, 1);

        // End-to-end archive bundle inspection using a temp .xcarchive directory.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ios-sdk-guard-test-" });
        const archivePath = path.join(tmp, "ProjectHub.xcarchive");
        const appPath = path.join(archivePath, "Products", "Applications", "ProjectHub.app");
        yield* fs.makeDirectory(appPath, { recursive: true });
        yield* fs.writeFileString(path.join(appPath, "Info.plist"), "<plist/>");
        yield* fs.writeFileString(path.join(appPath, "ProjectHub"), "macho");

        const passed = yield* verifyArchivedAppIosSdk({
          archivePath,
          minSdk: "27.1",
          runCommand: ({ command }) =>
            Effect.succeed({
              exitCode: 0,
              stdout: command === "/usr/libexec/PlistBuddy" ? "ProjectHub\n" : sdk271,
              stderr: "",
            }),
        });
        assert.deepEqual(passed, { ok: true, sdkVersions: ["27.1"], problems: [] });

        const failedOldSdk = yield* verifyArchivedAppIosSdk({
          archivePath,
          minSdk: "27.1",
          runCommand: ({ command }) =>
            Effect.succeed({
              exitCode: 0,
              stdout: command === "/usr/libexec/PlistBuddy" ? "ProjectHub\n" : sdk266,
              stderr: "",
            }),
        });
        assert.equal(failedOldSdk.ok, false);
        assert.include(failedOldSdk.problems[0], "older than required minimum 27.1");

        const badExecutable = yield* verifyArchivedAppIosSdk({
          archivePath,
          minSdk: "27.1",
          runCommand: () => Effect.succeed({ exitCode: 0, stdout: "../escape\n", stderr: "" }),
        });
        assert.equal(badExecutable.ok, false);
        assert.include(badExecutable.problems[0], "Invalid CFBundleExecutable");

        const missingArchive = yield* verifyArchivedAppIosSdk({
          archivePath: path.join(tmp, "Missing.xcarchive"),
          minSdk: "27.1",
        });
        assert.equal(missingArchive.ok, false);
        assert.include(missingArchive.problems[0], "Expected exactly one .app");
      }),
  );

  it.effect(
    "hub-release.yml builds iOS on xcode-27 with Xcode 27.1 and enforces the 27.1 SDK guard",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url));
        const workflow = yield* fs.readFileString(
          path.join(repoRoot, ".github", "workflows", "hub-release.yml"),
        );

        const desktopJobMatch = /^  desktop_mac:\n([\s\S]*?)^  ios:/mu.exec(workflow);
        assert.isNotNull(desktopJobMatch);
        assert.include(desktopJobMatch![1], "runs-on: macos-26");

        const iosJobMatch = /^  ios:\n([\s\S]*?)^  linux_runtime:/mu.exec(workflow);
        assert.isNotNull(iosJobMatch);
        const iosJob = iosJobMatch![1]!;
        assert.include(iosJob, "runs-on: xcode-27");
        assert.notInclude(iosJob, "runs-on: macos-26");
        assert.include(iosJob, "xcode=/Applications/Xcode_27.1.app");
        assert.include(iosJob, "xcodebuild -version");
        assert.include(iosJob, "--min-ios-sdk 27.1");
        assert.include(iosJob, "Archived app iOS SDK verified");
      }),
  );
});
