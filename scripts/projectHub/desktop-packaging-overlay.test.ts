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
        urlSchemes: [PERSONAL_COEXIST_URL_SCHEME],
        disableAutoUpdate: true,
        runtimeOverlay: {
          mode: "coexist",
          appId: PERSONAL_COEXIST_APP_ID,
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

      // Reject official product names in coexistence mode.
      for (const officialProductName of [
        "T3 Code",
        "t3 code",
        "T3 Code (Beta)",
        "T3 Code (Nightly)",
        "T3 Code (Alpha)",
        "T3 Code (Dev)",
      ]) {
        const report = evaluatePersonalDesktopOverlay({
          appId: PERSONAL_COEXIST_APP_ID,
          productName: officialProductName,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          urlScheme: PERSONAL_COEXIST_URL_SCHEME,
          coexist: true,
        });
        assert.equal(
          report.ok,
          false,
          `expected official productName "${officialProductName}" to be rejected in coexist mode`,
        );
        assert.match(report.errors[0]!, /official product name/i);
      }

      // Reject official defaultBaseDir including relative .t3 aliases in coexistence mode.
      for (const collidingBaseDir of ["~/.t3", "~/.t3/userdata", ".t3", "./.t3", ".t3/userdata"]) {
        const report = evaluatePersonalDesktopOverlay({
          appId: PERSONAL_COEXIST_APP_ID,
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: collidingBaseDir,
          urlScheme: PERSONAL_COEXIST_URL_SCHEME,
          coexist: true,
          homeDir: "/Users/alice",
        });
        assert.equal(
          report.ok,
          false,
          `expected ${collidingBaseDir} to be rejected in coexist mode`,
        );
        assert.match(report.errors[0]!, /official base directory/i);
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

        // Partial coexistence overlays missing ANY of the 5 identity/isolation fields fail closed
        // and name the missing field(s) so build-desktop-artifact can never fall back to official identity.
        for (const { label, env, expectedMissing } of [
          {
            label: "only appId",
            env: { T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID },
            expectedMissing: [
              "T3CODE_DESKTOP_PRODUCT_NAME",
              "T3CODE_DESKTOP_USER_DATA_DIR",
              "T3CODE_DESKTOP_DEFAULT_BASE_DIR",
              "T3CODE_DESKTOP_URL_SCHEME",
            ],
          },
          {
            label: "only storage dirs",
            env: {
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
            },
            expectedMissing: [
              "T3CODE_DESKTOP_APP_ID",
              "T3CODE_DESKTOP_PRODUCT_NAME",
              "T3CODE_DESKTOP_URL_SCHEME",
            ],
          },
          {
            label: "missing appId",
            env: {
              T3CODE_DESKTOP_PRODUCT_NAME: PERSONAL_COEXIST_PRODUCT_NAME,
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
              T3CODE_DESKTOP_URL_SCHEME: PERSONAL_COEXIST_URL_SCHEME,
            },
            expectedMissing: ["T3CODE_DESKTOP_APP_ID"],
          },
          {
            label: "missing productName",
            env: {
              T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
              T3CODE_DESKTOP_URL_SCHEME: PERSONAL_COEXIST_URL_SCHEME,
            },
            expectedMissing: ["T3CODE_DESKTOP_PRODUCT_NAME"],
          },
          {
            label: "missing urlScheme",
            env: {
              T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
              T3CODE_DESKTOP_PRODUCT_NAME: PERSONAL_COEXIST_PRODUCT_NAME,
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
            },
            expectedMissing: ["T3CODE_DESKTOP_URL_SCHEME"],
          },
          {
            label: "explicit T3CODE_DESKTOP_COEXIST=true with omitted fields",
            env: {
              T3CODE_DESKTOP_COEXIST: "true",
              T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
              T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
            },
            expectedMissing: [
              "T3CODE_DESKTOP_APP_ID",
              "T3CODE_DESKTOP_PRODUCT_NAME",
              "T3CODE_DESKTOP_URL_SCHEME",
            ],
          },
          {
            label: "explicit T3CODE_DESKTOP_COEXIST=true with no fields",
            env: {
              T3CODE_DESKTOP_COEXIST: "true",
            },
            expectedMissing: [
              "T3CODE_DESKTOP_APP_ID",
              "T3CODE_DESKTOP_PRODUCT_NAME",
              "T3CODE_DESKTOP_USER_DATA_DIR",
              "T3CODE_DESKTOP_DEFAULT_BASE_DIR",
              "T3CODE_DESKTOP_URL_SCHEME",
            ],
          },
        ]) {
          let thrownMessage: string | undefined;
          try {
            resolvePersonalDesktopBuildOverlay(env);
          } catch (error) {
            thrownMessage = error instanceof Error ? error.message : String(error);
          }
          assert.isDefined(thrownMessage, `expected partial coexistence (${label}) to fail closed`);
          for (const field of expectedMissing) {
            assert.include(
              thrownMessage!,
              field,
              `expected error for partial coexistence (${label}) to mention ${field}`,
            );
          }
        }

        const partialEvalReport = evaluatePersonalDesktopOverlay({
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          coexist: true,
        });
        assert.equal(partialEvalReport.ok, false);
        assert.match(partialEvalReport.errors.join(" "), /T3CODE_DESKTOP_APP_ID/);
        assert.match(partialEvalReport.errors.join(" "), /T3CODE_DESKTOP_PRODUCT_NAME/);
        assert.match(partialEvalReport.errors.join(" "), /T3CODE_DESKTOP_URL_SCHEME/);

        const completeCoexistEnv = {
          T3CODE_DESKTOP_APP_ID: PERSONAL_COEXIST_APP_ID,
          T3CODE_DESKTOP_PRODUCT_NAME: PERSONAL_COEXIST_PRODUCT_NAME,
          T3CODE_DESKTOP_USER_DATA_DIR: PERSONAL_COEXIST_USER_DATA_DIR,
          T3CODE_DESKTOP_DEFAULT_BASE_DIR: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          T3CODE_DESKTOP_URL_SCHEME: PERSONAL_COEXIST_URL_SCHEME,
        };

        // Complete coexistence overlay without T3CODE_DESKTOP_DISABLE_AUTO_UPDATE defaults to disabled.
        const defaulted = resolvePersonalDesktopBuildOverlay(completeCoexistEnv);
        assert.equal(defaulted?.mode, "coexist");
        assert.equal(defaulted?.disableAutoUpdate, true);
        assert.equal(defaulted?.runtimeOverlay?.mode, "coexist");
        assert.equal(defaulted?.runtimeOverlay?.disableAutoUpdate, true);

        // Opting out without a validated non-official feed fails closed.
        assert.throws(
          () =>
            resolvePersonalDesktopBuildOverlay({
              ...completeCoexistEnv,
              T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "0",
            }),
          /non-official update feed/,
        );
        assert.throws(
          () =>
            resolvePersonalDesktopBuildOverlay({
              ...completeCoexistEnv,
              T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "false",
              T3CODE_DESKTOP_UPDATE_REPOSITORY: "pingdotgg/t3code",
            }),
          /pingdotgg\/t3code/,
        );

        // Explicit opt-out with a validated non-official feed succeeds while still baking complete coexistence runtime isolation.
        const optedIn = resolvePersonalDesktopBuildOverlay({
          ...completeCoexistEnv,
          T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "false",
          T3CODE_DESKTOP_UPDATE_REPOSITORY: "pangramlabs/t3code-project-hub",
        });
        assert.equal(optedIn?.disableAutoUpdate, false);
        assert.deepStrictEqual(optedIn?.runtimeOverlay, {
          mode: "coexist",
          appId: PERSONAL_COEXIST_APP_ID,
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
          urlScheme: PERSONAL_COEXIST_URL_SCHEME,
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

  it.effect("builds a rebranded replace overlay that shares upstream state", () =>
    Effect.gen(function* () {
      const replaceEnv = {
        T3CODE_DESKTOP_COEXIST: "0",
        T3CODE_DESKTOP_APP_ID: "com.bglick13.projecthub",
        T3CODE_DESKTOP_PRODUCT_NAME: "B3 Project Hub",
        T3CODE_DESKTOP_URL_SCHEME: "projecthub",
        T3CODE_DESKTOP_EXTRA_URL_SCHEMES: "t3code",
        T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
      };
      const overlay = resolvePersonalDesktopBuildOverlay(replaceEnv);
      assert.deepStrictEqual(overlay, {
        mode: "replace",
        appId: "com.bglick13.projecthub",
        productName: "B3 Project Hub",
        artifactName: "B3-Project-Hub-${version}-${arch}.${ext}",
        urlScheme: "projecthub",
        urlSchemes: ["projecthub", "t3code"],
        disableAutoUpdate: true,
        runtimeOverlay: {
          mode: "replace",
          appId: "com.bglick13.projecthub",
          productName: "B3 Project Hub",
          urlScheme: "projecthub",
          extraUrlSchemes: ["t3code"],
          disableAutoUpdate: true,
        },
      });

      assert.throws(
        () =>
          resolvePersonalDesktopBuildOverlay({
            ...replaceEnv,
            T3CODE_DESKTOP_USER_DATA_DIR: "projecthub",
          }),
        /shares upstream state/,
      );
      assert.throws(
        () =>
          resolvePersonalDesktopBuildOverlay({
            ...replaceEnv,
            T3CODE_DESKTOP_APP_ID: "com.t3tools.t3code",
          }),
        /official bundle identifier/,
      );
      assert.throws(
        () =>
          resolvePersonalDesktopBuildOverlay({
            ...replaceEnv,
            T3CODE_DESKTOP_PRODUCT_NAME: "T3 Code (Nightly)",
          }),
        /official product name/,
      );
      assert.throws(
        () =>
          resolvePersonalDesktopBuildOverlay({
            ...replaceEnv,
            T3CODE_DESKTOP_URL_SCHEME: undefined,
          }),
        /needs T3CODE_DESKTOP_URL_SCHEME/,
      );
      // An isolated build must not claim upstream's scheme, even as an extra one.
      assert.throws(
        () =>
          resolvePersonalDesktopBuildOverlay({
            ...replaceEnv,
            T3CODE_DESKTOP_COEXIST: "1",
            T3CODE_DESKTOP_USER_DATA_DIR: "projecthub",
            T3CODE_DESKTOP_DEFAULT_BASE_DIR: "~/.projecthub",
          }),
        /cannot claim official URL scheme "t3code"/,
      );

      const config = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.13",
        false,
        false,
        undefined,
        undefined,
        false,
        "arm64",
        overlay,
      ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.deepStrictEqual(
        (
          config.mac as {
            readonly protocols: ReadonlyArray<{
              readonly name: string;
              readonly schemes: ReadonlyArray<string>;
            }>;
          }
        ).protocols[0],
        { name: "B3 Project Hub", schemes: ["projecthub", "t3code"] },
      );
    }),
  );
});
