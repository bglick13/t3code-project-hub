import { DEFAULT_HOSTED_APP_URL, normalizeHostedAppOrigin } from "./connectAuth.ts";
import { isLoopbackHost } from "./preview.ts";

declare const __T3CODE_BUILD_HOSTED_APP_URL__: string | undefined;

export function resolveProviderAuthHostedOrigin(hostedAppUrl?: string | undefined): string {
  const buildHostedAppUrl =
    typeof __T3CODE_BUILD_HOSTED_APP_URL__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_HOSTED_APP_URL__;
  return (
    normalizeHostedAppOrigin(hostedAppUrl) ??
    normalizeHostedAppOrigin(buildHostedAppUrl) ??
    DEFAULT_HOSTED_APP_URL
  );
}

export function providerAuthReturnUrl(
  value: string | undefined,
  hostedAppUrl?: string | undefined,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const allowedHostedOrigin = resolveProviderAuthHostedOrigin(hostedAppUrl);
    const desktop = ["t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app";
    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (isLoopbackHost(url.hostname) || url.origin === allowedHostedOrigin);
    if (
      url.username ||
      url.password ||
      (!desktop && !web) ||
      (url.pathname !== "/welcome" &&
        url.pathname !== "/settings" &&
        !url.pathname.startsWith("/settings/"))
    )
      return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        url.pathname === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
