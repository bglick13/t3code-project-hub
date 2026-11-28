export interface MobileAppVariantIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly iosBundleIdentifier: string;
  readonly relyingParty?: string;
  readonly hostedAppHost?: string;
  readonly defaultVersion?: string;
  readonly assets?: {
    readonly appIcon: string;
    readonly iosIcon: string;
    readonly splashIcon?: string;
    readonly androidAdaptiveForeground: string;
  };
}

export interface MobileAppConfigEnv {
  readonly T3CODE_IOS_PERSONAL_TEAM?: string | undefined;
  readonly T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?: string | undefined;
  readonly T3CODE_MOBILE_UPDATES_ENABLED?: string | undefined;
  readonly T3CODE_MOBILE_ENABLE_UPDATES?: string | undefined;
  readonly T3CODE_MOBILE_DISABLE_CLOUD_CONFIG?: string | undefined;
  readonly T3CODE_MOBILE_PERSONAL_OVERLAY?: string | undefined;
  readonly T3CODE_MOBILE_IOS_BUNDLE_ID?: string | undefined;
  readonly T3CODE_MOBILE_APP_NAME?: string | undefined;
  readonly T3CODE_MOBILE_URL_SCHEME?: string | undefined;
  readonly T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME?: string | undefined;
  readonly T3CODE_MOBILE_APPLE_TEAM_ID?: string | undefined;
  readonly T3CODE_MOBILE_VERSION?: string | undefined;
  readonly T3CODE_MOBILE_BUILD_NUMBER?: string | undefined;
  readonly T3CODE_MOBILE_EXPO_OWNER?: string | undefined;
  readonly T3CODE_MOBILE_EXPO_SLUG?: string | undefined;
  readonly T3CODE_MOBILE_EAS_PROJECT_ID?: string | undefined;
  readonly T3CODE_MOBILE_ASSOCIATED_DOMAINS?: string | undefined;
  readonly T3CODE_MOBILE_ICON_PATH?: string | undefined;
  readonly T3CODE_MOBILE_IOS_ICON_PATH?: string | undefined;
  readonly T3CODE_MOBILE_SPLASH_ICON_PATH?: string | undefined;
  readonly T3CODE_MOBILE_ADAPTIVE_ICON_PATH?: string | undefined;
  readonly T3_MOBILE_IOS_BUNDLE_ID?: string | undefined;
  readonly T3_MOBILE_APP_NAME?: string | undefined;
  readonly T3_MOBILE_URL_SCHEME?: string | undefined;
  readonly T3_MOBILE_APPLE_TEAM_ID?: string | undefined;
  readonly T3_MOBILE_EXPO_OWNER?: string | undefined;
  readonly T3_MOBILE_EXPO_SLUG?: string | undefined;
  readonly T3_MOBILE_EAS_PROJECT_ID?: string | undefined;
  readonly T3_MOBILE_UPDATES_ENABLED?: string | undefined;
  readonly T3_MOBILE_ASSOCIATED_DOMAINS?: string | undefined;
  readonly T3_MOBILE_ICON_PATH?: string | undefined;
  readonly T3_MOBILE_IOS_ICON_PATH?: string | undefined;
  readonly T3_MOBILE_SPLASH_ICON_PATH?: string | undefined;
  readonly T3_MOBILE_ADAPTIVE_ICON_PATH?: string | undefined;
}

export interface ResolvedMobileAppIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly version: string;
  readonly iosBuildNumber: string | undefined;
  readonly iosBundleIdentifier: string;
  readonly appleTeamId: string;
  readonly expoOwner: string;
  readonly expoSlug: string;
  readonly easProjectId: string;
  readonly isIosPersonalTeamBuild: boolean;
  readonly isPersonalOverlay: boolean;
  readonly isCustomIdentity: boolean;
  readonly updatesEnabled: boolean;
  readonly updatesUrl: string | undefined;
  readonly associatedDomains: ReadonlyArray<string> | undefined;
  readonly appIcon: string | undefined;
  readonly iosIcon: string | undefined;
  readonly splashIcon: string | undefined;
  readonly androidAdaptiveForeground: string | undefined;
  readonly keychainAccessGroups: readonly [string];
  readonly widgetsBundleIdentifier: string;
  readonly widgetsGroupIdentifier: string;
  readonly sharingExtensionBundleIdentifier: string;
  readonly sharingAppGroupId: string;
}

export const DEFAULT_APPLE_TEAM_ID = "ARK85ZXQ4Z";
export const DEFAULT_EXPO_OWNER = "pingdotgg";
export const DEFAULT_EXPO_SLUG = "t3-code";
export const DEFAULT_EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";
export const OFFICIAL_T3_ASC_APP_ID = "6787819824";
export const DEFAULT_RELYING_PARTY = "clerk.t3.codes";
export const DEFAULT_HOSTED_APP_HOST = "app.t3.codes";
export const DEFAULT_MOBILE_VERSION = "2.4.0";
export const DEFAULT_PERSONAL_HUB_APP_NAME = "Project Hub";
export const DEFAULT_PERSONAL_HUB_URL_SCHEME = "project-hub";
export const DEFAULT_PERSONAL_HUB_ICON_PATH = "../../assets/personal-hub/hub-ios-1024.png";

export const MOBILE_CLOUD_CONFIG_ENV_VARS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
  "T3CODE_CLOUD_URL",
  "EXPO_PUBLIC_CLOUD_URL",
  "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
  "EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME",
  "VITE_CLERK_PUBLISHABLE_KEY",
  "VITE_CLERK_JWT_TEMPLATE",
  "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  "VITE_T3CODE_RELAY_URL",
] as const;

const IOS_BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const EXPO_SLUG_PATTERN = /^[A-Za-z0-9_-]+$/;
const EAS_PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKETING_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const IOS_BUILD_NUMBER_PATTERN = /^[1-9]\d*$/;
const ASSOCIATED_DOMAIN_PATTERN =
  /^(?:applinks|webcredentials|activitycontinuation|appclips):[A-Za-z0-9.-]+(?::\d+)?$/;

const OFFICIAL_T3_URL_SCHEMES: ReadonlySet<string> = new Set([
  "t3code",
  "t3code-dev",
  "t3code-preview",
]);

const OFFICIAL_T3_BRAND_NAME_PATTERN = /^t3\s*(?:code|connect|tools)\b/i;

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function isIconComposerBundlePath(assetPath: string): boolean {
  return assetPath.trim().toLowerCase().endsWith(".icon");
}

export function isMobileCloudConfigDisabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    parseStrictBooleanEnv(
      "T3CODE_MOBILE_DISABLE_CLOUD_CONFIG",
      env.T3CODE_MOBILE_DISABLE_CLOUD_CONFIG,
    ) === true
  );
}

function parseStrictBooleanEnv(name: string, value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "") return undefined;
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new Error(`${name} must be one of "1", "0", "true", or "false" (received "${value}").`);
}

function resolveEnvAlias(
  env: MobileAppConfigEnv,
  primaryKey: keyof MobileAppConfigEnv,
  legacyKey: keyof MobileAppConfigEnv,
): { readonly key: keyof MobileAppConfigEnv; readonly value: string | undefined } {
  const primary = trimmedOrUndefined(env[primaryKey]);
  const legacy = trimmedOrUndefined(env[legacyKey]);
  if (primary !== undefined && legacy !== undefined && primary !== legacy) {
    throw new Error(
      `Conflicting values for ${primaryKey} ("${primary}") and ${legacyKey} ("${legacy}"). Set only one or make them match.`,
    );
  }
  if (primary !== undefined) {
    return { key: primaryKey, value: primary };
  }
  return { key: legacyKey, value: legacy };
}

export function isOfficialT3BundleId(bundleId: string): boolean {
  const normalized = bundleId.trim().toLowerCase();
  return (
    normalized === "com.t3tools" ||
    normalized.startsWith("com.t3tools.") ||
    normalized === "codes.t3" ||
    normalized.startsWith("codes.t3.")
  );
}

export function isOfficialT3UrlScheme(scheme: string): boolean {
  return OFFICIAL_T3_URL_SCHEMES.has(scheme.trim().toLowerCase());
}

export function isOfficialT3BrandName(appName: string): boolean {
  return OFFICIAL_T3_BRAND_NAME_PATTERN.test(appName.trim());
}

export function isOfficialT3AssetPath(assetPath: string): boolean {
  const normalized = assetPath.trim().replaceAll("\\", "/").toLowerCase();
  return (
    /(?:^|\/)assets\/(?:prod|dev|nightly)(?:\/|$)/.test(normalized) ||
    /(?:^|\/)apps\/mobile\/assets(?:\/|$)/.test(normalized)
  );
}

function isOfficialT3AssociatedDomain(entry: string): boolean {
  const normalized = entry.trim().toLowerCase();
  const host = normalized.slice(normalized.indexOf(":") + 1).split(":")[0] ?? "";
  return host === "t3.codes" || host.endsWith(".t3.codes");
}

function parseAssociatedDomains(
  value: string | undefined,
  envKey: string,
  rejectOfficialDomains: boolean,
): ReadonlyArray<string> | undefined {
  const trimmed = trimmedOrUndefined(value);
  if (trimmed === undefined) return undefined;
  const domains = trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (domains.length === 0) return undefined;
  for (const domain of domains) {
    if (!ASSOCIATED_DOMAIN_PATTERN.test(domain)) {
      throw new Error(
        `${envKey} contains invalid associated domain "${domain}". Expected entries like applinks:hub.example.com.`,
      );
    }
    if (rejectOfficialDomains && isOfficialT3AssociatedDomain(domain)) {
      throw new Error(
        `${envKey} cannot reference official T3 domain "${domain}" in personal overlay mode.`,
      );
    }
  }
  return domains;
}

function resolveUpdatesEnabled(
  env: MobileAppConfigEnv,
  isPersonalOverlay: boolean,
  easProjectId: string,
): boolean {
  const primaryFlag = parseStrictBooleanEnv(
    "T3CODE_MOBILE_UPDATES_ENABLED",
    env.T3CODE_MOBILE_UPDATES_ENABLED,
  );
  const enableFlag = parseStrictBooleanEnv(
    "T3CODE_MOBILE_ENABLE_UPDATES",
    env.T3CODE_MOBILE_ENABLE_UPDATES,
  );
  const legacyFlag = parseStrictBooleanEnv(
    "T3_MOBILE_UPDATES_ENABLED",
    env.T3_MOBILE_UPDATES_ENABLED,
  );
  const definedFlags = [
    ["T3CODE_MOBILE_UPDATES_ENABLED", primaryFlag],
    ["T3CODE_MOBILE_ENABLE_UPDATES", enableFlag],
    ["T3_MOBILE_UPDATES_ENABLED", legacyFlag],
  ].filter((entry): entry is [string, boolean] => entry[1] !== undefined);
  for (let index = 1; index < definedFlags.length; index += 1) {
    if (definedFlags[index]![1] !== definedFlags[0]![1]) {
      throw new Error(
        `Conflicting values for ${definedFlags[0]![0]} and ${definedFlags[index]![0]}.`,
      );
    }
  }
  const explicit = definedFlags[0]?.[1];
  if (explicit === true && isPersonalOverlay && easProjectId === DEFAULT_EAS_PROJECT_ID) {
    throw new Error(
      `Cannot enable Expo OTA updates in personal overlay mode without a validated personal T3CODE_MOBILE_EAS_PROJECT_ID (refusing official Ping EAS project ${DEFAULT_EAS_PROJECT_ID}).`,
    );
  }
  if (explicit !== undefined) return explicit;
  // Personal TestFlight builds without a dedicated EAS project must not poll upstream Ping OTA channels.
  if (isPersonalOverlay && easProjectId === DEFAULT_EAS_PROJECT_ID) {
    return false;
  }
  return true;
}

function validateMarketingVersion(rawVersion: string | undefined, defaultVersion: string): string {
  if (rawVersion === undefined) return defaultVersion;
  if (!MARKETING_VERSION_PATTERN.test(rawVersion)) {
    throw new Error(
      `T3CODE_MOBILE_VERSION must be a strict X.Y.Z SemVer marketing version (e.g. 2.4.0); received "${rawVersion}".`,
    );
  }
  return rawVersion;
}

function validateIosBuildNumber(rawBuildNumber: string | undefined): string | undefined {
  const trimmed = trimmedOrUndefined(rawBuildNumber);
  if (rawBuildNumber !== undefined && trimmed === undefined) {
    throw new Error(
      "T3CODE_MOBILE_BUILD_NUMBER must be a positive integer (e.g. 1 or 2026112801).",
    );
  }
  if (trimmed === undefined) return undefined;
  if (!IOS_BUILD_NUMBER_PATTERN.test(trimmed)) {
    throw new Error(
      `T3CODE_MOBILE_BUILD_NUMBER must be a positive integer (e.g. 1 or 2026112801); received "${rawBuildNumber}".`,
    );
  }
  return trimmed;
}

/**
 * Resolves iOS/Expo app identity, versioning, updates, associated domains, icons, and derived
 * entitlement identifiers, preserving upstream defaults verbatim when personal-fork env overrides
 * are unset.
 */
export function resolveMobileAppIdentity(input: {
  readonly variant: MobileAppVariantIdentity;
  readonly env: MobileAppConfigEnv;
}): ResolvedMobileAppIdentity {
  const isIosPersonalTeamBuild = input.env.T3CODE_IOS_PERSONAL_TEAM === "1";
  const isPersonalOverlay =
    parseStrictBooleanEnv(
      "T3CODE_MOBILE_PERSONAL_OVERLAY",
      input.env.T3CODE_MOBILE_PERSONAL_OVERLAY,
    ) === true;
  const allowOfficialScheme =
    parseStrictBooleanEnv(
      "T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME",
      input.env.T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME,
    ) === true;

  const personalTeamBundleId = trimmedOrUndefined(input.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID);
  const customBundleId = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_IOS_BUNDLE_ID",
    "T3_MOBILE_IOS_BUNDLE_ID",
  );

  let iosBundleIdentifier: string;
  if (isIosPersonalTeamBuild) {
    const chosen = personalTeamBundleId ?? customBundleId.value;
    if (!chosen || !IOS_BUNDLE_IDENTIFIER_PATTERN.test(chosen)) {
      throw new Error(
        "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier such as com.example.t3code when T3CODE_IOS_PERSONAL_TEAM=1.",
      );
    }
    if (isOfficialT3BundleId(chosen)) {
      throw new Error(
        `Personal team iOS bundle identifier cannot use official T3 namespace "${chosen}".`,
      );
    }
    iosBundleIdentifier = chosen;
  } else if (customBundleId.value !== undefined) {
    if (!IOS_BUNDLE_IDENTIFIER_PATTERN.test(customBundleId.value)) {
      throw new Error(
        `${customBundleId.key} must be a reverse-DNS identifier such as com.example.projecthub.`,
      );
    }
    if (isOfficialT3BundleId(customBundleId.value)) {
      throw new Error(
        `${customBundleId.key} cannot use official T3 bundle identifier "${customBundleId.value}" (TRADEMARK.md). Choose your own reverse-DNS bundle ID such as com.example.projecthub.`,
      );
    }
    iosBundleIdentifier = customBundleId.value;
  } else if (isPersonalOverlay) {
    throw new Error(
      "T3CODE_MOBILE_IOS_BUNDLE_ID (or T3_MOBILE_IOS_BUNDLE_ID) is required when T3CODE_MOBILE_PERSONAL_OVERLAY=1 and must not use official com.t3tools.* / codes.t3.* identifiers.",
    );
  } else {
    iosBundleIdentifier = input.variant.iosBundleIdentifier;
  }

  const customAppName = resolveEnvAlias(input.env, "T3CODE_MOBILE_APP_NAME", "T3_MOBILE_APP_NAME");
  const appName =
    customAppName.value ??
    (isPersonalOverlay ? DEFAULT_PERSONAL_HUB_APP_NAME : input.variant.appName);
  if (isPersonalOverlay && isOfficialT3BrandName(appName)) {
    throw new Error(
      `${customAppName.key} cannot use protected T3 brand name "${appName}" in personal overlay mode (TRADEMARK.md).`,
    );
  }

  const customScheme = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_URL_SCHEME",
    "T3_MOBILE_URL_SCHEME",
  );
  if (customScheme.value !== undefined && !URL_SCHEME_PATTERN.test(customScheme.value)) {
    throw new Error(
      `${customScheme.key} must start with a letter and contain only letters, digits, '+', '.', or '-'.`,
    );
  }

  const usesCoexistenceSchemeRules =
    isPersonalOverlay || (!isIosPersonalTeamBuild && customBundleId.value !== undefined);
  if (
    usesCoexistenceSchemeRules &&
    customScheme.value !== undefined &&
    isOfficialT3UrlScheme(customScheme.value) &&
    !allowOfficialScheme
  ) {
    throw new Error(
      `${customScheme.key} cannot reuse official URL scheme "${customScheme.value}" in personal coexistence mode (set T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME=1 only if intentionally building a replacement app).`,
    );
  }
  const scheme =
    customScheme.value ??
    (usesCoexistenceSchemeRules && !allowOfficialScheme
      ? DEFAULT_PERSONAL_HUB_URL_SCHEME
      : input.variant.scheme);

  const customTeamId = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_APPLE_TEAM_ID",
    "T3_MOBILE_APPLE_TEAM_ID",
  );
  if (customTeamId.value !== undefined && !APPLE_TEAM_ID_PATTERN.test(customTeamId.value)) {
    throw new Error(
      `${customTeamId.key} must be a 10-character uppercase alphanumeric Apple Developer Team ID.`,
    );
  }
  if (
    isPersonalOverlay &&
    !isIosPersonalTeamBuild &&
    (customTeamId.value === undefined || customTeamId.value === DEFAULT_APPLE_TEAM_ID)
  ) {
    throw new Error(
      `T3CODE_MOBILE_APPLE_TEAM_ID must be set to your personal 10-character Apple Developer Team ID (not official ${DEFAULT_APPLE_TEAM_ID}) when T3CODE_MOBILE_PERSONAL_OVERLAY=1.`,
    );
  }
  const appleTeamId = customTeamId.value ?? DEFAULT_APPLE_TEAM_ID;

  const version = validateMarketingVersion(
    input.env.T3CODE_MOBILE_VERSION,
    input.variant.defaultVersion ?? DEFAULT_MOBILE_VERSION,
  );
  const iosBuildNumber = validateIosBuildNumber(input.env.T3CODE_MOBILE_BUILD_NUMBER);

  const customExpoOwner = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_EXPO_OWNER",
    "T3_MOBILE_EXPO_OWNER",
  );
  const expoOwner = customExpoOwner.value ?? DEFAULT_EXPO_OWNER;

  const customExpoSlug = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_EXPO_SLUG",
    "T3_MOBILE_EXPO_SLUG",
  );
  if (customExpoSlug.value !== undefined && !EXPO_SLUG_PATTERN.test(customExpoSlug.value)) {
    throw new Error(
      `${customExpoSlug.key} must contain only letters, digits, hyphens, or underscores (received "${customExpoSlug.value}").`,
    );
  }
  const expoSlug = customExpoSlug.value ?? DEFAULT_EXPO_SLUG;

  const customEasProjectId = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_EAS_PROJECT_ID",
    "T3_MOBILE_EAS_PROJECT_ID",
  );
  if (customEasProjectId.value !== undefined) {
    if (!EAS_PROJECT_ID_PATTERN.test(customEasProjectId.value)) {
      throw new Error(
        `${customEasProjectId.key} must be a valid EAS project UUID (received "${customEasProjectId.value}").`,
      );
    }
    if (isPersonalOverlay && customEasProjectId.value.toLowerCase() === DEFAULT_EAS_PROJECT_ID) {
      throw new Error(
        `${customEasProjectId.key} cannot target official Ping EAS project "${DEFAULT_EAS_PROJECT_ID}" in personal overlay mode.`,
      );
    }
  }
  const easProjectId = customEasProjectId.value ?? DEFAULT_EAS_PROJECT_ID;

  const isCustomIdentity =
    isIosPersonalTeamBuild ||
    isPersonalOverlay ||
    iosBundleIdentifier !== input.variant.iosBundleIdentifier ||
    appleTeamId !== DEFAULT_APPLE_TEAM_ID ||
    easProjectId !== DEFAULT_EAS_PROJECT_ID;

  const updatesEnabled = resolveUpdatesEnabled(input.env, isPersonalOverlay, easProjectId);
  const updatesUrl = updatesEnabled ? `https://u.expo.dev/${easProjectId}` : undefined;

  const associatedDomainsAlias = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_ASSOCIATED_DOMAINS",
    "T3_MOBILE_ASSOCIATED_DOMAINS",
  );
  const explicitAssociatedDomains = parseAssociatedDomains(
    associatedDomainsAlias.value,
    associatedDomainsAlias.key,
    isPersonalOverlay,
  );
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

  const customIconPath = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_ICON_PATH",
    "T3_MOBILE_ICON_PATH",
  );
  const customIosIconPath = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_IOS_ICON_PATH",
    "T3_MOBILE_IOS_ICON_PATH",
  );
  const customSplashIconPath = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_SPLASH_ICON_PATH",
    "T3_MOBILE_SPLASH_ICON_PATH",
  );
  const customAdaptiveIconPath = resolveEnvAlias(
    input.env,
    "T3CODE_MOBILE_ADAPTIVE_ICON_PATH",
    "T3_MOBILE_ADAPTIVE_ICON_PATH",
  );

  if (isPersonalOverlay) {
    for (const candidate of [
      customIconPath,
      customIosIconPath,
      customSplashIconPath,
      customAdaptiveIconPath,
    ]) {
      if (candidate.value !== undefined && isOfficialT3AssetPath(candidate.value)) {
        throw new Error(
          `${candidate.key} cannot point to official T3 brand assets ("${candidate.value}") in personal overlay mode (TRADEMARK.md).`,
        );
      }
    }
  }

  if (
    customSplashIconPath.value !== undefined &&
    isIconComposerBundlePath(customSplashIconPath.value)
  ) {
    throw new Error(
      `${customSplashIconPath.key} must be a raster image (such as a .png), not an Apple Icon Composer .icon bundle ("${customSplashIconPath.value}").`,
    );
  }

  const defaultOverlayIcon = isPersonalOverlay ? DEFAULT_PERSONAL_HUB_ICON_PATH : undefined;
  const customRasterIconPath =
    customIconPath.value !== undefined && !isIconComposerBundlePath(customIconPath.value)
      ? customIconPath.value
      : undefined;
  const appIcon = customRasterIconPath ?? defaultOverlayIcon ?? input.variant.assets?.appIcon;
  const iosIcon =
    customIosIconPath.value ??
    customIconPath.value ??
    defaultOverlayIcon ??
    input.variant.assets?.iosIcon;
  const splashIcon =
    customSplashIconPath.value ??
    customRasterIconPath ??
    defaultOverlayIcon ??
    input.variant.assets?.splashIcon;
  const androidAdaptiveForeground =
    customAdaptiveIconPath.value ??
    customRasterIconPath ??
    defaultOverlayIcon ??
    input.variant.assets?.androidAdaptiveForeground;

  return {
    appName,
    scheme,
    version,
    iosBuildNumber,
    iosBundleIdentifier,
    appleTeamId,
    expoOwner,
    expoSlug,
    easProjectId,
    isIosPersonalTeamBuild,
    isPersonalOverlay,
    isCustomIdentity,
    updatesEnabled,
    updatesUrl,
    associatedDomains,
    appIcon,
    iosIcon,
    splashIcon,
    androidAdaptiveForeground,
    keychainAccessGroups: [`$(AppIdentifierPrefix)${iosBundleIdentifier}`],
    widgetsBundleIdentifier: `${iosBundleIdentifier}.widgets`,
    widgetsGroupIdentifier: `group.${iosBundleIdentifier}`,
    sharingExtensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
    sharingAppGroupId: `group.${iosBundleIdentifier}`,
  };
}
