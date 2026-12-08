/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";
const GUEST_ROUTE_PATTERN = /^\/guest(?:\/|$)/iu;
const SHARED_ARTIFACT_ROUTE_PATTERN = /^\/s(?:\/|$)/iu;
const STANDALONE_PUBLIC_ROUTE_PATTERN = /^\/(?:guest|s)(?:\/|$)/iu;

function normalizePathname(pathname: string): string {
  return pathname.replace(/\/+/gu, "/");
}

export function isGuestPageRoute(pathname: string): boolean {
  return GUEST_ROUTE_PATTERN.test(normalizePathname(pathname));
}

export function isSharedArtifactRoute(pathname: string): boolean {
  return SHARED_ARTIFACT_ROUTE_PATTERN.test(normalizePathname(pathname));
}

/**
 * Standalone public routes (`/guest` and `/s/...`) never connect to local or saved environments.
 */
export function isStandalonePublicRoute(pathname: string): boolean {
  return STANDALONE_PUBLIC_ROUTE_PATTERN.test(normalizePathname(pathname));
}

/**
 * Redacts shared artifact capability tokens (`/s/<token>` and `/v1/shares/<token>`) before
 * displaying or copying error reports so secret links do not leak into bug reports or clipboards.
 */
export function redactShareTokensFromText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s/?#"'<>)]+)\/+s\/+[^/?#\s"'<>)]+/giu, "$1/s/[redacted]")
    .replace(/(^|[\s"'(:=])\/+s\/+[^/?#\s"'<>)]+/giu, "$1/s/[redacted]")
    .replace(
      /(https?:\/\/[^\s/?#"'<>)]+)\/+v1\/+shares\/+[^/?#\s"'<>)]+/giu,
      "$1/v1/shares/[redacted]",
    )
    .replace(/(^|[\s"'(:=])\/+v1\/+shares\/+[^/?#\s"'<>)]+/giu, "$1/v1/shares/[redacted]");
}
