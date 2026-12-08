/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";
const SHARED_ARTIFACT_PATH_PREFIX = "/s";

function normalizePathname(pathname: string): string {
  return pathname.replace(/\/+/gu, "/");
}

export function isSharedArtifactRoute(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return (
    normalized === SHARED_ARTIFACT_PATH_PREFIX ||
    normalized.startsWith(`${SHARED_ARTIFACT_PATH_PREFIX}/`)
  );
}

/**
 * Standalone public routes (`/guest` and `/s/...`) never connect to local or saved environments.
 */
export function isStandalonePublicRoute(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return normalized === GUEST_PAGE_PATH || isSharedArtifactRoute(normalized);
}

/**
 * Redacts shared artifact capability tokens (`/s/<token>` and `/v1/shares/<token>`) before
 * displaying or copying error reports so secret links do not leak into bug reports or clipboards.
 */
export function redactShareTokensFromText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s/?#"'<>)]+)\/+s\/+[^/?#\s"'<>)]+/gu, "$1/s/[redacted]")
    .replace(/(^|[\s"'(:=])\/+s\/+[^/?#\s"'<>)]+/gu, "$1/s/[redacted]")
    .replace(
      /(https?:\/\/[^\s/?#"'<>)]+)\/+v1\/+shares\/+[^/?#\s"'<>)]+/gu,
      "$1/v1/shares/[redacted]",
    )
    .replace(/(^|[\s"'(:=])\/+v1\/+shares\/+[^/?#\s"'<>)]+/gu, "$1/v1/shares/[redacted]");
}
