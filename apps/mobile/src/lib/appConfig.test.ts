import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolveMobileAppConfig } from "../../app.config";
import { DEFAULT_PERSONAL_HUB_ICON_PATH } from "./mobileAppConfig";

const nodeRequire = NodeModule.createRequire(import.meta.url);
const MOBILE_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const REPO_ROOT = NodePath.resolve(MOBILE_ROOT, "../..");

const tempDirs: Array<string> = [];

function createTempRepoWithCloudEnv(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mobile-app-config-"));
  tempDirs.push(dir);
  NodeFS.writeFileSync(
    NodePath.join(dir, ".env"),
    [
      "T3CODE_RELAY_URL=https://relay.t3.codes",
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_from_dotenv",
      "T3CODE_CLERK_JWT_TEMPLATE=t3-relay",
      "EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID=web-client-from-dotenv",
    ].join("\n"),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(dir, ".env.local"),
    [
      "T3CODE_RELAY_URL=https://relay.local.t3.codes",
      "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_from_dotenv_local",
      "EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID=ios-client-from-dotenv-local",
    ].join("\n"),
    "utf8",
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveMobileAppConfig", () => {
  it("strips .env and .env.local cloud keys from both processEnv and extra when T3CODE_MOBILE_DISABLE_CLOUD_CONFIG=1", () => {
    const repoRoot = createTempRepoWithCloudEnv();
    const fakeProcessEnv: Record<string, string | undefined> = {
      T3CODE_RELAY_URL: "https://stale.relay.t3.codes",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_stale",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "stale-template",
      EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: "stale-ios-client",
    };

    const config = resolveMobileAppConfig({
      repoRoot,
      baseEnv: {
        APP_VARIANT: "production",
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_DISABLE_CLOUD_CONFIG: "1",
        T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
        T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3CODE_MOBILE_VERSION: "2.5.0",
        T3CODE_MOBILE_BUILD_NUMBER: "202611281015",
      },
      processEnv: fakeProcessEnv,
    });

    expect(fakeProcessEnv.T3CODE_RELAY_URL).toBeUndefined();
    expect(fakeProcessEnv.T3CODE_CLERK_PUBLISHABLE_KEY).toBeUndefined();
    expect(fakeProcessEnv.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY).toBeUndefined();
    expect(fakeProcessEnv.EXPO_PUBLIC_CLERK_JWT_TEMPLATE).toBeUndefined();
    expect(fakeProcessEnv.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID).toBeUndefined();
    expect(fakeProcessEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID).toBeUndefined();
    expect(fakeProcessEnv.VITE_T3CODE_RELAY_URL).toBeUndefined();
    expect(fakeProcessEnv.EXPO_NO_TYPESCRIPT_SETUP).toBe("1");
    expect(fakeProcessEnv.EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY).toBe("1");
    expect(fakeProcessEnv.EXPO_PUBLIC_T3_WIDGET_APP_NAME).toBe("Project Hub");
    expect(fakeProcessEnv.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME).toBe("project-hub");

    const extra = config.extra as {
      readonly personalOverlay: boolean;
      readonly relay: { readonly url: string | null };
      readonly clerk: {
        readonly publishableKey: string | null;
        readonly jwtTemplate: string | null;
      };
      readonly EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID?: string;
      readonly EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID?: string;
      readonly eas: {
        readonly observe: { readonly endpointUrl: string };
      };
    };

    expect(extra.personalOverlay).toBe(true);
    expect(extra.relay.url).toBeNull();
    expect(extra.clerk.publishableKey).toBeNull();
    expect(extra.clerk.jwtTemplate).toBeNull();
    expect(extra.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID).toBeUndefined();
    expect(extra.EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID).toBeUndefined();
    expect(extra.eas.observe.endpointUrl).toBe("https://observe.invalid");
    expect(config.version).toBe("2.5.0");
    expect(config.ios?.buildNumber).toBe("202611281015");
    expect(config.plugins).not.toContain("./plugins/withWidgetLogoAsset.cjs");
  });

  it("keeps splash.image strictly raster PNG even when an Apple .icon bundle is configured", () => {
    const repoRoot = createTempRepoWithCloudEnv();
    const config = resolveMobileAppConfig({
      repoRoot,
      baseEnv: {
        APP_VARIANT: "production",
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_DISABLE_CLOUD_CONFIG: "1",
        T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
        T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3CODE_MOBILE_ICON_PATH: "../../assets/personal-hub/Personal.icon",
      },
    });

    expect(config.ios?.icon).toBe("../../assets/personal-hub/Personal.icon");
    expect(config.icon).toBe(DEFAULT_PERSONAL_HUB_ICON_PATH);

    const splashPlugin = config.plugins?.find(
      (entry): entry is [string, Record<string, unknown>] =>
        Array.isArray(entry) && entry[0] === "expo-splash-screen",
    );
    expect(splashPlugin).toBeDefined();
    expect(splashPlugin?.[1]?.image).toBe(DEFAULT_PERSONAL_HUB_ICON_PATH);
    expect(String(splashPlugin?.[1]?.image).endsWith(".png")).toBe(true);
  });

  it("preserves upstream .env/.env.local cloud backfill and widget logo plugin when flags are unset", () => {
    const repoRoot = createTempRepoWithCloudEnv();
    const fakeProcessEnv: Record<string, string | undefined> = {
      EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY: "1",
      EXPO_PUBLIC_T3_WIDGET_APP_NAME: "Stale Personal Hub",
      EXPO_PUBLIC_T3_WIDGET_URL_SCHEME: "stale-hub",
    };

    const config = resolveMobileAppConfig({
      repoRoot,
      baseEnv: {},
      processEnv: fakeProcessEnv,
    });

    expect(fakeProcessEnv.EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY).toBeUndefined();
    expect(fakeProcessEnv.EXPO_PUBLIC_T3_WIDGET_APP_NAME).toBeUndefined();
    expect(fakeProcessEnv.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME).toBeUndefined();

    const extra = config.extra as {
      readonly personalOverlay: boolean;
      readonly relay: { readonly url: string | null };
      readonly clerk: {
        readonly publishableKey: string | null;
        readonly jwtTemplate: string | null;
      };
      readonly eas: {
        readonly observe: { readonly endpointUrl: string };
      };
    };

    expect(extra.personalOverlay).toBe(false);
    expect(extra.relay.url).toBe("https://relay.local.t3.codes");
    expect(extra.clerk.publishableKey).toBe("pk_live_from_dotenv_local");
    expect(extra.clerk.jwtTemplate).toBe("t3-relay");
    expect(extra.eas.observe.endpointUrl).toBe("https://relay.local.t3.codes/v1/mobile/observe");
    expect(fakeProcessEnv.T3CODE_RELAY_URL).toBe("https://relay.local.t3.codes");
    expect(config.plugins).toContain("./plugins/withWidgetLogoAsset.cjs");
  });

  it("preserves the version literal contract consumed by fingerprint.config.js and .github/scripts/set-mobile-version.cjs", () => {
    const appConfigPath = NodePath.join(MOBILE_ROOT, "app.config.ts");
    const appConfigSource = NodeFS.readFileSync(appConfigPath, "utf8");
    const fingerprintConfigPath = NodePath.join(MOBILE_ROOT, "fingerprint.config.js");
    const setMobileVersionPath = NodePath.join(
      REPO_ROOT,
      ".github",
      "scripts",
      "set-mobile-version.cjs",
    );

    const { setMobileVersion } = nodeRequire(setMobileVersionPath) as {
      readonly setMobileVersion: (source: string, version: string) => string;
    };
    const rewritten = setMobileVersion(appConfigSource, "9.8.7");
    expect(rewritten).toMatch(/^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "9\.8\.7",$/m);
    expect(setMobileVersion(rewritten, "9.8.7")).toBe(rewritten);
    const changedLines = rewritten
      .split("\n")
      .filter((line, index) => line !== appConfigSource.split("\n")[index]);
    expect(changedLines).toHaveLength(1);

    const previousVersion = process.env.T3CODE_MOBILE_VERSION;
    try {
      delete process.env.T3CODE_MOBILE_VERSION;
      delete nodeRequire.cache[nodeRequire.resolve(fingerprintConfigPath)];
      const defaultFingerprint = nodeRequire(fingerprintConfigPath) as {
        readonly extraSources: ReadonlyArray<Record<string, unknown>>;
      };
      expect(defaultFingerprint.extraSources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "contents", id: "appMajorVersion", contents: "2" }),
          expect.objectContaining({
            type: "file",
            filePath: "../../native/apple-speech/AppleSpeechEngine.swift",
            reasons: ["appleSpeech"],
          }),
        ]),
      );

      process.env.T3CODE_MOBILE_VERSION = "3.0.0";
      delete nodeRequire.cache[nodeRequire.resolve(fingerprintConfigPath)];
      const overrideFingerprint = nodeRequire(fingerprintConfigPath) as {
        readonly extraSources: ReadonlyArray<Record<string, unknown>>;
      };
      expect(overrideFingerprint.extraSources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "contents", id: "appMajorVersion", contents: "3" }),
        ]),
      );
    } finally {
      delete nodeRequire.cache[nodeRequire.resolve(fingerprintConfigPath)];
      if (previousVersion === undefined) {
        delete process.env.T3CODE_MOBILE_VERSION;
      } else {
        process.env.T3CODE_MOBILE_VERSION = previousVersion;
      }
    }
  });

  it("emits personal widget identity from Expo's real iOS widget registry builder using only documented B1/B2 overlay env vars", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-widget-registry-test-"));
    tempDirs.push(workDir);
    const configPath = NodePath.join(workDir, "ExpoWidgetsLayoutRegistry.config.json");
    NodeFS.writeFileSync(
      configPath,
      JSON.stringify(
        {
          widgets: [
            {
              name: "AgentActivity",
              initialLayout: "./src/widgets/AgentActivityWidget.tsx",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const registryScript = nodeRequire.resolve("expo-widgets/scripts/build-layout-registry.mjs", {
      paths: [MOBILE_ROOT],
    });

    const baseEnv: NodeJS.ProcessEnv = { NODE_ENV: "production" };
    for (const [key, value] of Object.entries(process.env)) {
      if (
        value !== undefined &&
        key !== "NODE_ENV" &&
        !key.startsWith("EXPO_PUBLIC_T3_WIDGET_") &&
        !key.startsWith("T3CODE_MOBILE_") &&
        !key.startsWith("T3_MOBILE_")
      ) {
        baseEnv[key] = value;
      }
    }

    const personalOut = NodePath.join(workDir, "personal-registry.json");
    const personalRun = NodeChildProcess.spawnSync(
      process.execPath,
      [registryScript, MOBILE_ROOT, "ios", personalOut, configPath],
      {
        cwd: MOBILE_ROOT,
        encoding: "utf8",
        env: {
          ...baseEnv,
          APP_VARIANT: "production",
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_DISABLE_CLOUD_CONFIG: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_APP_NAME: "Project Hub",
          T3CODE_MOBILE_URL_SCHEME: "project-hub",
          T3CODE_MOBILE_VERSION: "2.5.0",
        },
      },
    );
    expect(personalRun.status, personalRun.stderr || personalRun.stdout).toBe(0);
    const personalRegistry = JSON.parse(NodeFS.readFileSync(personalOut, "utf8")) as {
      readonly widgets: { readonly AgentActivity?: { readonly layout: string } };
    };
    const personalLayout = personalRegistry.widgets.AgentActivity?.layout ?? "";
    expect(personalLayout).toContain(
      '{"urlScheme":"project-hub","appName":"Project Hub","showBrandLogo":false}',
    );

    const upstreamOut = NodePath.join(workDir, "upstream-registry.json");
    const upstreamRun = NodeChildProcess.spawnSync(
      process.execPath,
      [registryScript, MOBILE_ROOT, "ios", upstreamOut, configPath],
      {
        cwd: MOBILE_ROOT,
        encoding: "utf8",
        env: {
          ...baseEnv,
          APP_VARIANT: "production",
        },
      },
    );
    expect(upstreamRun.status, upstreamRun.stderr || upstreamRun.stdout).toBe(0);
    const upstreamRegistry = JSON.parse(NodeFS.readFileSync(upstreamOut, "utf8")) as {
      readonly widgets: { readonly AgentActivity?: { readonly layout: string } };
    };
    const upstreamLayout = upstreamRegistry.widgets.AgentActivity?.layout ?? "";
    expect(upstreamLayout).toContain(
      '{"urlScheme":"t3code","appName":"T3 Code","showBrandLogo":true}',
    );
  });
});
