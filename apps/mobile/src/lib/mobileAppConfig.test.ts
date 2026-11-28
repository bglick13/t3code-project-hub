import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_APPLE_TEAM_ID,
  DEFAULT_EAS_PROJECT_ID,
  DEFAULT_EXPO_OWNER,
  resolveMobileAppIdentity,
} from "./mobileAppConfig";

const PROD_VARIANT = {
  appName: "T3 Code",
  scheme: "t3code",
  iosBundleIdentifier: "com.t3tools.t3code",
} as const;

const DEV_VARIANT = {
  appName: "T3 Code Dev",
  scheme: "t3code-dev",
  iosBundleIdentifier: "com.t3tools.t3code.dev",
} as const;

describe("resolveMobileAppIdentity", () => {
  it("preserves upstream defaults verbatim when personal-fork env vars are unset", () => {
    const resolved = resolveMobileAppIdentity({ variant: PROD_VARIANT, env: {} });
    expect(resolved).toEqual({
      appName: "T3 Code",
      scheme: "t3code",
      iosBundleIdentifier: "com.t3tools.t3code",
      appleTeamId: DEFAULT_APPLE_TEAM_ID,
      expoOwner: DEFAULT_EXPO_OWNER,
      easProjectId: DEFAULT_EAS_PROJECT_ID,
      isIosPersonalTeamBuild: false,
      keychainAccessGroups: ["$(AppIdentifierPrefix)com.t3tools.t3code"],
      widgetsBundleIdentifier: "com.t3tools.t3code.widgets",
      widgetsGroupIdentifier: "group.com.t3tools.t3code",
      sharingExtensionBundleIdentifier: "com.t3tools.t3code.sharing",
      sharingAppGroupId: "group.com.t3tools.t3code",
    });
  });

  it("interpolates iosBundleIdentifier into keychain-access-groups and extension ids for personal TestFlight builds", () => {
    const resolved = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3_MOBILE_IOS_BUNDLE_ID: "com.example.t3hub",
        T3_MOBILE_APP_NAME: "Personal Hub",
        T3_MOBILE_URL_SCHEME: "t3hub",
        T3_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3_MOBILE_EXPO_OWNER: "personal-owner",
        T3_MOBILE_EAS_PROJECT_ID: "11111111-2222-3333-4444-555555555555",
      },
    });

    expect(resolved).toEqual({
      appName: "Personal Hub",
      scheme: "t3hub",
      iosBundleIdentifier: "com.example.t3hub",
      appleTeamId: "AB12CD34EF",
      expoOwner: "personal-owner",
      easProjectId: "11111111-2222-3333-4444-555555555555",
      isIosPersonalTeamBuild: false,
      keychainAccessGroups: ["$(AppIdentifierPrefix)com.example.t3hub"],
      widgetsBundleIdentifier: "com.example.t3hub.widgets",
      widgetsGroupIdentifier: "group.com.example.t3hub",
      sharingExtensionBundleIdentifier: "com.example.t3hub.sharing",
      sharingAppGroupId: "group.com.example.t3hub",
    });
  });

  it("interpolates iosBundleIdentifier into keychain-access-groups for T3CODE_IOS_PERSONAL_TEAM=1 builds", () => {
    const resolved = resolveMobileAppIdentity({
      variant: DEV_VARIANT,
      env: {
        T3CODE_IOS_PERSONAL_TEAM: "1",
        T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.ben.personal.t3",
      },
    });

    expect(resolved.isIosPersonalTeamBuild).toBe(true);
    expect(resolved.iosBundleIdentifier).toBe("com.ben.personal.t3");
    expect(resolved.keychainAccessGroups).toEqual(["$(AppIdentifierPrefix)com.ben.personal.t3"]);
    expect(resolved.widgetsGroupIdentifier).toBe("group.com.ben.personal.t3");
  });

  it("rejects malformed bundle ids, URL schemes, and Apple Team IDs", () => {
    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3_MOBILE_IOS_BUNDLE_ID: "invalid_bundle" },
      }),
    ).toThrow(/T3_MOBILE_IOS_BUNDLE_ID/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3_MOBILE_URL_SCHEME: "123-bad" },
      }),
    ).toThrow(/T3_MOBILE_URL_SCHEME/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3_MOBILE_APPLE_TEAM_ID: "short" },
      }),
    ).toThrow(/T3_MOBILE_APPLE_TEAM_ID/);
  });
});
