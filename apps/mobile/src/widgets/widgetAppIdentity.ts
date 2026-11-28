export interface WidgetExpoConfigLike {
  readonly scheme?: string | ReadonlyArray<string>;
  readonly name?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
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

export function resolveConfiguredWidgetScheme(expoConfig?: WidgetExpoConfigLike | null): string {
  const raw = Array.isArray(expoConfig?.scheme) ? expoConfig.scheme[0] : expoConfig?.scheme;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed.length > 0 ? trimmed : DEFAULT_WIDGET_APP_IDENTITY.urlScheme;
}

export function resolveWidgetAppIdentity(
  expoConfig?: WidgetExpoConfigLike | null,
): WidgetAppIdentity {
  const urlScheme = resolveConfiguredWidgetScheme(expoConfig);
  const rawName = typeof expoConfig?.name === "string" ? expoConfig.name.trim() : "";
  const isPersonalOverlay = expoConfig?.extra?.personalOverlay === true;
  return {
    urlScheme,
    appName: rawName.length > 0 ? rawName : DEFAULT_WIDGET_APP_IDENTITY.appName,
    showBrandLogo: !isPersonalOverlay,
  };
}

export function buildWidgetDeepLink(
  deepLink: string,
  urlScheme: string = DEFAULT_WIDGET_APP_IDENTITY.urlScheme,
): string | null {
  if (!deepLink.startsWith("/") || deepLink.startsWith("//")) return null;
  const normalizedScheme = urlScheme.trim() || DEFAULT_WIDGET_APP_IDENTITY.urlScheme;
  return `${normalizedScheme}://${deepLink.slice(1)}`;
}
