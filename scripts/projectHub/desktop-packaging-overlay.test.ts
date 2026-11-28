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
        T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
      });

      assert.deepStrictEqual(overlay, {
        appId: PERSONAL_COEXIST_APP_ID,
        productName: PERSONAL_COEXIST_PRODUCT_NAME,
        artifactName: "T3-Project-Hub-${version}-${arch}.${ext}",
        disableAutoUpdate: true,
        runtimeOverlay: {
          productName: PERSONAL_COEXIST_PRODUCT_NAME,
          userDataDir: PERSONAL_COEXIST_USER_DATA_DIR,
          defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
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
          coexist: true,
        }).ok,
        false,
      );

      const collidingCoexist = evaluatePersonalDesktopOverlay({
        appId: PERSONAL_COEXIST_APP_ID,
        productName: PERSONAL_COEXIST_PRODUCT_NAME,
        userDataDir: "t3code-v2",
        defaultBaseDir: PERSONAL_COEXIST_DEFAULT_BASE_DIR,
        coexist: true,
      });
      assert.equal(collidingCoexist.ok, false);
      assert.match(collidingCoexist.errors[0]!, /t3code-v2/);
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
        assert.equal(
          (personalConfig.dmg as { readonly title: string }).title,
          "T3 Project Hub 0.1.13 Installer",
        );
      }),
  );
});
