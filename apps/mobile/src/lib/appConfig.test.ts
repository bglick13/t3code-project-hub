import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolveMobileAppConfig } from "../../app.config";
import { DEFAULT_PERSONAL_HUB_ICON_PATH } from "./mobileAppConfig";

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
    const fakeProcessEnv: Record<string, string | undefined> = {};

    const config = resolveMobileAppConfig({
      repoRoot,
      baseEnv: {},
      processEnv: fakeProcessEnv,
    });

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
});
