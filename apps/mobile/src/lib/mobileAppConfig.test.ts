import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_APPLE_TEAM_ID,
  DEFAULT_EAS_PROJECT_ID,
  DEFAULT_EXPO_OWNER,
  DEFAULT_EXPO_SLUG,
  DEFAULT_MOBILE_VERSION,
  DEFAULT_PERSONAL_HUB_APP_NAME,
  DEFAULT_PERSONAL_HUB_ICON_PATH,
  DEFAULT_PERSONAL_HUB_URL_SCHEME,
  isOfficialT3AssetPath,
  isOfficialT3BrandName,
  isOfficialT3BundleId,
  isOfficialT3UrlScheme,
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
    splashIcon: "../../assets/prod/app.png",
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
    splashIcon: "../../assets/dev/app.png",
    androidAdaptiveForeground: "./assets/android-icon-foreground.png",
  },
} as const;

describe("resolveMobileAppIdentity", () => {
  it("preserves upstream defaults verbatim when personal-fork env vars are unset", () => {
    const resolved = resolveMobileAppIdentity({ variant: PROD_VARIANT, env: {} });
    expect(resolved).toEqual({
      appName: "T3 Code",
      scheme: "t3code",
      version: DEFAULT_MOBILE_VERSION,
      iosBuildNumber: undefined,
      iosBundleIdentifier: "com.t3tools.t3code",
      appleTeamId: DEFAULT_APPLE_TEAM_ID,
      expoOwner: DEFAULT_EXPO_OWNER,
      expoSlug: DEFAULT_EXPO_SLUG,
      easProjectId: DEFAULT_EAS_PROJECT_ID,
      isIosPersonalTeamBuild: false,
      isPersonalOverlay: false,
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
      splashIcon: "../../assets/prod/app.png",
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
      version: DEFAULT_MOBILE_VERSION,
      iosBuildNumber: undefined,
      iosBundleIdentifier: "com.example.t3hub",
      appleTeamId: "AB12CD34EF",
      expoOwner: "personal-owner",
      expoSlug: DEFAULT_EXPO_SLUG,
      easProjectId: "11111111-2222-3333-4444-555555555555",
      isIosPersonalTeamBuild: false,
      isPersonalOverlay: false,
      isCustomIdentity: true,
      updatesEnabled: true,
      updatesUrl: "https://u.expo.dev/11111111-2222-3333-4444-555555555555",
      associatedDomains: undefined,
      appIcon: "./assets/personal-hub-icon.png",
      iosIcon: "./assets/personal-hub-icon.png",
      splashIcon: "./assets/personal-hub-icon.png",
      androidAdaptiveForeground: "./assets/personal-hub-adaptive.png",
      keychainAccessGroups: ["$(AppIdentifierPrefix)com.example.t3hub"],
      widgetsBundleIdentifier: "com.example.t3hub.widgets",
      widgetsGroupIdentifier: "group.com.example.t3hub",
      sharingExtensionBundleIdentifier: "com.example.t3hub.sharing",
      sharingAppGroupId: "group.com.example.t3hub",
    });
  });

  it("applies safe non-T3 personal overlay defaults, disables upstream OTA, and validates version/buildNumber", () => {
    const resolved = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_IOS_BUNDLE_ID: "com.personal.projecthub",
        T3CODE_MOBILE_APPLE_TEAM_ID: "ZX98CV76BN",
        T3CODE_MOBILE_VERSION: "2.5.1",
        T3CODE_MOBILE_BUILD_NUMBER: "2026112801",
      },
    });

    expect(resolved).toEqual({
      appName: DEFAULT_PERSONAL_HUB_APP_NAME,
      scheme: DEFAULT_PERSONAL_HUB_URL_SCHEME,
      version: "2.5.1",
      iosBuildNumber: "2026112801",
      iosBundleIdentifier: "com.personal.projecthub",
      appleTeamId: "ZX98CV76BN",
      expoOwner: DEFAULT_EXPO_OWNER,
      expoSlug: DEFAULT_EXPO_SLUG,
      easProjectId: DEFAULT_EAS_PROJECT_ID,
      isIosPersonalTeamBuild: false,
      isPersonalOverlay: true,
      isCustomIdentity: true,
      updatesEnabled: false,
      updatesUrl: undefined,
      associatedDomains: undefined,
      appIcon: DEFAULT_PERSONAL_HUB_ICON_PATH,
      iosIcon: DEFAULT_PERSONAL_HUB_ICON_PATH,
      splashIcon: DEFAULT_PERSONAL_HUB_ICON_PATH,
      androidAdaptiveForeground: DEFAULT_PERSONAL_HUB_ICON_PATH,
      keychainAccessGroups: ["$(AppIdentifierPrefix)com.personal.projecthub"],
      widgetsBundleIdentifier: "com.personal.projecthub.widgets",
      widgetsGroupIdentifier: "group.com.personal.projecthub",
      sharingExtensionBundleIdentifier: "com.personal.projecthub.sharing",
      sharingAppGroupId: "group.com.personal.projecthub",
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
    expect(resolved.scheme).toBe(DEFAULT_PERSONAL_HUB_URL_SCHEME);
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
    expect(resolved.scheme).toBe("t3code-dev");
    expect(resolved.associatedDomains).toBeUndefined();
    expect(resolved.keychainAccessGroups).toEqual(["$(AppIdentifierPrefix)com.ben.personal.t3"]);
    expect(resolved.widgetsGroupIdentifier).toBe("group.com.ben.personal.t3");
  });

  it("rejects official T3 bundle IDs, URL schemes, brand names, team IDs, domains, and icons in personal overlay mode", () => {
    expect(isOfficialT3BundleId("com.t3tools.t3code")).toBe(true);
    expect(isOfficialT3BundleId("codes.t3.hub")).toBe(true);
    expect(isOfficialT3BundleId("com.example.projecthub")).toBe(false);
    expect(isOfficialT3UrlScheme("t3code")).toBe(true);
    expect(isOfficialT3UrlScheme("T3CODE-DEV")).toBe(true);
    expect(isOfficialT3UrlScheme("project-hub")).toBe(false);
    expect(isOfficialT3BrandName("T3 Code Personal")).toBe(true);
    expect(isOfficialT3BrandName("Project Hub")).toBe(false);
    expect(isOfficialT3AssetPath("../../assets/prod/black-ios-1024.png")).toBe(true);
    expect(isOfficialT3AssetPath("../../assets/personal-hub/hub-ios-1024.png")).toBe(false);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        },
      }),
    ).toThrow(/T3CODE_MOBILE_IOS_BUNDLE_ID/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.t3tools.personal",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        },
      }),
    ).toThrow(/official T3 bundle identifier/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_IOS_BUNDLE_ID: "codes.t3.mobile",
        },
      }),
    ).toThrow(/official T3 bundle identifier/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_URL_SCHEME: "t3code",
        },
      }),
    ).toThrow(/official URL scheme/);

    const replacement = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
        T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3CODE_MOBILE_URL_SCHEME: "t3code",
        T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME: "1",
      },
    });
    expect(replacement.scheme).toBe("t3code");

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: DEFAULT_APPLE_TEAM_ID,
        },
      }),
    ).toThrow(/personal 10-character Apple Developer Team ID/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_APP_NAME: "T3 Code Hub",
        },
      }),
    ).toThrow(/protected T3 brand name/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_ICON_PATH: "../../assets/prod/black-ios-1024.png",
        },
      }),
    ).toThrow(/official T3 brand assets/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_ASSOCIATED_DOMAINS: "applinks:app.t3.codes",
        },
      }),
    ).toThrow(/official T3 domain/);
  });

  it("rejects malformed bundle ids, URL schemes, Apple Team IDs, versions, build numbers, and conflicting aliases", () => {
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

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3CODE_MOBILE_VERSION: "2.4" },
      }),
    ).toThrow(/T3CODE_MOBILE_VERSION/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3CODE_MOBILE_VERSION: " 2.4.0 " },
      }),
    ).toThrow(/T3CODE_MOBILE_VERSION/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3CODE_MOBILE_BUILD_NUMBER: "0" },
      }),
    ).toThrow(/T3CODE_MOBILE_BUILD_NUMBER/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3CODE_MOBILE_BUILD_NUMBER: "1.2" },
      }),
    ).toThrow(/T3CODE_MOBILE_BUILD_NUMBER/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3_MOBILE_APPLE_TEAM_ID: "ZX98CV76BN",
        },
      }),
    ).toThrow(/Conflicting values/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3CODE_MOBILE_EXPO_SLUG: "bad slug" },
      }),
    ).toThrow(/T3CODE_MOBILE_EXPO_SLUG/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: { T3_MOBILE_EXPO_SLUG: "owner/project-hub" },
      }),
    ).toThrow(/T3_MOBILE_EXPO_SLUG/);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_EXPO_SLUG: "project-hub",
          T3_MOBILE_EXPO_SLUG: "other-hub",
        },
      }),
    ).toThrow(/Conflicting values/);
  });

  it("rejects enabling Expo OTA updates in personal overlay mode without a validated personal EAS project ID", () => {
    for (const flagKey of [
      "T3CODE_MOBILE_UPDATES_ENABLED",
      "T3CODE_MOBILE_ENABLE_UPDATES",
      "T3_MOBILE_UPDATES_ENABLED",
    ] as const) {
      expect(() =>
        resolveMobileAppIdentity({
          variant: PROD_VARIANT,
          env: {
            T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
            T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
            T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
            [flagKey]: "1",
          },
        }),
      ).toThrow(/Cannot enable Expo OTA updates in personal overlay mode/);
    }

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_EAS_PROJECT_ID: DEFAULT_EAS_PROJECT_ID,
          T3CODE_MOBILE_ENABLE_UPDATES: "1",
        },
      }),
    ).toThrow(/official Ping EAS project/);

    const allowed = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
        T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3CODE_MOBILE_EAS_PROJECT_ID: "22222222-3333-4444-5555-666666666666",
        T3CODE_MOBILE_ENABLE_UPDATES: "1",
      },
    });
    expect(allowed.updatesEnabled).toBe(true);
    expect(allowed.updatesUrl).toBe("https://u.expo.dev/22222222-3333-4444-5555-666666666666");
  });

  it("keeps splashIcon and raster app icons PNG when an Apple .icon bundle is provided", () => {
    const resolved = resolveMobileAppIdentity({
      variant: PROD_VARIANT,
      env: {
        T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
        T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
        T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
        T3CODE_MOBILE_ICON_PATH: "../../assets/personal-hub/MyHub.icon",
      },
    });

    expect(resolved.iosIcon).toBe("../../assets/personal-hub/MyHub.icon");
    expect(resolved.appIcon).toBe(DEFAULT_PERSONAL_HUB_ICON_PATH);
    expect(resolved.splashIcon).toBe(DEFAULT_PERSONAL_HUB_ICON_PATH);
    expect(resolved.androidAdaptiveForeground).toBe(DEFAULT_PERSONAL_HUB_ICON_PATH);

    expect(() =>
      resolveMobileAppIdentity({
        variant: PROD_VARIANT,
        env: {
          T3CODE_MOBILE_PERSONAL_OVERLAY: "1",
          T3CODE_MOBILE_IOS_BUNDLE_ID: "com.example.projecthub",
          T3CODE_MOBILE_APPLE_TEAM_ID: "AB12CD34EF",
          T3CODE_MOBILE_SPLASH_ICON_PATH: "../../assets/personal-hub/MyHub.icon",
        },
      }),
    ).toThrow(/raster image/);
  });
});
