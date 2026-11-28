import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { createBuildConfig } from "../build-desktop-artifact.ts";
import {
  evaluatePersonalDesktopOverlay,
  formatPersonalArtifactName,
  PERSONAL_COEXIST_APP_ID,
  PERSONAL_COEXIST_DEFAULT_BASE_DIR,
  PERSONAL_COEXIST_PRODUCT_NAME,
  PERSONAL_COEXIST_URL_SCHEME,
  PERSONAL_COEXIST_USER_DATA_DIR,
  resolvePersonalDesktopBuildOverlay,
} from "./desktop-packaging-overlay.ts";

it.layer(NodeServices.layer)("projectHub/desktop-packaging-overlay", (it) => {
  it.effect("returns undefined when no personal desktop overlay env vars are set", () =>
    Effect.sync(() => {
      assert.equal(resolvePersonalDesktopBuildOverlay({}), undefined);
      assert.equal(
        resolvePersonalDesktopBuildOverlay({
          T3CODE_DESKTOP_APP_ID: "   ",
          T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "0",
        }),
        undefined,
      );
    }),
  );

  it.effect("resolves coexistence overlay and validates unsafe inputs", () =>
    Effect.sync(() => {
      const overlay = resolvePersonalDesktopBuildOverlay({
        T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
        T3CODE_DESKTOP_PRODUCT_NAME: PERSONAL_COEXIST_PRODUCT_NAME,
        T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
        T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
        T3CODE_DESKTOP_URL_SCHEME: PERSONAL_COEXIST_URL_SCHEME,
        T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
      });

      assert.deepStrictEqual(overlay, {
        mode: "coexist",
        appId: PERSONAL_COEXIST_APP_ID,
        productName: PERSONAL_COEXIST_PRODUCT_NAME,
        artifactName: "T3-Project-Hub-${version}-${arch}.${ext}",
        urlScheme: PERSONAL_COEXIST_URL_SCHEME,
        disableAutoUpdate: true,
        runtimeOverlay: {
          mode: "coexist",
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          urlScheme: PERSONAL_COEXIST_URL_SCHEME,
          disableAutoUpdate: true,
        },
      });

      assert.equal(
        formatPersonalArtifactName("My Fork (Mac)"),
        "My-Fork-Mac-${version}-${arch}.${ext}",
      );

      assert.equal(
        evaluatePersonalDesktopOverlay({
          appId: "not-a-reverse-dns",
          productName: "Bad/Name",
          userDataDir: "../escape",
          defaultBaseDir: "~otheruser/.t3",
          urlScheme: "bad scheme!",
          coexist: true,
        }).ok,
        false,
      );

      // Reject official/Nightly bundle IDs in coexistence mode.
      for (const officialAppId of [
        "com.t3tools.t3code",
        "com.t3tools.t3code.nightly",
        "COM.T3TOOLS.T3CODE.DEV",
      ]) {
        const report = evaluatePersonalDesktopOverlay({
          appId: officialAppId,
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          urlScheme: PERSONAL_COEXIST_URL_SCHEME,
          coexist: true,
        });
        assert.equal(report.ok, false, `expected ${officialAppId} to be rejected in coexist mode`);
        assert.match(report.errors[0]!, /official bundle identifier/i);
      }

      // Reject official/Nightly Electron userData aliases (relative, normalized, tilde, absolute).
      for (const collidingUserData of [
        "t3code-v2",
        "./t3code-v2",
        "t3code-v2/",
        "./t3code-v2/.",
        "T3CODE-V2",
        "./t3code-dev",
        "~/Library/Application Support/t3code-v2",
        "/Users/alice/Library/Application Support/t3code-v2",
        "/Users/alice/Library/Application Support/./t3code-v2/",
        "/custom/home/Library/Application Support/t3code-v2",
      ]) {
        const report = evaluatePersonalDesktopOverlay({
          appId: PERSONAL_COEXIST_APP_ID,
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: collidingUserData,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          urlScheme: PERSONAL_COEXIST_URL_SCHEME,
          coexist: true,
          homeDir: "/custom/home",
        });
        assert.equal(
          report.ok,
          false,
          `expected ${collidingUserData} to be rejected in coexist mode`,
        );
        assert.match(report.errors[0]!, /userData/i);
      }

      // Reject official URL schemes in coexistence mode.
      for (const officialScheme of ["t3code", "t3code-dev"]) {
        const report = evaluatePersonalDesktopOverlay({
          appId: PERSONAL_COEXIST_APP_ID,
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          urlScheme: officialScheme,
          coexist: true,
        });
        assert.equal(report.ok, false, `expected ${officialScheme} to be rejected in coexist mode`);
        assert.match(report.errors[0]!, /official URL scheme/i);
      }
    }),
  );

  it.effect(
    "fails closed on auto-update boolean typos and defaults personal overlays to disableAutoUpdate=true",
    () =>
      Effect.sync(() => {
        for (const typo of ["yess", "disabled", "on", "off", "2"]) {
          assert.throws(
            () =>
              resolvePersonalDesktopBuildOverlay({
                T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: typo,
              }),
            /Invalid T3CODE_DESKTOP_DISABLE_AUTO_UPDATE/,
            `expected typo "${typo}" to throw`,
          );
        }

        // Updater-only replacement mode (no coexistence identity fields) stays valid and records mode: "replace".
        const replacementOverlay = resolvePersonalDesktopBuildOverlay({
          T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
        });
        assert.deepStrictEqual(replacementOverlay, {
          mode: "replace",
          disableAutoUpdate: true,
          runtimeOverlay: {
            mode: "replace",
            disableAutoUpdate: true,
          },
        });

        // Partial coexistence overlays missing userDataDir or defaultBaseDir fail closed.
        for (const partialEnv of [
          { T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID },
          {
            T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
            T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
          },
          {
            T3CODE_DESKTOP_PRODUCT_NAME: PERSONAL_COEXIST_PRODUCT_NAME,
            T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          },
        ]) {
          assert.throws(
            () => resolvePersonalDesktopBuildOverlay(partialEnv),
            /T3CODE_DESKTOP_(USER_DATA_DIR|DEFAULT_BASE_DIR)/,
            `expected partial coexistence env ${JSON.stringify(partialEnv)} to fail closed`,
          );
        }

        // Complete coexistence overlay without T3CODE_DESKTOP_DISABLE_AUTO_UPDATE defaults to disabled.
        const defaulted = resolvePersonalDesktopBuildOverlay({
          T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
          T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
          T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
        });
        assert.equal(defaulted?.mode, "coexist");
        assert.equal(defaulted?.disableAutoUpdate, true);
        assert.equal(defaulted?.runtimeOverlay?.mode, "coexist");
        assert.equal(defaulted?.runtimeOverlay?.disableAutoUpdate, true);

        // Opting out without a validated non-official feed fails closed.
        assert.throws(
          () =>
            resolvePersonalDesktopBuildOverlay({
              T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
              T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "0",
            }),
          /non-official update feed/,
        );
        assert.throws(
          () =>
            resolvePersonalDesktopBuildOverlay({
              T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
              T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "false",
              T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code",
            }),
          /pingdotgg\/t3code/,
        );

        // Explicit opt-out with a validated non-official feed succeeds while still baking coexistence runtime isolation.
        const optedIn = resolvePersonalDesktopBuildOverlay({
          T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
          T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
          T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "false",
          T3CODE_DESKTOP_UPDATE_REPOSITORY: "bglick13/t3code-project-hub",
        });
        assert.equal(optedIn?.disableAutoUpdate, false);
        assert.deepStrictEqual(optedIn?.runtimeOverlay, {
          mode: "coexist",
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
        });
      }),
  );

  it.effect(
    "preserves upstream createBuildConfig defaults and applies opt-in overlay cleanly",
    () =>
      Effect.gen(function* () {
        const upstreamConfig = yield* createBuildConfig(
          "mac",
          "dmg",
          "0.1.13",
          false,
          false,
          undefined,
          undefined,
          false,
          "arm64",
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
              }),
            ),
          ),
        );
        assert.equal(upstreamConfig.appId, "com.t3tools.t3code");
        assert.equal(upstreamConfig.productName, "T3 Code (Beta)");
        assert.equal(upstreamConfig.artifactName, "T3-Code-${version}-${arch}.${ext}");
        assert.deepStrictEqual(
          (
            upstreamConfig.mac as {
              readonly protocols: ReadonlyArray<{ readonly schemes: ReadonlyArray<string> }>;
            }
          ).protocols[0]!.schemes,
          ["t3code", "t3code-dev"],
        );
        assert.deepStrictEqual(upstreamConfig.publish, [
          {
            provider: "github",
            owner: "pingdotgg",
            repo: "t3code",
            releaseType: "release",
          },
        ]);

        const personalOverlay = resolvePersonalDesktopBuildOverlay({
          T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
          T3CODE_DESKTOP_PRODUCT_NAME: PERSONAL_COEXIST_PRODUCT_NAME,
          T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
          T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          T3CODE_DESKTOP_URL_SCHEME: PERSONAL_COEXIST_URL_SCHEME,
          T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
        });
        const personalConfig = yield* createBuildConfig(
          "mac",
          "dmg",
          "0.1.13",
          false,
          true,
          3000,
          undefined,
          false,
          "arm64",
          personalOverlay,
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
              }),
            ),
          ),
        );

        assert.equal(personalConfig.appId, PERSONAL_COEXIST_APP_ID);
        assert.equal(personalConfig.productName, PERSONAL_COEXIST_PRODUCT_NAME);
        assert.equal(personalConfig.artifactName, "T3-Project-Hub-${version}-${arch}.${ext}");
        assert.equal(personalConfig.publish, null);
        assert.deepStrictEqual(
          (
            personalConfig.mac as {
              readonly protocols: ReadonlyArray<{
                readonly name: string;
                readonly schemes: ReadonlyArray<string>;
              }>;
            }
          ).protocols[0],
          {
            name: PERSONAL_COEXIST_PRODUCT_NAME,
            schemes: [PERSONAL_COEXIST_URL_SCHEME],
          },
        );
        assert.equal(
          (personalConfig.dmg as { readonly title: string }).title,
          "T3 Project Hub 0.1.13 Installer",
        );

        // Even if disableAutoUpdate=false is passed directly, createBuildConfig never publishes to official pingdotgg/t3code.
        const guardedPersonalConfig = yield* createBuildConfig(
          "mac",
          "dmg",
          "0.1.13",
          false,
          false,
          undefined,
          undefined,
          false,
          "arm64",
          { appId: PERSONAL_COEXIST_APP_ID, disableAutoUpdate: false },
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code" },
              }),
            ),
          ),
        );
        assert.equal(guardedPersonalConfig.publish, null);
      }),
  );
});
