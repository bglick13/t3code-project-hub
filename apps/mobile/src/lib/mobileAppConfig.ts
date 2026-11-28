export interface MobileAppVariantIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly iosBundleIdentifier: string;
}

export interface MobileAppConfigEnv {
  readonly T3CODE_IOS_PERSONAL_TEAM?: string | undefined;
  readonly T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?: string | undefined;
  readonly T3_MOBILE_IOS_BUNDLE_ID?: string | undefined;
  readonly T3_MOBILE_APP_NAME?: string | undefined;
  readonly T3_MOBILE_URL_SCHEME?: string | undefined;
  readonly T3_MOBILE_APPLE_TEAM_ID?: string | undefined;
  readonly T3_MOBILE_EXPO_OWNER?: string | undefined;
  readonly T3_MOBILE_EAS_PROJECT_ID?: string | undefined;
}

export interface ResolvedMobileAppIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly iosBundleIdentifier: string;
  readonly appleTeamId: string;
  readonly expoOwner: string;
  readonly easProjectId: string;
  readonly isIosPersonalTeamBuild: boolean;
  readonly keychainAccessGroups: readonly [string];
  readonly widgetsBundleIdentifier: string;
  readonly widgetsGroupIdentifier: string;
  readonly sharingExtensionBundleIdentifier: string;
  readonly sharingAppGroupId: string;
}

export const DEFAULT_APPLE_TEAM_ID = "ARK85ZXQ4Z";
export const DEFAULT_EXPO_OWNER = "pingdotgg";
export const DEFAULT_EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";

const IOS_BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves iOS/Expo app identity and derived entitlement identifiers, preserving upstream
 * defaults verbatim when personal-fork env overrides are unset.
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
  const easProjectId =
    trimmedOrUndefined(input.env.T3_MOBILE_EAS_PROJECT_ID) ?? DEFAULT_EAS_PROJECT_ID;

  return {
    appName,
    scheme,
    iosBundleIdentifier,
    appleTeamId,
    expoOwner,
    easProjectId,
    isIosPersonalTeamBuild,
    keychainAccessGroups: [`$(AppIdentifierPrefix)${iosBundleIdentifier}`],
    widgetsBundleIdentifier: `${iosBundleIdentifier}.widgets`,
    widgetsGroupIdentifier: `group.${iosBundleIdentifier}`,
    sharingExtensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
    sharingAppGroupId: `group.${iosBundleIdentifier}`,
  };
}
