import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runCommandCapture, runGitCapture, type CommandResult } from "./fork-safety.ts";
import {
  buildMergeTrainCheckEnv,
  buildPinnedRemoteGitInvocation,
  evaluateMergeTrainRemoteSafety,
  findProtectedPaths,
  findSensitiveForkReleasePaths,
  formatMergeTrainHelp,
  isProtectedPath,
  isSensitiveForkReleasePath,
  parseMergeTrainArgs,
  planMergeTrainCommands,
  PROTECTED_EXACT_PATHS,
  PROTECTED_PREFIX_PATHS,
  resolveMergeTrainWorktreeParent,
  runMergeTrain,
} from "./merge-train.ts";

const runGitOk = Effect.fn("test.mergeTrain.runGitOk")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* runGitCapture(cwd, args);
  if (result.exitCode !== 0) {
    return yield* Effect.die(
      new Error(
        `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr || result.stdout}`,
      ),
    );
  }
  return result.stdout.trim();
});

const createTestGitFixture = Effect.fn("test.mergeTrain.createFixture")(function* (options?: {
  readonly targetBranch?: string;
  readonly forkRemoteUrl?: string;
  readonly addOriginUpstream?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetBranch = options?.targetBranch ?? "main";

  const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-train-test-" });
  const repoDir = path.join(sandbox, "repo");
  const bareForkDir = path.join(sandbox, "fork.git");

  yield* fs.makeDirectory(repoDir, { recursive: true });
  yield* fs.makeDirectory(bareForkDir, { recursive: true });

  yield* runGitOk(bareForkDir, ["init", "--bare", "--initial-branch", targetBranch]);
  yield* runGitOk(repoDir, ["init", "--initial-branch", targetBranch]);
  yield* runGitOk(repoDir, ["config", "user.name", "Merge Train Test"]);
  yield* runGitOk(repoDir, ["config", "user.email", "merge-train@example.com"]);
  yield* runGitOk(repoDir, ["config", "commit.gpgsign", "false"]);

  yield* fs.writeFileString(path.join(repoDir, "README.md"), "# Test Repo\n");
  yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "line 1\nline 2\n");
  yield* runGitOk(repoDir, ["add", "."]);
  yield* runGitOk(repoDir, ["commit", "-m", "chore: initial commit"]);

  yield* runGitOk(repoDir, ["remote", "add", "fork", options?.forkRemoteUrl ?? bareForkDir]);
  if (options?.forkRemoteUrl === undefined) {
    yield* runGitOk(repoDir, ["push", "-u", "fork", targetBranch]);
  }
  if (options?.addOriginUpstream) {
    yield* runGitOk(repoDir, [
      "remote",
      "add",
      "origin",
      "https://github.com/pingdotgg/t3code.git",
    ]);
  }

  return { sandbox, repoDir, bareForkDir, targetBranch };
});

const stubPassingVp =
  (
    recordedCalls: Array<{
      readonly worktreePath: string;
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string>>;
    }>,
    exitCodeByScript?: Readonly<Record<string, number>>,
  ) =>
  (input: {
    readonly worktreePath: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
  }): Effect.Effect<CommandResult> =>
    Effect.sync(() => {
      recordedCalls.push(input);
      const scriptName = input.args[1] ?? "";
      const exitCode = exitCodeByScript?.[scriptName] ?? 0;
      return {
        exitCode,
        stdout: exitCode === 0 ? `ok:${scriptName}\n` : "",
        stderr: exitCode === 0 ? "" : `failed:${scriptName}\n`,
      };
    });

describe("merge-train pure helpers", () => {
  it("parses CLI arguments and enforces mutual exclusivity", () => {
    expect(parseMergeTrainArgs(["--help"])).toEqual({ kind: "help" });
    expect(formatMergeTrainHelp()).toContain("--branch <branch>");

    expect(parseMergeTrainArgs([])).toEqual({
      kind: "error",
      message: "One of --branch <branch> or --commit <sha> is required.",
    });
    expect(parseMergeTrainArgs(["--branch", "feat/a", "--commit", "abc1234"])).toEqual({
      kind: "error",
      message: "Specify either --branch or --commit, not both.",
    });
    expect(parseMergeTrainArgs(["--branch"])).toEqual({
      kind: "error",
      message: "Missing value for --branch.",
    });
    expect(parseMergeTrainArgs(["--branch", "feat/a", "--unknown"])).toEqual({
      kind: "error",
      message: "Unknown argument: --unknown",
    });

    expect(parseMergeTrainArgs(["--branch", "t3/my-branch"])).toEqual({
      kind: "options",
      options: {
        branch: "t3/my-branch",
        target: "main",
        remote: "fork",
        skipPush: false,
        skipI18n: false,
        dryRun: false,
        allowDirtyTarget: false,
        allowCreateRemoteBranch: false,
        keepWorktree: false,
      },
    });

    expect(
      parseMergeTrainArgs([
        "--commit",
        "deadbeef",
        "--target",
        "release/next",
        "--remote",
        "personal",
        "--repo",
        "/tmp/custom",
        "--base",
        "origin/main",
        "--skip-push",
        "--skip-i18n",
        "--dry-run",
        "--allow-dirty-target",
        "--allow-create-remote-branch",
        "--keep-worktree",
      ]),
    ).toEqual({
      kind: "options",
      options: {
        commit: "deadbeef",
        target: "release/next",
        remote: "personal",
        repo: "/tmp/custom",
        base: "origin/main",
        skipPush: true,
        skipI18n: true,
        dryRun: true,
        allowDirtyTarget: true,
        allowCreateRemoteBranch: true,
        keepWorktree: true,
      },
    });
  });

  it("detects every protected exact path and protected directory prefix", () => {
    expect(PROTECTED_EXACT_PATHS).toContain(
      "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    );
    for (const exact of PROTECTED_EXACT_PATHS) {
      expect(isProtectedPath(exact)).toBe(true);
      expect(isProtectedPath(`./${exact}`)).toBe(true);
      expect(isProtectedPath(exact.replaceAll("/", "\\"))).toBe(true);
    }
    for (const prefix of PROTECTED_PREFIX_PATHS) {
      expect(isProtectedPath(`${prefix}release.yml`)).toBe(true);
      expect(isProtectedPath(`${prefix}nested/icon.png`)).toBe(true);
    }
    expect(isProtectedPath(".GitHub/Workflows/CI.yml")).toBe(true);
    expect(isProtectedPath("apps/server/src/projectHub/ProjectHubDb.ts")).toBe(false);
    expect(isProtectedPath("scripts/projectHub/merge-train.ts")).toBe(false);

    expect(
      findProtectedPaths([
        "apps/server/src/projectHub/ProjectHubDb.ts",
        "./apps/server/src/persistence/Migrations.ts",
        ".github/workflows/ci.yml",
        "apps/server/src/persistence/Migrations.ts",
      ]),
    ).toEqual(["apps/server/src/persistence/Migrations.ts", ".github/workflows/ci.yml"]);
  });

  it("blocks upstream origin and pingdotgg/t3code push targets including URL rewrites", () => {
    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "origin",
        pushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["https://github.com/pingdotgg/t3code.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["git@github.com:pingdotgg/t3code.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["fork-alias:repo.git"],
        urlRewriteRules: [
          {
            kind: "pushInsteadOf",
            base: "https://github.com/pingdotgg/t3code.git#",
            prefix: "fork-alias:",
          },
        ],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: [],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["https::https://github.com/pingdotgg/t3code.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["ext::git-upload-pack /tmp/repo"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["http://github.com/pangramlabs/t3code-project-hub.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["ftp://example.com/pangramlabs/t3code-project-hub.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["https://www.github.com/pingdotgg/t3code.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["fork-alias:repo.git"],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: [
          "https://github.com/pangramlabs/t3code-project-hub.git",
          "https://github.com/pangramlabs/t3code-mirror.git",
        ],
      }).ok,
    ).toBe(false);

    expect(
      evaluateMergeTrainRemoteSafety({
        remote: "fork",
        pushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
      }),
    ).toEqual({
      ok: true,
      errors: [],
      verifiedPushUrl: "https://github.com/pangramlabs/t3code-project-hub.git",
    });

    for (const allowedUrl of [
      "ssh://git@ssh.github.com:443/pangramlabs/t3code-project-hub.git",
      "git://github.com/pangramlabs/t3code-project-hub.git",
      "file:///tmp/fork.git",
      "git@github.com:pangramlabs/t3code-project-hub.git",
      "/var/tmp/fork.git",
      "../fork.git",
    ]) {
      expect(
        evaluateMergeTrainRemoteSafety({
          remote: "fork",
          pushUrls: [allowedUrl],
        }),
      ).toEqual({
        ok: true,
        errors: [],
        verifiedPushUrl: allowedUrl,
      });
    }
  });

  it("sanitizes check environment and resolves sibling worktree parent outside /tmp", () => {
    const env = buildMergeTrainCheckEnv({
      PATH: "/usr/bin",
      T3CODE_PORT: "3773",
      T3CODE_DEV_AUTH_TOKEN: "secret",
      VITE_DEV_SERVER_URL: "http://localhost:5173",
      TMPDIR: "/custom/tmp",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.TMPDIR).toBe("/tmp");
    expect("T3CODE_PORT" in env).toBe(false);
    expect("T3CODE_DEV_AUTH_TOKEN" in env).toBe(false);
    expect("VITE_DEV_SERVER_URL" in env).toBe(false);

    expect(resolveMergeTrainWorktreeParent("/Users/dev/worktrees/t3code/main-checkout")).toBe(
      "/Users/dev/worktrees/t3code",
    );

    const planned = planMergeTrainCommands(
      {
        branch: "t3/feat-a",
        target: "main",
        remote: "fork",
        skipPush: false,
        skipI18n: false,
        dryRun: true,
        allowDirtyTarget: false,
        keepWorktree: false,
      },
      {
        worktreePath: "/Users/dev/worktrees/t3code/.t3-merge-train-x/worktree",
        candidateOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        targetOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        verifiedPushUrl: "https://github.com/pangramlabs/t3code-project-hub.git",
      },
    );
    expect(planned.map((step) => step.command)).toContain("vp");
    expect(planned.some((step) => step.args.includes("i18n:check"))).toBe(true);
    expect(
      planned.some(
        (step) =>
          step.command === "vp" &&
          step.args[0] === "run" &&
          step.args[1] === "check:changed" &&
          step.args[2] === "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ),
    ).toBe(true);
    expect(
      planned.some(
        (step) =>
          step.command === "git" && step.args[0] === "update-ref" && step.args.includes("--stdin"),
      ),
    ).toBe(true);
    expect(
      planned.some(
        (step) =>
          step.command === "git" &&
          step.args[0] === "-c" &&
          step.args[1] === "http.followRedirects=false" &&
          step.args[2] === "-c" &&
          step.args[3] ===
            "http.https://github.com/pangramlabs/t3code-project-hub.git.followRedirects=false" &&
          step.args[4] === "push" &&
          step.args.includes("--force-with-lease=refs/heads/main:<checked-remote-oid>") &&
          step.args.includes("https://github.com/pangramlabs/t3code-project-hub.git") &&
          step.args.includes("<verified-sha>:refs/heads/main"),
      ),
    ).toBe(true);

    const standardPinned = buildPinnedRemoteGitInvocation({
      verifiedPushUrl: "https://github.com/pangramlabs/t3code-project-hub.git",
      destinationToken: "t3-merge-train-verified-abc:",
      subcommandArgs: [
        "push",
        "--no-follow-tags",
        "t3-merge-train-verified-abc:",
        "abc:refs/heads/main",
      ],
    });
    expect(standardPinned.env).toBeUndefined();
    expect(standardPinned.args).toEqual([
      "-c",
      "http.followRedirects=false",
      "-c",
      "http.https://github.com/pangramlabs/t3code-project-hub.git.followRedirects=false",
      "-c",
      "url.https://github.com/pangramlabs/t3code-project-hub.git.insteadOf=t3-merge-train-verified-abc:",
      "-c",
      "url.https://github.com/pangramlabs/t3code-project-hub.git.pushInsteadOf=t3-merge-train-verified-abc:",
      "push",
      "--no-follow-tags",
      "t3-merge-train-verified-abc:",
      "abc:refs/heads/main",
    ]);

    const equalsPinned = buildPinnedRemoteGitInvocation({
      verifiedPushUrl: "/tmp/fork=1/repo.git",
      destinationToken: "t3-merge-train-verified-def:",
      subcommandArgs: ["ls-remote", "--heads", "t3-merge-train-verified-def:", "refs/heads/main"],
      baseEnv: {
        PATH: "/usr/bin",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.autocrlf",
        GIT_CONFIG_VALUE_0: "false",
      },
    });
    expect(equalsPinned.args).toEqual([
      "-c",
      "http.followRedirects=false",
      "ls-remote",
      "--heads",
      "t3-merge-train-verified-def:",
      "refs/heads/main",
    ]);
    expect(equalsPinned.env?.GIT_CONFIG_COUNT).toBe("3");
    expect(equalsPinned.env?.GIT_CONFIG_KEY_1).toBe("url./tmp/fork=1/repo.git.insteadOf");
    expect(equalsPinned.env?.GIT_CONFIG_VALUE_1).toBe("t3-merge-train-verified-def:");
    expect(equalsPinned.env?.GIT_CONFIG_KEY_2).toBe("url./tmp/fork=1/repo.git.pushInsteadOf");
    expect(equalsPinned.env?.GIT_CONFIG_VALUE_2).toBe("t3-merge-train-verified-def:");

    const httpsEqualsPinned = buildPinnedRemoteGitInvocation({
      verifiedPushUrl: "https://example.com/org/repo.git?v=1",
      destinationToken: "t3-merge-train-verified-ghi:",
      subcommandArgs: ["ls-remote", "--heads", "t3-merge-train-verified-ghi:", "refs/heads/main"],
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(httpsEqualsPinned.env?.GIT_CONFIG_COUNT).toBe("3");
    expect(httpsEqualsPinned.env?.GIT_CONFIG_KEY_2).toBe(
      "http.https://example.com/org/repo.git?v=1.followRedirects",
    );
    expect(httpsEqualsPinned.env?.GIT_CONFIG_VALUE_2).toBe("false");
  });
});

describe("merge-train git integration", () => {
  it.effect("dry-run validates cleanly and performs zero mutations", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sandbox, repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();

        const initialHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
        yield* runGitOk(repoDir, ["checkout", "-b", "t3/feature-dry"]);
        yield* fs.writeFileString(path.join(repoDir, "feature.txt"), "hello world\n");
        yield* runGitOk(repoDir, ["add", "feature.txt"]);
        yield* runGitOk(repoDir, ["commit", "-m", "feat: add feature file"]);
        yield* runGitOk(repoDir, ["checkout", targetBranch]);

        const entriesBefore = yield* fs.readDirectory(sandbox);
        const result = yield* runMergeTrain({
          branch: "t3/feature-dry",
          target: targetBranch,
          remote: "fork",
          repo: repoDir,
          skipPush: false,
          skipI18n: false,
          dryRun: true,
          allowDirtyTarget: false,
          keepWorktree: false,
        });

        expect(result.ok).toBe(true);
        expect(result.dryRun).toBe(true);
        expect(result.plannedCommands?.length).toBeGreaterThan(0);
        expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(initialHead);
        expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
          initialHead,
        );
        expect(yield* fs.readDirectory(sandbox)).toEqual(entriesBefore);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses protected paths in both dry-run and live mode without mutating target", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { repoDir, targetBranch } = yield* createTestGitFixture();
        const initialHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

        yield* runGitOk(repoDir, ["checkout", "-b", "t3/touches-protected"]);
        yield* fs.makeDirectory(path.join(repoDir, ".github/workflows"), { recursive: true });
        yield* fs.writeFileString(path.join(repoDir, ".github/workflows/ci.yml"), "name: CI\n");
        yield* fs.makeDirectory(path.join(repoDir, "apps/server/src/persistence"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(repoDir, "apps/server/src/persistence/Migrations.ts"),
          "export const v = 1;\n",
        );
        yield* runGitOk(repoDir, ["add", "."]);
        yield* runGitOk(repoDir, ["commit", "-m", "chore: touch protected paths"]);
        yield* runGitOk(repoDir, ["checkout", targetBranch]);

        const dryResult = yield* runMergeTrain({
          branch: "t3/touches-protected",
          target: targetBranch,
          remote: "fork",
          repo: repoDir,
          skipPush: true,
          skipI18n: true,
          dryRun: true,
          allowDirtyTarget: false,
          keepWorktree: false,
        });
        expect(dryResult.ok).toBe(false);
        expect(dryResult.touchedProtectedPaths).toEqual([
          ".github/workflows/ci.yml",
          "apps/server/src/persistence/Migrations.ts",
        ]);

        const recordedVp: Array<{
          readonly worktreePath: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Readonly<Record<string, string>>;
        }> = [];
        const liveResult = yield* runMergeTrain(
          {
            branch: "t3/touches-protected",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: false,
            allowDirtyTarget: false,
            keepWorktree: false,
          },
          { runVpCheck: stubPassingVp(recordedVp) },
        );
        expect(liveResult.ok).toBe(false);
        expect(liveResult.touchedProtectedPaths).toEqual([
          ".github/workflows/ci.yml",
          "apps/server/src/persistence/Migrations.ts",
        ]);
        expect(recordedVp).toHaveLength(0);
        expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(initialHead);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses pushing to origin or any remote pointing at upstream pingdotgg/t3code", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { repoDir, targetBranch } = yield* createTestGitFixture({
          forkRemoteUrl: "https://github.com/pingdotgg/t3code.git",
          addOriginUpstream: true,
        });

        yield* runGitOk(repoDir, ["checkout", "-b", "t3/safe-change"]);
        yield* fs.writeFileString(path.join(repoDir, "note.txt"), "safe\n");
        yield* runGitOk(repoDir, ["add", "note.txt"]);
        yield* runGitOk(repoDir, ["commit", "-m", "chore: safe change"]);
        yield* runGitOk(repoDir, ["checkout", targetBranch]);

        const originResult = yield* runMergeTrain({
          branch: "t3/safe-change",
          target: targetBranch,
          remote: "origin",
          repo: repoDir,
          skipPush: false,
          skipI18n: true,
          dryRun: true,
          allowDirtyTarget: false,
          keepWorktree: false,
        });
        expect(originResult.ok).toBe(false);
        expect(originResult.errors.join("\n")).toContain('Refusing to push to "origin"');

        const upstreamForkResult = yield* runMergeTrain({
          branch: "t3/safe-change",
          target: targetBranch,
          remote: "fork",
          repo: repoDir,
          skipPush: false,
          skipI18n: true,
          dryRun: false,
          allowDirtyTarget: false,
          keepWorktree: false,
        });
        expect(upstreamForkResult.ok).toBe(false);
        expect(upstreamForkResult.errors.join("\n")).toContain("pingdotgg/t3code");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses dirty target checkout unless --allow-dirty-target is passed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { repoDir, targetBranch } = yield* createTestGitFixture();

        yield* runGitOk(repoDir, ["checkout", "-b", "t3/dirty-test"]);
        yield* fs.writeFileString(path.join(repoDir, "new.txt"), "ok\n");
        yield* runGitOk(repoDir, ["add", "new.txt"]);
        yield* runGitOk(repoDir, ["commit", "-m", "feat: add new file"]);
        yield* runGitOk(repoDir, ["checkout", targetBranch]);

        // Dirty the target worktree.
        yield* fs.writeFileString(path.join(repoDir, "untracked.tmp"), "dirty\n");

        const refused = yield* runMergeTrain({
          branch: "t3/dirty-test",
          target: targetBranch,
          remote: "fork",
          repo: repoDir,
          skipPush: true,
          skipI18n: true,
          dryRun: false,
          allowDirtyTarget: false,
          keepWorktree: false,
        });
        expect(refused.ok).toBe(false);
        expect(refused.errors.join("\n")).toContain("uncommitted changes");

        const recordedVp: Array<{
          readonly worktreePath: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Readonly<Record<string, string>>;
        }> = [];
        const allowed = yield* runMergeTrain(
          {
            branch: "t3/dirty-test",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: false,
            allowDirtyTarget: true,
            keepWorktree: false,
          },
          { runVpCheck: stubPassingVp(recordedVp) },
        );
        expect(allowed.ok).toBe(true);
        expect(allowed.worktreeCleanedUp).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rebases in isolated sibling worktree, sanitizes check env, performs atomic --ff-only merge + push, and cleans up worktree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sandbox, repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
          const realSandbox = yield* fs.realPath(sandbox);

          // Create candidate branch from initial base.
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/rebase-me"]);
          yield* fs.writeFileString(path.join(repoDir, "candidate.txt"), "from candidate\n");
          yield* runGitOk(repoDir, ["add", "candidate.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: candidate work"]);

          // Advance target branch with an independent commit so a real rebase is required.
          yield* runGitOk(repoDir, ["checkout", targetBranch]);
          yield* fs.writeFileString(path.join(repoDir, "target.txt"), "from target\n");
          yield* runGitOk(repoDir, ["add", "target.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: advance target"]);
          yield* runGitOk(repoDir, ["push", "fork", targetBranch]);
          const preMergeTargetOid = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];

          const result = yield* runMergeTrain(
            {
              branch: "t3/rebase-me",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: false,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          ).pipe(
            Effect.provideService(HostProcess.Environment, {
              ...process.env,
              T3CODE_PORT: "3773",
              T3CODE_DEV_AUTH_TOKEN: "dev-token",
              VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
            }),
          );

          expect(result.ok).toBe(true);
          expect(result.pushed).toBe(true);
          expect(result.worktreeCleanedUp).toBe(true);
          expect(result.verifiedSha).toBeTruthy();
          expect(result.verifiedSha).not.toBe(preMergeTargetOid);

          // Sibling worktree was placed directly next to repoDir (inside sandbox, not /tmp).
          expect(path.dirname(path.dirname(result.worktreePath!))).toBe(realSandbox);
          expect(yield* fs.exists(path.dirname(result.worktreePath!))).toBe(false);

          // Both vp checks ran with sanitized env, TMPDIR=/tmp, and explicit base target OID for check:changed.
          expect(recordedVp.map((call) => call.args)).toEqual([
            ["run", "i18n:check"],
            ["run", "check:changed", preMergeTargetOid],
          ]);
          for (const call of recordedVp) {
            expect(call.env.TMPDIR).toBe("/tmp");
            expect("T3CODE_PORT" in call.env).toBe(false);
            expect("T3CODE_DEV_AUTH_TOKEN" in call.env).toBe(false);
            expect("VITE_DEV_SERVER_URL" in call.env).toBe(false);
          }

          // Target branch & bare fork remote match verifiedSha with linear history (no merge commit).
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(result.verifiedSha);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            result.verifiedSha,
          );
          expect(yield* runGitOk(repoDir, ["rev-list", "--merges", "HEAD"])).toBe("");
          expect(yield* fs.exists(path.join(repoDir, "candidate.txt"))).toBe(true);
          expect(yield* fs.exists(path.join(repoDir, "target.txt"))).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cleanly aborts rebase conflicts and removes the temporary worktree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { repoDir, targetBranch } = yield* createTestGitFixture();

        yield* runGitOk(repoDir, ["checkout", "-b", "t3/conflicting"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "candidate edit\nline 2\n");
        yield* runGitOk(repoDir, ["add", "shared.txt"]);
        yield* runGitOk(repoDir, ["commit", "-m", "feat: candidate conflicting edit"]);

        yield* runGitOk(repoDir, ["checkout", targetBranch]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "target edit\nline 2\n");
        yield* runGitOk(repoDir, ["add", "shared.txt"]);
        yield* runGitOk(repoDir, ["commit", "-m", "chore: target conflicting edit"]);
        const targetHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

        const result = yield* runMergeTrain({
          branch: "t3/conflicting",
          target: targetBranch,
          remote: "fork",
          repo: repoDir,
          skipPush: true,
          skipI18n: true,
          dryRun: false,
          allowDirtyTarget: false,
          keepWorktree: false,
        });

        expect(result.ok).toBe(false);
        expect(result.conflicts).toEqual(["shared.txt"]);
        expect(result.errors.join("\n")).toContain("shared.txt");
        expect(result.worktreeCleanedUp).toBe(true);
        expect(yield* fs.exists(path.dirname(result.worktreePath!))).toBe(false);
        expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(targetHead);
        expect(yield* runGitOk(repoDir, ["status", "--porcelain"])).toBe("");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects TOCTOU target HEAD movement while checks run and aborts merge safely", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
        const initialForkHead = yield* runGitOk(bareForkDir, [
          "rev-parse",
          `refs/heads/${targetBranch}`,
        ]);

        yield* runGitOk(repoDir, ["checkout", "-b", "t3/toctou-candidate"]);
        yield* fs.writeFileString(path.join(repoDir, "candidate.txt"), "candidate work\n");
        yield* runGitOk(repoDir, ["add", "candidate.txt"]);
        yield* runGitOk(repoDir, ["commit", "-m", "feat: candidate commit"]);
        const candidateSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
        yield* runGitOk(repoDir, ["checkout", targetBranch]);

        let racedHead = "";
        const recordedVp: Array<{
          readonly worktreePath: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Readonly<Record<string, string>>;
        }> = [];

        const result = yield* runMergeTrain(
          {
            commit: candidateSha,
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: false,
            skipI18n: true,
            dryRun: false,
            allowDirtyTarget: false,
            keepWorktree: false,
          },
          {
            runVpCheck: stubPassingVp(recordedVp),
            onBeforeMerge: () =>
              Effect.gen(function* () {
                // Simulate another merge landing on target while checks ran.
                yield* fs.writeFileString(path.join(repoDir, "raced.txt"), "raced commit\n");
                yield* runGitOk(repoDir, ["add", "raced.txt"]);
                yield* runGitOk(repoDir, ["commit", "-m", "chore: concurrent landing on target"]);
                racedHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
              }),
          },
        );

        expect(result.ok).toBe(false);
        expect(result.errors.join("\n")).toContain("TOCTOU");
        expect(result.worktreeCleanedUp).toBe(true);
        expect(yield* fs.exists(path.dirname(result.worktreePath!))).toBe(false);
        // Target preserves racedHead, candidate was NOT merged, and fork remote was NOT pushed.
        expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(racedHead);
        expect(yield* fs.exists(path.join(repoDir, "candidate.txt"))).toBe(false);
        expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
          initialForkHead,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects trailing whitespace via git diff --check and cleans up worktree on check failure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, targetBranch } = yield* createTestGitFixture();
          const initialHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/trailing-ws"]);
          yield* fs.writeFileString(path.join(repoDir, "bad.txt"), "trailing spaces   \n");
          yield* runGitOk(repoDir, ["add", "bad.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: trailing whitespace"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const wsResult = yield* runMergeTrain(
            {
              branch: "t3/trailing-ws",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );
          expect(wsResult.ok).toBe(false);
          expect(wsResult.errors.join("\n")).toContain("git diff --check");
          expect(wsResult.worktreeCleanedUp).toBe(true);
          expect(yield* fs.exists(path.dirname(wsResult.worktreePath!))).toBe(false);
          expect(recordedVp).toHaveLength(0);
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(initialHead);

          // Clean commit with failing check:changed must refuse merge and still clean up unless --keep-worktree.
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/check-fails"]);
          yield* fs.writeFileString(path.join(repoDir, "clean.txt"), "clean\n");
          yield* runGitOk(repoDir, ["add", "clean.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: clean file"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const checkFailResult = yield* runMergeTrain(
            {
              branch: "t3/check-fails",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: true,
            },
            { runVpCheck: stubPassingVp(recordedVp, { "check:changed": 1 }) },
          );
          expect(checkFailResult.ok).toBe(false);
          expect(checkFailResult.errors.join("\n")).toContain("vp run check:changed");
          expect(checkFailResult.errors.join("\n")).toContain("failed in isolated worktree");
          expect(checkFailResult.worktreeCleanedUp).toBe(false);
          expect(yield* fs.exists(checkFailResult.worktreePath!)).toBe(true);
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(initialHead);
          // Clean up the kept worktree cleanly inside the test.
          yield* runGitOk(repoDir, [
            "worktree",
            "remove",
            "--force",
            checkFailResult.worktreePath!,
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 1: refuses remote-helper push URLs and blocks concurrent remote tampering before push",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/remote-helper-check"]);
          yield* fs.writeFileString(path.join(repoDir, "safe.txt"), "safe\n");
          yield* runGitOk(repoDir, ["add", "safe.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: safe commit"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Remote-helper URL syntax targeting upstream must fail closed before any mutation.
          yield* runGitOk(repoDir, [
            "remote",
            "set-url",
            "--push",
            "fork",
            "https::https://github.com/pingdotgg/t3code.git",
          ]);
          const helperRefused = yield* runMergeTrain({
            branch: "t3/remote-helper-check",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: false,
            skipI18n: true,
            dryRun: false,
            allowDirtyTarget: false,
            keepWorktree: false,
          });
          expect(helperRefused.ok).toBe(false);
          expect(helperRefused.errors.join("\n")).toContain("remote-helper");

          // Restore valid fork push URL, then tamper with remote right before push.
          yield* runGitOk(repoDir, ["remote", "set-url", "--push", "fork", bareForkDir]);
          const initialForkHead = yield* runGitOk(bareForkDir, [
            "rev-parse",
            `refs/heads/${targetBranch}`,
          ]);
          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const tamperedResult = yield* runMergeTrain(
            {
              branch: "t3/remote-helper-check",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp),
              onBeforePush: () =>
                runGitOk(repoDir, [
                  "remote",
                  "set-url",
                  "--push",
                  "fork",
                  "https://github.com/pingdotgg/t3code.git",
                ]).pipe(Effect.asVoid),
            },
          );
          expect(tamperedResult.ok).toBe(false);
          expect(tamperedResult.pushed).toBe(false);
          expect(tamperedResult.errors.join("\n")).toContain("pingdotgg/t3code");
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialForkHead,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 2: binds push to exact verifiedSha even if target branch advances before push",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/verified-oid-push"]);
          yield* fs.writeFileString(path.join(repoDir, "verified.txt"), "verified\n");
          yield* runGitOk(repoDir, ["add", "verified.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: verified change"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          let unverifiedSneakOid = "";
          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const result = yield* runMergeTrain(
            {
              branch: "t3/verified-oid-push",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp),
              onBeforePush: () =>
                Effect.gen(function* () {
                  // Simulate an unverified commit landing on target right after local update and before push.
                  yield* fs.writeFileString(path.join(repoDir, "sneak.txt"), "unverified\n");
                  yield* runGitOk(repoDir, ["add", "sneak.txt"]);
                  yield* runGitOk(repoDir, ["commit", "-m", "chore: unverified concurrent commit"]);
                  unverifiedSneakOid = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
                }),
            },
          );

          expect(result.ok).toBe(true);
          expect(result.pushed).toBe(true);
          expect(unverifiedSneakOid).toBeTruthy();
          expect(unverifiedSneakOid).not.toBe(result.verifiedSha);
          // Remote must receive ONLY exact verifiedSha, never the unverified concurrent commit!
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            result.verifiedSha,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 4: retrying after a failed push still pushes the already fast-forwarded target OID",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
          const initialForkHead = yield* runGitOk(bareForkDir, [
            "rev-parse",
            `refs/heads/${targetBranch}`,
          ]);

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/retry-push"]);
          yield* fs.writeFileString(path.join(repoDir, "retry.txt"), "retry push\n");
          yield* runGitOk(repoDir, ["add", "retry.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: commit needing push retry"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Force first push to fail via a pre-receive hook on the bare fork remote.
          const preReceiveHook = path.join(bareForkDir, "hooks", "pre-receive");
          yield* fs.writeFileString(
            preReceiveHook,
            "#!/bin/sh\necho 'transient push error' >&2\nexit 1\n",
          );
          yield* fs.chmod(preReceiveHook, 0o755);

          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const firstRun = yield* runMergeTrain(
            {
              branch: "t3/retry-push",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );
          expect(firstRun.ok).toBe(false);
          expect(firstRun.pushed).toBe(false);
          expect(firstRun.verifiedSha).toBeTruthy();
          expect(yield* runGitOk(repoDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            firstRun.verifiedSha,
          );
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialForkHead,
          );

          // Remove the failing hook and retry the same branch: must push even though locally already merged!
          yield* fs.remove(preReceiveHook);
          const retryRun = yield* runMergeTrain(
            {
              branch: "t3/retry-push",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );
          expect(retryRun.ok).toBe(true);
          expect(retryRun.alreadyUpToDate).toBe(true);
          expect(retryRun.pushed).toBe(true);
          expect(retryRun.verifiedSha).toBe(firstRun.verifiedSha);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            firstRun.verifiedSha,
          );

          // Third run after remote is already synced is a clean no-op with pushed: false.
          const thirdRun = yield* runMergeTrain({
            branch: "t3/retry-push",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: false,
            skipI18n: true,
            dryRun: false,
            allowDirtyTarget: false,
            keepWorktree: false,
          });
          expect(thirdRun.ok).toBe(true);
          expect(thirdRun.alreadyUpToDate).toBe(true);
          expect(thirdRun.pushed).toBe(false);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 5: cleans up failed worktree add registrations and reports real removal outcomes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, targetBranch } = yield* createTestGitFixture();

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/worktree-cleanup"]);
          yield* fs.writeFileString(path.join(repoDir, "wt.txt"), "worktree cleanup\n");
          yield* runGitOk(repoDir, ["add", "wt.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: worktree cleanup test"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // 1. Failing post-checkout hook makes `git worktree add` fail AFTER registering the worktree.
          const postCheckoutHook = path.join(repoDir, ".git", "hooks", "post-checkout");
          yield* fs.writeFileString(postCheckoutHook, "#!/bin/sh\nexit 1\n");
          yield* fs.chmod(postCheckoutHook, 0o755);

          const addFailResult = yield* runMergeTrain({
            branch: "t3/worktree-cleanup",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: false,
            allowDirtyTarget: false,
            keepWorktree: false,
          });
          expect(addFailResult.ok).toBe(false);
          expect(addFailResult.worktreeCleanedUp).toBe(true);
          expect(yield* fs.exists(path.dirname(addFailResult.worktreePath!))).toBe(false);
          const worktreeListAfterHookFail = yield* runGitOk(repoDir, [
            "worktree",
            "list",
            "--porcelain",
          ]);
          expect(worktreeListAfterHookFail).not.toContain(addFailResult.worktreePath!);

          // 2. If worktree removal is blocked (locked worktree), worktreeCleanedUp must be false!
          yield* fs.remove(postCheckoutHook);
          let lockedWorktreePath = "";
          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const lockFailResult = yield* runMergeTrain(
            {
              branch: "t3/worktree-cleanup",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: (input) =>
                Effect.gen(function* () {
                  lockedWorktreePath = input.worktreePath;
                  yield* runGitOk(repoDir, ["worktree", "lock", input.worktreePath]);
                  return yield* stubPassingVp(recordedVp, { "check:changed": 1 })(input);
                }),
            },
          );
          expect(lockFailResult.ok).toBe(false);
          expect(lockFailResult.worktreeCleanedUp).toBe(false);
          const worktreeListWhileLocked = yield* runGitOk(repoDir, [
            "worktree",
            "list",
            "--porcelain",
          ]);
          expect(worktreeListWhileLocked).toContain(lockedWorktreePath);
          // Unlock and prune so sandbox teardown stays spotless.
          yield* runGitOk(repoDir, ["worktree", "unlock", lockedWorktreePath]);
          yield* runGitOk(repoDir, ["worktree", "prune"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 6: detects untracked files even with status.showUntrackedFiles=no and fails closed on status errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, targetBranch } = yield* createTestGitFixture();

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/status-hardening"]);
          yield* fs.writeFileString(path.join(repoDir, "hardening.txt"), "status check\n");
          yield* runGitOk(repoDir, ["add", "hardening.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: status hardening"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Even when user git config hides untracked files, merge-train must still detect them.
          yield* runGitOk(repoDir, ["config", "status.showUntrackedFiles", "no"]);
          yield* fs.writeFileString(path.join(repoDir, "hidden-untracked.tmp"), "dirty\n");

          const hiddenUntrackedResult = yield* runMergeTrain({
            branch: "t3/status-hardening",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            keepWorktree: false,
          });
          expect(hiddenUntrackedResult.ok).toBe(false);
          expect(hiddenUntrackedResult.errors.join("\n")).toContain("uncommitted changes");

          // Clean up untracked file, then break git status during post-check to prove fail-closed.
          yield* fs.remove(path.join(repoDir, "hidden-untracked.tmp"));
          const initialHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const brokenStatusResult = yield* runMergeTrain(
            {
              branch: "t3/status-hardening",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp),
              onBeforeMerge: () =>
                runGitOk(repoDir, [
                  "config",
                  "core.worktree",
                  path.join(repoDir, "does-not-exist-worktree"),
                ]).pipe(Effect.asVoid),
            },
          );
          expect(brokenStatusResult.ok).toBe(false);
          expect(brokenStatusResult.errors.join("\n")).toContain(
            "Failed to inspect target repository cleanliness",
          );
          yield* runGitOk(repoDir, ["config", "--unset", "core.worktree"]);
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(initialHead);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R2 Finding 1: disables HTTP redirects and stays invariant to url.*.insteadOf/pushInsteadOf mutations on ls-remote and push",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sandbox, repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();

          const evilBareDir = path.join(sandbox, "evil-upstream.git");
          yield* fs.makeDirectory(evilBareDir, { recursive: true });
          yield* runGitOk(evilBareDir, ["init", "--bare", "--initial-branch", targetBranch]);

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/r2-f1-pinned-push"]);
          yield* fs.writeFileString(path.join(repoDir, "pinned.txt"), "pinned push\n");
          yield* runGitOk(repoDir, ["add", "pinned.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: pinned destination test"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const seenRemoteOps: Array<{
            readonly operation: "ls-remote" | "push";
            readonly args: ReadonlyArray<string>;
          }> = [];
          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];

          const result = yield* runMergeTrain(
            {
              branch: "t3/r2-f1-pinned-push",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp),
              onBeforeRemoteGit: ({ operation, args }) =>
                Effect.gen(function* () {
                  seenRemoteOps.push({ operation, args });
                  // Simulate a concurrent config mutation right AFTER validation and right BEFORE git runs.
                  if (operation === "push") {
                    yield* runGitOk(repoDir, [
                      "config",
                      `url.${evilBareDir}.insteadOf`,
                      bareForkDir,
                    ]);
                    yield* runGitOk(repoDir, [
                      "config",
                      `url.${evilBareDir}.pushInsteadOf`,
                      bareForkDir,
                    ]);
                    yield* runGitOk(repoDir, [
                      "config",
                      "--add",
                      `url.${evilBareDir}.insteadOf`,
                      "",
                    ]);
                    yield* runGitOk(repoDir, [
                      "config",
                      "--add",
                      `url.${evilBareDir}.pushInsteadOf`,
                      "",
                    ]);
                  }
                }),
            },
          );

          expect(result.ok).toBe(true);
          expect(result.pushed).toBe(true);
          expect(seenRemoteOps.some((entry) => entry.operation === "ls-remote")).toBe(true);
          expect(seenRemoteOps.some((entry) => entry.operation === "push")).toBe(true);
          for (const op of seenRemoteOps) {
            const flagIdx = op.args.indexOf("http.followRedirects=false");
            expect(flagIdx).toBeGreaterThan(0);
            expect(op.args[flagIdx - 1]).toBe("-c");
          }

          // Verified fork received verifiedSha; evil rewrite destination stayed completely empty!
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            result.verifiedSha,
          );
          const evilRefCheck = yield* runGitCapture(evilBareDir, [
            "rev-parse",
            "--verify",
            `refs/heads/${targetBranch}`,
          ]);
          expect(evilRefCheck.exitCode).not.toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R2 Finding 2: audits protected paths and runs check:changed across remoteTip..outgoingSha on both regular push and retry push",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
          const remoteTip = yield* runGitOk(bareForkDir, [
            "rev-parse",
            `refs/heads/${targetBranch}`,
          ]);

          // Part 1: Local-only commit on target touching a protected path must block BOTH regular push AND alreadyUpToDate retry push.
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/clean-candidate"]);
          yield* fs.writeFileString(path.join(repoDir, "clean.txt"), "clean candidate\n");
          yield* runGitOk(repoDir, ["add", "clean.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: clean candidate"]);

          yield* runGitOk(repoDir, ["checkout", targetBranch]);
          yield* fs.makeDirectory(path.join(repoDir, "apps/server/src/persistence"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(repoDir, "apps/server/src/persistence/Migrations.ts"),
            "export const sneaky = true;\n",
          );
          yield* runGitOk(repoDir, ["add", "apps/server/src/persistence/Migrations.ts"]);
          yield* runGitOk(repoDir, [
            "commit",
            "-m",
            "chore: local-only protected commit on target",
          ]);
          const localProtectedHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          const recordedVp1: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const blockedRegular = yield* runMergeTrain(
            {
              branch: "t3/clean-candidate",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp1) },
          );
          expect(blockedRegular.ok).toBe(false);
          expect(blockedRegular.touchedProtectedPaths).toEqual([
            "apps/server/src/persistence/Migrations.ts",
          ]);
          expect(recordedVp1).toHaveLength(0);
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(localProtectedHead);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            remoteTip,
          );

          // Also create a ref already contained in target (alreadyUpToDate retry path) and prove it is blocked too!
          const blockedRetry = yield* runMergeTrain(
            {
              commit: remoteTip,
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp1) },
          );
          expect(blockedRetry.ok).toBe(false);
          expect(blockedRetry.alreadyUpToDate).toBe(true);
          expect(blockedRetry.pushed).toBe(false);
          expect(blockedRetry.touchedProtectedPaths).toEqual([
            "apps/server/src/persistence/Migrations.ts",
          ]);
          expect(recordedVp1).toHaveLength(0);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            remoteTip,
          );

          // Part 2: Reset target back to remoteTip, add a NON-protected local-only commit on target,
          // and prove check:changed receives remoteTip (covering the full outgoing range) on BOTH retry and regular push!
          yield* runGitOk(repoDir, ["reset", "--hard", remoteTip]);
          yield* fs.writeFileString(path.join(repoDir, "local-only.txt"), "local only\n");
          yield* runGitOk(repoDir, ["add", "local-only.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: local-only non-protected commit"]);
          const localCleanHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          // Retry path with failing check:changed must NOT push!
          const recordedVpRetryFail: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const retryCheckFail = yield* runMergeTrain(
            {
              commit: localCleanHead,
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpRetryFail, { "check:changed": 1 }) },
          );
          expect(retryCheckFail.ok).toBe(false);
          expect(retryCheckFail.pushed).toBe(false);
          expect(retryCheckFail.worktreeCleanedUp).toBe(true);
          expect(recordedVpRetryFail.map((c) => c.args)).toEqual([
            ["run", "check:changed", remoteTip],
          ]);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            remoteTip,
          );

          // Regular path with local-only commit on target must run check:changed against remoteTip (NOT localCleanHead)!
          const recordedVpRegular: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const regularPass = yield* runMergeTrain(
            {
              branch: "t3/clean-candidate",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpRegular) },
          );
          expect(regularPass.ok).toBe(true);
          expect(regularPass.pushed).toBe(true);
          expect(regularPass.refUpdated).toBe(true);
          expect(regularPass.checkoutUpdated).toBe(true);
          expect(recordedVpRegular.map((c) => c.args)).toEqual([
            ["run", "check:changed", remoteTip],
          ]);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            regularPass.verifiedSha,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R2 Finding 3 + R3 Finding 4: locks HEAD/target via two-phase update-ref --stdin, blocks wrong-branch writes, and reports honest rollback/recovery state",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, targetBranch } = yield* createTestGitFixture();
          const initialHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          yield* runGitOk(repoDir, ["branch", "other-branch"]);
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/landing-state"]);
          yield* fs.writeFileString(path.join(repoDir, "landed.txt"), "landed content\n");
          yield* runGitOk(repoDir, ["add", "landed.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: landing state test"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Case 1: Concurrent branch switch to other-branch (same tree/OID as target!) right before prepare ->
          // caught under HEAD lock BEFORE read-tree, transaction aborted with zero mutations to either branch or tree!
          const recordedVp1: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const switchResult = yield* runMergeTrain(
            {
              branch: "t3/landing-state",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp1),
              onBeforeRefPrepare: () =>
                runGitOk(repoDir, ["symbolic-ref", "HEAD", "refs/heads/other-branch"]).pipe(
                  Effect.asVoid,
                ),
            },
          );
          expect(switchResult.ok).toBe(false);
          expect(switchResult.refUpdated).toBe(false);
          expect(switchResult.checkoutUpdated).toBe(false);
          expect(switchResult.rollbackSucceeded).toBe(true);
          expect(switchResult.errors.join("\n")).toContain("Aborted prepared transaction");
          expect(yield* runGitOk(repoDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialHead,
          );
          expect(yield* runGitOk(repoDir, ["rev-parse", "refs/heads/other-branch"])).toBe(
            initialHead,
          );
          expect(yield* fs.exists(path.join(repoDir, "landed.txt"))).toBe(false);

          // Switch back to targetBranch for Case 2, 3, and 4.
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Case 2: Concurrent `git checkout other-branch` AND `git update-ref` while prepared lock is held MUST FAIL
          // with Git lock contention, and landing succeeds cleanly on targetBranch!
          let concurrentSwitchExit = 0;
          let concurrentRefExit = 0;
          const recordedVp2: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const lockedResult = yield* runMergeTrain(
            {
              branch: "t3/landing-state",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp2),
              onAfterRefPrepare: () =>
                Effect.gen(function* () {
                  const sw = yield* runGitCapture(repoDir, ["checkout", "other-branch"]);
                  const ur = yield* runGitCapture(repoDir, [
                    "update-ref",
                    `refs/heads/${targetBranch}`,
                    initialHead,
                  ]);
                  concurrentSwitchExit = sw.exitCode;
                  concurrentRefExit = ur.exitCode;
                }),
            },
          );
          expect(concurrentSwitchExit).not.toBe(0);
          expect(concurrentRefExit).not.toBe(0);
          expect(lockedResult.ok).toBe(true);
          expect(lockedResult.refUpdated).toBe(true);
          expect(lockedResult.checkoutUpdated).toBe(true);
          expect(yield* runGitOk(repoDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            lockedResult.verifiedSha,
          );
          expect(yield* runGitOk(repoDir, ["rev-parse", "refs/heads/other-branch"])).toBe(
            initialHead,
          );
          expect(yield* fs.exists(path.join(repoDir, "landed.txt"))).toBe(true);

          // Reset target back to initialHead for Case 3 & 4.
          yield* runGitOk(repoDir, ["reset", "--hard", initialHead]);

          // Case 3: read-tree -m -u fails under lock (colliding untracked file with allowDirtyTarget: true) ->
          // prepared transaction is aborted, targetRef NEVER moved, zero split state!
          const collidingFile = path.join(repoDir, "landed.txt");
          const recordedVp3: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const checkoutFailAbortOk = yield* runMergeTrain(
            {
              branch: "t3/landing-state",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: true,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp3),
              onAfterRefPrepare: () =>
                fs.writeFileString(collidingFile, "blocking untracked file\n"),
            },
          );
          expect(checkoutFailAbortOk.ok).toBe(false);
          expect(checkoutFailAbortOk.refUpdated).toBe(false);
          expect(checkoutFailAbortOk.checkoutUpdated).toBe(false);
          expect(checkoutFailAbortOk.rollbackSucceeded).toBe(true);
          expect(checkoutFailAbortOk.errors.join("\n")).toContain("aborted prepared transaction");
          expect(yield* runGitOk(repoDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialHead,
          );
          expect(yield* fs.readFileString(collidingFile)).toBe("blocking untracked file\n");
          yield* fs.remove(collidingFile);

          // Case 4a: Commit fails AFTER read-tree succeeded -> working tree is cleanly rolled back!
          const recordedVp4a: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const commitFailRollbackOk = yield* runMergeTrain(
            {
              branch: "t3/landing-state",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp4a),
              simulateRefCommitFailure: true,
            },
          );
          expect(commitFailRollbackOk.ok).toBe(false);
          expect(commitFailRollbackOk.refUpdated).toBe(false);
          expect(commitFailRollbackOk.checkoutUpdated).toBe(false);
          expect(commitFailRollbackOk.rollbackSucceeded).toBe(true);
          expect(yield* runGitOk(repoDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialHead,
          );
          expect(yield* fs.exists(path.join(repoDir, "landed.txt"))).toBe(false);
          expect(yield* runGitOk(repoDir, ["status", "--porcelain"])).toBe("");

          // Case 4b: Commit fails AND working-tree rollback fails (local modification blocks read-tree revert) ->
          // Must honestly report refUpdated: false, checkoutUpdated: true, rollbackSucceeded: false + recoveryHint!
          const recordedVp4b: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const commitFailRollbackFail = yield* runMergeTrain(
            {
              branch: "t3/landing-state",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp4b),
              onBeforeRefCommit: () =>
                fs.writeFileString(path.join(repoDir, "landed.txt"), "mutated before rollback\n"),
              simulateRefCommitFailure: true,
            },
          );
          expect(commitFailRollbackFail.ok).toBe(false);
          expect(commitFailRollbackFail.refUpdated).toBe(false);
          expect(commitFailRollbackFail.checkoutUpdated).toBe(true);
          expect(commitFailRollbackFail.rollbackSucceeded).toBe(false);
          expect(commitFailRollbackFail.recoveryHint).toContain("git reset --hard");
          expect(commitFailRollbackFail.errors.join("\n")).toContain("FAILED");
          expect(yield* runGitOk(repoDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialHead,
          );
          expect(yield* fs.exists(path.join(repoDir, "landed.txt"))).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R2 Finding 4: cleans up only this run's worktree without pruning unrelated missing/unavailable worktrees",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sandbox, repoDir, targetBranch } = yield* createTestGitFixture();

          // Create an unrelated worktree and delete its directory from disk to simulate an unavailable/unmounted worktree.
          const unrelatedWorktree = path.join(sandbox, "unrelated-offline-wt");
          yield* runGitOk(repoDir, ["worktree", "add", "--detach", unrelatedWorktree, "HEAD"]);
          yield* fs.remove(unrelatedWorktree, { recursive: true, force: true });

          const listBefore = yield* runGitOk(repoDir, ["worktree", "list", "--porcelain"]);
          expect(listBefore).toContain(unrelatedWorktree);

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/preserve-unrelated-wt"]);
          yield* fs.writeFileString(path.join(repoDir, "keep-wt.txt"), "keep unrelated\n");
          yield* runGitOk(repoDir, ["add", "keep-wt.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: preserve unrelated worktree"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // First: force a stale-registration cleanup path by deleting this run's worktree dir during runVpCheck.
          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const staleCleanupResult = yield* runMergeTrain(
            {
              branch: "t3/preserve-unrelated-wt",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: (input) =>
                Effect.gen(function* () {
                  // Simulate this run's worktree directory disappearing so `worktree remove` fails
                  // and surgical owned-registration cleanup must remove ONLY this run's admin dir.
                  yield* fs.remove(input.worktreePath, { recursive: true, force: true });
                  return yield* stubPassingVp(recordedVp, { "check:changed": 1 })(input);
                }),
            },
          );
          expect(staleCleanupResult.ok).toBe(false);
          expect(staleCleanupResult.worktreeCleanedUp).toBe(true);
          const listAfterStale = yield* runGitOk(repoDir, ["worktree", "list", "--porcelain"]);
          expect(listAfterStale).not.toContain(staleCleanupResult.worktreePath!);
          expect(listAfterStale).toContain(unrelatedWorktree);

          // Second: normal successful run also leaves unrelated missing worktree untouched.
          const normalResult = yield* runMergeTrain(
            {
              branch: "t3/preserve-unrelated-wt",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );
          expect(normalResult.ok).toBe(true);
          expect(normalResult.worktreeCleanedUp).toBe(true);
          const listAfterNormal = yield* runGitOk(repoDir, ["worktree", "list", "--porcelain"]);
          expect(listAfterNormal).not.toContain(normalResult.worktreePath!);
          expect(listAfterNormal).toContain(unrelatedWorktree);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R2 Finding 5: rejects candidates modifying apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, targetBranch } = yield* createTestGitFixture();
          const initialHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/touches-turn-start"]);
          yield* fs.makeDirectory(path.join(repoDir, "apps/server/src/orchestration-v2"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(repoDir, "apps/server/src/orchestration-v2/ProviderTurnStartService.ts"),
            "export const modified = true;\n",
          );
          yield* runGitOk(repoDir, ["add", "."]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: touch ProviderTurnStartService"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const dryResult = yield* runMergeTrain({
            branch: "t3/touches-turn-start",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            keepWorktree: false,
          });
          expect(dryResult.ok).toBe(false);
          expect(dryResult.touchedProtectedPaths).toEqual([
            "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
          ]);

          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const liveResult = yield* runMergeTrain(
            {
              branch: "t3/touches-turn-start",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );
          expect(liveResult.ok).toBe(false);
          expect(liveResult.touchedProtectedPaths).toEqual([
            "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
          ]);
          expect(recordedVp).toHaveLength(0);
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(initialHead);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R3 Finding 1: overrides URL-specific http.<url>.followRedirects=true in .git/config via exact-URL config match",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { repoDir } = yield* createTestGitFixture();
          const verifiedPushUrl = "https://github.com/pangramlabs/t3code-project-hub.git";
          const verifiedEqualsUrl = "https://example.com/pangramlabs/t3code-project-hub.git?v=1";

          // Configure generic, prefix, trailing-slash, and exact-URL redirect rules as true in .git/config.
          for (const key of [
            "http.followRedirects",
            "http.https://github.com/.followRedirects",
            `http.${verifiedPushUrl}.followRedirects`,
            `http.${verifiedPushUrl}/.followRedirects`,
            `http.${verifiedEqualsUrl}.followRedirects`,
          ]) {
            yield* runGitOk(repoDir, ["config", key, "true"]);
          }

          // Baseline proof: generic `-c http.followRedirects=false` alone is overridden by URL-specific config!
          const genericOnly = yield* runGitCapture(repoDir, [
            "-c",
            "http.followRedirects=false",
            "config",
            "--get-urlmatch",
            "http.followRedirects",
            verifiedPushUrl,
          ]);
          expect(genericOnly.exitCode).toBe(0);
          expect(genericOnly.stdout.trim()).toBe("true");

          // With buildPinnedRemoteGitInvocation, Git resolves http.followRedirects to "false" for both standard and "="-containing HTTPS URLs!
          const standardInvocation = buildPinnedRemoteGitInvocation({
            verifiedPushUrl,
            destinationToken: "t3-merge-train-verified-test1:",
            subcommandArgs: [
              "--no-optional-locks",
              "config",
              "--get-urlmatch",
              "http.followRedirects",
              verifiedPushUrl,
            ],
          });
          const standardResolved = yield* runCommandCapture({
            command: "git",
            args: ["-c", "core.quotePath=false", ...standardInvocation.args],
            cwd: repoDir,
            ...(standardInvocation.env ? { env: standardInvocation.env } : {}),
          });
          expect(standardResolved.exitCode).toBe(0);
          expect(standardResolved.stdout.trim()).toBe("false");

          const equalsInvocation = buildPinnedRemoteGitInvocation({
            verifiedPushUrl: verifiedEqualsUrl,
            destinationToken: "t3-merge-train-verified-test2:",
            subcommandArgs: [
              "--no-optional-locks",
              "config",
              "--get-urlmatch",
              "http.followRedirects",
              verifiedEqualsUrl,
            ],
            baseEnv: process.env,
          });
          const equalsResolved = yield* runCommandCapture({
            command: "git",
            args: ["-c", "core.quotePath=false", ...equalsInvocation.args],
            cwd: repoDir,
            ...(equalsInvocation.env ? { env: equalsInvocation.env } : {}),
          });
          expect(equalsResolved.exitCode).toBe(0);
          expect(equalsResolved.stdout.trim()).toBe("false");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R3 Finding 2: binds push atomically with --force-with-lease=<ref>:<oid> and fails closed on concurrent remote rewind or branch disappearance",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
          const initialBase = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          // Advance target & fork by one commit so we have an older commit to simulate a concurrent remote rewind.
          yield* fs.writeFileString(path.join(repoDir, "step1.txt"), "step 1\n");
          yield* runGitOk(repoDir, ["add", "step1.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: advance baseline"]);
          yield* runGitOk(repoDir, ["push", "fork", targetBranch]);
          const checkedRemoteTip = yield* runGitOk(bareForkDir, [
            "rev-parse",
            `refs/heads/${targetBranch}`,
          ]);

          yield* runGitOk(repoDir, ["checkout", "-b", "t3/r3-f2-lease"]);
          yield* fs.writeFileString(path.join(repoDir, "lease.txt"), "lease test\n");
          yield* runGitOk(repoDir, ["add", "lease.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: lease test"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Part 1: Concurrent remote rewind right AFTER inspectRemoteTargetTip and BEFORE git push executes ->
          // Git's --force-with-lease=refs/heads/<target>:<checkedRemoteTip> MUST reject the push atomically!
          let observedPushArgs: ReadonlyArray<string> = [];
          const recordedVp1: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const rewindResult = yield* runMergeTrain(
            {
              branch: "t3/r3-f2-lease",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp1),
              onBeforeRemoteGit: ({ operation, args }) =>
                Effect.gen(function* () {
                  if (operation === "push") {
                    observedPushArgs = args;
                    yield* runGitOk(bareForkDir, [
                      "update-ref",
                      `refs/heads/${targetBranch}`,
                      initialBase,
                    ]);
                  }
                }),
            },
          );
          expect(rewindResult.ok).toBe(false);
          expect(rewindResult.pushed).toBe(false);
          expect(observedPushArgs).toContain(
            `--force-with-lease=refs/heads/${targetBranch}:${checkedRemoteTip}`,
          );
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            initialBase,
          );

          // Part 2: Restore remote tip and local target, then delete the remote branch right before pushVerifiedOid
          // (in onBeforePush) -> MUST fail closed and refuse to recreate the disappeared branch!
          yield* runGitOk(bareForkDir, [
            "update-ref",
            `refs/heads/${targetBranch}`,
            checkedRemoteTip,
          ]);
          yield* runGitOk(repoDir, ["reset", "--hard", checkedRemoteTip]);

          const recordedVp2: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const disappearedBeforeCheck = yield* runMergeTrain(
            {
              branch: "t3/r3-f2-lease",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp2),
              onBeforePush: () =>
                runGitOk(bareForkDir, ["update-ref", "-d", `refs/heads/${targetBranch}`]).pipe(
                  Effect.asVoid,
                ),
            },
          );
          expect(disappearedBeforeCheck.ok).toBe(false);
          expect(disappearedBeforeCheck.pushed).toBe(false);
          expect(disappearedBeforeCheck.errors.join("\n")).toContain("disappeared before push");
          const missingAfterDisappear = yield* runGitCapture(bareForkDir, [
            "rev-parse",
            "--verify",
            `refs/heads/${targetBranch}`,
          ]);
          expect(missingAfterDisappear.exitCode).not.toBe(0);

          // Part 3: Restore remote tip and local target, then delete the remote branch right before git push executes
          // (in onBeforeRemoteGit push) -> Git's --force-with-lease=<ref>:<oid> MUST reject recreating it!
          yield* runGitOk(bareForkDir, [
            "update-ref",
            `refs/heads/${targetBranch}`,
            checkedRemoteTip,
          ]);
          yield* runGitOk(repoDir, ["reset", "--hard", checkedRemoteTip]);

          const recordedVp3: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const disappearedAtPush = yield* runMergeTrain(
            {
              branch: "t3/r3-f2-lease",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVp3),
              onBeforeRemoteGit: ({ operation }) =>
                operation === "push"
                  ? runGitOk(bareForkDir, ["update-ref", "-d", `refs/heads/${targetBranch}`]).pipe(
                      Effect.asVoid,
                    )
                  : Effect.void,
            },
          );
          expect(disappearedAtPush.ok).toBe(false);
          expect(disappearedAtPush.pushed).toBe(false);
          const missingAfterPushDelete = yield* runGitCapture(bareForkDir, [
            "rev-parse",
            "--verify",
            `refs/heads/${targetBranch}`,
          ]);
          expect(missingAfterPushDelete.exitCode).not.toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R3 Finding 3: fails closed when fork branch is missing by default, and audits full outgoing range before creating with --allow-create-remote-branch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
          const rootCommit = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          // Delete remote branch so fork does not have refs/heads/<target> yet.
          yield* runGitOk(bareForkDir, ["update-ref", "-d", `refs/heads/${targetBranch}`]);
          yield* runGitOk(repoDir, ["branch", "--unset-upstream"]).pipe(Effect.ignore);

          // Add a clean candidate branch.
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/r3-f3-create"]);
          yield* fs.writeFileString(path.join(repoDir, "created.txt"), "created cleanly\n");
          yield* runGitOk(repoDir, ["add", "created.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: clean change for missing remote"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // Part 1: Regular path MUST fail closed when remote branch is missing and --allow-create-remote-branch is false.
          const recordedVpBlocked: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const regularMissing = yield* runMergeTrain(
            {
              branch: "t3/r3-f3-create",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpBlocked) },
          );
          expect(regularMissing.ok).toBe(false);
          expect(regularMissing.errors.join("\n")).toContain("--allow-create-remote-branch");
          expect(recordedVpBlocked).toHaveLength(0);
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(rootCommit);

          // Part 2: alreadyUpToDate retry path MUST ALSO fail closed when remote branch is missing by default!
          const retryMissing = yield* runMergeTrain(
            {
              commit: rootCommit,
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpBlocked) },
          );
          expect(retryMissing.ok).toBe(false);
          expect(retryMissing.alreadyUpToDate).toBe(true);
          expect(retryMissing.pushed).toBe(false);
          expect(retryMissing.errors.join("\n")).toContain("--allow-create-remote-branch");
          expect(recordedVpBlocked).toHaveLength(0);

          // Part 3: With --allow-create-remote-branch, a local-only commit touching a protected path on target
          // MUST still be caught and blocked in BOTH regular and alreadyUpToDate paths!
          yield* fs.makeDirectory(path.join(repoDir, "apps/server/src/persistence"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(repoDir, "apps/server/src/persistence/Migrations.ts"),
            "export const blocked = true;\n",
          );
          yield* runGitOk(repoDir, ["add", "apps/server/src/persistence/Migrations.ts"]);
          yield* runGitOk(repoDir, [
            "commit",
            "-m",
            "chore: protected commit before branch create",
          ]);
          const protectedTargetHead = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          const createBlockedRegular = yield* runMergeTrain(
            {
              branch: "t3/r3-f3-create",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              allowCreateRemoteBranch: true,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpBlocked) },
          );
          expect(createBlockedRegular.ok).toBe(false);
          expect(createBlockedRegular.touchedProtectedPaths).toEqual([
            "apps/server/src/persistence/Migrations.ts",
          ]);
          expect(recordedVpBlocked).toHaveLength(0);

          const createBlockedRetry = yield* runMergeTrain(
            {
              commit: protectedTargetHead,
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              allowCreateRemoteBranch: true,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpBlocked) },
          );
          expect(createBlockedRetry.ok).toBe(false);
          expect(createBlockedRetry.touchedProtectedPaths).toEqual([
            "apps/server/src/persistence/Migrations.ts",
          ]);
          expect(recordedVpBlocked).toHaveLength(0);

          // Part 4: Reset target to clean rootCommit, opt in with --allow-create-remote-branch --base <rootCommit>,
          // verify check:changed runs against rootCommit and git push uses empty-lease `--force-with-lease=refs/heads/<target>:`!
          yield* runGitOk(repoDir, ["reset", "--hard", rootCommit]);
          const recordedVpCreate: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          let createPushArgs: ReadonlyArray<string> = [];
          const createdOk = yield* runMergeTrain(
            {
              branch: "t3/r3-f3-create",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              base: rootCommit,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              allowCreateRemoteBranch: true,
              keepWorktree: false,
            },
            {
              runVpCheck: stubPassingVp(recordedVpCreate),
              onBeforeRemoteGit: ({ operation, args }) =>
                Effect.sync(() => {
                  if (operation === "push") {
                    createPushArgs = args;
                  }
                }),
            },
          );
          expect(createdOk.ok).toBe(true);
          expect(createdOk.pushed).toBe(true);
          expect(recordedVpCreate.map((c) => c.args)).toEqual([
            ["run", "check:changed", rootCommit],
          ]);
          expect(createPushArgs).toContain(`--force-with-lease=refs/heads/${targetBranch}:`);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            createdOk.verifiedSha,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "separates fork-owned sensitive release paths from protected upstream paths and enforces commit-and-path-bound maintainer approval",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          expect(isProtectedPath(".github/workflows/hub-release.yml")).toBe(false);
          expect(isProtectedPath(".github/actions/setup-ci-deps/action.yml")).toBe(true);
          expect(isProtectedPath("scripts/build-cli-archive.ts")).toBe(true);
          expect(isProtectedPath("scripts/update-release-package-versions.ts")).toBe(true);
          expect(isProtectedPath("scripts/apply-web-brand-assets.ts")).toBe(true);
          expect(
            isProtectedPath("apps/mobile/plugins/withoutIosPersonalTeamCapabilities.cjs"),
          ).toBe(true);
          expect(isSensitiveForkReleasePath(".github/workflows/hub-release.yml")).toBe(true);
          expect(isSensitiveForkReleasePath("scripts/build-desktop-artifact.ts")).toBe(true);
          expect(isSensitiveForkReleasePath("scripts/projectHub/merge-train.ts")).toBe(true);
          expect(
            isSensitiveForkReleasePath("apps/server/src/projectHub/ProjectHubDevOpsLoops.ts"),
          ).toBe(true);
          expect(isSensitiveForkReleasePath("./.GitHub\\Workflows\\Hub-Web-Deploy.yml")).toBe(true);
          expect(isSensitiveForkReleasePath("foo/../brand/brand.json")).toBe(true);
          expect(isSensitiveForkReleasePath("../../infra/relay/src/worker.ts")).toBe(true);
          expect(isProtectedPath("foo/../.github/workflows/ci.yml")).toBe(true);
          expect(
            findSensitiveForkReleasePaths([
              ".github/workflows/ci.yml",
              ".github/workflows/hub-release.yml",
              "brand/asset.png",
              "brand/Asset.png",
              "scripts/projectHub/relay-build-config.ts",
            ]),
          ).toEqual([
            ".github/workflows/hub-release.yml",
            "brand/asset.png",
            "brand/Asset.png",
            "scripts/projectHub/relay-build-config.ts",
          ]);

          // Bare --maintainer-approved without commit-and-path binding fails closed in CLI parsing.
          const bareFlag = parseMergeTrainArgs([
            "--branch",
            "t3/fork-release",
            "--maintainer-approved",
          ]);
          expect(bareFlag.kind).toBe("error");

          const sampleSha = "a".repeat(40);
          const parsedBound = parseMergeTrainArgs([
            "--branch",
            "t3/fork-release",
            "--maintainer-approved",
            "--maintainer-approved-sha",
            sampleSha,
            "--maintainer-approved-path",
            "brand/asset.png",
            "--maintainer-approved-path",
            "brand/Asset.png",
          ]);
          expect(parsedBound.kind).toBe("options");
          if (parsedBound.kind === "options") {
            expect(parsedBound.options.maintainerApproved).toBe(true);
            expect(parsedBound.options.maintainerApprovedSha).toBe(sampleSha);
            expect(parsedBound.options.maintainerApprovedPaths).toEqual([
              "brand/asset.png",
              "brand/Asset.png",
            ]);
          }

          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();

          // Branch touching ONLY fork-owned sensitive release files (including case-distinct paths)
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/fork-release-edit"]);
          yield* fs.makeDirectory(path.join(repoDir, ".github/workflows"), { recursive: true });
          yield* fs.makeDirectory(path.join(repoDir, "brand"), { recursive: true });
          yield* fs.writeFileString(
            path.join(repoDir, ".github/workflows/hub-release.yml"),
            "name: Hub Release\n",
          );
          yield* fs.writeFileString(path.join(repoDir, "brand/asset.png"), "lower\n");
          yield* fs.writeFileString(path.join(repoDir, "brand/Asset.png"), "upper\n");
          yield* runGitOk(repoDir, ["add", "."]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: update fork release"]);
          const reviewedSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          // 1. Refused without approval, with empty touchedProtectedPaths
          const blocked = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            keepWorktree: false,
          });
          expect(blocked.ok).toBe(false);
          expect(blocked.touchedProtectedPaths).toEqual([]);
          expect(blocked.touchedSensitiveForkReleasePaths).toEqual([
            ".github/workflows/hub-release.yml",
            "brand/Asset.png",
            "brand/asset.png",
          ]);

          // 2. Bare boolean maintainerApproved: true without SHA+paths binding fails closed!
          const bareBlocked = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApproved: true,
            keepWorktree: false,
          });
          expect(bareBlocked.ok).toBe(false);
          expect(bareBlocked.errors.join(" ")).toContain("commit-and-path binding");

          // 3. Case-distinct partial path approval fails closed (brand/asset.png does NOT cover brand/Asset.png)
          const partialPathBlocked = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApproved: true,
            maintainerApprovedSha: reviewedSha,
            maintainerApprovedPaths: [".github/workflows/hub-release.yml", "brand/asset.png"],
            keepWorktree: false,
          });
          expect(partialPathBlocked.ok).toBe(false);
          expect(partialPathBlocked.errors.join(" ")).toContain("brand/Asset.png");

          // 4. Rejected approval receipt fails closed!
          const receiptDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-merge-train-receipt-",
          });
          const rejectedReceiptPath = path.join(receiptDir, "rejected.json");
          yield* fs.writeFileString(
            rejectedReceiptPath,
            JSON.stringify({
              state: "rejected",
              candidateHeadSha: reviewedSha,
              sensitiveForkReleasePaths: [
                ".github/workflows/hub-release.yml",
                "brand/Asset.png",
                "brand/asset.png",
              ],
            }),
          );
          const rejectedBlocked = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApprovalFile: rejectedReceiptPath,
            keepWorktree: false,
          });
          expect(rejectedBlocked.ok).toBe(false);
          expect(rejectedBlocked.errors.join(" ")).toContain("rejected");

          // 5. Valid commit-and-path-bound approval receipt succeeds!
          const approvedReceiptPath = path.join(receiptDir, "approved.json");
          yield* fs.writeFileString(
            approvedReceiptPath,
            JSON.stringify({
              state: "approved",
              approval: {
                approvedHeadSha: reviewedSha,
                approvedPaths: [
                  ".github/workflows/hub-release.yml",
                  "brand/Asset.png",
                  "brand/asset.png",
                ],
              },
            }),
          );
          const approved = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApprovalFile: approvedReceiptPath,
            keepWorktree: false,
          });
          expect(approved.ok).toBe(true);
          expect(approved.touchedProtectedPaths).toEqual([]);
          expect(approved.touchedSensitiveForkReleasePaths).toEqual([
            ".github/workflows/hub-release.yml",
            "brand/Asset.png",
            "brand/asset.png",
          ]);

          // 6. Moving the branch after review invalidates the old commit-bound approval!
          yield* runGitOk(repoDir, ["checkout", "t3/fork-release-edit"]);
          yield* fs.writeFileString(path.join(repoDir, "brand/brand.json"), '{"shortName":"B3"}\n');
          yield* runGitOk(repoDir, ["add", "."]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: unreviewed follow-up commit"]);
          const movedSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const movedBranchBlocked = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApprovalFile: approvedReceiptPath,
            keepWorktree: false,
          });
          expect(movedBranchBlocked.ok).toBe(false);
          expect(movedBranchBlocked.errors.join(" ")).toContain("branch moved after review");

          // Even updating SHA without including newly added sensitive path brand/brand.json fails closed!
          const addedSensitiveBlocked = yield* runMergeTrain({
            branch: "t3/fork-release-edit",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApproved: true,
            maintainerApprovedSha: movedSha,
            maintainerApprovedPaths: [
              ".github/workflows/hub-release.yml",
              "brand/Asset.png",
              "brand/asset.png",
            ],
            keepWorktree: false,
          });
          expect(addedSensitiveBlocked.ok).toBe(false);
          expect(addedSensitiveBlocked.errors.join(" ")).toContain("brand/brand.json");

          // 7. Mixed branch touching protected upstream ci.yml STILL fails even with matching SHA + paths
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/mixed-fork-and-upstream"]);
          yield* fs.makeDirectory(path.join(repoDir, ".github/workflows"), { recursive: true });
          yield* fs.writeFileString(path.join(repoDir, ".github/workflows/ci.yml"), "name: CI\n");
          yield* fs.writeFileString(
            path.join(repoDir, ".github/workflows/hub-release.yml"),
            "name: Hub Release\n",
          );
          yield* runGitOk(repoDir, ["add", "."]);
          yield* runGitOk(repoDir, ["commit", "-m", "bad: touches ci and hub-release"]);
          const mixedSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const mixedBlocked = yield* runMergeTrain({
            branch: "t3/mixed-fork-and-upstream",
            target: targetBranch,
            remote: "fork",
            repo: repoDir,
            skipPush: true,
            skipI18n: true,
            dryRun: true,
            allowDirtyTarget: false,
            maintainerApproved: true,
            maintainerApprovedSha: mixedSha,
            maintainerApprovedPaths: [".github/workflows/hub-release.yml"],
            keepWorktree: false,
          });
          expect(mixedBlocked.ok).toBe(false);
          expect(mixedBlocked.touchedProtectedPaths).toEqual([".github/workflows/ci.yml"]);
          expect(mixedBlocked.touchedSensitiveForkReleasePaths).toEqual([
            ".github/workflows/hub-release.yml",
          ]);

          // 8. Candidate maintainer approval does NOT waive unrelated local-only sensitive commits already on target
          yield* runGitOk(repoDir, ["checkout", targetBranch]);
          yield* fs.makeDirectory(path.join(repoDir, "brand"), { recursive: true });
          yield* fs.writeFileString(
            path.join(repoDir, "brand/local-unreviewed.png"),
            "unreviewed\n",
          );
          yield* runGitOk(repoDir, ["add", "brand/local-unreviewed.png"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: unreviewed local target commit"]);
          const recordedVpLocal: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const localOutgoingBlocked = yield* runMergeTrain(
            {
              commit: reviewedSha,
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              maintainerApprovalFile: approvedReceiptPath,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpLocal) },
          );
          expect(localOutgoingBlocked.ok).toBe(false);
          expect(localOutgoingBlocked.touchedSensitiveForkReleasePaths).toEqual([
            "brand/local-unreviewed.png",
          ]);
          expect(recordedVpLocal).toEqual([]);
          // Remote target was never touched
          expect(
            yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`]),
          ).not.toBe(reviewedSha);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Task #96 R2 P1-1: fails closed post-rebase when an approved sensitive release file cleanly 3-way merges with target edits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();

          // Seed a multi-line sensitive fork-release file on both local target and remote.
          const brandPath = path.join(repoDir, "brand/brand.json");
          yield* fs.makeDirectory(path.join(repoDir, "brand"), { recursive: true });
          yield* fs.writeFileString(
            brandPath,
            [
              "{",
              '  "shortName": "B3",',
              '  "line2": "keep",',
              '  "line3": "keep",',
              '  "line4": "keep",',
              '  "line5": "keep",',
              '  "line6": "keep",',
              '  "line7": "keep",',
              '  "releaseChannel": "stable"',
              "}",
              "",
            ].join("\n"),
          );
          yield* runGitOk(repoDir, ["add", "brand/brand.json"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: seed brand.json"]);
          yield* runGitOk(repoDir, ["push", "fork", targetBranch]);

          // Candidate modifies the top field (shortName).
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/p1-1-candidate"]);
          yield* fs.writeFileString(
            brandPath,
            [
              "{",
              '  "shortName": "B3 Candidate",',
              '  "line2": "keep",',
              '  "line3": "keep",',
              '  "line4": "keep",',
              '  "line5": "keep",',
              '  "line6": "keep",',
              '  "line7": "keep",',
              '  "releaseChannel": "stable"',
              "}",
              "",
            ].join("\n"),
          );
          yield* runGitOk(repoDir, ["commit", "-am", "chore: candidate brand edit"]);
          const candidateSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          // Target concurrently modifies the bottom field (releaseChannel) — non-overlapping, so git rebase 3-way merges cleanly.
          yield* runGitOk(repoDir, ["checkout", targetBranch]);
          yield* fs.writeFileString(
            brandPath,
            [
              "{",
              '  "shortName": "B3",',
              '  "line2": "keep",',
              '  "line3": "keep",',
              '  "line4": "keep",',
              '  "line5": "keep",',
              '  "line6": "keep",',
              '  "line7": "keep",',
              '  "releaseChannel": "nightly"',
              "}",
              "",
            ].join("\n"),
          );
          yield* runGitOk(repoDir, ["commit", "-am", "chore: target brand edit"]);
          yield* runGitOk(repoDir, ["push", "fork", targetBranch]);
          const targetBefore = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const result = yield* runMergeTrain(
            {
              commit: candidateSha,
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              maintainerApproved: true,
              maintainerApprovedSha: candidateSha,
              maintainerApprovedPaths: ["brand/brand.json"],
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );

          expect(result.ok).toBe(false);
          expect(result.touchedSensitiveForkReleasePaths).toEqual(["brand/brand.json"]);
          expect(result.errors.join("\n")).toContain("changed during rebase");
          expect(result.errors.join("\n")).toContain("brand/brand.json");
          expect(recordedVp).toHaveLength(0);
          // Target and remote remain completely unchanged.
          expect(yield* runGitOk(repoDir, ["rev-parse", "HEAD"])).toBe(targetBefore);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            targetBefore,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Task #96 R2 P1-2: audits every outgoing commit (catching reverted sensitive edits) and refuses unpushed --base bypass on remote branch creation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, bareForkDir, targetBranch } = yield* createTestGitFixture();
          const remoteBaseSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          // (a) Local target adds a sensitive release-file edit followed immediately by its revert.
          yield* fs.makeDirectory(path.join(repoDir, "brand"), { recursive: true });
          yield* fs.writeFileString(
            path.join(repoDir, "brand/brand.json"),
            '{"shortName":"Tampered"}\n',
          );
          yield* runGitOk(repoDir, ["add", "brand/brand.json"]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: unreviewed sensitive edit"]);
          const sensitiveEditSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);
          yield* runGitOk(repoDir, ["revert", "--no-edit", sensitiveEditSha]);
          const revertedTargetSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          // Confirm the two-tip diff is completely empty (cancels out in the final tree).
          expect(
            yield* runGitOk(repoDir, [
              "diff",
              "--name-only",
              `${remoteBaseSha}..${revertedTargetSha}`,
            ]),
          ).toBe("");

          // A clean standard candidate tries to land on top of local target.
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/p1-2-standard"]);
          yield* fs.writeFileString(path.join(repoDir, "clean.txt"), "clean standard change\n");
          yield* runGitOk(repoDir, ["add", "clean.txt"]);
          yield* runGitOk(repoDir, ["commit", "-m", "feat: clean standard change"]);
          yield* runGitOk(repoDir, ["checkout", targetBranch]);

          const recordedVpRevert: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const revertBlocked = yield* runMergeTrain(
            {
              branch: "t3/p1-2-standard",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpRevert) },
          );
          expect(revertBlocked.ok).toBe(false);
          expect(revertBlocked.touchedSensitiveForkReleasePaths).toEqual(["brand/brand.json"]);
          expect(recordedVpRevert).toHaveLength(0);
          expect(yield* runGitOk(bareForkDir, ["rev-parse", `refs/heads/${targetBranch}`])).toBe(
            remoteBaseSha,
          );

          // (b) On remote branch creation, passing --base equal to local target tip MUST NOT hide
          // unpushed sensitive commits on target!
          yield* runGitOk(bareForkDir, ["update-ref", "-d", `refs/heads/${targetBranch}`]);
          yield* runGitOk(repoDir, ["branch", "--unset-upstream"]).pipe(Effect.ignore);
          yield* runGitOk(repoDir, ["reset", "--hard", sensitiveEditSha]);

          const recordedVpCreateBypass: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const createBypassBlocked = yield* runMergeTrain(
            {
              branch: "t3/p1-2-standard",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              base: sensitiveEditSha,
              skipPush: false,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              allowCreateRemoteBranch: true,
              keepWorktree: false,
            },
            { runVpCheck: stubPassingVp(recordedVpCreateBypass) },
          );
          expect(createBypassBlocked.ok).toBe(false);
          expect(createBypassBlocked.touchedSensitiveForkReleasePaths).toEqual([
            "brand/brand.json",
          ]);
          expect(recordedVpCreateBypass).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Task #96 R3 P2-1: post-rebase blob verification preserves literal trailing spaces in sensitive Git paths",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { repoDir, targetBranch } = yield* createTestGitFixture();

          const spacedPath = "brand/release-note ";
          yield* fs.makeDirectory(path.join(repoDir, "brand"), { recursive: true });
          yield* fs.writeFileString(
            path.join(repoDir, spacedPath),
            "line1=base\nline2=mid1\nline3=mid2\nline4=mid3\nline5=base\n",
          );
          yield* runGitOk(repoDir, ["add", "--", spacedPath]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: add trailing-space brand file"]);

          // Candidate edits line 1; target edits line 5 so git rebases cleanly without conflict.
          yield* runGitOk(repoDir, ["checkout", "-b", "t3/r3-p2-1-trailing-space"]);
          yield* fs.writeFileString(
            path.join(repoDir, spacedPath),
            "line1=candidate\nline2=mid1\nline3=mid2\nline4=mid3\nline5=base\n",
          );
          yield* runGitOk(repoDir, ["add", "--", spacedPath]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: candidate edits line 1"]);
          const candidateSha = yield* runGitOk(repoDir, ["rev-parse", "HEAD"]);

          yield* runGitOk(repoDir, ["checkout", targetBranch]);
          yield* fs.writeFileString(
            path.join(repoDir, spacedPath),
            "line1=base\nline2=mid1\nline3=mid2\nline4=mid3\nline5=target\n",
          );
          yield* runGitOk(repoDir, ["add", "--", spacedPath]);
          yield* runGitOk(repoDir, ["commit", "-m", "chore: target edits line 5"]);

          const recordedVp: Array<{
            readonly worktreePath: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, string>>;
          }> = [];
          const result = yield* runMergeTrain(
            {
              branch: "t3/r3-p2-1-trailing-space",
              target: targetBranch,
              remote: "fork",
              repo: repoDir,
              skipPush: true,
              skipI18n: true,
              dryRun: false,
              allowDirtyTarget: false,
              keepWorktree: false,
              maintainerApproval: {
                decision: "approved",
                approvedHeadSha: candidateSha,
                approvedPaths: [spacedPath],
              },
            },
            { runVpCheck: stubPassingVp(recordedVp) },
          );
          expect(result.ok).toBe(false);
          expect(result.errors.join("\n")).toContain("no longer match maintainer-approved commit");
          expect(result.touchedSensitiveForkReleasePaths).toEqual([spacedPath]);
          expect(recordedVp).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
