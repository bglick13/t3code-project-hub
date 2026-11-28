export interface MobileAppVariantIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly iosBundleIdentifier: string;
  readonly relyingParty?: string;
  readonly hostedAppHost?: string;
  readonly assets?: {
    readonly appIcon: string;
    readonly iosIcon: string;
    readonly androidAdaptiveForeground: string;
  };
}

export interface MobileAppConfigEnv {
  readonly T3CODE_IOS_PERSONAL_TEAM?: string | undefined;
  readonly T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?: string | undefined;
  readonly T3CODE_MOBILE_UPDATES_ENABLED?: string | undefined;
  readonly T3_MOBILE_IOS_BUNDLE_ID?: string | undefined;
  readonly T3_MOBILE_APP_NAME?: string | undefined;
  readonly T3_MOBILE_URL_SCHEME?: string | undefined;
  readonly T3_MOBILE_APPLE_TEAM_ID?: string | undefined;
  readonly T3_MOBILE_EXPO_OWNER?: string | undefined;
  readonly T3_MOBILE_EAS_PROJECT_ID?: string | undefined;
  readonly T3_MOBILE_UPDATES_ENABLED?: string | undefined;
  readonly T3_MOBILE_ASSOCIATED_DOMAINS?: string | undefined;
  readonly T3_MOBILE_ICON_PATH?: string | undefined;
  readonly T3_MOBILE_ADAPTIVE_ICON_PATH?: string | undefined;
}

export interface ResolvedMobileAppIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly iosBundleIdentifier: string;
  readonly appleTeamId: string;
  readonly expoOwner: string;
  readonly easProjectId: string;
  readonly isIosPersonalTeamBuild: boolean;
  readonly isCustomIdentity: boolean;
  readonly updatesEnabled: boolean;
  readonly updatesUrl: string | undefined;
  readonly associatedDomains: ReadonlyArray<string> | undefined;
  readonly appIcon: string | undefined;
  readonly iosIcon: string | undefined;
  readonly androidAdaptiveForeground: string | undefined;
  readonly keychainAccessGroups: readonly [string];
  readonly widgetsBundleIdentifier: string;
  readonly widgetsGroupIdentifier: string;
  readonly sharingExtensionBundleIdentifier: string;
  readonly sharingAppGroupId: string;
}

export const DEFAULT_APPLE_TEAM_ID = "ARK85ZXQ4Z";
export const DEFAULT_EXPO_OWNER = "pingdotgg";
export const DEFAULT_EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";
export const DEFAULT_RELYING_PARTY = "clerk.t3.codes";
export const DEFAULT_HOSTED_APP_HOST = "app.t3.codes";

const IOS_BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function parseAssociatedDomains(value: string | undefined): ReadonlyArray<string> | undefined {
  const trimmed = trimmedOrUndefined(value);
  if (trimmed === undefined) return undefined;
  const domains = trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return domains.length > 0 ? domains : undefined;
}

function resolveUpdatesEnabled(env: MobileAppConfigEnv): boolean {
  if (env.T3CODE_MOBILE_UPDATES_ENABLED === "0") return false;
  const customFlag = trimmedOrUndefined(env.T3_MOBILE_UPDATES_ENABLED)?.toLowerCase();
  if (customFlag === "false" || customFlag === "0") return false;
  return true;
}

/**
 * Resolves iOS/Expo app identity, updates, associated domains, icons, and derived entitlement
 * identifiers, preserving upstream defaults verbatim when personal-fork env overrides are unset.
 */
export function resolveMobileAppIdentity(input: {
  readonly variant: MobileAppVariantIdentity;
  readonly env: MobileAppConfigEnv;
}): ResolvedMobileAppIdentity {
  const isIosPersonalTeamBuild = input.env.T3CODE_IOS_PERSONAL_TEAM === "1";
  const personalTeamBundleId = trimmedOrUndefined(input.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID);
  const customBundleId = trimmedOrUndefined(input.env.T3_MOBILE_IOS_BUNDLE_ID);

  let iosBundleIdentifier: string;
  if (isIosPersonalTeamBuild) {
    const chosen = personalTeamBundleId ?? customBundleId;
    if (!chosen || !IOS_BUNDLE_IDENTIFIER_PATTERN.test(chosen)) {
      throw new Error(
        "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier such as com.example.t3code when T3CODE_IOS_PERSONAL_TEAM=1.",
      );
    }
    iosBundleIdentifier = chosen;
  } else if (customBundleId !== undefined) {
    if (!IOS_BUNDLE_IDENTIFIER_PATTERN.test(customBundleId)) {
      throw new Error(
        "T3_MOBILE_IOS_BUNDLE_ID must be a reverse-DNS identifier such as com.example.t3hub.",
      );
    }
    iosBundleIdentifier = customBundleId;
  } else {
    iosBundleIdentifier = input.variant.iosBundleIdentifier;
  }

  const customAppName = trimmedOrUndefined(input.env.T3_MOBILE_APP_NAME);
  const appName = customAppName ?? input.variant.appName;

  const customScheme = trimmedOrUndefined(input.env.T3_MOBILE_URL_SCHEME);
  if (customScheme !== undefined && !URL_SCHEME_PATTERN.test(customScheme)) {
    throw new Error(
      "T3_MOBILE_URL_SCHEME must start with a letter and contain only letters, digits, '+', '.', or '-'.",
    );
  }
  const scheme = customScheme ?? input.variant.scheme;

  const customTeamId = trimmedOrUndefined(input.env.T3_MOBILE_APPLE_TEAM_ID);
  if (customTeamId !== undefined && !APPLE_TEAM_ID_PATTERN.test(customTeamId)) {
    throw new Error(
      "T3_MOBILE_APPLE_TEAM_ID must be a 10-character uppercase alphanumeric Apple Developer Team ID.",
    );
  }
  const appleTeamId = customTeamId ?? DEFAULT_APPLE_TEAM_ID;

  const expoOwner = trimmedOrUndefined(input.env.T3_MOBILE_EXPO_OWNER) ?? DEFAULT_EXPO_OWNER;
  const customEasProjectId = trimmedOrUndefined(input.env.T3_MOBILE_EAS_PROJECT_ID);
  const easProjectId = customEasProjectId ?? DEFAULT_EAS_PROJECT_ID;

  const isCustomIdentity =
    isIosPersonalTeamBuild ||
    iosBundleIdentifier !== input.variant.iosBundleIdentifier ||
    appleTeamId !== DEFAULT_APPLE_TEAM_ID ||
    easProjectId !== DEFAULT_EAS_PROJECT_ID;

  const updatesEnabled = resolveUpdatesEnabled(input.env);
  const updatesUrl = updatesEnabled ? `https://u.expo.dev/${easProjectId}` : undefined;

  const explicitAssociatedDomains = parseAssociatedDomains(input.env.T3_MOBILE_ASSOCIATED_DOMAINS);
  const relyingParty = input.variant.relyingParty ?? DEFAULT_RELYING_PARTY;
  const hostedAppHost = input.variant.hostedAppHost ?? DEFAULT_HOSTED_APP_HOST;
  const associatedDomains =
    explicitAssociatedDomains !== undefined
      ? explicitAssociatedDomains
      : isCustomIdentity
        ? undefined
        : [
            `applinks:${relyingParty}`,
            `webcredentials:${relyingParty}`,
            `applinks:${hostedAppHost}`,
          ];

  const customIconPath = trimmedOrUndefined(input.env.T3_MOBILE_ICON_PATH);
  const customAdaptiveIconPath = trimmedOrUndefined(input.env.T3_MOBILE_ADAPTIVE_ICON_PATH);
  const appIcon = customIconPath ?? input.variant.assets?.appIcon;
  const iosIcon = customIconPath ?? input.variant.assets?.iosIcon;
  const androidAdaptiveForeground =
    customAdaptiveIconPath ?? customIconPath ?? input.variant.assets?.androidAdaptiveForeground;

  return {
    appName,
    scheme,
    iosBundleIdentifier,
    appleTeamId,
    expoOwner,
    easProjectId,
    isIosPersonalTeamBuild,
    isCustomIdentity,
    updatesEnabled,
    updatesUrl,
    associatedDomains,
    appIcon,
    iosIcon,
    androidAdaptiveForeground,
    keychainAccessGroups: [`$(AppIdentifierPrefix)${iosBundleIdentifier}`],
    widgetsBundleIdentifier: `${iosBundleIdentifier}.widgets`,
    widgetsGroupIdentifier: `group.${iosBundleIdentifier}`,
    sharingExtensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
    sharingAppGroupId: `group.${iosBundleIdentifier}`,
  };
}
