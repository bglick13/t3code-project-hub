import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runGitCapture, type CommandResult } from "./fork-safety.ts";
import {
  buildMergeTrainCheckEnv,
  evaluateMergeTrainRemoteSafety,
  findProtectedPaths,
  formatMergeTrainHelp,
  isProtectedPath,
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
  const targetBranch = options?.targetBranch ?? "feat/project-hub";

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
        target: "feat/project-hub",
        remote: "fork",
        skipPush: false,
        skipI18n: false,
        dryRun: false,
        allowDirtyTarget: false,
        keepWorktree: false,
      },
    });

    expect(
      parseMergeTrainArgs([
        "--commit",
        "deadbeef",
        "--target",
        "main",
        "--remote",
        "personal",
        "--repo",
        "/tmp/custom",
        "--skip-push",
        "--skip-i18n",
        "--dry-run",
        "--allow-dirty-target",
        "--keep-worktree",
      ]),
    ).toEqual({
      kind: "options",
      options: {
        commit: "deadbeef",
        target: "main",
        remote: "personal",
        repo: "/tmp/custom",
        skipPush: true,
        skipI18n: true,
        dryRun: true,
        allowDirtyTarget: true,
        keepWorktree: true,
      },
    });
  });

  it("detects every protected exact path and protected directory prefix", () => {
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
        pushUrls: ["https://github.com/bglick13/t3code-project-hub.git"],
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
        pushUrls: ["https://github.com/bglick13/t3code-project-hub.git"],
      }),
    ).toEqual({ ok: true, errors: [] });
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
        target: "feat/project-hub",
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
      },
    );
    expect(planned.map((step) => step.command)).toContain("vp");
    expect(planned.some((step) => step.args.includes("i18n:check"))).toBe(true);
    expect(planned.some((step) => step.args.includes("check:changed"))).toBe(true);
    expect(planned.some((step) => step.args.includes("--ff-only"))).toBe(true);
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

          // Both vp checks ran with sanitized env and TMPDIR=/tmp.
          expect(recordedVp.map((call) => call.args)).toEqual([
            ["run", "i18n:check"],
            ["run", "check:changed"],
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
          expect(checkFailResult.errors.join("\n")).toContain("check:changed failed");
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
});
