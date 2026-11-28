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
  relyingParty: "clerk.t3.codes",
  hostedAppHost: "app.t3.codes",
  assets: {
    appIcon: "../../assets/prod/app.png",
    iosIcon: "../../assets/prod/ios.icon",
    androidAdaptiveForeground: "./assets/android-icon-foreground.png",
  },
} as const;

const DEV_VARIANT = {
  appName: "T3 Code Dev",
  scheme: "t3code-dev",
  iosBundleIdentifier: "com.t3tools.t3code.dev",
  relyingParty: "clerk.t3.codes",
  hostedAppHost: "app.t3.codes",
  assets: {
    appIcon: "../../assets/dev/app.png",
    iosIcon: "../../assets/dev/ios.icon",
    androidAdaptiveForeground: "./assets/android-icon-foreground.png",
  },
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
      isCustomIdentity: false,
      updatesEnabled: true,
      updatesUrl: `https://u.expo.dev/${DEFAULT_EAS_PROJECT_ID}`,
      associatedDomains: [
        "applinks:clerk.t3.codes",
        "webcredentials:clerk.t3.codes",
        "applinks:app.t3.codes",
      ],
      appIcon: "../../assets/prod/app.png",
      iosIcon: "../../assets/prod/ios.icon",
      androidAdaptiveForeground: "./assets/android-icon-foreground.png",
      keychainAccessGroups: ["$(AppIdentifierPrefix)com.t3tools.t3code"],
      widgetsBundleIdentifier: "com.t3tools.t3code.widgets",
      widgetsGroupIdentifier: "group.com.t3tools.t3code",
      sharingExtensionBundleIdentifier: "com.t3tools.t3code.sharing",
      sharingAppGroupId: "group.com.t3tools.t3code",
    });
  });

  it("resolves custom updates URL, omits upstream associatedDomains, and supports custom icons for personal TestFlight builds", () => {
    const resolved = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3_MOBILE_IOS_BUNDLE_ID: "com.example.t3hub",
        T3_MOBILE_APP_NAME: "Personal Hub",
        T3_MOBILE_URL_SCHEME: "t3hub",
        T3_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3_MOBILE_EXPO_OWNER: "personal-owner",
        T3_MOBILE_EAS_PROJECT_ID: "11111111-2222-3333-4444-555555555555",
        T3_MOBILE_ICON_PATH: "./assets/personal-hub-icon.png",
        T3_MOBILE_ADAPTIVE_ICON_PATH: "./assets/personal-hub-adaptive.png",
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
      isCustomIdentity: true,
      updatesEnabled: true,
      updatesUrl: "https://u.expo.dev/11111111-2222-3333-4444-555555555555",
      associatedDomains: undefined,
      appIcon: "./assets/personal-hub-icon.png",
      iosIcon: "./assets/personal-hub-icon.png",
      androidAdaptiveForeground: "./assets/personal-hub-adaptive.png",
      keychainAccessGroups: ["$(AppIdentifierPrefix)com.example.t3hub"],
      widgetsBundleIdentifier: "com.example.t3hub.widgets",
      widgetsGroupIdentifier: "group.com.example.t3hub",
      sharingExtensionBundleIdentifier: "com.example.t3hub.sharing",
      sharingAppGroupId: "group.com.example.t3hub",
    });
  });

  it("disables updates cleanly when T3_MOBILE_UPDATES_ENABLED=false and accepts explicit T3_MOBILE_ASSOCIATED_DOMAINS", () => {
    const resolved = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3_MOBILE_IOS_BUNDLE_ID: "com.example.t3hub",
        T3_MOBILE_EAS_PROJECT_ID: "11111111-2222-3333-4444-555555555555",
        T3_MOBILE_UPDATES_ENABLED: "false",
        T3_MOBILE_ASSOCIATED_DOMAINS: "applinks:hub.example.com, webcredentials:hub.example.com",
      },
    });

    expect(resolved.updatesEnabled).toBe(false);
    expect(resolved.updatesUrl).toBeUndefined();
    expect(resolved.associatedDomains).toEqual([
      "applinks:hub.example.com",
      "webcredentials:hub.example.com",
    ]);

    const legacyDisabled = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3CODE_MOBILE_UPDATES_ENABLED: "0",
      },
    });
    expect(legacyDisabled.updatesEnabled).toBe(false);
    expect(legacyDisabled.updatesUrl).toBeUndefined();
  });

  it("interpolates iosBundleIdentifier into keychain-access-groups and omits upstream associatedDomains for T3CODE_IOS_PERSONAL_TEAM=1 builds", () => {
    const resolved = resolveMobileAppIdentity({
      variant: DEV_VARIANT,
      env: {
        T3CODE_IOS_PERSONAL_TEAM: "1",
        T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.ben.personal.t3",
      },
    });

    expect(resolved.isIosPersonalTeamBuild).toBe(true);
    expect(resolved.isCustomIdentity).toBe(true);
    expect(resolved.iosBundleIdentifier).toBe("com.ben.personal.t3");
    expect(resolved.associatedDomains).toBeUndefined();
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
