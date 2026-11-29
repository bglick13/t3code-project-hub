import type { ProjectDreamCodeDriftFinding, ProjectMemoryFile } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const MAX_CHECKED_CITATIONS = 100;
const MAX_DRIFT_FINDINGS = 20;
const MAX_CANDIDATE_PATH_LENGTH = 260;

const KNOWN_REPO_ROOT_DIRS: ReadonlySet<string> = new Set([
  ".agents",
  ".github",
  "apps",
  "backend",
  "client",
  "cmd",
  "config",
  "desktop",
  "docs",
  "evals",
  "frontend",
  "internal",
  "lib",
  "mobile",
  "packages",
  "pkg",
  "scripts",
  "server",
  "services",
  "src",
  "test",
  "tests",
  "web",
]);

const MEMORY_INTERNAL_ROOTS: ReadonlySet<string> = new Set(["decisions", "episodic", "topics"]);
const PLACEHOLDER_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  "example",
  "foo",
  "my-app",
  "my-project",
  "path",
  "repo",
  "your-app",
  "your-project",
  "your-repo",
]);

const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|[^\s]*)/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;
const DISALLOWED_CHARS_PATTERN = /[\s\\*?[\]{}<>$%\0"'`]/;
const CLEAN_SEGMENT_PATTERN = /^[a-zA-Z0-9._@+-]+$/;
const FILE_EXTENSION_PATTERN = /\/[^/]+\.[a-zA-Z][a-zA-Z0-9_-]{0,9}$/;
const LINE_SUFFIX_PATTERN = /(?::\d+(?::\d+)?|#[^\s]*)$/;
const INLINE_CODE_SPAN_PATTERN = /`([^`\r\n]+)`/g;
const MARKDOWN_LINK_PATTERN = /\]\(([^)\r\n]+)\)/g;

export type WorkspacePathCheckResult =
  | { readonly status: "exists" }
  | { readonly status: "missing" }
  | { readonly status: "escaped" }
  | { readonly status: "invalid" }
  | { readonly status: "root_unavailable" };

const isCodeDriftTargetMemoryPath = (relPath: string): boolean => {
  const lower = relPath.trim().replace(/\\/g, "/").toLowerCase();
  return (
    lower === "memory.md" ||
    lower === "decisions.md" ||
    (lower.startsWith("decisions/") && lower.endsWith(".md")) ||
    (lower.startsWith("topics/") && lower.endsWith(".md"))
  );
};

const isWithinRoot = (candidate: string, canonicalRoot: string, sep: string): boolean =>
  candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}${sep}`);

const normalizeCandidateCitation = (raw: string): string | null => {
  let candidate = raw.trim();
  if (candidate.length === 0 || candidate.length > MAX_CANDIDATE_PATH_LENGTH) {
    return null;
  }
  if (candidate.startsWith("<") && candidate.endsWith(">")) {
    candidate = candidate.slice(1, -1).trim();
  }
  // Markdown links can carry an optional title after whitespace: `(path/to/file.ts "Title")`.
  const firstSpace = candidate.search(/\s/);
  if (firstSpace !== -1) {
    return null;
  }

  candidate = candidate.replace(/[.,;:!?)]+$/, "");
  candidate = candidate.replace(LINE_SUFFIX_PATTERN, "");
  candidate = candidate.replace(/\/+$/, "");
  if (candidate.startsWith("./")) {
    candidate = candidate.slice(2);
  }

  if (
    candidate.length === 0 ||
    candidate.length > MAX_CANDIDATE_PATH_LENGTH ||
    candidate.startsWith("/") ||
    candidate.startsWith("~") ||
    candidate.startsWith("#") ||
    candidate.includes("...") ||
    URL_SCHEME_PATTERN.test(candidate) ||
    WINDOWS_DRIVE_PATTERN.test(candidate) ||
    DISALLOWED_CHARS_PATTERN.test(candidate) ||
    !candidate.includes("/")
  ) {
    return null;
  }

  const segments = candidate.split("/");
  if (segments.length < 2) {
    return null;
  }
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      !CLEAN_SEGMENT_PATTERN.test(segment)
    ) {
      return null;
    }
  }

  const firstLower = segments[0]!.toLowerCase();
  if (MEMORY_INTERNAL_ROOTS.has(firstLower) || PLACEHOLDER_FIRST_SEGMENTS.has(firstLower)) {
    return null;
  }
  if (firstLower === "path" && segments[1]?.toLowerCase() === "to") {
    return null;
  }

  const normalized = segments.join("/");
  if (KNOWN_REPO_ROOT_DIRS.has(firstLower)) {
    return normalized;
  }
  if (FILE_EXTENSION_PATTERN.test(normalized) && !/^\d/.test(firstLower)) {
    return normalized;
  }
  return null;
};

export const extractWorkspacePathCitations = (markdown: string): ReadonlyArray<string> => {
  if (markdown.trim().length === 0) return [];
  const lines = markdown.split(/\r?\n/);
  const found = new Set<string>();
  let inFence = false;
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (!inFence) {
        if (char !== "`" || !rest.includes("`")) {
          inFence = true;
          fenceChar = char;
          fenceLength = marker.length;
        }
      } else if (fenceChar === char && marker.length >= fenceLength && rest.trim().length === 0) {
        inFence = false;
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }
    if (inFence) continue;

    for (const match of line.matchAll(INLINE_CODE_SPAN_PATTERN)) {
      const normalized = normalizeCandidateCitation(match[1] ?? "");
      if (normalized !== null) {
        found.add(normalized);
      }
    }

    for (const match of line.matchAll(MARKDOWN_LINK_PATTERN)) {
      const rawTarget = (match[1] ?? "").trim();
      const targetWithoutTitle = rawTarget.split(/\s+/)[0] ?? "";
      const normalized = normalizeCandidateCitation(targetWithoutTitle);
      if (normalized !== null) {
        found.add(normalized);
      }
    }
  }

  return Array.from(found).toSorted();
};

const validateRelativeSegments = (relPath: string): ReadonlyArray<string> | null => {
  const trimmed = relPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return null;
    }
  }
  return segments;
};

const verifyRelativeSegmentsInCanonicalRoot = Effect.fn(
  "ProjectDreamCodeDrift.verifyRelativeSegmentsInCanonicalRoot",
)(function* (canonicalRoot: string, relPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const segments = validateRelativeSegments(relPath);
  if (segments === null) {
    return { status: "invalid" } satisfies WorkspacePathCheckResult;
  }

  const candidateFull = path.resolve(canonicalRoot, ...segments);
  if (!isWithinRoot(candidateFull, canonicalRoot, path.sep)) {
    return { status: "escaped" } satisfies WorkspacePathCheckResult;
  }

  // Walk prefix-by-prefix with lstat so an intermediate symlink pointing outside the workspace
  // is caught before the OS ever traverses into external directories.
  let currentPath = canonicalRoot;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    if (!isWithinRoot(currentPath, canonicalRoot, path.sep)) {
      return { status: "escaped" } satisfies WorkspacePathCheckResult;
    }
    const infoOpt = yield* fs.lstat(currentPath).pipe(Effect.orElseSucceed(() => null));
    if (infoOpt === null) {
      return { status: "missing" } satisfies WorkspacePathCheckResult;
    }
    if (infoOpt.type === "SymbolicLink") {
      const resolvedOpt = yield* fs.realPath(currentPath).pipe(Effect.orElseSucceed(() => null));
      if (resolvedOpt === null) {
        const linkTargetOpt = yield* fs
          .readLink(currentPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (linkTargetOpt !== null) {
          const resolvedLink = path.resolve(path.dirname(currentPath), linkTargetOpt);
          if (!isWithinRoot(resolvedLink, canonicalRoot, path.sep)) {
            return { status: "escaped" } satisfies WorkspacePathCheckResult;
          }
        }
        return { status: "missing" } satisfies WorkspacePathCheckResult;
      }
      if (!isWithinRoot(resolvedOpt, canonicalRoot, path.sep)) {
        return { status: "escaped" } satisfies WorkspacePathCheckResult;
      }
    }
  }

  const finalReal = yield* fs.realPath(candidateFull).pipe(Effect.orElseSucceed(() => null));
  if (finalReal === null) {
    return { status: "missing" } satisfies WorkspacePathCheckResult;
  }
  if (!isWithinRoot(finalReal, canonicalRoot, path.sep)) {
    return { status: "escaped" } satisfies WorkspacePathCheckResult;
  }
  return { status: "exists" } satisfies WorkspacePathCheckResult;
});

export const verifyWorkspaceRelativePath = Effect.fn(
  "ProjectDreamCodeDrift.verifyWorkspaceRelativePath",
)(function* (workspaceRoot: string, relPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const segments = validateRelativeSegments(relPath);
  if (segments === null) {
    return { status: "invalid" } satisfies WorkspacePathCheckResult;
  }
  const canonicalRoot = yield* fs.realPath(workspaceRoot).pipe(Effect.orElseSucceed(() => null));
  if (canonicalRoot === null) {
    return { status: "root_unavailable" } satisfies WorkspacePathCheckResult;
  }
  return yield* verifyRelativeSegmentsInCanonicalRoot(canonicalRoot, relPath);
});

export const detectProjectMemoryCodeDrift = Effect.fn(
  "ProjectDreamCodeDrift.detectProjectMemoryCodeDrift",
)(function* (input: {
  readonly workspaceRoot: string;
  readonly memoryFiles: ReadonlyArray<Pick<ProjectMemoryFile, "relPath" | "content">>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const trimmedRoot = input.workspaceRoot.trim();
  if (trimmedRoot.length === 0) {
    return [] as ReadonlyArray<ProjectDreamCodeDriftFinding>;
  }

  const rootStat = yield* fs.stat(trimmedRoot).pipe(Effect.orElseSucceed(() => null));
  if (rootStat === null || rootStat.type !== "Directory") {
    return [] as ReadonlyArray<ProjectDreamCodeDriftFinding>;
  }

  const canonicalRoot = yield* fs.realPath(trimmedRoot).pipe(Effect.orElseSucceed(() => null));
  if (canonicalRoot === null) {
    return [] as ReadonlyArray<ProjectDreamCodeDriftFinding>;
  }

  const topLevelEntries = yield* fs.readDirectory(canonicalRoot).pipe(
    Effect.map((entries) => new Set(entries.map((entry) => entry.toLowerCase()))),
    Effect.orElseSucceed(() => new Set<string>()),
  );

  const memoryPathsByCitation = new Map<string, Set<string>>();
  for (const file of input.memoryFiles) {
    if (!isCodeDriftTargetMemoryPath(file.relPath)) continue;
    const citations = extractWorkspacePathCitations(file.content);
    for (const citedPath of citations) {
      const firstSegment = citedPath.split("/")[0]?.toLowerCase() ?? "";
      const hasFileExtension = FILE_EXTENSION_PATTERN.test(citedPath);
      if (
        !KNOWN_REPO_ROOT_DIRS.has(firstSegment) &&
        !topLevelEntries.has(firstSegment) &&
        !hasFileExtension
      ) {
        continue;
      }
      let sources = memoryPathsByCitation.get(citedPath);
      if (sources === undefined) {
        if (memoryPathsByCitation.size >= MAX_CHECKED_CITATIONS) {
          continue;
        }
        sources = new Set<string>();
        memoryPathsByCitation.set(citedPath, sources);
      }
      sources.add(file.relPath);
    }
  }

  const findings: Array<ProjectDreamCodeDriftFinding> = [];
  const sortedCitations = Array.from(memoryPathsByCitation.keys()).toSorted();
  for (const citedPath of sortedCitations) {
    if (findings.length >= MAX_DRIFT_FINDINGS) break;
    const check = yield* verifyRelativeSegmentsInCanonicalRoot(canonicalRoot, citedPath);
    if (check.status === "missing" || check.status === "escaped") {
      findings.push({
        citedPath,
        memoryRelPaths: Array.from(memoryPathsByCitation.get(citedPath) ?? []).toSorted(),
      });
    }
  }

  return findings as ReadonlyArray<ProjectDreamCodeDriftFinding>;
});
