export interface WidgetExpoConfigLike {
  readonly scheme?: string | ReadonlyArray<string>;
  readonly name?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface WidgetAppIdentityFallbackEnv {
  readonly urlScheme?: string | undefined;
  readonly appName?: string | undefined;
  readonly personalOverlay?: string | undefined;
  readonly allowOfficialScheme?: string | undefined;
}

export interface WidgetAppIdentity {
  readonly urlScheme: string;
  readonly appName: string;
  readonly showBrandLogo: boolean;
}

export const DEFAULT_WIDGET_APP_IDENTITY: WidgetAppIdentity = {
  urlScheme: "t3code",
  appName: "T3 Code",
  showBrandLogo: true,
};

const DEFAULT_PERSONAL_WIDGET_APP_NAME = "Project Hub";
const DEFAULT_PERSONAL_WIDGET_URL_SCHEME = "projecthub";

function isTruthyOverlayFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function isPersonalOverlayEnabled(
  expoConfig?: WidgetExpoConfigLike | null,
  fallbackEnv?: WidgetAppIdentityFallbackEnv,
): boolean {
  return expoConfig?.extra !== undefined
    ? expoConfig.extra.personalOverlay === true
    : isTruthyOverlayFlag(fallbackEnv?.personalOverlay);
}

export function resolveConfiguredWidgetScheme(
  expoConfig?: WidgetExpoConfigLike | null,
  fallbackEnv?: WidgetAppIdentityFallbackEnv,
): string {
  const raw = Array.isArray(expoConfig?.scheme) ? expoConfig.scheme[0] : expoConfig?.scheme;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length > 0) return trimmed;
  const envScheme = fallbackEnv?.urlScheme?.trim() ?? "";
  if (envScheme.length > 0) return envScheme;
  const isPersonalOverlay = isPersonalOverlayEnabled(expoConfig, fallbackEnv);
  if (isPersonalOverlay && !isTruthyOverlayFlag(fallbackEnv?.allowOfficialScheme)) {
    return DEFAULT_PERSONAL_WIDGET_URL_SCHEME;
  }
  return DEFAULT_WIDGET_APP_IDENTITY.urlScheme;
}

export function resolveWidgetAppIdentity(
  expoConfig?: WidgetExpoConfigLike | null,
  fallbackEnv?: WidgetAppIdentityFallbackEnv,
): WidgetAppIdentity {
  const isPersonalOverlay = isPersonalOverlayEnabled(expoConfig, fallbackEnv);
  const urlScheme = resolveConfiguredWidgetScheme(expoConfig, fallbackEnv);
  const rawName = typeof expoConfig?.name === "string" ? expoConfig.name.trim() : "";
  const envName = fallbackEnv?.appName?.trim() ?? "";
  const appName =
    rawName.length > 0
      ? rawName
      : envName.length > 0
        ? envName
        : isPersonalOverlay
          ? DEFAULT_PERSONAL_WIDGET_APP_NAME
          : DEFAULT_WIDGET_APP_IDENTITY.appName;
  return {
    urlScheme,
    appName,
    showBrandLogo: !isPersonalOverlay,
  };
}

/**
 * Bakes the active build's resolved identity (and optional localized copy defaults) into an
 * expo-widgets layout (either a Babel-serialized JS function string for the iOS WidgetKit
 * JSContext, or a live JS function in tests) so APNs content-state pushes that omit identity
 * or text props keep the personal URL scheme, branding, and active UI language.
 */
export function bindWidgetLayoutDefaultIdentity<TLayout>(
  layout: TLayout,
  identity: WidgetAppIdentity,
  defaultText?: unknown,
): TLayout {
  const defaults = {
    urlScheme: identity.urlScheme,
    appName: identity.appName,
    showBrandLogo: identity.showBrandLogo,
    ...(defaultText === undefined ? {} : { text: defaultText }),
  };
  if (typeof layout === "string") {
    const defaultsJson = JSON.stringify(defaults);
    return `function(props,environment){var d=${defaultsJson};var p=props&&typeof props==="object"?Object.assign({},props):{};if(typeof p.urlScheme!=="string"||!p.urlScheme.trim())p.urlScheme=d.urlScheme;if(typeof p.appName!=="string"||!p.appName.trim())p.appName=d.appName;if(typeof p.showBrandLogo!=="boolean")p.showBrandLogo=d.showBrandLogo;if(d.text!==undefined&&p.text===undefined)p.text=d.text;return (${layout})(p,environment);}` as unknown as TLayout;
  }
  if (typeof layout === "function") {
    const renderLayout = layout as (props: unknown, environment: unknown) => unknown;
    return ((props: unknown, environment: unknown) => {
      const incoming = props && typeof props === "object" ? (props as Record<string, unknown>) : {};
      const merged: Record<string, unknown> = { ...incoming };
      if (typeof merged.urlScheme !== "string" || !merged.urlScheme.trim()) {
        merged.urlScheme = defaults.urlScheme;
      }
      if (typeof merged.appName !== "string" || !merged.appName.trim()) {
        merged.appName = defaults.appName;
      }
      if (typeof merged.showBrandLogo !== "boolean") {
        merged.showBrandLogo = defaults.showBrandLogo;
      }
      if (defaultText !== undefined && merged.text === undefined) {
        merged.text = defaultText;
      }
      return renderLayout(merged, environment);
    }) as unknown as TLayout;
  }
  return layout;
}

export function buildWidgetDeepLink(
  deepLink: string,
  urlScheme: string = DEFAULT_WIDGET_APP_IDENTITY.urlScheme,
): string | null {
  if (!deepLink.startsWith("/") || deepLink.startsWith("//")) return null;
  const normalizedScheme = urlScheme.trim() || DEFAULT_WIDGET_APP_IDENTITY.urlScheme;
  return `${normalizedScheme}://${deepLink.slice(1)}`;
}
