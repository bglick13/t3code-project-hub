#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { vitePlusCommand } from "../check-changed-command.ts";
import {
  buildSanitizedCheckEnv,
  evaluateRemoteSafety,
  formatPlannedCommand,
  inspectGitRemotes,
  resolveRepoRoot,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  type PlannedCommand,
} from "./fork-safety.ts";

export interface SyncUpstreamOptions {
  readonly dryRun: boolean;
  readonly push: boolean;
  readonly runChecks: boolean;
  readonly fetchUpstream: boolean;
  readonly forceInstall: boolean;
  readonly branch: string;
  readonly mainBranch: string;
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly forkRemote: string;
}

export type ParseSyncArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: SyncUpstreamOptions }
  | { readonly kind: "error"; readonly message: string };

export interface BehindAheadCounts {
  readonly behind: number;
  readonly ahead: number;
}

export interface RehearsalOutcome {
  readonly ok: boolean;
  readonly behind: number;
  readonly ahead: number;
  readonly conflicts: ReadonlyArray<string>;
  readonly elapsedMs: number;
  readonly detail?: string;
}

const DEFAULT_SYNC_OPTIONS: SyncUpstreamOptions = {
  dryRun: false,
  push: false,
  runChecks: true,
  fetchUpstream: true,
  forceInstall: false,
  branch: "feat/project-hub",
  mainBranch: "main",
  upstreamRemote: "origin",
  upstreamBranch: "main",
  forkRemote: "fork",
};

export function formatSyncUpstreamHelp(): string {
  return [
    "Usage: node scripts/projectHub/sync-upstream.ts [options]",
    "",
    "Sync personal fork branch against upstream pingdotgg/t3code main.",
    "",
    "Options:",
    "  --dry-run                  Rehearse `git rebase origin/main` in a temporary worktree",
    "                             next to the repo root, report behind/ahead/conflicts/time,",
    "                             and clean up without modifying local branches.",
    "  --push                     Push updated main and --force-with-lease branch to fork",
    '                             (refuses if origin pushurl is not "DISABLED").',
    "  --check                    Run i18n:check and sanitized check:changed (default in live mode).",
    "  --skip-checks, --no-check  Skip verification checks after rebase.",
    "  --no-fetch                 Skip `git fetch <upstream-remote>` (use local remote-tracking refs).",
    "  --install                  Always run `vp i --frozen-lockfile` after rebase.",
    "  --branch <name>            Integration branch to rebase (default: feat/project-hub).",
    "  --main-branch <name>       Local mirror branch (default: main).",
    "  --upstream-remote <name>   Read-only upstream remote (default: origin).",
    "  --upstream-branch <name>   Upstream base branch (default: main).",
    "  --fork-remote <name>       Private personal fork remote (default: fork).",
    "  -h, --help                 Show this help.",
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

export function parseSyncUpstreamArgs(argv: ReadonlyArray<string>): ParseSyncArgsResult {
  let dryRun = DEFAULT_SYNC_OPTIONS.dryRun;
  let push = DEFAULT_SYNC_OPTIONS.push;
  let runChecks = DEFAULT_SYNC_OPTIONS.runChecks;
  let fetchUpstream = DEFAULT_SYNC_OPTIONS.fetchUpstream;
  let forceInstall = DEFAULT_SYNC_OPTIONS.forceInstall;
  let branch = DEFAULT_SYNC_OPTIONS.branch;
  let mainBranch = DEFAULT_SYNC_OPTIONS.mainBranch;
  let upstreamRemote = DEFAULT_SYNC_OPTIONS.upstreamRemote;
  let upstreamBranch = DEFAULT_SYNC_OPTIONS.upstreamBranch;
  let forkRemote = DEFAULT_SYNC_OPTIONS.forkRemote;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--push") {
      push = true;
      continue;
    }
    if (arg === "--check") {
      runChecks = true;
      continue;
    }
    if (arg === "--skip-checks" || arg === "--no-check") {
      runChecks = false;
      continue;
    }
    if (arg === "--no-fetch") {
      fetchUpstream = false;
      continue;
    }
    if (arg === "--install") {
      forceInstall = true;
      continue;
    }
    if (
      arg === "--branch" ||
      arg === "--main-branch" ||
      arg === "--upstream-remote" ||
      arg === "--upstream-branch" ||
      arg === "--fork-remote"
    ) {
      const next = readFlagValue(argv, index, arg);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      if (arg === "--branch") branch = next.value;
      else if (arg === "--main-branch") mainBranch = next.value;
      else if (arg === "--upstream-remote") upstreamRemote = next.value;
      else if (arg === "--upstream-branch") upstreamBranch = next.value;
      else forkRemote = next.value;
      continue;
    }
    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  return {
    kind: "options",
    options: {
      dryRun,
      push,
      runChecks,
      fetchUpstream,
      forceInstall,
      branch,
      mainBranch,
      upstreamRemote,
      upstreamBranch,
      forkRemote,
    },
  };
}

export function parseBehindAheadCounts(stdout: string): BehindAheadCounts | undefined {
  const parts = stdout.trim().split(/\s+/u);
  if (parts.length !== 2) return undefined;
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isInteger(behind) || !Number.isInteger(ahead) || behind < 0 || ahead < 0) {
    return undefined;
  }
  return { behind, ahead };
}

export function resolveRehearsalWorktreePath(repoRoot: string, suffix: string): string {
  const normalizedRoot = repoRoot.replace(/[/\\]+$/u, "");
  const lastSep = Math.max(normalizedRoot.lastIndexOf("/"), normalizedRoot.lastIndexOf("\\"));
  const parentDir = lastSep > 0 ? normalizedRoot.slice(0, lastSep) : ".";
  const sep = normalizedRoot.includes("\\") && !normalizedRoot.includes("/") ? "\\" : "/";
  const safeSuffix = suffix.replace(/[^A-Za-z0-9._-]+/gu, "-");
  return `${parentDir}${sep}.t3-sync-rehearsal-${safeSuffix}`;
}

export function planSyncCommands(
  options: SyncUpstreamOptions,
  context: {
    readonly currentBranch: string;
    readonly lockfileChanged?: boolean;
    readonly rehearsalDir?: string;
  },
): ReadonlyArray<PlannedCommand> {
  const upstreamRef = `${options.upstreamRemote}/${options.upstreamBranch}`;
  const commands: Array<PlannedCommand> = [];

  if (options.fetchUpstream) {
    commands.push({
      label: "Fetch upstream",
      command: "git",
      args: ["fetch", options.upstreamRemote],
    });
  }

  if (options.dryRun) {
    const worktreeDir = context.rehearsalDir ?? "../.t3-sync-rehearsal-<timestamp>";
    commands.push(
      {
        label: "Create detached rehearsal worktree",
        command: "git",
        args: ["worktree", "add", "--detach", worktreeDir, options.branch],
      },
      {
        label: "Rehearse rebase in temporary worktree",
        command: "git",
        args: ["-C", worktreeDir, "rebase", upstreamRef],
      },
      {
        label: "Clean up temporary worktree",
        command: "git",
        args: ["worktree", "remove", "--force", worktreeDir],
      },
    );
    return commands;
  }

  if (context.currentBranch === options.mainBranch) {
    commands.push({
      label: `Fast-forward ${options.mainBranch}`,
      command: "git",
      args: ["merge", "--ff-only", upstreamRef],
    });
  } else {
    commands.push({
      label: `Fast-forward ${options.mainBranch}`,
      command: "git",
      args: ["fetch", ".", `${upstreamRef}:${options.mainBranch}`],
    });
  }

  if (context.currentBranch !== options.branch) {
    commands.push({
      label: `Checkout ${options.branch}`,
      command: "git",
      args: ["checkout", options.branch],
    });
  }

  commands.push({
    label: `Rebase ${options.branch} onto ${upstreamRef}`,
    command: "git",
    args: ["rebase", upstreamRef],
  });

  if (options.forceInstall || context.lockfileChanged) {
    commands.push({
      label: "Sync workspace dependencies",
      command: "vp",
      args: ["i", "--frozen-lockfile"],
    });
  }

  if (options.runChecks) {
    commands.push(
      {
        label: "Verify i18n catalogs",
        command: "vp",
        args: ["run", "i18n:check"],
      },
      {
        label: "Verify changed files",
        command: "vp",
        args: ["run", "check:changed"],
        unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      },
    );
  }

  if (options.push) {
    commands.push(
      {
        label: `Push ${options.mainBranch} to ${options.forkRemote}`,
        command: "git",
        args: ["push", options.forkRemote, options.mainBranch],
      },
      {
        label: `Push ${options.branch} to ${options.forkRemote}`,
        command: "git",
        args: ["push", "--force-with-lease", options.forkRemote, options.branch],
      },
    );
  }

  return commands;
}

export const rehearseRebaseInTempWorktree = Effect.fn("projectHub.rehearseRebaseInTempWorktree")(
  function* (options: {
    readonly repoRoot: string;
    readonly branch: string;
    readonly upstreamRef: string;
    readonly suffix?: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const startedMs = yield* Clock.currentTimeMillis;
    const countResult = yield* runGitCapture(options.repoRoot, [
      "rev-list",
      "--left-right",
      "--count",
      `${options.upstreamRef}...${options.branch}`,
    ]);
    if (countResult.exitCode !== 0) {
      return {
        ok: false,
        behind: 0,
        ahead: 0,
        conflicts: [],
        elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
        detail:
          countResult.stderr.trim() ||
          `Failed to inspect ${options.upstreamRef}...${options.branch}.`,
      } satisfies RehearsalOutcome;
    }

    const counts = parseBehindAheadCounts(countResult.stdout) ?? { behind: 0, ahead: 0 };
    const rehearsalDir = resolveRehearsalWorktreePath(
      options.repoRoot,
      options.suffix ?? `${startedMs}-${process.pid}`,
    );

    const cleanup = Effect.gen(function* () {
      yield* runGitCapture(options.repoRoot, ["worktree", "remove", "--force", rehearsalDir]).pipe(
        Effect.ignore,
      );
      yield* fs.remove(rehearsalDir, { recursive: true, force: true }).pipe(Effect.ignore);
      yield* runGitCapture(options.repoRoot, ["worktree", "prune"]).pipe(Effect.ignore);
    });

    return yield* Effect.acquireUseRelease(
      runGitCapture(options.repoRoot, [
        "worktree",
        "add",
        "--detach",
        rehearsalDir,
        options.branch,
      ]),
      (addResult) =>
        Effect.gen(function* () {
          if (addResult.exitCode !== 0) {
            return {
              ok: false,
              behind: counts.behind,
              ahead: counts.ahead,
              conflicts: [],
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
              detail: addResult.stderr.trim() || "Failed to create temporary rehearsal worktree.",
            } satisfies RehearsalOutcome;
          }

          const rebaseResult = yield* runGitCapture(rehearsalDir, ["rebase", options.upstreamRef]);
          if (rebaseResult.exitCode === 0) {
            return {
              ok: true,
              behind: counts.behind,
              ahead: counts.ahead,
              conflicts: [],
              elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
            } satisfies RehearsalOutcome;
          }

          const conflictResult = yield* runGitCapture(rehearsalDir, [
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]);
          const conflicts = conflictResult.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
          yield* runGitCapture(rehearsalDir, ["rebase", "--abort"]).pipe(Effect.ignore);

          return {
            ok: false,
            behind: counts.behind,
            ahead: counts.ahead,
            conflicts,
            elapsedMs: (yield* Clock.currentTimeMillis) - startedMs,
            detail: rebaseResult.stderr.trim() || rebaseResult.stdout.trim(),
          } satisfies RehearsalOutcome;
        }),
      () => cleanup,
    );
  },
);

const runVpStep = Effect.fn("projectHub.syncUpstream.runVpStep")(function* (
  repoRoot: string,
  args: ReadonlyArray<string>,
  unsetEnv?: ReadonlyArray<string>,
) {
  const platform = yield* HostProcess.Platform;
  const baseEnv = yield* HostProcess.Environment;
  const [command, commandArgs] = vitePlusCommand(args, platform);
  const env = unsetEnv ? buildSanitizedCheckEnv(baseEnv, unsetEnv) : undefined;
  return yield* runCommandCapture({
    command,
    args: commandArgs,
    cwd: repoRoot,
    ...(env ? { env } : {}),
  });
});

export const runSyncUpstream = Effect.fn("projectHub.runSyncUpstream")(function* (
  options: SyncUpstreamOptions,
  repoRootOverride?: string,
) {
  const path = yield* Path.Path;
  const repoRoot = repoRootOverride ? path.resolve(repoRootOverride) : yield* resolveRepoRoot();
  const upstreamRef = `${options.upstreamRemote}/${options.upstreamBranch}`;

  const remotes = yield* inspectGitRemotes(repoRoot, options.upstreamRemote, options.forkRemote);
  const remoteSafety = evaluateRemoteSafety({
    upstreamRemote: options.upstreamRemote,
    upstreamFetchUrl: remotes.upstreamFetchUrl,
    upstreamPushUrl: remotes.upstreamPushUrl,
    forkRemote: options.forkRemote,
    forkPushUrl: remotes.forkPushUrl,
    requireForkRemote: options.push,
  });

  for (const warning of remoteSafety.warnings) {
    yield* Console.warn(`WARN: ${warning}`);
  }

  if (options.push && !remoteSafety.ok) {
    for (const error of remoteSafety.errors) {
      yield* Console.error(`ERROR: ${error}`);
    }
    return false;
  }

  if (!remoteSafety.ok) {
    for (const error of remoteSafety.errors) {
      yield* Console.warn(`SAFETY WARNING: ${error}`);
    }
  }

  if (options.fetchUpstream) {
    yield* Console.log(`> git fetch ${options.upstreamRemote}`);
    const fetchResult = yield* runGitCapture(repoRoot, ["fetch", options.upstreamRemote]);
    if (fetchResult.exitCode !== 0) {
      yield* Console.error(fetchResult.stderr.trim() || "git fetch failed.");
      return false;
    }
  }

  const branchResult = yield* runGitCapture(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "";

  if (options.dryRun) {
    const rehearsal = yield* rehearseRebaseInTempWorktree({
      repoRoot,
      branch: options.branch,
      upstreamRef,
    });
    const elapsedSeconds = (rehearsal.elapsedMs / 1000).toFixed(2);
    yield* Console.log("");
    yield* Console.log("sync-upstream dry-run summary");
    yield* Console.log(`  branch:        ${options.branch}`);
    yield* Console.log(`  upstream:      ${upstreamRef}`);
    yield* Console.log(`  behind/ahead:  ${rehearsal.behind} behind, ${rehearsal.ahead} ahead`);
    yield* Console.log(`  remote safety: ${remoteSafety.ok ? "PASS" : "WARN (fix before --push)"}`);
    yield* Console.log(
      `  rebase check:  ${rehearsal.ok ? "CLEAN" : "CONFLICTS / FAILED"} (${elapsedSeconds}s)`,
    );
    if (rehearsal.conflicts.length > 0) {
      yield* Console.log("  conflicts:");
      for (const file of rehearsal.conflicts) {
        yield* Console.log(`    - ${file}`);
      }
    } else if (!rehearsal.ok && rehearsal.detail) {
      yield* Console.error(`  detail:        ${rehearsal.detail}`);
    }

    const livePlan = planSyncCommands({ ...options, dryRun: false }, { currentBranch });
    yield* Console.log("  planned live commands:");
    for (const step of livePlan) {
      yield* Console.log(`    $ ${formatPlannedCommand(step)}`);
    }
    return rehearsal.ok;
  }

  const statusResult = yield* runGitCapture(repoRoot, ["status", "--porcelain"]);
  if (statusResult.exitCode !== 0) {
    yield* Console.error(statusResult.stderr.trim() || "Failed to read git status.");
    return false;
  }
  if (statusResult.stdout.trim().length > 0) {
    yield* Console.error(
      "Working tree has uncommitted changes. Commit, stash, or run --dry-run first.",
    );
    return false;
  }

  const countResult = yield* runGitCapture(repoRoot, [
    "rev-list",
    "--left-right",
    "--count",
    `${upstreamRef}...${options.branch}`,
  ]);
  const counts = parseBehindAheadCounts(countResult.stdout);
  if (counts) {
    yield* Console.log(
      `Rebasing ${options.branch} onto ${upstreamRef} (${counts.behind} behind, ${counts.ahead} ahead)...`,
    );
  }

  const ffStep =
    currentBranch === options.mainBranch
      ? ["merge", "--ff-only", upstreamRef]
      : ["fetch", ".", `${upstreamRef}:${options.mainBranch}`];
  yield* Console.log(`> git ${ffStep.join(" ")}`);
  const ffResult = yield* runGitCapture(repoRoot, ffStep);
  if (ffResult.exitCode !== 0) {
    yield* Console.error(ffResult.stderr.trim() || `Failed to fast-forward ${options.mainBranch}.`);
    return false;
  }

  if (currentBranch !== options.branch) {
    yield* Console.log(`> git checkout ${options.branch}`);
    const checkoutResult = yield* runGitCapture(repoRoot, ["checkout", options.branch]);
    if (checkoutResult.exitCode !== 0) {
      yield* Console.error(checkoutResult.stderr.trim() || `Failed to checkout ${options.branch}.`);
      return false;
    }
  }

  const preLockfile = yield* runGitCapture(repoRoot, ["rev-parse", "HEAD:pnpm-lock.yaml"]);

  yield* Console.log(`> git rebase ${upstreamRef}`);
  const rebaseStart = yield* Clock.currentTimeMillis;
  const rebaseResult = yield* runGitCapture(repoRoot, ["rebase", upstreamRef]);
  if (rebaseResult.exitCode !== 0) {
    yield* Console.error(rebaseResult.stderr.trim() || rebaseResult.stdout.trim());
    yield* Console.error(
      "Rebase paused or failed. Resolve conflicts and run `git rebase --continue`, or abort with `git rebase --abort`.",
    );
    return false;
  }
  const rebaseElapsed = (((yield* Clock.currentTimeMillis) - rebaseStart) / 1000).toFixed(2);
  yield* Console.log(`Rebase completed in ${rebaseElapsed}s.`);

  const postLockfile = yield* runGitCapture(repoRoot, ["rev-parse", "HEAD:pnpm-lock.yaml"]);
  const lockfileChanged =
    preLockfile.exitCode === 0 &&
    postLockfile.exitCode === 0 &&
    preLockfile.stdout.trim() !== postLockfile.stdout.trim();

  if (options.forceInstall || lockfileChanged) {
    yield* Console.log("> vp i --frozen-lockfile");
    const installResult = yield* runVpStep(repoRoot, ["i", "--frozen-lockfile"]);
    if (installResult.exitCode !== 0) {
      yield* Console.error(installResult.stderr.trim() || installResult.stdout.trim());
      return false;
    }
  }

  if (options.runChecks) {
    yield* Console.log("> vp run i18n:check");
    const i18nResult = yield* runVpStep(repoRoot, ["run", "i18n:check"]);
    if (i18nResult.stdout.trim()) yield* Console.log(i18nResult.stdout.trimEnd());
    if (i18nResult.exitCode !== 0) {
      yield* Console.error(i18nResult.stderr.trim() || "i18n:check failed.");
      return false;
    }

    yield* Console.log(
      `> ${formatPlannedCommand({
        label: "Verify changed files",
        command: "vp",
        args: ["run", "check:changed"],
        unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      })}`,
    );
    const checkResult = yield* runVpStep(
      repoRoot,
      ["run", "check:changed"],
      SENSITIVE_CHECK_ENV_VARS,
    );
    if (checkResult.stdout.trim()) yield* Console.log(checkResult.stdout.trimEnd());
    if (checkResult.exitCode !== 0) {
      yield* Console.error(checkResult.stderr.trim() || "check:changed failed.");
      return false;
    }
  }

  if (options.push) {
    const pushMainArgs = ["push", options.forkRemote, options.mainBranch];
    yield* Console.log(`> git ${pushMainArgs.join(" ")}`);
    const pushMainResult = yield* runGitCapture(repoRoot, pushMainArgs);
    if (pushMainResult.exitCode !== 0) {
      yield* Console.error(pushMainResult.stderr.trim() || "Failed to push main to fork.");
      return false;
    }

    const pushBranchArgs = ["push", "--force-with-lease", options.forkRemote, options.branch];
    yield* Console.log(`> git ${pushBranchArgs.join(" ")}`);
    const pushBranchResult = yield* runGitCapture(repoRoot, pushBranchArgs);
    if (pushBranchResult.exitCode !== 0) {
      yield* Console.error(
        pushBranchResult.stderr.trim() || `Failed to push ${options.branch} to fork.`,
      );
      return false;
    }
  }

  return true;
});

const main = Effect.fn("projectHub.syncUpstream.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseSyncUpstreamArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatSyncUpstreamHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`sync-upstream: ${parsed.message}`);
    yield* Console.error(formatSyncUpstreamHelp());
    process.exitCode = 1;
    return;
  }
  const ok = yield* runSyncUpstream(parsed.options);
  if (!ok) {
    process.exitCode = 1;
  }
});

if (import.meta.main) {
  main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
