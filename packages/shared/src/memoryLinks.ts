const MEMORY_FILE_EXTENSION = /\.(?:md|txt|json)$/i;

/**
 * Resolves a Markdown link inside the memory file at `fromRelPath` to another memory file's path,
 * or null when the link points anywhere else (a URL, an in-page anchor, a path outside the memory
 * folder, or a file type project memory can't hold).
 */
export function resolveMemoryLinkPath(fromRelPath: string, href: string): string | null {
  const target = href.replace(/[?#].*$/s, "").trim();
  if (target.length === 0 || target.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return null;

  const segments = decoded.startsWith("/") ? [] : fromRelPath.split("/").slice(0, -1);
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (segment.startsWith(".")) return null;
    segments.push(segment);
  }
  const resolved = segments.join("/");
  return MEMORY_FILE_EXTENSION.test(resolved) ? resolved : null;
}

/** Collapses empty and `.` segments the way the server stores a memory path. */
export function normalizeMemoryPath(relPath: string): string {
  return relPath
    .trim()
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

/** The server treats paths that differ only by case or Unicode normalization as the same file. */
export function memoryPathKey(relPath: string): string {
  return normalizeMemoryPath(relPath).normalize("NFC").toLowerCase();
}
