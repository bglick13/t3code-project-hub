import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  evaluateConnectEnv,
  evaluateDesktopUpdaterEnv,
  formatDevboxStatePreservationGuide,
  formatTrademarkReminder,
  parseBuildPersonalReleaseArgs,
  planPersonalReleaseCommands,
  resolveDesktopRustTargets,
  validatePersonalReleaseTag,
} from "./build-personal-release.ts";
import { formatPlannedCommand } from "./fork-safety.ts";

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
    "guards desktop auto-updater against upstream pingdotgg/t3code and validates tags",
    () =>
      Effect.sync(() => {
        const blocked = evaluateDesktopUpdaterEnv(
          { T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
          false,
        );
        assert.equal(blocked.ok, false);
        assert.match(blocked.errors[0]!, /pingdotgg\/t3code/);

        const privateFork = evaluateDesktopUpdaterEnv(
          { T3CODE_DESKTOP_UPDATE_REPOSITORY: "bglick13/t3code-project-hub" },
          false,
        );
        assert.equal(privateFork.ok, true);
        assert.deepStrictEqual(privateFork.errors, []);

        const unmanaged = evaluateDesktopUpdaterEnv({}, false);
        assert.equal(unmanaged.ok, true);
        assert.equal(unmanaged.warnings.length, 1);

        const goodTag = validatePersonalReleaseTag("hub-v1.0.0");
        assert.equal(goodTag.ok, true);
        assert.deepStrictEqual(goodTag.warnings, []);

        const unprefixedTag = validatePersonalReleaseTag("v1.0.0");
        assert.equal(unprefixedTag.ok, true);
        assert.equal(unprefixedTag.warnings.length, 1);

        const invalidTag = validatePersonalReleaseTag("hub v1");
        assert.equal(invalidTag.ok, false);
      }),
  );

  it.effect("plans release commands, Rust targets, and guidance accurately", () =>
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

      const dmgParsed = parseBuildPersonalReleaseArgs([
        "--target",
        "desktop-dmg",
        "--arch",
        "arm64",
      ]);
      assert.equal(dmgParsed.kind, "options");
      if (dmgParsed.kind === "options") {
        assert.deepStrictEqual(
          planPersonalReleaseCommands(dmgParsed.options).map(formatPlannedCommand),
          [
            "env -u T3CODE_DESKTOP_UPDATE_REPOSITORY -u GITHUB_REPOSITORY vp run dist:desktop:dmg:arm64",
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
      assert.match(
        formatDevboxStatePreservationGuide("~/.t3-staging"),
        /--base-dir ~\/\.t3-staging/,
      );
      assert.match(formatDevboxStatePreservationGuide(), /project-hub\.sqlite/);
    }),
  );
});
