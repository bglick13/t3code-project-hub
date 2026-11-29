#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type { ChildProcessSpawner } from "effect/process";

import { vitePlusCommand } from "../check-changed-command.ts";
import {
  buildSanitizedCheckEnv,
  findMatchingUrlRewriteRules,
  formatPlannedCommand,
  isUpstreamRepositoryUrl,
  parseGitUrlRewriteRules,
  REQUIRED_DISABLED_REMOTE,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  UPSTREAM_REPO_SLUG,
  type CommandResult,
  type GitUrlRewriteRule,
  type PlannedCommand,
} from "./fork-safety.ts";

export const PROTECTED_EXACT_PATHS = [
  "apps/server/src/persistence/Migrations.ts",
  "apps/server/src/orchestration/Orchestrator.ts",
  "apps/server/src/orchestration-v2/Orchestrator.ts",
  "apps/mobile/eas.json",
] as const;

export const PROTECTED_PREFIX_PATHS = [".github/workflows/", "apps/mobile/assets/"] as const;

const PROTECTED_EXACT_PATH_SET: ReadonlySet<string> = new Set(
  PROTECTED_EXACT_PATHS.map((entry) => entry.toLowerCase()),
);
const PROTECTED_PREFIX_LOWER = PROTECTED_PREFIX_PATHS.map((entry) => entry.toLowerCase());

const IN_PROGRESS_GIT_MARKERS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

export interface MergeTrainOptions {
  readonly branch?: string | undefined;
  readonly commit?: string | undefined;
  readonly target: string;
  readonly remote: string;
  readonly repo?: string | undefined;
  readonly skipPush: boolean;
  readonly skipI18n: boolean;
  readonly dryRun: boolean;
  readonly allowDirtyTarget: boolean;
  readonly keepWorktree: boolean;
}

export type ParseMergeTrainArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: MergeTrainOptions }
  | { readonly kind: "error"; readonly message: string };

export interface MergeTrainRemoteSafetyInput {
  readonly remote: string;
  readonly pushUrls: ReadonlyArray<string>;
  readonly urlRewriteRules?: ReadonlyArray<GitUrlRewriteRule>;
  readonly urlRewriteInspectionError?: string;
}

export interface MergeTrainRemoteSafetyReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly verifiedPushUrl?: string;
}

export interface MergeTrainResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly alreadyUpToDate?: boolean;
  readonly repoRoot?: string;
  readonly targetBranch: string;
  readonly candidateRef: string;
  readonly initialTargetOid?: string;
  readonly candidateOid?: string;
  readonly verifiedSha?: string;
  readonly worktreePath?: string;
  readonly worktreeCleanedUp?: boolean;
  readonly pushed?: boolean;
  readonly plannedCommands?: ReadonlyArray<PlannedCommand>;
  readonly touchedProtectedPaths?: ReadonlyArray<string>;
  readonly conflicts?: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

export interface RunMergeTrainOverrides {
  readonly runVpCheck?: (input: {
    readonly worktreePath: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
  }) => Effect.Effect<
    CommandResult,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onBeforeMerge?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly onBeforePush?: () => Effect.Effect<
    void,
    PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
}

const DEFAULT_TARGET_BRANCH = "feat/project-hub";
const DEFAULT_REMOTE_NAME = "fork";

const SAFE_PUSH_URL_SCHEMES: ReadonlySet<string> = new Set(["https:", "ssh:", "git:", "file:"]);
const GITHUB_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "ssh.github.com",
  "www.github.com",
]);
const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const GIT_REMOTE_HELPER_PREFIX_PATTERN = /^[A-Za-z0-9+.-]+::/u;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/u;
const SCP_STYLE_URL_PATTERN = /^([A-Za-z0-9._][A-Za-z0-9._-]*)@([A-Za-z0-9.-]+):([^\s:][^\s]*)$/u;

export function normalizeRepoRelativePath(rawPath: string): string {
  const posix = rawPath.trim().replaceAll("\\", "/");
  return posix.replace(/^(?:\.\/)+/u, "").replace(/\/+/gu, "/");
}

export function isProtectedPath(rawPath: string): boolean {
  const normalized = normalizeRepoRelativePath(rawPath).toLowerCase();
  if (normalized.length === 0) return false;
  if (PROTECTED_EXACT_PATH_SET.has(normalized)) return true;
  return PROTECTED_PREFIX_LOWER.some((prefix) => normalized.startsWith(prefix));
}

export function findProtectedPaths(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const matches: Array<string> = [];
  for (const rawPath of paths) {
    const normalized = normalizeRepoRelativePath(rawPath);
    if (normalized.length === 0 || !isProtectedPath(normalized)) continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      matches.push(normalized);
    }
  }
  return matches;
}

export function parseNulSeparatedPaths(stdout: string): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  return stdout
    .split("\0")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function buildMergeTrainCheckEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return {
    ...buildSanitizedCheckEnv(baseEnv),
    TMPDIR: "/tmp",
  };
}

function parseStrictGitHubOwnerRepo(rawPath: string): string | undefined {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  const segments = decoded
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length !== 2) return undefined;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/iu, "");
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !REPO_SEGMENT_PATTERN.test(owner) ||
    !REPO_SEGMENT_PATTERN.test(repo)
  ) {
    return undefined;
  }
  return `${owner}/${repo}`.toLowerCase();
}

function validatePushDestinationUrl(
  rawUrl: string,
  remote: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: `Push URL on remote "${remote}" cannot be empty.` };
  }
  if (/[\0\r\n]/u.test(trimmed)) {
    return {
      ok: false,
      reason: `Refusing push URL with control characters on remote "${remote}".`,
    };
  }
  if (GIT_REMOTE_HELPER_PREFIX_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason: `Refusing Git remote-helper transport on remote "${remote}" (${trimmed}). Use a direct https://, ssh://, git://, file://, SCP-style git@host:owner/repo, or local filesystem destination.`,
    };
  }

  if (trimmed.includes("://")) {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(trimmed)) {
      return {
        ok: false,
        reason: `Refusing unrecognized push URL transport on remote "${remote}" (${trimmed}).`,
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        reason: `Refusing malformed push URL on remote "${remote}" (${trimmed}).`,
      };
    }
    const scheme = parsed.protocol.toLowerCase();
    if (!SAFE_PUSH_URL_SCHEMES.has(scheme)) {
      return {
        ok: false,
        reason: `Refusing unsupported push URL scheme "${parsed.protocol}" on remote "${remote}" (${trimmed}). Allowed schemes: https://, ssh://, git://, file://.`,
      };
    }
    if (scheme === "file:") {
      const host = parsed.hostname.toLowerCase();
      if (host !== "" && host !== "localhost") {
        return {
          ok: false,
          reason: `Refusing remote-host file:// push URL on remote "${remote}" (${trimmed}).`,
        };
      }
      if (parsed.pathname.length === 0 || parsed.pathname === "/") {
        return {
          ok: false,
          reason: `Refusing empty file:// push URL on remote "${remote}" (${trimmed}).`,
        };
      }
      return { ok: true };
    }
    if (/\s/u.test(trimmed) || parsed.hostname.length === 0 || parsed.pathname.length <= 1) {
      return {
        ok: false,
        reason: `Refusing malformed push URL on remote "${remote}" (${trimmed}).`,
      };
    }
    if (isUpstreamRepositoryUrl(trimmed)) {
      return {
        ok: false,
        reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
      };
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, "");
    if (GITHUB_HOSTS.has(hostname)) {
      const slug = parseStrictGitHubOwnerRepo(parsed.pathname);
      if (slug === UPSTREAM_REPO_SLUG) {
        return {
          ok: false,
          reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
        };
      }
      if (!slug) {
        return {
          ok: false,
          reason: `Refusing unrecognized GitHub repository path on remote "${remote}" (${trimmed}).`,
        };
      }
    }
    return { ok: true };
  }

  if (trimmed.includes("::")) {
    return {
      ok: false,
      reason: `Refusing Git remote-helper syntax on remote "${remote}" (${trimmed}).`,
    };
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    WINDOWS_DRIVE_PATH_PATTERN.test(trimmed)
  ) {
    if (trimmed === "/" || trimmed === "." || trimmed === "..") {
      return {
        ok: false,
        reason: `Refusing invalid local filesystem push path on remote "${remote}" (${trimmed}).`,
      };
    }
    return { ok: true };
  }

  const scpMatch = SCP_STYLE_URL_PATTERN.exec(trimmed);
  if (scpMatch) {
    const hostname = scpMatch[2]!.toLowerCase().replace(/\.$/u, "");
    const repoPath = scpMatch[3]!;
    if (
      hostname.length === 0 ||
      hostname.startsWith(".") ||
      hostname.includes("..") ||
      repoPath.startsWith("//") ||
      repoPath.split("/").some((segment) => segment === "..")
    ) {
      return {
        ok: false,
        reason: `Refusing malformed SCP-style push URL on remote "${remote}" (${trimmed}).`,
      };
    }
    if (isUpstreamRepositoryUrl(trimmed)) {
      return {
        ok: false,
        reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
      };
    }
    if (GITHUB_HOSTS.has(hostname)) {
      const slug = parseStrictGitHubOwnerRepo(repoPath);
      if (slug === UPSTREAM_REPO_SLUG) {
        return {
          ok: false,
          reason: `Refusing to push to upstream repository ${UPSTREAM_REPO_SLUG} via remote "${remote}" (${trimmed}).`,
        };
      }
      if (!slug) {
        return {
          ok: false,
          reason: `Refusing unrecognized GitHub repository path on remote "${remote}" (${trimmed}).`,
        };
      }
    }
    return { ok: true };
  }

  return {
    ok: false,
    reason: `Refusing unrecognized push URL transport on remote "${remote}" (${trimmed}). Expected https://, ssh://, git://, file://, SCP-style git@host:owner/repo, or an explicit local filesystem path.`,
  };
}

export function evaluateMergeTrainRemoteSafety(
  input: MergeTrainRemoteSafetyInput,
): MergeTrainRemoteSafetyReport {
  const errors: Array<string> = [];
  const remote = input.remote.trim();
  const pushUrls = input.pushUrls.map((url) => url.trim()).filter((url) => url.length > 0);
  const urlRewriteRules = input.urlRewriteRules ?? [];

  if (remote.length === 0) {
    errors.push("Push remote name cannot be empty.");
  } else if (remote === REQUIRED_DISABLED_REMOTE) {
    errors.push(
      `Refusing to push to "${REQUIRED_DISABLED_REMOTE}": "${REQUIRED_DISABLED_REMOTE}" is reserved for upstream ${UPSTREAM_REPO_SLUG}. Pass a fork remote (for example --remote ${DEFAULT_REMOTE_NAME}) or --skip-push.`,
    );
  }

  if (input.urlRewriteInspectionError) {
    errors.push(
      `Failed to inspect Git url.*.insteadOf / url.*.pushInsteadOf rewrite rules: ${input.urlRewriteInspectionError}`,
    );
  }

  if (pushUrls.length === 0) {
    errors.push(
      `Push remote "${remote}" has no configured push URL. Configure the remote or pass --skip-push.`,
    );
  } else if (pushUrls.length > 1) {
    errors.push(
      `Push remote "${remote}" must have exactly one verified push URL (found ${pushUrls.length}: ${JSON.stringify(pushUrls)}). Configure a single push destination or pass --skip-push.`,
    );
  }

  for (const pushUrl of pushUrls) {
    const validated = validatePushDestinationUrl(pushUrl, remote);
    if (!validated.ok) {
      errors.push(validated.reason);
    }
    for (const rule of findMatchingUrlRewriteRules(pushUrl, urlRewriteRules)) {
      const rewrittenUrl = `${rule.base}${pushUrl.slice(rule.prefix.length)}`;
      if (isUpstreamRepositoryUrl(rewrittenUrl)) {
        errors.push(
          `Git config rule url.${rule.base}.${rule.kind}=${JSON.stringify(rule.prefix)} rewrites push URL "${pushUrl}" on remote "${remote}" to upstream ${UPSTREAM_REPO_SLUG} ("${rewrittenUrl}").`,
        );
      } else {
        const rewrittenCheck = validatePushDestinationUrl(rewrittenUrl, remote);
        const detail = rewrittenCheck.ok ? "" : ` (${rewrittenCheck.reason})`;
        errors.push(
          `Git config rule url.${rule.base}.${rule.kind}=${JSON.stringify(rule.prefix)} matches push URL "${pushUrl}" on remote "${remote}" (would rewrite to "${rewrittenUrl}")${detail}. Remove or narrow that rewrite rule before pushing.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    ...(errors.length === 0 && pushUrls[0] !== undefined ? { verifiedPushUrl: pushUrls[0] } : {}),
  };
}

export function resolveMergeTrainWorktreeParent(repoRoot: string): string {
  const normalizedRoot = repoRoot.replace(/[/\\]+$/u, "");
  const lastSep = Math.max(normalizedRoot.lastIndexOf("/"), normalizedRoot.lastIndexOf("\\"));
  return lastSep > 0 ? normalizedRoot.slice(0, lastSep) : ".";
}

export function formatMergeTrainHelp(): string {
  return [
    "Usage: node scripts/projectHub/merge-train.ts (--branch <branch> | --commit <sha>) [options]",
    "",
    "Safely rebase, verify, and atomically --ff-only merge an approved branch or commit onto the target integration branch using an isolated sibling git worktree.",
    "",
    "Inputs:",
    "  --branch <branch>      Approved branch to rebase and merge (mutually exclusive with --commit).",
    "  --commit <sha>         Approved commit SHA to rebase and merge (mutually exclusive with --branch).",
    "  --target <branch>      Target integration branch (default: feat/project-hub).",
    "  --remote <name>        Push remote name (default: fork; refuses origin / pingdotgg/t3code).",
    "  --repo <dir>           Target git repository directory (default: current working directory).",
    "  --skip-push            Skip pushing the fast-forwarded target branch to --remote.",
    "  --skip-i18n            Skip `vp run i18n:check` inside the isolated worktree.",
    "  --dry-run              Validate args, target cleanliness, remote safety, and protected paths, then print the exact plan with zero mutations.",
    "  --allow-dirty-target   Allow running when the target checkout has uncommitted changes (default: false).",
    "  --keep-worktree        Keep the temporary sibling worktree after completion or failure.",
    "  -h, --help             Show this help.",
  ].join("\n");
}

function readFlagValue(
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    return { ok: false, message: `Missing value for ${flag}.` };
  }
  return { ok: true, value };
}

export function parseMergeTrainArgs(argv: ReadonlyArray<string>): ParseMergeTrainArgsResult {
  let branch: string | undefined;
  let commit: string | undefined;
  let target = DEFAULT_TARGET_BRANCH;
  let remote = DEFAULT_REMOTE_NAME;
  let repo: string | undefined;
  let skipPush = false;
  let skipI18n = false;
  let dryRun = false;
  let allowDirtyTarget = false;
  let keepWorktree = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--skip-push") {
      skipPush = true;
      continue;
    }
    if (arg === "--skip-i18n") {
      skipI18n = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-dirty-target") {
      allowDirtyTarget = true;
      continue;
    }
    if (arg === "--keep-worktree") {
      keepWorktree = true;
      continue;
    }
    if (
      arg === "--branch" ||
      arg === "--commit" ||
      arg === "--target" ||
      arg === "--remote" ||
      arg === "--repo"
    ) {
      const next = readFlagValue(argv, index, arg);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      if (arg === "--branch") branch = next.value;
      else if (arg === "--commit") commit = next.value;
      else if (arg === "--target") target = next.value;
      else if (arg === "--remote") remote = next.value;
      else repo = next.value;
      continue;
    }
    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  if (branch !== undefined && commit !== undefined) {
    return { kind: "error", message: "Specify either --branch or --commit, not both." };
  }
  if (branch === undefined && commit === undefined) {
    return { kind: "error", message: "One of --branch <branch> or --commit <sha> is required." };
  }
  if (target.trim().length === 0) {
    return { kind: "error", message: "--target must be a non-empty branch name." };
  }
  if (!skipPush && remote.trim().length === 0) {
    return { kind: "error", message: "--remote must be a non-empty remote name." };
  }

  return {
    kind: "options",
    options: {
      ...(branch !== undefined ? { branch } : {}),
      ...(commit !== undefined ? { commit } : {}),
      target: target.trim(),
      remote: remote.trim(),
      ...(repo !== undefined ? { repo } : {}),
      skipPush,
      skipI18n,
      dryRun,
      allowDirtyTarget,
      keepWorktree,
    },
  };
}

export function planMergeTrainCommands(
  options: MergeTrainOptions,
  context: {
    readonly worktreePath: string;
    readonly candidateOid: string;
    readonly targetOid: string;
    readonly verifiedShaPlaceholder?: string;
    readonly verifiedPushUrl?: string;
  },
): ReadonlyArray<PlannedCommand> {
  const verifiedSha = context.verifiedShaPlaceholder ?? "<verified-sha>";
  const targetRef = `refs/heads/${options.target}`;
  const pushDestination = context.verifiedPushUrl ?? options.remote;
  const checkSetEnv = { TMPDIR: "/tmp" } as const;
  const commands: Array<PlannedCommand> = [
    {
      label: "Create isolated sibling worktree",
      command: "git",
      args: ["worktree", "add", "--detach", context.worktreePath, context.candidateOid],
    },
    {
      label: `Rebase onto ${options.target} (${context.targetOid.slice(0, 12)})`,
      command: "git",
      args: ["-C", context.worktreePath, "rebase", "--no-update-refs", context.targetOid],
    },
    {
      label: "Audit protected paths on rebased diff",
      command: "git",
      args: [
        "-C",
        context.worktreePath,
        "--no-optional-locks",
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        `${context.targetOid}..HEAD`,
      ],
    },
    {
      label: "Check whitespace and conflict markers",
      command: "git",
      args: [
        "-C",
        context.worktreePath,
        "--no-optional-locks",
        "diff",
        "--check",
        `${context.targetOid}..HEAD`,
      ],
    },
  ];

  if (!options.skipI18n) {
    commands.push({
      label: "Verify i18n catalogs",
      command: "vp",
      args: ["run", "i18n:check"],
      unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      setEnv: checkSetEnv,
    });
  }

  commands.push(
    {
      label: `Verify changed files against ${context.targetOid.slice(0, 12)}`,
      command: "vp",
      args: ["run", "check:changed", context.targetOid],
      unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      setEnv: checkSetEnv,
    },
    {
      label: `Re-verify ${options.target} HEAD unchanged (TOCTOU guard)`,
      command: "git",
      args: ["--no-optional-locks", "rev-parse", "--verify", `${targetRef}^{commit}`],
    },
    {
      label: `Advance ${targetRef} atomically from ${context.targetOid.slice(0, 12)}`,
      command: "git",
      args: ["update-ref", targetRef, verifiedSha, context.targetOid],
    },
    {
      label: `Fast-forward ${options.target} index and working tree`,
      command: "git",
      args: ["read-tree", "-m", "-u", context.targetOid, verifiedSha],
    },
  );

  if (!options.skipPush) {
    commands.push({
      label: `Push verified OID to ${options.remote}/${options.target}`,
      command: "git",
      args: ["push", "--no-follow-tags", pushDestination, `${verifiedSha}:${targetRef}`],
    });
  }

  if (!options.keepWorktree) {
    commands.push({
      label: "Remove isolated sibling worktree",
      command: "git",
      args: ["worktree", "remove", "--force", context.worktreePath],
    });
  }

  return commands;
}

function parseNonEmptyLines(result: CommandResult): ReadonlyArray<string> {
  if (result.exitCode !== 0) return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseRemoteBranchOid(stdout: string, targetBranch: string): string | undefined {
  const expectedRef = `refs/heads/${targetBranch}`;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const [oid, ref] = line.split(/\s+/u);
    if (oid && ref === expectedRef) {
      return oid;
    }
  }
  return undefined;
}

const detectInProgressGitOperation = Effect.fn("projectHub.mergeTrain.detectInProgressGitOp")(
  function* (repoRoot: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const active: Array<string> = [];
    for (const marker of IN_PROGRESS_GIT_MARKERS) {
      const markerResult = yield* runGitCapture(repoRoot, [
        "--no-optional-locks",
        "rev-parse",
        "--git-path",
        marker,
      ]);
      if (markerResult.exitCode !== 0) continue;
      const rawMarkerPath = markerResult.stdout.trim();
      if (rawMarkerPath.length === 0) continue;
      const markerPath = path.resolve(repoRoot, rawMarkerPath);
      if (yield* fs.exists(markerPath)) {
        active.push(marker);
      }
    }
    return active;
  },
);

const inspectWorkingTreeDirtiness = Effect.fn("projectHub.mergeTrain.inspectWorkingTreeDirtiness")(
  function* (repoRoot: string) {
    const statusResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (statusResult.exitCode !== 0) {
      return {
        ok: false as const,
        error: `Failed to inspect target repository cleanliness: ${statusResult.stderr.trim() || `git status exited ${statusResult.exitCode}`}`,
      };
    }
    const dirtyLines = statusResult.stdout
      .split(/\r?\n/u)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    return {
      ok: true as const,
      dirtyLines,
    };
  },
);

const resolveAndVerifyPushDestination = Effect.fn("projectHub.mergeTrain.resolvePushDestination")(
  function* (repoRoot: string, remote: string, expectedPushUrl?: string) {
    const [remotePushResult, urlRewritesResult] = yield* Effect.all(
      [
        runGitCapture(repoRoot, [
          "--no-optional-locks",
          "remote",
          "get-url",
          "--push",
          "--all",
          remote,
        ]),
        runGitCapture(repoRoot, [
          "--no-optional-locks",
          "config",
          "--null",
          "--get-regexp",
          "^url\\..*\\.(push)?insteadOf$",
        ]),
      ],
      { concurrency: 2 },
    );
    const urlRewriteRules =
      urlRewritesResult.exitCode === 0 ? parseGitUrlRewriteRules(urlRewritesResult.stdout) : [];
    const urlRewriteInspectionError =
      urlRewritesResult.exitCode === 0 || urlRewritesResult.exitCode === 1
        ? undefined
        : urlRewritesResult.stderr.trim() ||
          `git config --null --get-regexp failed (exit ${urlRewritesResult.exitCode}).`;
    const pushUrls = remotePushResult.exitCode === 0 ? parseNonEmptyLines(remotePushResult) : [];
    const remoteSafety = evaluateMergeTrainRemoteSafety({
      remote,
      pushUrls,
      urlRewriteRules,
      ...(urlRewriteInspectionError ? { urlRewriteInspectionError } : {}),
    });
    if (!remoteSafety.ok || !remoteSafety.verifiedPushUrl) {
      const errors =
        remotePushResult.exitCode !== 0 && remotePushResult.stderr.trim().length > 0
          ? [
              ...remoteSafety.errors,
              `git remote get-url --push --all ${remote} failed: ${remotePushResult.stderr.trim()}`,
            ]
          : remoteSafety.errors;
      return { ok: false as const, errors };
    }
    if (expectedPushUrl !== undefined && remoteSafety.verifiedPushUrl !== expectedPushUrl) {
      return {
        ok: false as const,
        errors: [
          `TOCTOU abort: push destination for remote "${remote}" changed before push (expected "${expectedPushUrl}", found "${remoteSafety.verifiedPushUrl}"). Refusing to push.`,
        ],
      };
    }
    return {
      ok: true as const,
      verifiedPushUrl: remoteSafety.verifiedPushUrl,
    };
  },
);

const pushVerifiedOid = Effect.fn("projectHub.mergeTrain.pushVerifiedOid")(function* (
  repoRoot: string,
  remote: string,
  targetBranch: string,
  verifiedSha: string,
  expectedPushUrl: string,
) {
  const verifiedDest = yield* resolveAndVerifyPushDestination(repoRoot, remote, expectedPushUrl);
  if (!verifiedDest.ok) {
    return {
      ok: false as const,
      errors: verifiedDest.errors,
    };
  }
  const targetRef = `refs/heads/${targetBranch}`;
  const pushResult = yield* runGitCapture(repoRoot, [
    "push",
    "--no-follow-tags",
    verifiedDest.verifiedPushUrl,
    `${verifiedSha}:${targetRef}`,
  ]);
  if (pushResult.exitCode !== 0) {
    return {
      ok: false as const,
      errors: [
        `git push of ${verifiedSha.slice(0, 12)} to "${remote}" (${verifiedDest.verifiedPushUrl}) failed: ${pushResult.stderr.trim() || pushResult.stdout.trim()}`,
      ],
    };
  }
  const trackingRef = `refs/remotes/${remote}/${targetBranch}`;
  const validTrackingRef = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "check-ref-format",
    trackingRef,
  ]);
  if (validTrackingRef.exitCode === 0) {
    yield* runGitCapture(repoRoot, ["update-ref", trackingRef, verifiedSha]).pipe(Effect.ignore);
  }
  return { ok: true as const };
});

const isWorktreeRegistered = Effect.fn("projectHub.mergeTrain.isWorktreeRegistered")(function* (
  repoRoot: string,
  targetWorktreePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "worktree",
    "list",
    "--porcelain",
  ]);
  if (listResult.exitCode !== 0) {
    return {
      ok: false as const,
      registered: true,
      error: listResult.stderr.trim() || `git worktree list exited ${listResult.exitCode}`,
    };
  }
  const normalizedTarget = path.resolve(targetWorktreePath);
  const realTarget = yield* fs
    .realPath(normalizedTarget)
    .pipe(Effect.orElseSucceed(() => normalizedTarget));
  for (const rawLine of listResult.stdout.split(/\r?\n/u)) {
    if (!rawLine.startsWith("worktree ")) continue;
    const entryPath = rawLine.slice("worktree ".length).trim();
    if (entryPath.length === 0) continue;
    const normalizedEntry = path.resolve(entryPath);
    const realEntry = yield* fs
      .realPath(normalizedEntry)
      .pipe(Effect.orElseSucceed(() => normalizedEntry));
    if (
      normalizedEntry === normalizedTarget ||
      normalizedEntry === realTarget ||
      realEntry === normalizedTarget ||
      realEntry === realTarget
    ) {
      return { ok: true as const, registered: true };
    }
  }
  return { ok: true as const, registered: false };
});

const resolveCandidateOid = Effect.fn("projectHub.mergeTrain.resolveCandidateOid")(function* (
  repoRoot: string,
  options: Pick<MergeTrainOptions, "branch" | "commit">,
) {
  if (options.commit !== undefined) {
    const result = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "rev-parse",
      "--verify",
      `${options.commit}^{commit}`,
    ]);
    if (result.exitCode !== 0 || result.stdout.trim().length === 0) {
      return {
        ok: false as const,
        error: `Commit "${options.commit}" could not be resolved: ${result.stderr.trim() || "not found"}`,
      };
    }
    return { ok: true as const, oid: result.stdout.trim() };
  }

  const branchName = options.branch!;
  const localRefResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--verify",
    `refs/heads/${branchName}^{commit}`,
  ]);
  if (localRefResult.exitCode === 0 && localRefResult.stdout.trim().length > 0) {
    return { ok: true as const, oid: localRefResult.stdout.trim() };
  }

  const fallbackResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--verify",
    `${branchName}^{commit}`,
  ]);
  if (fallbackResult.exitCode !== 0 || fallbackResult.stdout.trim().length === 0) {
    return {
      ok: false as const,
      error: `Branch "${branchName}" could not be resolved: ${fallbackResult.stderr.trim() || "not found"}`,
    };
  }
  return { ok: true as const, oid: fallbackResult.stdout.trim() };
});

const auditDiffProtectedPaths = Effect.fn("projectHub.mergeTrain.auditDiffProtectedPaths")(
  function* (cwd: string, revRange: string) {
    const diffResult = yield* runGitCapture(cwd, [
      "--no-optional-locks",
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      revRange,
    ]);
    if (diffResult.exitCode !== 0) {
      return {
        ok: false as const,
        touched: [] as ReadonlyArray<string>,
        error: `Failed to inspect changed paths for ${revRange}: ${diffResult.stderr.trim() || `git diff exited ${diffResult.exitCode}`}`,
      };
    }
    const changedPaths = parseNulSeparatedPaths(diffResult.stdout);
    const touched = findProtectedPaths(changedPaths);
    if (touched.length > 0) {
      return {
        ok: false as const,
        touched,
        error: `Refusing to merge: protected path(s) modified: ${touched.join(", ")}`,
      };
    }
    return { ok: true as const, touched: [] as ReadonlyArray<string> };
  },
);

const runVpStepInWorktree = Effect.fn("projectHub.mergeTrain.runVpStep")(function* (
  worktreePath: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  overrides?: RunMergeTrainOverrides,
) {
  if (overrides?.runVpCheck) {
    return yield* overrides.runVpCheck({ worktreePath, args, env });
  }
  const platform = yield* HostProcess.Platform;
  const [command, commandArgs] = vitePlusCommand(args, platform);
  return yield* runCommandCapture({
    command,
    args: commandArgs,
    cwd: worktreePath,
    env,
  });
});

export const runMergeTrain = Effect.fn("projectHub.mergeTrain.run")(function* (
  options: MergeTrainOptions,
  overrides?: RunMergeTrainOverrides,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const baseEnv = yield* HostProcess.Environment;

  const candidateRef = options.branch ?? options.commit ?? "";
  const requestedRepoDir = path.resolve(workingDirectory, options.repo ?? ".");

  // Shares the enclosing mergeTrain.run span.
  const fail = Effect.fnUntraced(function* (
    errors: ReadonlyArray<string>,
    extra?: Partial<MergeTrainResult>,
  ) {
    for (const message of errors) {
      yield* Console.error(`merge-train: ${message}`);
    }
    return {
      ok: false,
      dryRun: options.dryRun,
      targetBranch: options.target,
      candidateRef,
      errors,
      ...extra,
    } satisfies MergeTrainResult;
  });

  const targetRef = `refs/heads/${options.target}`;

  // 1. Resolve target git repository root.
  const topLevelResult = yield* runGitCapture(requestedRepoDir, [
    "--no-optional-locks",
    "rev-parse",
    "--show-toplevel",
  ]);
  if (topLevelResult.exitCode !== 0 || topLevelResult.stdout.trim().length === 0) {
    return yield* fail([
      `Directory "${requestedRepoDir}" is not inside a git worktree: ${topLevelResult.stderr.trim() || "git rev-parse --show-toplevel failed"}`,
    ]);
  }
  const rawRepoRoot = topLevelResult.stdout.trim();
  const repoRoot = yield* fs
    .realPath(rawRepoRoot)
    .pipe(Effect.orElseSucceed(() => path.resolve(rawRepoRoot)));

  // 2. Verify target checkout state: no in-progress git op, on --target branch, clean working tree.
  const inProgressOps = yield* detectInProgressGitOperation(repoRoot);
  if (inProgressOps.length > 0) {
    return yield* fail(
      [
        `Target repository "${repoRoot}" has an in-progress git operation (${inProgressOps.join(", ")}). Complete or abort it before running merge-train.`,
      ],
      { repoRoot },
    );
  }

  const headRefResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "symbolic-ref",
    "--quiet",
    "HEAD",
  ]);
  const currentHeadRef = headRefResult.exitCode === 0 ? headRefResult.stdout.trim() : "";
  if (currentHeadRef !== targetRef) {
    return yield* fail(
      [
        `Target repository "${repoRoot}" must be checked out on branch "${options.target}" (currently ${currentHeadRef ? `"${currentHeadRef}"` : "detached HEAD"}).`,
      ],
      { repoRoot },
    );
  }

  const preflightDirtiness = yield* inspectWorkingTreeDirtiness(repoRoot);
  if (!preflightDirtiness.ok) {
    return yield* fail([preflightDirtiness.error], { repoRoot });
  }
  if (preflightDirtiness.dirtyLines.length > 0 && !options.allowDirtyTarget) {
    const sample = preflightDirtiness.dirtyLines.slice(0, 5).join("; ");
    return yield* fail(
      [
        `Target checkout "${repoRoot}" has uncommitted changes (${preflightDirtiness.dirtyLines.length} path(s): ${sample}). Clean or stash changes, or pass --allow-dirty-target.`,
      ],
      { repoRoot },
    );
  }

  // 3. Verify remote safety BEFORE mutating anything (unless --skip-push).
  let verifiedPushUrl: string | undefined;
  if (!options.skipPush) {
    const resolvedPush = yield* resolveAndVerifyPushDestination(repoRoot, options.remote);
    if (!resolvedPush.ok) {
      return yield* fail(resolvedPush.errors, { repoRoot });
    }
    verifiedPushUrl = resolvedPush.verifiedPushUrl;
  }

  // 4. Resolve target HEAD and candidate commit OIDs.
  const targetOidResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "rev-parse",
    "--verify",
    `${targetRef}^{commit}`,
  ]);
  if (targetOidResult.exitCode !== 0 || targetOidResult.stdout.trim().length === 0) {
    return yield* fail(
      [
        `Target branch "${options.target}" could not be resolved: ${targetOidResult.stderr.trim() || "not found"}`,
      ],
      { repoRoot },
    );
  }
  const initialTargetOid = targetOidResult.stdout.trim();

  const resolvedCandidate = yield* resolveCandidateOid(repoRoot, options);
  if (!resolvedCandidate.ok) {
    return yield* fail([resolvedCandidate.error], { repoRoot, initialTargetOid });
  }
  const candidateOid = resolvedCandidate.oid;

  // 5. Preflight protected-path audit on candidate diff relative to merge-base with target.
  const preflightProtected = yield* auditDiffProtectedPaths(
    repoRoot,
    `${initialTargetOid}...${candidateOid}`,
  );
  if (!preflightProtected.ok) {
    return yield* fail([preflightProtected.error], {
      repoRoot,
      initialTargetOid,
      candidateOid,
      touchedProtectedPaths: preflightProtected.touched,
    });
  }

  // Check if candidate is already contained in target.
  const ancestorCheck = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "merge-base",
    "--is-ancestor",
    candidateOid,
    initialTargetOid,
  ]);
  const alreadyUpToDate = ancestorCheck.exitCode === 0;

  // 6. Handle --dry-run with zero mutations.
  if (options.dryRun) {
    const siblingParent = resolveMergeTrainWorktreeParent(repoRoot);
    const previewWorktreePath = path.join(siblingParent, ".t3-merge-train-<unique>", "worktree");
    const plannedCommands = planMergeTrainCommands(options, {
      worktreePath: previewWorktreePath,
      candidateOid,
      targetOid: initialTargetOid,
      ...(verifiedPushUrl !== undefined ? { verifiedPushUrl } : {}),
    });

    yield* Console.log("Merge-train dry-run validated (zero mutations performed):");
    yield* Console.log(`  Repo:      ${repoRoot}`);
    yield* Console.log(`  Target:    ${options.target} (${initialTargetOid.slice(0, 12)})`);
    yield* Console.log(`  Candidate: ${candidateRef} (${candidateOid.slice(0, 12)})`);
    yield* Console.log(
      `  Push:      ${options.skipPush ? "skipped (--skip-push)" : `${options.remote}/${options.target} (${verifiedPushUrl})`}`,
    );
    yield* Console.log("  Protected: clean (0 protected paths touched)");
    if (alreadyUpToDate) {
      yield* Console.log(
        options.skipPush
          ? `  Status:    Candidate is already an ancestor of ${options.target}; live run would be a no-op.`
          : `  Status:    Candidate is already an ancestor of ${options.target}; live run would skip rebase/merge and ensure ${options.remote}/${options.target} is pushed.`,
      );
    }
    yield* Console.log("Execution plan:");
    for (const step of plannedCommands) {
      yield* Console.log(`  - ${step.label}: ${formatPlannedCommand(step)}`);
    }

    return {
      ok: true,
      dryRun: true,
      alreadyUpToDate,
      repoRoot,
      targetBranch: options.target,
      candidateRef,
      initialTargetOid,
      candidateOid,
      plannedCommands,
      touchedProtectedPaths: [],
      errors: [],
    } satisfies MergeTrainResult;
  }

  if (alreadyUpToDate) {
    if (options.skipPush) {
      yield* Console.log(
        `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) is already contained in "${options.target}" (${initialTargetOid.slice(0, 12)}). Nothing to merge.`,
      );
      return {
        ok: true,
        dryRun: false,
        alreadyUpToDate: true,
        repoRoot,
        targetBranch: options.target,
        candidateRef,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
        touchedProtectedPaths: [],
        errors: [],
      } satisfies MergeTrainResult;
    }

    if (overrides?.onBeforePush) {
      yield* overrides.onBeforePush();
    }

    const reVerifiedPush = yield* resolveAndVerifyPushDestination(
      repoRoot,
      options.remote,
      verifiedPushUrl,
    );
    if (!reVerifiedPush.ok) {
      return yield* fail(reVerifiedPush.errors, {
        repoRoot,
        alreadyUpToDate: true,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
      });
    }

    const lsRemoteResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "ls-remote",
      "--heads",
      reVerifiedPush.verifiedPushUrl,
      targetRef,
    ]);
    if (lsRemoteResult.exitCode !== 0) {
      return yield* fail(
        [
          `Candidate "${candidateRef}" is already in "${options.target}" (${initialTargetOid.slice(0, 12)}), but failed to inspect remote "${options.remote}" (${reVerifiedPush.verifiedPushUrl}): ${lsRemoteResult.stderr.trim() || lsRemoteResult.stdout.trim() || `git ls-remote exited ${lsRemoteResult.exitCode}`}`,
        ],
        {
          repoRoot,
          alreadyUpToDate: true,
          initialTargetOid,
          candidateOid,
          verifiedSha: initialTargetOid,
          pushed: false,
        },
      );
    }

    const remoteTargetOid = parseRemoteBranchOid(lsRemoteResult.stdout, options.target);
    if (remoteTargetOid === initialTargetOid) {
      yield* Console.log(
        `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) is already contained in "${options.target}" and synced on ${options.remote}/${options.target} (${initialTargetOid.slice(0, 12)}).`,
      );
      return {
        ok: true,
        dryRun: false,
        alreadyUpToDate: true,
        repoRoot,
        targetBranch: options.target,
        candidateRef,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
        touchedProtectedPaths: [],
        errors: [],
      } satisfies MergeTrainResult;
    }

    const pushOutcome = yield* pushVerifiedOid(
      repoRoot,
      options.remote,
      options.target,
      initialTargetOid,
      reVerifiedPush.verifiedPushUrl,
    );
    if (!pushOutcome.ok) {
      return yield* fail(pushOutcome.errors, {
        repoRoot,
        alreadyUpToDate: true,
        initialTargetOid,
        candidateOid,
        verifiedSha: initialTargetOid,
        pushed: false,
      });
    }

    yield* Console.log(
      `Candidate "${candidateRef}" (${candidateOid.slice(0, 12)}) was already contained in "${options.target}"; pushed ${initialTargetOid.slice(0, 12)} to ${options.remote}/${options.target}.`,
    );
    return {
      ok: true,
      dryRun: false,
      alreadyUpToDate: true,
      repoRoot,
      targetBranch: options.target,
      candidateRef,
      initialTargetOid,
      candidateOid,
      verifiedSha: initialTargetOid,
      pushed: true,
      touchedProtectedPaths: [],
      errors: [],
    } satisfies MergeTrainResult;
  }

  // 7. Create isolated sibling worktree next to repoRoot (NOT /tmp).
  const siblingParent = resolveMergeTrainWorktreeParent(repoRoot);
  const tempWorktreeContainer = yield* fs.makeTempDirectory({
    directory: siblingParent,
    prefix: ".t3-merge-train-",
  });
  const worktreePath = path.join(tempWorktreeContainer, "worktree");
  let worktreeCleanedUp = false;

  const cleanupWorktree = Effect.gen(function* () {
    if (options.keepWorktree) {
      yield* Console.log(`Keeping isolated worktree at ${worktreePath} (--keep-worktree).`);
      return;
    }
    const worktreeExistsBefore = yield* fs
      .exists(worktreePath)
      .pipe(Effect.orElseSucceed(() => true));
    const registrationBefore = yield* isWorktreeRegistered(repoRoot, worktreePath).pipe(
      Effect.orElseSucceed(() => ({ ok: false as const, registered: true, error: "unknown" })),
    );

    if (worktreeExistsBefore) {
      const worktreeInProgress = yield* detectInProgressGitOperation(worktreePath).pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      );
      if (
        worktreeInProgress.some((marker) => marker.includes("rebase") || marker === "REBASE_HEAD")
      ) {
        yield* runGitCapture(worktreePath, ["rebase", "--abort"]).pipe(Effect.ignore);
      }
    }

    let removeCommandFailed = false;
    if (worktreeExistsBefore || registrationBefore.registered || !registrationBefore.ok) {
      const removeResult = yield* runGitCapture(repoRoot, [
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ]).pipe(
        Effect.orElseSucceed(() => ({
          exitCode: 1,
          stdout: "",
          stderr: "git worktree remove failed to spawn",
        })),
      );
      if (removeResult.exitCode !== 0) {
        removeCommandFailed = true;
      }
      yield* runGitCapture(repoRoot, ["worktree", "prune"]).pipe(Effect.ignore);
    }

    const containerExistsMid = yield* fs
      .exists(tempWorktreeContainer)
      .pipe(Effect.orElseSucceed(() => true));
    if (containerExistsMid) {
      yield* fs.remove(tempWorktreeContainer, { recursive: true, force: true }).pipe(Effect.ignore);
    }

    if (removeCommandFailed) {
      yield* runGitCapture(repoRoot, ["worktree", "prune"]).pipe(Effect.ignore);
    }

    const [containerExistsAfter, worktreeExistsAfter, registrationAfter] = yield* Effect.all(
      [
        fs.exists(tempWorktreeContainer).pipe(Effect.orElseSucceed(() => true)),
        fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)),
        isWorktreeRegistered(repoRoot, worktreePath).pipe(
          Effect.orElseSucceed(() => ({ ok: false as const, registered: true, error: "unknown" })),
        ),
      ],
      { concurrency: 3 },
    );
    worktreeCleanedUp =
      !containerExistsAfter &&
      !worktreeExistsAfter &&
      registrationAfter.ok &&
      !registrationAfter.registered;
    if (!worktreeCleanedUp) {
      yield* Console.error(
        `merge-train: Failed to completely clean up isolated worktree "${worktreePath}" (containerExists=${containerExistsAfter}, worktreeExists=${worktreeExistsAfter}, registered=${registrationAfter.registered}).`,
      );
    }
  });

  const executeInIsolatedWorktree = Effect.gen(function* () {
    const addResult = yield* runGitCapture(repoRoot, [
      "worktree",
      "add",
      "--detach",
      worktreePath,
      candidateOid,
    ]);
    if (addResult.exitCode !== 0) {
      return yield* fail(
        [
          `Failed to create isolated sibling worktree at "${worktreePath}": ${addResult.stderr.trim() || addResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, worktreePath },
      );
    }

    // 8. Rebase candidate onto target HEAD inside isolated worktree.
    const rebaseResult = yield* runGitCapture(worktreePath, [
      "rebase",
      "--no-update-refs",
      initialTargetOid,
    ]);
    if (rebaseResult.exitCode !== 0) {
      const conflictListResult = yield* runGitCapture(worktreePath, [
        "--no-optional-locks",
        "diff",
        "--name-only",
        "--diff-filter=U",
        "-z",
      ]);
      const conflicts = parseNulSeparatedPaths(conflictListResult.stdout);
      yield* runGitCapture(worktreePath, ["rebase", "--abort"]).pipe(Effect.ignore);
      const conflictSummary =
        conflicts.length > 0
          ? `Conflicted file(s): ${conflicts.join(", ")}.`
          : rebaseResult.stderr.trim() || rebaseResult.stdout.trim() || "Rebase failed.";
      return yield* fail(
        [
          `Rebase of "${candidateRef}" onto "${options.target}" (${initialTargetOid.slice(0, 12)}) conflicted and was cleanly aborted. ${conflictSummary}`,
        ],
        {
          repoRoot,
          initialTargetOid,
          candidateOid,
          worktreePath,
          conflicts,
        },
      );
    }

    const verifiedShaResult = yield* runGitCapture(worktreePath, [
      "--no-optional-locks",
      "rev-parse",
      "HEAD",
    ]);
    if (verifiedShaResult.exitCode !== 0 || verifiedShaResult.stdout.trim().length === 0) {
      return yield* fail(
        [
          `Failed to resolve rebased HEAD inside isolated worktree: ${verifiedShaResult.stderr.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, worktreePath },
      );
    }
    const verifiedSha = verifiedShaResult.stdout.trim();

    // 9. Audit protected paths on actual rebased commits (target..HEAD).
    const postRebaseProtected = yield* auditDiffProtectedPaths(
      worktreePath,
      `${initialTargetOid}..HEAD`,
    );
    if (!postRebaseProtected.ok) {
      return yield* fail([postRebaseProtected.error], {
        repoRoot,
        initialTargetOid,
        candidateOid,
        verifiedSha,
        worktreePath,
        touchedProtectedPaths: postRebaseProtected.touched,
      });
    }

    // 10. Run git diff --check <target>..HEAD inside isolated worktree.
    const diffCheckResult = yield* runGitCapture(worktreePath, [
      "--no-optional-locks",
      "diff",
      "--check",
      `${initialTargetOid}..HEAD`,
    ]);
    if (diffCheckResult.exitCode !== 0) {
      const detail = diffCheckResult.stdout.trim() || diffCheckResult.stderr.trim();
      return yield* fail(
        [`git diff --check ${initialTargetOid.slice(0, 12)}..HEAD failed: ${detail}`],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    // 11. Run sanitized vp checks inside isolated worktree.
    const checkEnv = buildMergeTrainCheckEnv(baseEnv);

    if (!overrides?.runVpCheck) {
      const [hasPkgJson, hasLockfile, hasNodeModules] = yield* Effect.all(
        [
          fs.exists(path.join(worktreePath, "package.json")),
          fs.exists(path.join(worktreePath, "pnpm-lock.yaml")),
          fs.exists(path.join(worktreePath, "node_modules")),
        ],
        { concurrency: 3 },
      );
      if (hasPkgJson && hasLockfile && !hasNodeModules) {
        const installResult = yield* runVpStepInWorktree(
          worktreePath,
          ["i", "--frozen-lockfile"],
          checkEnv,
        );
        if (installResult.exitCode !== 0) {
          return yield* fail(
            [
              `vp i --frozen-lockfile failed in isolated worktree: ${installResult.stderr.trim() || installResult.stdout.trim()}`,
            ],
            { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
          );
        }
      }
    }

    if (!options.skipI18n) {
      const i18nResult = yield* runVpStepInWorktree(
        worktreePath,
        ["run", "i18n:check"],
        checkEnv,
        overrides,
      );
      if (i18nResult.exitCode !== 0) {
        return yield* fail(
          [
            `vp run i18n:check failed in isolated worktree: ${i18nResult.stderr.trim() || i18nResult.stdout.trim()}`,
          ],
          { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
        );
      }
    }

    const checkChangedResult = yield* runVpStepInWorktree(
      worktreePath,
      ["run", "check:changed", initialTargetOid],
      checkEnv,
      overrides,
    );
    if (checkChangedResult.exitCode !== 0) {
      return yield* fail(
        [
          `vp run check:changed ${initialTargetOid.slice(0, 12)} failed in isolated worktree: ${checkChangedResult.stderr.trim() || checkChangedResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    // 12. TOCTOU re-verification before atomic fast-forward landing.
    if (overrides?.onBeforeMerge) {
      yield* overrides.onBeforeMerge();
    }

    const postHeadRefResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    const postHeadRef = postHeadRefResult.exitCode === 0 ? postHeadRefResult.stdout.trim() : "";
    if (postHeadRef !== targetRef) {
      return yield* fail(
        [
          `Target repository switched branches while checks ran (expected "${targetRef}", found ${postHeadRef ? `"${postHeadRef}"` : "detached HEAD"}). Aborting merge.`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    if (!options.allowDirtyTarget) {
      const postDirtiness = yield* inspectWorkingTreeDirtiness(repoRoot);
      if (!postDirtiness.ok) {
        return yield* fail([postDirtiness.error], {
          repoRoot,
          initialTargetOid,
          candidateOid,
          verifiedSha,
          worktreePath,
        });
      }
      if (postDirtiness.dirtyLines.length > 0) {
        return yield* fail(
          [
            `Target checkout became dirty while checks ran (${postDirtiness.dirtyLines.length} path(s)). Aborting merge.`,
          ],
          { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
        );
      }
    }

    const postTargetOidResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "rev-parse",
      "--verify",
      `${targetRef}^{commit}`,
    ]);
    const currentTargetOid =
      postTargetOidResult.exitCode === 0 ? postTargetOidResult.stdout.trim() : "";
    if (currentTargetOid !== initialTargetOid) {
      return yield* fail(
        [
          `TOCTOU abort: target branch "${options.target}" moved while checks ran (expected ${initialTargetOid}, found ${currentTargetOid || "unresolved"}). Re-run merge-train to rebase onto the latest target HEAD.`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    if (!options.skipPush) {
      const preMergePushCheck = yield* resolveAndVerifyPushDestination(
        repoRoot,
        options.remote,
        verifiedPushUrl,
      );
      if (!preMergePushCheck.ok) {
        return yield* fail(preMergePushCheck.errors, {
          repoRoot,
          initialTargetOid,
          candidateOid,
          verifiedSha,
          worktreePath,
        });
      }
    }

    // 13. Atomically advance named target ref bound to initialTargetOid, then update index + worktree.
    const dryReadTreeResult = yield* runGitCapture(repoRoot, [
      "read-tree",
      "-m",
      "-u",
      "-n",
      initialTargetOid,
      verifiedSha,
    ]);
    if (dryReadTreeResult.exitCode !== 0) {
      return yield* fail(
        [
          `Target working tree cannot cleanly fast-forward from ${initialTargetOid.slice(0, 12)} to ${verifiedSha.slice(0, 12)}: ${dryReadTreeResult.stderr.trim() || dryReadTreeResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    const updateRefResult = yield* runGitCapture(repoRoot, [
      "update-ref",
      "-m",
      `merge-train: fast-forward ${options.target} to ${verifiedSha.slice(0, 12)}`,
      targetRef,
      verifiedSha,
      initialTargetOid,
    ]);
    if (updateRefResult.exitCode !== 0) {
      return yield* fail(
        [
          `TOCTOU abort: atomic ref update of ${targetRef} from ${initialTargetOid.slice(0, 12)} to ${verifiedSha.slice(0, 12)} failed: ${updateRefResult.stderr.trim() || updateRefResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    const rollbackTargetRef = runGitCapture(repoRoot, [
      "update-ref",
      "-m",
      `merge-train: rollback ${options.target} to ${initialTargetOid.slice(0, 12)}`,
      targetRef,
      initialTargetOid,
      verifiedSha,
    ]).pipe(Effect.ignore);

    const postUpdateHeadResult = yield* runGitCapture(repoRoot, [
      "--no-optional-locks",
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    const postUpdateHead =
      postUpdateHeadResult.exitCode === 0 ? postUpdateHeadResult.stdout.trim() : "";
    if (postUpdateHead !== targetRef) {
      yield* rollbackTargetRef;
      return yield* fail(
        [
          `Target repository switched branches during atomic update (expected "${targetRef}", found ${postUpdateHead ? `"${postUpdateHead}"` : "detached HEAD"}). Rolled back ${targetRef}.`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    const applyReadTreeResult = yield* runGitCapture(repoRoot, [
      "read-tree",
      "-m",
      "-u",
      initialTargetOid,
      verifiedSha,
    ]);
    if (applyReadTreeResult.exitCode !== 0) {
      yield* rollbackTargetRef;
      return yield* fail(
        [
          `Failed to update target index and working tree to ${verifiedSha.slice(0, 12)} (rolled back ${targetRef}): ${applyReadTreeResult.stderr.trim() || applyReadTreeResult.stdout.trim()}`,
        ],
        { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath },
      );
    }

    // 14. Push exact verified OID directly to verified fork destination unless --skip-push.
    let pushed = false;
    if (!options.skipPush) {
      if (overrides?.onBeforePush) {
        yield* overrides.onBeforePush();
      }
      const pushOutcome = yield* pushVerifiedOid(
        repoRoot,
        options.remote,
        options.target,
        verifiedSha,
        verifiedPushUrl!,
      );
      if (!pushOutcome.ok) {
        return yield* fail(
          [
            `Merged locally to ${verifiedSha.slice(0, 12)}, but push failed: ${pushOutcome.errors.join("; ")}`,
          ],
          { repoRoot, initialTargetOid, candidateOid, verifiedSha, worktreePath, pushed: false },
        );
      }
      pushed = true;
    }

    yield* Console.log(
      `Merged "${candidateRef}" onto "${options.target}" at ${verifiedSha.slice(0, 12)}${pushed ? ` and pushed to ${options.remote}/${options.target}` : " (push skipped)"}.`,
    );

    return {
      ok: true,
      dryRun: false,
      alreadyUpToDate: false,
      repoRoot,
      targetBranch: options.target,
      candidateRef,
      initialTargetOid,
      candidateOid,
      verifiedSha,
      worktreePath,
      pushed,
      touchedProtectedPaths: [],
      errors: [],
    } satisfies MergeTrainResult;
  });

  const outcome = yield* executeInIsolatedWorktree.pipe(Effect.ensuring(cleanupWorktree));
  return {
    ...outcome,
    worktreeCleanedUp,
  } satisfies MergeTrainResult;
});

const main = Effect.fn("projectHub.mergeTrain.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseMergeTrainArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatMergeTrainHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`merge-train: ${parsed.message}`);
    yield* Console.error(formatMergeTrainHelp());
    process.exitCode = 1;
    return;
  }
  const result = yield* runMergeTrain(parsed.options);
  if (!result.ok) {
    process.exitCode = 1;
  }
});

if (import.meta.main) {
  main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
