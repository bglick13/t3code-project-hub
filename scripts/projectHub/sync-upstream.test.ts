import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildSanitizedCheckEnv,
  evaluateRemoteSafety,
  findMatchingUrlRewriteRules,
  formatPlannedCommand,
  inspectGitRemotes,
  isUpstreamRepositoryUrl,
  parseGitHubRepoSlug,
  parseGitUrlRewriteRules,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  shellQuote,
  type CommandResult,
} from "./fork-safety.ts";
import {
  buildForkPushArgs,
  inspectForkTargetTip,
  parseBehindAheadCounts,
  parseGitWorktreeList,
  parseLsRemoteRefOid,
  parseSyncUpstreamArgs,
  planSyncCommands,
  rehearseRebaseInTempWorktree,
  resolveRehearsalWorktreePath,
  runSyncUpstream,
  validateLiveSyncPreflight,
} from "./sync-upstream.ts";

it.layer(NodeServices.layer)("projectHub/sync-upstream", (it) => {
  it.effect("parses defaults and CLI flags accurately", () =>
    Effect.sync(() => {
      const defaults = parseSyncUpstreamArgs([]);
      assert.equal(defaults.kind, "options");
      if (defaults.kind === "options") {
        assert.equal(defaults.options.dryRun, false);
        assert.equal(defaults.options.push, false);
        assert.equal(defaults.options.runChecks, true);
        assert.equal(defaults.options.fetchUpstream, true);
        assert.equal(defaults.options.branch, "main");
        assert.equal(defaults.options.upstreamRemote, "origin");
        assert.equal(defaults.options.forkRemote, "fork");
      }

      const custom = parseSyncUpstreamArgs([
        "--dry-run",
        "--push",
        "--skip-checks",
        "--no-fetch",
        "--install",
        "--branch",
        "feat/custom",
        "--fork-remote",
        "personal",
      ]);
      assert.equal(custom.kind, "options");
      if (custom.kind === "options") {
        assert.equal(custom.options.dryRun, true);
        assert.equal(custom.options.push, true);
        assert.equal(custom.options.runChecks, false);
        assert.equal(custom.options.fetchUpstream, false);
        assert.equal(custom.options.forceInstall, true);
        assert.equal(custom.options.branch, "feat/custom");
        assert.equal(custom.options.forkRemote, "personal");
      }

      assert.equal(parseSyncUpstreamArgs(["--help"]).kind, "help");
      assert.equal(parseSyncUpstreamArgs(["--unknown"]).kind, "error");
      assert.equal(parseSyncUpstreamArgs(["--branch"]).kind, "error");
      assert.equal(parseSyncUpstreamArgs(["--main-branch", "main"]).kind, "error");
    }),
  );

  it.effect(
    "enforces multi-pushurl, explicit-port, origin-always, and approved-fork safety guards",
    () =>
      Effect.sync(() => {
        assert.equal(isUpstreamRepositoryUrl("https://github.com/pingdotgg/t3code.git"), true);
        assert.equal(isUpstreamRepositoryUrl("https://github.com:443/pingdotgg/t3code.git/"), true);
        assert.equal(isUpstreamRepositoryUrl("ssh://git@github.com:22/PingDotGG/T3Code.git"), true);
        assert.equal(
          isUpstreamRepositoryUrl("ssh://git@ssh.github.com:443/pingdotgg/t3code"),
          true,
        );
        assert.equal(
          isUpstreamRepositoryUrl("https://user:token@github.com:443/pingdotgg/t3code/"),
          true,
        );
        assert.equal(isUpstreamRepositoryUrl("git@github.com:pingdotgg/t3code.git"), true);
        assert.equal(
          parseGitHubRepoSlug("ssh://git@github.com:22/pangramlabs/t3code-project-hub.git"),
          "pangramlabs/t3code-project-hub",
        );
        assert.equal(
          isUpstreamRepositoryUrl("https://github.com/pangramlabs/t3code-project-hub.git"),
          false,
        );

        const safe = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          originPushUrls: ["DISABLED"],
          originExplicitPushUrls: ["DISABLED"],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
          requireForkRemote: true,
        });
        assert.equal(safe.ok, true);
        assert.deepStrictEqual(safe.errors, []);

        // Additional pushurl on origin fails even when first pushurl is DISABLED
        const multiOriginPush = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED", "ssh://git@github.com:22/pingdotgg/t3code.git"],
          upstreamExplicitPushUrls: ["DISABLED", "ssh://git@github.com:22/pingdotgg/t3code.git"],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
          requireForkRemote: true,
        });
        assert.equal(multiOriginPush.ok, false);
        assert.match(multiOriginPush.errors[0]!, /exactly one explicit, effective pushurl/);

        // Implicit DISABLED (no explicit pushurl config) fails
        const implicitDisabled = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "DISABLED",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: [],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
          requireForkRemote: true,
        });
        assert.equal(implicitDisabled.ok, false);

        // Changing --upstream-remote still requires origin to be DISABLED
        const nonOriginUpstreamWithLiveOrigin = evaluateRemoteSafety({
          upstreamRemote: "upstream",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          originPushUrls: ["https://github.com/pingdotgg/t3code.git"],
          originExplicitPushUrls: [],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
          requireForkRemote: true,
        });
        assert.equal(nonOriginUpstreamWithLiveOrigin.ok, false);
        assert.match(nonOriginUpstreamWithLiveOrigin.errors[0]!, /Remote "origin"/);

        // Multi-pushurl on fork where second destination hits upstream with explicit port
        const multiForkWithUpstream = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          forkRemote: "fork",
          forkPushUrls: [
            "https://github.com/pangramlabs/t3code-project-hub.git",
            "ssh://git@github.com:22/pingdotgg/t3code.git",
          ],
          requireForkRemote: true,
        });
        assert.equal(multiForkWithUpstream.ok, false);
        assert.match(multiForkWithUpstream.errors[0]!, /Refusing to target upstream repository/);

        // Unapproved fork destination is rejected
        const unapprovedFork = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/otheruser/other-fork.git"],
          requireForkRemote: true,
        });
        assert.equal(unapprovedFork.ok, false);
        assert.match(unapprovedFork.errors[0]!, /Refusing unapproved push destination/);

        // Approved GitHub transport schemes pass; file://, custom://, and ext:: helpers are rejected
        assert.equal(
          parseGitHubRepoSlug("http://github.com/pangramlabs/t3code-project-hub.git"),
          "pangramlabs/t3code-project-hub",
        );
        assert.equal(
          parseGitHubRepoSlug("git://github.com/pangramlabs/t3code-project-hub.git"),
          "pangramlabs/t3code-project-hub",
        );
        for (const disallowedUrl of [
          "file://github.com/pangramlabs/t3code-project-hub.git",
          "file:///tmp/pangramlabs/t3code-project-hub.git",
          "custom://github.com/pangramlabs/t3code-project-hub.git",
          "ext::git@github.com:pangramlabs/t3code-project-hub.git",
          "ext::https://github.com/pangramlabs/t3code-project-hub.git",
        ]) {
          assert.equal(
            parseGitHubRepoSlug(disallowedUrl),
            undefined,
            `expected ${disallowedUrl} to be rejected`,
          );
          const disallowedReport = evaluateRemoteSafety({
            upstreamRemote: "origin",
            upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
            upstreamPushUrls: ["DISABLED"],
            upstreamExplicitPushUrls: ["DISABLED"],
            forkRemote: "fork",
            forkPushUrls: [disallowedUrl],
            requireForkRemote: true,
          });
          assert.equal(
            disallowedReport.ok,
            false,
            `expected safety guard to reject ${disallowedUrl}`,
          );
          assert.match(disallowedReport.errors[0]!, /Refusing unapproved push destination/);
        }

        // Multi-pushurl fork is rejected when requireSingleForkPushUrl is set for atomic sync
        const multiApprovedFork = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          forkRemote: "fork",
          forkPushUrls: [
            "https://github.com/pangramlabs/t3code-project-hub.git",
            "git@github.com:pangramlabs/t3code-project-hub.git",
          ],
          requireForkRemote: true,
          requireSingleForkPushUrl: true,
        });
        assert.equal(multiApprovedFork.ok, false);
        assert.match(multiApprovedFork.errors[0]!, /exactly one push destination for atomic sync/);
      }),
  );

  it.effect("inspectGitRemotes reads all pushurls for origin, upstream, and fork", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-inspect-remotes-" });
      yield* runGitCapture(sandbox, ["init", "-b", "main"]);
      yield* runGitCapture(sandbox, [
        "remote",
        "add",
        "origin",
        "https://github.com/pingdotgg/t3code.git",
      ]);
      yield* runGitCapture(sandbox, ["remote", "set-url", "--push", "origin", "DISABLED"]);
      yield* runGitCapture(sandbox, [
        "remote",
        "set-url",
        "--add",
        "--push",
        "origin",
        "https://github.com:443/pingdotgg/t3code.git",
      ]);
      yield* runGitCapture(sandbox, [
        "remote",
        "add",
        "fork",
        "https://github.com/pangramlabs/t3code-project-hub.git",
      ]);
      yield* runGitCapture(sandbox, [
        "remote",
        "set-url",
        "--add",
        "--push",
        "fork",
        "https://github.com/pangramlabs/t3code-project-hub.git",
      ]);
      yield* runGitCapture(sandbox, [
        "remote",
        "set-url",
        "--add",
        "--push",
        "fork",
        "ssh://git@github.com:22/pingdotgg/t3code.git",
      ]);

      const inspected = yield* inspectGitRemotes(sandbox, "origin", "fork");
      assert.deepStrictEqual(inspected.originPushUrls, [
        "DISABLED",
        "https://github.com:443/pingdotgg/t3code.git",
      ]);
      assert.deepStrictEqual(inspected.forkPushUrls, [
        "https://github.com/pangramlabs/t3code-project-hub.git",
        "ssh://git@github.com:22/pingdotgg/t3code.git",
      ]);

      const report = evaluateRemoteSafety({
        upstreamRemote: "origin",
        upstreamFetchUrl: inspected.upstreamFetchUrl,
        upstreamPushUrls: inspected.upstreamPushUrls,
        upstreamExplicitPushUrls: inspected.upstreamExplicitPushUrls,
        originPushUrls: inspected.originPushUrls,
        originExplicitPushUrls: inspected.originExplicitPushUrls,
        forkRemote: "fork",
        forkPushUrls: inspected.forkPushUrls,
        requireForkRemote: true,
      });
      assert.equal(report.ok, false);
      assert.equal(report.errors.length >= 2, true);
    }),
  );

  it.effect(
    "plans dry-run rehearsal (--no-update-refs) and live lease push commands with POSIX quoting",
    () =>
      Effect.sync(() => {
        assert.deepStrictEqual(parseBehindAheadCounts("4\t17\n"), { behind: 4, ahead: 17 });
        assert.equal(parseBehindAheadCounts("not-a-count"), undefined);
        assert.equal(
          parseLsRemoteRefOid(
            "0123456789abcdef0123456789abcdef01234567\trefs/heads/feat/project-hub\n",
            "refs/heads/feat/project-hub",
          ),
          "0123456789abcdef0123456789abcdef01234567",
        );
        assert.equal(
          resolveRehearsalWorktreePath("/Users/dev/repos/t3code", "run-1"),
          "/Users/dev/repos/.t3-sync-rehearsal-run-1",
        );

        assert.equal(shellQuote("simple"), "simple");
        assert.equal(shellQuote("a b $HOME $(id) 'q'"), "'a b $HOME $(id) '\\''q'\\'''");

        const dryParsed = parseSyncUpstreamArgs(["--dry-run"]);
        assert.equal(dryParsed.kind, "options");
        if (dryParsed.kind === "options") {
          const dryPlan = planSyncCommands(dryParsed.options, {
            currentBranch: "main",
            rehearsalDir: "/Users/dev/repos/.t3-sync-rehearsal-test/worktree",
          });
          assert.deepStrictEqual(dryPlan.map(formatPlannedCommand), [
            "git fetch origin",
            "git worktree add --detach /Users/dev/repos/.t3-sync-rehearsal-test/worktree refs/heads/main",
            "git -C /Users/dev/repos/.t3-sync-rehearsal-test/worktree rebase --no-update-refs refs/remotes/origin/main",
            "git worktree remove --force /Users/dev/repos/.t3-sync-rehearsal-test/worktree",
          ]);
        }

        const liveParsed = parseSyncUpstreamArgs(["--push"]);
        assert.equal(liveParsed.kind, "options");
        if (liveParsed.kind === "options") {
          const expectedOid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
          const livePlan = planSyncCommands(liveParsed.options, {
            currentBranch: "main",
            lockfileChanged: true,
            expectedForkBranchOid: expectedOid,
          });
          assert.deepStrictEqual(livePlan.map(formatPlannedCommand), [
            "git fetch origin",
            "git rebase refs/remotes/origin/main",
            "vp i --frozen-lockfile",
            "vp run i18n:check",
            "env -u T3CODE_PORT -u T3CODE_DEV_AUTH_TOKEN -u VITE_DEV_SERVER_URL vp run check:changed",
            `git push --no-follow-tags --force-with-lease=refs/heads/main:${expectedOid} fork refs/heads/main:refs/heads/main`,
          ]);
        }

        assert.deepStrictEqual(
          buildForkPushArgs({
            forkRemote: "fork",
            forkPushUrl: "https://github.com/pangramlabs/t3code-project-hub.git",
            branch: "feat/project-hub",
            expectedForkBranchOid: "",
          }),
          [
            "push",
            "--no-follow-tags",
            "--force-with-lease=refs/heads/feat/project-hub:",
            "https://github.com/pangramlabs/t3code-project-hub.git",
            "refs/heads/feat/project-hub:refs/heads/feat/project-hub",
          ],
        );

        const sanitized = buildSanitizedCheckEnv({
          PATH: "/usr/bin",
          T3CODE_PORT: "3773",
          T3CODE_DEV_AUTH_TOKEN: "secret",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          CUSTOM_FLAG: "keep",
        });
        for (const key of SENSITIVE_CHECK_ENV_VARS) {
          assert.equal(key in sanitized, false);
        }
        assert.equal(sanitized.PATH, "/usr/bin");
        assert.equal(sanitized.CUSTOM_FLAG, "keep");
      }),
  );

  it.effect(
    "rehearses rebases with --no-update-refs without moving stacked refs, handles failed worktree add and cleanup loudly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-rehearsal-test-" });
        const repoDir = path.join(sandbox, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });

        // Unowned sibling directory that must never be touched by rehearsal cleanup
        const unownedSibling = path.join(sandbox, ".t3-sync-rehearsal-clean");
        yield* fs.makeDirectory(unownedSibling, { recursive: true });
        yield* fs.writeFileString(path.join(unownedSibling, "keep.txt"), "precious\n");

        const git = (args: ReadonlyArray<string>) =>
          runGitCapture(repoDir, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["init", "-b", "main"]);
        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* git(["config", "rebase.updateRefs", "true"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "base"]);

        yield* git(["checkout", "-b", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(repoDir, "hub.txt"), "hub\n");
        yield* git(["add", "hub.txt"]);
        yield* git(["commit", "-m", "hub feature"]);
        // Intermediate stacked branch ref that rebase.updateRefs=true would move unless --no-update-refs is passed
        yield* git(["branch", "stacked/intermediate"]);
        const stackedBefore = (yield* git([
          "rev-parse",
          "refs/heads/stacked/intermediate",
        ])).stdout.trim();
        yield* fs.writeFileString(path.join(repoDir, "hub2.txt"), "hub2\n");
        yield* git(["add", "hub2.txt"]);
        yield* git(["commit", "-m", "hub feature 2"]);

        yield* git(["checkout", "main"]);
        yield* fs.writeFileString(path.join(repoDir, "upstream.txt"), "upstream\n");
        yield* git(["add", "upstream.txt"]);
        yield* git(["commit", "-m", "upstream change"]);

        const cleanRehearsal = yield* rehearseRebaseInTempWorktree({
          repoRoot: repoDir,
          branch: "refs/heads/feat/project-hub",
          upstreamRef: "refs/heads/main",
          suffix: "clean",
        });
        assert.equal(cleanRehearsal.ok, true);
        assert.equal(cleanRehearsal.behind, 1);
        assert.equal(cleanRehearsal.ahead, 2);
        assert.deepStrictEqual(cleanRehearsal.conflicts, []);
        // Stacked ref must not have moved despite rebase.updateRefs=true
        const stackedAfter = (yield* git([
          "rev-parse",
          "refs/heads/stacked/intermediate",
        ])).stdout.trim();
        assert.equal(stackedAfter, stackedBefore);
        // Unowned sibling dir must remain untouched
        assert.equal(yield* fs.exists(path.join(unownedSibling, "keep.txt")), true);

        // Failed worktree acquisition: worktree remove/prune must NOT be invoked, unowned dir stays intact
        const addFailCalls: Array<ReadonlyArray<string>> = [];
        const addFailOutcome = yield* rehearseRebaseInTempWorktree({
          repoRoot: repoDir,
          branch: "refs/heads/feat/project-hub",
          upstreamRef: "refs/heads/main",
          suffix: "add-fail",
          runGit: (cwd, args) => {
            addFailCalls.push(args);
            if (args[0] === "worktree" && args[1] === "add") {
              return Effect.succeed<CommandResult>({
                exitCode: 128,
                stdout: "",
                stderr: "fatal: simulated worktree add failure",
              });
            }
            return runGitCapture(cwd, args);
          },
        });
        assert.equal(addFailOutcome.ok, false);
        assert.match(addFailOutcome.detail ?? "", /simulated worktree add failure/);
        assert.equal(
          addFailCalls.some((call) => call[0] === "worktree" && call[1] === "remove"),
          false,
        );
        assert.equal(
          addFailCalls.some((call) => call[0] === "worktree" && call[1] === "prune"),
          false,
        );
        assert.equal(yield* fs.exists(path.join(unownedSibling, "keep.txt")), true);

        // Failed worktree cleanup: must fail loudly (ok=false) instead of silently reporting clean
        const cleanupFailOutcome = yield* rehearseRebaseInTempWorktree({
          repoRoot: repoDir,
          branch: "refs/heads/feat/project-hub",
          upstreamRef: "refs/heads/main",
          suffix: "cleanup-fail",
          runGit: (cwd, args) => {
            if (args[0] === "worktree" && args[1] === "remove") {
              return runGitCapture(cwd, args).pipe(
                Effect.as<CommandResult>({
                  exitCode: 1,
                  stdout: "",
                  stderr: "simulated cleanup failure",
                }),
              );
            }
            return runGitCapture(cwd, args);
          },
        });
        assert.equal(cleanupFailOutcome.ok, false);
        assert.match(cleanupFailOutcome.detail ?? "", /git worktree remove failed/);

        // Spawn/stream Effect error mid-rehearsal MUST still unregister the worktree and remove owned dir
        const spawnFailExit = yield* Effect.exit(
          rehearseRebaseInTempWorktree({
            repoRoot: repoDir,
            branch: "refs/heads/feat/project-hub",
            upstreamRef: "refs/heads/main",
            suffix: "spawn-err",
            runGit: (cwd, args) => {
              if (args[0] === "rebase") {
                return runCommandCapture({
                  command: "__nonexistent_git_spawn_test__",
                  args: [],
                  cwd,
                });
              }
              return runGitCapture(cwd, args);
            },
          }),
        );
        assert.equal(Exit.isFailure(spawnFailExit), true);
        const worktreesAfterSpawnFail = (yield* git(["worktree", "list", "--porcelain"])).stdout;
        assert.equal(
          worktreesAfterSpawnFail.includes(".t3-sync-rehearsal-spawn-err-"),
          false,
          `expected rehearsal worktree to be unregistered, got:\n${worktreesAfterSpawnFail}`,
        );
        const remainingSandboxEntries = yield* fs.readDirectory(sandbox);
        assert.equal(
          remainingSandboxEntries.some((name) => name.startsWith(".t3-sync-rehearsal-spawn-err-")),
          false,
          `expected owned rehearsal dir to be removed, got: ${remainingSandboxEntries.join(", ")}`,
        );

        // Conflict rehearsal still detects conflicts and cleans up owned dir
        yield* git(["checkout", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "hub edit\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "hub shared edit"]);

        yield* git(["checkout", "main"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "upstream edit\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "upstream shared edit"]);

        const conflictRehearsal = yield* rehearseRebaseInTempWorktree({
          repoRoot: repoDir,
          branch: "refs/heads/feat/project-hub",
          upstreamRef: "refs/heads/main",
          suffix: "conflict",
        });
        assert.equal(conflictRehearsal.ok, false);
        assert.equal(conflictRehearsal.behind, 2);
        assert.equal(conflictRehearsal.ahead, 3);
        assert.deepStrictEqual(conflictRehearsal.conflicts, ["shared.txt"]);
      }),
  );

  it.effect(
    "rejects missing or checked-out-elsewhere target branch and unpulled fork commits before mutating main",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-preflight-" });
        const originBare = path.join(sandbox, "origin.git");
        const forkBare = path.join(sandbox, "fork.git");
        const repoDir = path.join(sandbox, "repo");
        const otherWtDir = path.join(sandbox, "other-wt");

        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", repoDir]);

        const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "a.txt"), "a\n");
        yield* git(["add", "a.txt"]);
        yield* git(["commit", "-m", "initial"]);

        yield* git(["remote", "add", "origin", originBare]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* git(["remote", "add", "fork", forkBare]);
        yield* git(["push", "fork", "main"]);

        yield* git(["checkout", "-b", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(repoDir, "hub.txt"), "hub1\n");
        yield* git(["add", "hub.txt"]);
        yield* git(["commit", "-m", "hub1"]);
        yield* git(["push", "fork", "feat/project-hub"]);

        // Advance origin/main via a temporary clone so local main is behind origin/main
        const upstreamClone = path.join(sandbox, "upstream-clone");
        yield* runGitCapture(sandbox, ["clone", originBare, upstreamClone]);
        yield* git(["config", "user.name", "Upstream"], upstreamClone);
        yield* git(["config", "user.email", "upstream@example.com"], upstreamClone);
        yield* fs.writeFileString(path.join(upstreamClone, "up.txt"), "up\n");
        yield* git(["add", "up.txt"], upstreamClone);
        yield* git(["commit", "-m", "upstream commit"], upstreamClone);
        yield* git(["push", "origin", "main"], upstreamClone);

        yield* git(["checkout", "main"]);
        yield* git(["fetch", "origin"]);
        const mainBefore = (yield* git(["rev-parse", "refs/heads/main"])).stdout.trim();

        // 1) Missing target branch -> rejected BEFORE mutating main
        const missingTargetOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: false,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/does-not-exist",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkBare] },
        );
        assert.equal(missingTargetOk, false);
        assert.equal((yield* git(["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);

        // 2) Target branch checked out in another linked worktree -> rejected BEFORE mutating main
        yield* git(["worktree", "add", otherWtDir, "feat/project-hub"]);
        const checkedOutElsewherePreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(checkedOutElsewherePreflight.ok, false);
        assert.match(
          checkedOutElsewherePreflight.errors[0]!,
          /already checked out in another worktree/,
        );

        const checkedOutElsewhereOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: false,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkBare] },
        );
        assert.equal(checkedOutElsewhereOk, false);
        assert.equal((yield* git(["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);
        yield* git(["worktree", "remove", "--force", otherWtDir]);

        // 2b) In-progress Git operation (REBASE_HEAD) -> rejected BEFORE mutating main
        const gitDir = path.resolve(
          repoDir,
          (yield* git(["rev-parse", "--git-dir"])).stdout.trim(),
        );
        const rebaseHeadPath = path.join(gitDir, "REBASE_HEAD");
        yield* fs.writeFileString(rebaseHeadPath, `${mainBefore}\n`);
        const inProgressPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(inProgressPreflight.ok, false);
        assert.match(inProgressPreflight.errors[0]!, /REBASE_HEAD/);
        yield* fs.remove(rebaseHeadPath);

        // 3) Unpulled commit pushed to fork -> rejected BEFORE mutating main
        const forkClone = path.join(sandbox, "fork-clone");
        yield* runGitCapture(sandbox, ["clone", "-b", "feat/project-hub", forkBare, forkClone]);
        yield* git(["config", "user.name", "Other Machine"], forkClone);
        yield* git(["config", "user.email", "other@example.com"], forkClone);
        yield* fs.writeFileString(path.join(forkClone, "fork-only.txt"), "fork only\n");
        yield* git(["add", "fork-only.txt"], forkClone);
        yield* git(["commit", "-m", "fork only commit"], forkClone);
        yield* git(["push", "origin", "feat/project-hub"], forkClone);

        const tipCheck = yield* inspectForkTargetTip(repoDir, "fork", "feat/project-hub");
        assert.equal(tipCheck.ok, false);
        assert.match(tipCheck.error ?? "", /not incorporated into local/);

        const unpulledOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: true,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkBare] },
        );
        assert.equal(unpulledOk, false);
        assert.equal((yield* git(["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);

        // 4) After pulling fork-only commit, live sync + --no-follow-tags push succeeds, pushes only the
        //    target branch, and does not push local annotated tags
        const forkMainBeforeSync = (yield* runGitCapture(repoDir, [
          "ls-remote",
          "--heads",
          "fork",
          "refs/heads/main",
        ])).stdout.trim();
        yield* git(["checkout", "feat/project-hub"]);
        yield* git(["pull", "--ff-only", "fork", "feat/project-hub"]);
        yield* git(["tag", "-a", "hub-local-only", "-m", "local tag not pushed by branch sync"]);

        const preRebaseForkOid = (yield* inspectForkTargetTip(repoDir, "fork", "feat/project-hub"))
          .expectedOid;
        assert.equal(preRebaseForkOid.length >= 40, true);

        const livePushOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: true,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkBare] },
        );
        assert.equal(livePushOk, true);

        // Verify fork received feat/project-hub only: no upstream mirror push to main, no local tag
        const forkTags = yield* runGitCapture(repoDir, ["ls-remote", "--tags", "fork"]);
        assert.equal(forkTags.stdout.trim(), "");
        assert.equal(
          (yield* runGitCapture(repoDir, [
            "ls-remote",
            "--heads",
            "fork",
            "refs/heads/main",
          ])).stdout.trim(),
          forkMainBeforeSync,
        );
        assert.equal(
          (yield* inspectForkTargetTip(repoDir, "fork", "feat/project-hub")).expectedOid,
          (yield* git(["rev-parse", "refs/heads/feat/project-hub"])).stdout.trim(),
        );

        // 5) Explicit-OID lease race: the fork branch moved since preRebaseForkOid was read, so
        //    pushing with that stale expected OID must fail and leave the fork branch untouched.
        const forkBranchBeforeRace = (yield* inspectForkTargetTip(
          repoDir,
          "fork",
          "feat/project-hub",
        )).expectedOid;
        yield* git(["checkout", "main"]);
        yield* fs.writeFileString(path.join(repoDir, "race-main.txt"), "new main\n");
        yield* git(["add", "race-main.txt"]);
        yield* git(["commit", "-m", "race main commit"]);
        yield* git(["checkout", "feat/project-hub"]);
        yield* git(["rebase", "main"]);

        const stalePush = yield* runGitCapture(
          repoDir,
          buildForkPushArgs({
            forkRemote: "fork",
            forkPushUrl: forkBare,
            branch: "feat/project-hub",
            expectedForkBranchOid: preRebaseForkOid,
          }),
        );
        assert.notEqual(stalePush.exitCode, 0);
        assert.equal(
          (yield* inspectForkTargetTip(repoDir, "fork", "feat/project-hub")).expectedOid,
          forkBranchBeforeRace,
        );
      }),
  );

  it.effect("rebases a trunk named main onto origin/main and pushes only fork main", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-trunk-main-" });
      const originBare = path.join(sandbox, "origin.git");
      const forkBare = path.join(sandbox, "fork.git");
      const repoDir = path.join(sandbox, "repo");

      yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
      yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkBare]);
      yield* runGitCapture(sandbox, ["init", "-b", "main", repoDir]);
      const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
        runGitCapture(cwd, args).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
            }),
          ),
        );

      yield* git(["config", "user.name", "Test User"]);
      yield* git(["config", "user.email", "test@example.com"]);
      yield* fs.writeFileString(path.join(repoDir, "a.txt"), "a\n");
      yield* git(["add", "a.txt"]);
      yield* git(["commit", "-m", "initial"]);
      yield* git(["remote", "add", "origin", originBare]);
      yield* git(["push", "origin", "main"]);
      yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);
      yield* git(["remote", "add", "fork", forkBare]);
      yield* fs.writeFileString(path.join(repoDir, "hub.txt"), "hub\n");
      yield* git(["add", "hub.txt"]);
      yield* git(["commit", "-m", "hub"]);
      yield* git(["push", "fork", "main"]);
      yield* git(["push", "fork", "main:refs/heads/other"]);

      const upstreamClone = path.join(sandbox, "upstream-clone");
      yield* runGitCapture(sandbox, ["clone", originBare, upstreamClone]);
      yield* git(["config", "user.name", "Upstream"], upstreamClone);
      yield* git(["config", "user.email", "upstream@example.com"], upstreamClone);
      yield* fs.writeFileString(path.join(upstreamClone, "up.txt"), "up\n");
      yield* git(["add", "up.txt"], upstreamClone);
      yield* git(["commit", "-m", "upstream commit"], upstreamClone);
      yield* git(["push", "origin", "main"], upstreamClone);

      const defaults = parseSyncUpstreamArgs(["--push", "--skip-checks"]);
      assert.equal(defaults.kind, "options");
      if (defaults.kind !== "options") return;
      assert.equal(defaults.options.branch, "main");

      const otherBefore = (yield* inspectForkTargetTip(repoDir, "fork", "other")).expectedOid;
      const ok = yield* runSyncUpstream(defaults.options, repoDir, {
        approvedForkPushUrls: [forkBare],
      });
      assert.equal(ok, true);

      const localMain = (yield* git(["rev-parse", "refs/heads/main"])).stdout.trim();
      const originMain = (yield* git(["rev-parse", "refs/remotes/origin/main"])).stdout.trim();
      assert.equal((yield* git(["rev-parse", "refs/heads/main~1"])).stdout.trim(), originMain);
      assert.equal((yield* inspectForkTargetTip(repoDir, "fork", "main")).expectedOid, localMain);
      assert.equal(
        (yield* inspectForkTargetTip(repoDir, "fork", "other")).expectedOid,
        otherBefore,
      );
    }),
  );

  it.effect(
    "detects branches paused mid-rebase in another linked worktree and binds tip check + atomic push to a single validated pushurl",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-r2-" });
        const originBare = path.join(sandbox, "origin.git");
        const forkFetchBare = path.join(sandbox, "fork-fetch.git");
        const forkPushBare = path.join(sandbox, "fork-push.git");
        const forkExtraPushBare = path.join(sandbox, "fork-push-2.git");
        const repoDir = path.join(sandbox, "repo");
        const rebaseWtDir = path.join(sandbox, "rebase-wt");

        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkFetchBare]);
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkPushBare]);
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkExtraPushBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", repoDir]);

        const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "base"]);

        yield* git(["remote", "add", "origin", originBare]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);

        // Configure `fork` with a distinct fetch URL and single push URL
        yield* git(["remote", "add", "fork", forkFetchBare]);
        yield* git(["remote", "set-url", "--push", "fork", forkPushBare]);
        yield* git(["push", forkFetchBare, "main"]);
        yield* git(["push", forkPushBare, "main"]);

        yield* git(["checkout", "-b", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "hub version\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "hub commit"]);
        yield* git(["push", forkFetchBare, "feat/project-hub"]);
        yield* git(["push", forkPushBare, "feat/project-hub"]);

        // Advance origin/main with a non-conflicting commit so local main is behind origin/main
        const upstreamClone = path.join(sandbox, "upstream-clone");
        yield* runGitCapture(sandbox, ["clone", originBare, upstreamClone]);
        yield* git(["config", "user.name", "Upstream"], upstreamClone);
        yield* git(["config", "user.email", "upstream@example.com"], upstreamClone);
        yield* fs.writeFileString(path.join(upstreamClone, "up.txt"), "upstream\n");
        yield* git(["add", "up.txt"], upstreamClone);
        yield* git(["commit", "-m", "upstream commit"], upstreamClone);
        yield* git(["push", "origin", "main"], upstreamClone);

        // Create a conflicting local branch `conflict-base` for pausing a rebase in a linked worktree
        yield* git(["checkout", "main"]);
        yield* git(["checkout", "-b", "conflict-base"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "conflict version\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "conflict base"]);
        yield* git(["checkout", "main"]);
        yield* git(["fetch", "origin"]);
        const mainBefore = (yield* git(["rev-parse", "refs/heads/main"])).stdout.trim();

        // 1) Pause `feat/project-hub` mid-rebase inside another linked worktree (appears detached in worktree list)
        yield* git(["worktree", "add", rebaseWtDir, "feat/project-hub"]);
        const pausedRebase = yield* runGitCapture(rebaseWtDir, ["rebase", "conflict-base"]);
        assert.notEqual(pausedRebase.exitCode, 0);

        const wtPorcelain = (yield* git(["worktree", "list", "--porcelain"])).stdout;
        assert.match(wtPorcelain, /detached/);

        const pausedPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(pausedPreflight.ok, false);
        assert.match(pausedPreflight.errors[0]!, /paused in a rebase in another worktree/);

        const pausedSyncOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: false,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkPushBare] },
        );
        assert.equal(pausedSyncOk, false);
        assert.equal((yield* git(["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);

        // Abort paused rebase and remove the linked worktree
        yield* git(["rebase", "--abort"], rebaseWtDir);
        yield* git(["worktree", "remove", "--force", rebaseWtDir]);

        // 2) Multi-pushurl fork remote MUST be rejected for --atomic --push before mutating main
        yield* git(["remote", "set-url", "--add", "--push", "fork", forkExtraPushBare]);
        const multiPushOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: true,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkPushBare, forkExtraPushBare] },
        );
        assert.equal(multiPushOk, false);
        assert.equal((yield* git(["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);

        // Restore single validated pushurl on fork
        yield* git(["config", "--unset-all", "remote.fork.pushurl"]);
        yield* git(["remote", "set-url", "--push", "fork", forkPushBare]);

        // 3) Unpulled commit on forkPushBare (while forkFetchBare is unchanged) MUST be caught by ls-remote <pushUrl>
        const pushClone = path.join(sandbox, "push-clone");
        yield* runGitCapture(sandbox, ["clone", "-b", "feat/project-hub", forkPushBare, pushClone]);
        yield* git(["config", "user.name", "Push Machine"], pushClone);
        yield* git(["config", "user.email", "push@example.com"], pushClone);
        yield* fs.writeFileString(path.join(pushClone, "push-only.txt"), "push only\n");
        yield* git(["add", "push-only.txt"], pushClone);
        yield* git(["commit", "-m", "push-only commit"], pushClone);
        yield* git(["push", "origin", "feat/project-hub"], pushClone);

        const unpulledPushDestOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: true,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkPushBare] },
        );
        assert.equal(unpulledPushDestOk, false);
        assert.equal((yield* git(["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);

        // 4) After integrating the commit from forkPushBare, live sync + atomic push updates forkPushBare (not forkFetchBare)
        const fetchBareBefore = (yield* runGitCapture(repoDir, [
          "ls-remote",
          "--heads",
          forkFetchBare,
        ])).stdout.trim();
        yield* git(["checkout", "feat/project-hub"]);
        yield* git(["pull", "--ff-only", forkPushBare, "feat/project-hub"]);

        const singlePushDestOk = yield* runSyncUpstream(
          {
            dryRun: false,
            push: true,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          repoDir,
          { approvedForkPushUrls: [forkPushBare] },
        );
        assert.equal(singlePushDestOk, true);

        const localHubHead = (yield* git([
          "rev-parse",
          "refs/heads/feat/project-hub",
        ])).stdout.trim();
        const pushBareHubHead = parseLsRemoteRefOid(
          (yield* runGitCapture(repoDir, [
            "ls-remote",
            "--heads",
            forkPushBare,
            "refs/heads/feat/project-hub",
          ])).stdout,
          "refs/heads/feat/project-hub",
        );
        assert.equal(pushBareHubHead, localHubHead);

        // Fetch-only URL was never pushed to
        const fetchBareAfter = (yield* runGitCapture(repoDir, [
          "ls-remote",
          "--heads",
          forkFetchBare,
        ])).stdout.trim();
        assert.equal(fetchBareAfter, fetchBareBefore);
      }),
  );

  it.effect(
    "rejects url.*.pushInsteadOf and url.*.insteadOf rules that match the approved push URL",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-url-rewrite-" });

        assert.deepStrictEqual(
          parseGitUrlRewriteRules(
            "url.https://github.com/pingdotgg/t3code.git.pushinsteadof\nhttps://github.com/pangramlabs/t3code-project-hub.git\0url.https://github.com/pingdotgg/t3code.git.insteadof\nhttps://github.com/pangramlabs/\0",
          ),
          [
            {
              kind: "pushInsteadOf",
              base: "https://github.com/pingdotgg/t3code.git",
              prefix: "https://github.com/pangramlabs/t3code-project-hub.git",
            },
            {
              kind: "insteadOf",
              base: "https://github.com/pingdotgg/t3code.git",
              prefix: "https://github.com/pangramlabs/",
            },
          ],
        );

        const inspectionErrorReport = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
          requireForkRemote: true,
          urlRewriteInspectionError: "simulated config parse failure",
        });
        assert.equal(inspectionErrorReport.ok, false);
        assert.match(inspectionErrorReport.errors[0]!, /simulated config parse failure/);

        const repoDir = path.join(sandbox, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["init", "-b", "main"]);
        yield* git(["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* git([
          "remote",
          "add",
          "fork",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);
        yield* git([
          "remote",
          "set-url",
          "--push",
          "fork",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);

        // 1) Explicit remote.fork.pushurl bypasses pushInsteadOf during `remote get-url --push`,
        //    but `git push <pushUrl>` would re-apply pushInsteadOf -> guard MUST fail closed!
        yield* git([
          "config",
          "url.https://github.com/pingdotgg/t3code.git.pushInsteadOf",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);
        const pushInsteadOfInspected = yield* inspectGitRemotes(repoDir, "origin", "fork");
        assert.deepStrictEqual(pushInsteadOfInspected.forkPushUrls, [
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);
        const pushInsteadOfReport = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: pushInsteadOfInspected.upstreamFetchUrl,
          upstreamPushUrls: pushInsteadOfInspected.upstreamPushUrls,
          upstreamExplicitPushUrls: pushInsteadOfInspected.upstreamExplicitPushUrls,
          originPushUrls: pushInsteadOfInspected.originPushUrls,
          originExplicitPushUrls: pushInsteadOfInspected.originExplicitPushUrls,
          forkRemote: "fork",
          forkPushUrls: pushInsteadOfInspected.forkPushUrls,
          requireForkRemote: true,
          urlRewriteRules: pushInsteadOfInspected.urlRewriteRules,
        });
        assert.equal(pushInsteadOfReport.ok, false);
        assert.match(pushInsteadOfReport.errors[0]!, /pushInsteadOf/);
        assert.match(pushInsteadOfReport.errors[0]!, /pingdotgg\/t3code/);

        yield* git([
          "config",
          "--unset-all",
          "url.https://github.com/pingdotgg/t3code.git.pushInsteadOf",
        ]);

        // 2) Chained insteadOf: remote.fork.url rewrites once to the approved fork URL in `remote get-url`,
        //    then passing that literal URL to `git ls-remote` / `git push` would trigger a second rewrite to upstream!
        yield* git(["config", "--unset-all", "remote.fork.pushurl"]);
        yield* git(["remote", "set-url", "fork", "fork-alias:"]);
        yield* git([
          "config",
          "url.https://github.com/pangramlabs/t3code-project-hub.git.insteadOf",
          "fork-alias:",
        ]);
        yield* git([
          "config",
          "url.https://github.com/pingdotgg/t3code.git.insteadOf",
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);
        const insteadOfInspected = yield* inspectGitRemotes(repoDir, "origin", "fork");
        assert.deepStrictEqual(insteadOfInspected.forkPushUrls, [
          "https://github.com/pangramlabs/t3code-project-hub.git",
        ]);
        const insteadOfReport = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: insteadOfInspected.upstreamFetchUrl,
          upstreamPushUrls: insteadOfInspected.upstreamPushUrls,
          upstreamExplicitPushUrls: insteadOfInspected.upstreamExplicitPushUrls,
          originPushUrls: insteadOfInspected.originPushUrls,
          originExplicitPushUrls: insteadOfInspected.originExplicitPushUrls,
          forkRemote: "fork",
          forkPushUrls: insteadOfInspected.forkPushUrls,
          requireForkRemote: true,
          urlRewriteRules: insteadOfInspected.urlRewriteRules,
        });
        assert.equal(insteadOfReport.ok, false);
        assert.match(insteadOfReport.errors[0]!, /insteadOf/);
        assert.match(insteadOfReport.errors[0]!, /pingdotgg\/t3code/);

        // 3) End-to-end runSyncUpstream --push refuses before touching main or pushing when pushInsteadOf redirects fork pushurl
        const originBare = path.join(sandbox, "origin.git");
        const forkBare = path.join(sandbox, "fork.git");
        const e2eRepo = path.join(sandbox, "e2e-repo");
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", e2eRepo]);
        yield* git(["config", "user.name", "Test User"], e2eRepo);
        yield* git(["config", "user.email", "test@example.com"], e2eRepo);
        yield* fs.writeFileString(path.join(e2eRepo, "a.txt"), "a\n");
        yield* git(["add", "a.txt"], e2eRepo);
        yield* git(["commit", "-m", "initial"], e2eRepo);
        yield* git(["remote", "add", "origin", originBare], e2eRepo);
        yield* git(["push", "origin", "main"], e2eRepo);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"], e2eRepo);
        yield* git(["remote", "add", "fork", forkBare], e2eRepo);
        yield* git(["remote", "set-url", "--push", "fork", forkBare], e2eRepo);
        yield* git(["push", forkBare, "main"], e2eRepo);
        yield* git(["checkout", "-b", "feat/project-hub"], e2eRepo);
        yield* fs.writeFileString(path.join(e2eRepo, "hub.txt"), "hub\n");
        yield* git(["add", "hub.txt"], e2eRepo);
        yield* git(["commit", "-m", "hub"], e2eRepo);
        yield* git(["push", forkBare, "feat/project-hub"], e2eRepo);
        yield* git(["fetch", "origin"], e2eRepo);
        yield* git(["config", `url.${originBare}.pushInsteadOf`, forkBare], e2eRepo);

        const pushBlocked = yield* runSyncUpstream(
          {
            dryRun: false,
            push: true,
            runChecks: false,
            fetchUpstream: false,
            forceInstall: false,
            branch: "feat/project-hub",
            upstreamRemote: "origin",
            upstreamBranch: "main",
            forkRemote: "fork",
          },
          e2eRepo,
          { approvedForkPushUrls: [forkBare] },
        );
        assert.equal(pushBlocked, false);
        const originRefsAfter = (yield* runGitCapture(e2eRepo, [
          "ls-remote",
          "--heads",
          originBare,
          "refs/heads/feat/project-hub",
        ])).stdout.trim();
        assert.equal(originRefsAfter, "");
      }),
  );

  it.effect(
    "preserves trailing spaces in worktree paths via --porcelain -z and fails closed on uninspectable worktrees",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-wt-z-" });

        // NUL-delimited parser preserves exact trailing spaces in worktree paths
        const parsed = parseGitWorktreeList(
          "worktree /tmp/repo\0HEAD 0123456789abcdef0123456789abcdef01234567\0branch refs/heads/main\0\0worktree /tmp/rebase-wt \0HEAD 0123456789abcdef0123456789abcdef01234567\0detached\0\0",
        );
        assert.deepStrictEqual(parsed, [
          { path: "/tmp/repo", branch: "refs/heads/main", bare: false },
          { path: "/tmp/rebase-wt ", branch: undefined, bare: false },
        ]);

        const originBare = path.join(sandbox, "origin.git");
        const repoDir = path.join(sandbox, "repo");
        const trailingSpaceWtDir = path.join(sandbox, "rebase-wt ");

        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", repoDir]);

        const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "base"]);
        yield* git(["remote", "add", "origin", originBare]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);

        yield* git(["checkout", "-b", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "hub\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "hub"]);

        yield* git(["checkout", "main"]);
        yield* git(["checkout", "-b", "conflict-base"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "conflict\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "conflict"]);
        yield* git(["checkout", "main"]);
        yield* git(["fetch", "origin"]);

        // 1) Linked worktree whose path ends with a trailing space, paused mid-rebase on feat/project-hub
        yield* git(["worktree", "add", trailingSpaceWtDir, "feat/project-hub"]);
        const pausedRebase = yield* runGitCapture(trailingSpaceWtDir, ["rebase", "conflict-base"]);
        assert.notEqual(pausedRebase.exitCode, 0);

        const trailingSpacePreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(trailingSpacePreflight.ok, false);
        assert.match(trailingSpacePreflight.errors[0]!, /paused in a rebase in another worktree/);

        yield* git(["rebase", "--abort"], trailingSpaceWtDir);
        yield* git(["worktree", "remove", "--force", trailingSpaceWtDir]);

        // 2) Linked worktree whose `.git` file is corrupted (rev-parse --git-dir fails) -> MUST fail closed!
        const brokenWtDir = path.join(sandbox, "broken-wt");
        yield* git(["worktree", "add", "--detach", brokenWtDir, "main"]);
        yield* fs.writeFileString(
          path.join(brokenWtDir, ".git"),
          "gitdir: /nonexistent/broken/gitdir\n",
        );
        const brokenPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(brokenPreflight.ok, false);
        assert.match(
          brokenPreflight.errors[0]!,
          /Failed to inspect git metadata for linked worktree/,
        );

        // 3) Missing linked worktree directory on disk -> MUST also fail closed instead of silently skipping!
        yield* fs.remove(brokenWtDir, { recursive: true, force: true });
        const missingWtPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(missingWtPreflight.ok, false);
        assert.match(missingWtPreflight.errors[0]!, /Cannot inspect linked worktree/);

        yield* git(["worktree", "prune"]);
        const cleanPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(cleanPreflight.ok, true);
      }),
  );

  it.effect(
    "blocks empty-prefix and empty-base url rewrite rules and fails closed when git config inspection exits non-1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-url-rewrite-r4-" });

        const parsedRules = parseGitUrlRewriteRules(
          "url.https://github.com/pingdotgg/t3code.git.insteadof\n\0url.https://github.com/pingdotgg/t3code.git.pushinsteadof\n\0url..pushinsteadof\nhttps://github.com/pangramlabs/t3code-project-hub.git\0url..insteadof\nhttps://github.com/pangramlabs/\0",
        );
        assert.deepStrictEqual(parsedRules, [
          {
            kind: "insteadOf",
            base: "https://github.com/pingdotgg/t3code.git",
            prefix: "",
          },
          {
            kind: "pushInsteadOf",
            base: "https://github.com/pingdotgg/t3code.git",
            prefix: "",
          },
          {
            kind: "pushInsteadOf",
            base: "",
            prefix: "https://github.com/pangramlabs/t3code-project-hub.git",
          },
          {
            kind: "insteadOf",
            base: "",
            prefix: "https://github.com/pangramlabs/",
          },
        ]);

        assert.equal(
          findMatchingUrlRewriteRules("https://github.com/pangramlabs/t3code-project-hub.git", [
            parsedRules[0]!,
          ]).length,
          1,
        );
        assert.equal(findMatchingUrlRewriteRules("DISABLED", [parsedRules[1]!]).length, 1);
        assert.equal(
          findMatchingUrlRewriteRules("https://github.com/pangramlabs/t3code-project-hub.git", [
            parsedRules[2]!,
          ]).length,
          1,
        );

        // End-to-end: runSyncUpstream --push must block empty-prefix insteadOf/pushInsteadOf and empty-base pushInsteadOf
        const originBare = path.join(sandbox, "origin.git");
        const forkBare = path.join(sandbox, "fork.git");
        const e2eRepo = path.join(sandbox, "e2e-repo");
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", forkBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", e2eRepo]);

        const git = (args: ReadonlyArray<string>, cwd = e2eRepo) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(e2eRepo, "a.txt"), "a\n");
        yield* git(["add", "a.txt"]);
        yield* git(["commit", "-m", "initial"]);
        yield* git(["remote", "add", "origin", originBare]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);
        yield* git(["remote", "add", "fork", forkBare]);
        yield* git(["remote", "set-url", "--push", "fork", forkBare]);
        yield* git(["push", forkBare, "main"]);
        yield* git(["checkout", "-b", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(e2eRepo, "hub.txt"), "hub\n");
        yield* git(["add", "hub.txt"]);
        yield* git(["commit", "-m", "hub"]);
        yield* git(["push", forkBare, "feat/project-hub"]);
        yield* git(["fetch", "origin"]);

        const syncPushOptions = {
          dryRun: false,
          push: true,
          runChecks: false,
          fetchUpstream: false,
          forceInstall: false,
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          forkRemote: "fork",
        } as const;

        // 1) Empty pushInsteadOf prefix (`url.<base>.pushInsteadOf = ""`) matches every URL
        yield* git(["config", `url.${originBare}.pushInsteadOf`, ""]);
        const emptyPushPrefixInspected = yield* inspectGitRemotes(e2eRepo, "origin", "fork");
        assert.equal(
          emptyPushPrefixInspected.urlRewriteRules.some(
            (rule) =>
              rule.kind === "pushInsteadOf" && rule.base === originBare && rule.prefix === "",
          ),
          true,
        );
        const emptyPushPrefixBlocked = yield* runSyncUpstream(syncPushOptions, e2eRepo, {
          approvedForkPushUrls: [forkBare],
        });
        assert.equal(emptyPushPrefixBlocked, false);
        yield* git(["config", "--unset-all", `url.${originBare}.pushInsteadOf`]);

        // 2) Empty insteadOf prefix (`url.<base>.insteadOf = ""`) matches every URL
        yield* git(["config", `url.${originBare}.insteadOf`, ""]);
        const emptyInsteadPrefixInspected = yield* inspectGitRemotes(e2eRepo, "origin", "fork");
        assert.equal(
          emptyInsteadPrefixInspected.urlRewriteRules.some(
            (rule) => rule.kind === "insteadOf" && rule.base === originBare && rule.prefix === "",
          ),
          true,
        );
        const emptyInsteadPrefixBlocked = yield* runSyncUpstream(syncPushOptions, e2eRepo, {
          approvedForkPushUrls: [forkBare],
        });
        assert.equal(emptyInsteadPrefixBlocked, false);
        yield* git(["config", "--unset-all", `url.${originBare}.insteadOf`]);

        // 3) Empty replacement base (`url..pushInsteadOf = <forkBare>`) rewrites validated fork URL to ""
        yield* git(["config", "url..pushInsteadOf", forkBare]);
        const emptyBaseInspected = yield* inspectGitRemotes(e2eRepo, "origin", "fork");
        assert.equal(
          emptyBaseInspected.urlRewriteRules.some(
            (rule) => rule.kind === "pushInsteadOf" && rule.base === "" && rule.prefix === forkBare,
          ),
          true,
        );
        const emptyBaseBlocked = yield* runSyncUpstream(syncPushOptions, e2eRepo, {
          approvedForkPushUrls: [forkBare],
        });
        assert.equal(emptyBaseBlocked, false);
        yield* git(["config", "--unset-all", "url..pushInsteadOf"]);

        const originRefsAfter = (yield* runGitCapture(e2eRepo, [
          "ls-remote",
          "--heads",
          originBare,
          "refs/heads/feat/project-hub",
        ])).stdout.trim();
        assert.equal(originRefsAfter, "");

        // 4) Non-1 exit from `git config --null --get-regexp` (e.g. corrupt .git/config -> exit 128)
        //    must populate `urlRewriteInspectionError` and cause `evaluateRemoteSafety` to fail closed.
        const corruptRepo = path.join(sandbox, "corrupt-config-repo");
        yield* runGitCapture(sandbox, ["init", "-b", "main", corruptRepo]);
        const configPath = path.join(corruptRepo, ".git", "config");
        const existingConfig = yield* fs.readFileString(configPath);
        yield* fs.writeFileString(configPath, `${existingConfig}\n[broken\n`);

        const corruptInspected = yield* inspectGitRemotes(corruptRepo, "origin", "fork");
        assert.equal(corruptInspected.urlRewriteRules.length, 0);
        assert.ok(
          corruptInspected.urlRewriteInspectionError &&
            corruptInspected.urlRewriteInspectionError.length > 0,
          "expected urlRewriteInspectionError for corrupt .git/config",
        );
        assert.match(corruptInspected.urlRewriteInspectionError!, /bad config|fatal|failed/i);

        const corruptReport = evaluateRemoteSafety({
          upstreamRemote: "origin",
          upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
          upstreamPushUrls: ["DISABLED"],
          upstreamExplicitPushUrls: ["DISABLED"],
          forkRemote: "fork",
          forkPushUrls: ["https://github.com/pangramlabs/t3code-project-hub.git"],
          requireForkRemote: true,
          urlRewriteRules: corruptInspected.urlRewriteRules,
          ...(corruptInspected.urlRewriteInspectionError
            ? { urlRewriteInspectionError: corruptInspected.urlRewriteInspectionError }
            : {}),
        });
        assert.equal(corruptReport.ok, false);
        assert.match(
          corruptReport.errors[0]!,
          /Failed to inspect Git url\.\*\.insteadOf \/ url\.\*\.pushInsteadOf rewrite rules/,
        );
      }),
  );

  it.effect(
    "fails closed in linked worktree preflight when a nested worktree loses its .git file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-nested-wt-" });
        const originBare = path.join(sandbox, "origin.git");
        const repoDir = path.join(sandbox, "repo");
        const nestedWtDir = path.join(repoDir, "nested-wt");

        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", repoDir]);

        const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "base"]);
        yield* git(["remote", "add", "origin", originBare]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);

        yield* git(["checkout", "-b", "feat/project-hub"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "hub\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "hub"]);

        yield* git(["checkout", "main"]);
        yield* git(["checkout", "-b", "conflict-base"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "conflict\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "conflict"]);
        yield* git(["checkout", "main"]);
        yield* git(["fetch", "origin"]);

        // Add a linked worktree nested inside repoDir, pause a rebase on feat/project-hub,
        // then delete its `.git` file so `rev-parse --git-dir` walks up into the enclosing repo.
        yield* git(["worktree", "add", nestedWtDir, "feat/project-hub"]);
        const pausedRebase = yield* runGitCapture(nestedWtDir, ["rebase", "conflict-base"]);
        assert.notEqual(pausedRebase.exitCode, 0);

        yield* fs.remove(path.join(nestedWtDir, ".git"), { force: true });

        // Confirm the hazard: `rev-parse --git-dir` still exits 0 by resolving to the enclosing repo
        const walkedUpGitDir = yield* runGitCapture(nestedWtDir, ["rev-parse", "--git-dir"]);
        assert.equal(walkedUpGitDir.exitCode, 0);

        const nestedBrokenPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(nestedBrokenPreflight.ok, false);
        assert.match(nestedBrokenPreflight.errors[0]!, /resolved to a different git worktree root/);

        yield* fs.remove(nestedWtDir, { recursive: true, force: true });
        yield* git(["worktree", "prune"]);
        const cleanPreflight = yield* validateLiveSyncPreflight(repoDir, {
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
        });
        assert.equal(cleanPreflight.ok, true);
      }),
  );

  it.effect(
    "emits machine-readable JSON for --dry-run --json on clean and conflicting rebases without mutating the live checkout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-json-" });
        const originBare = path.join(sandbox, "origin.git");
        const repoDir = path.join(sandbox, "repo");

        assert.equal(parseSyncUpstreamArgs(["--json"]).kind, "error");
        const dryJson = parseSyncUpstreamArgs(["--dry-run", "--json"]);
        assert.equal(dryJson.kind, "options");
        if (dryJson.kind === "options") {
          assert.equal(dryJson.options.dryRun, true);
          assert.equal(dryJson.options.json, true);
        }

        yield* runGitCapture(sandbox, ["init", "--bare", "-b", "main", originBare]);
        yield* runGitCapture(sandbox, ["init", "-b", "main", repoDir]);

        const git = (args: ReadonlyArray<string>, cwd = repoDir) =>
          runGitCapture(cwd, args).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
              }),
            ),
          );

        yield* git(["config", "user.name", "Test User"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "base"]);
        yield* git(["remote", "add", "origin", originBare]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "--push", "origin", "DISABLED"]);

        // The trunk (local main, the default branch) adds a disjoint file -> clean dry-run rebase.
        yield* fs.writeFileString(path.join(repoDir, "hub-only.txt"), "hub\n");
        yield* git(["add", "hub-only.txt"]);
        yield* git(["commit", "-m", "feat: hub only"]);
        const headBeforeClean = (yield* git(["rev-parse", "HEAD"])).stdout.trim();

        const scriptPath = path.resolve("scripts/projectHub/sync-upstream.ts");
        const cleanRun = yield* runCommandCapture({
          command: process.execPath,
          args: [scriptPath, "--dry-run", "--json", "--no-fetch", "--repo-root", repoDir],
          cwd: repoDir,
        });
        assert.equal(cleanRun.exitCode, 0, `clean dry-run failed: ${cleanRun.stderr}`);
        const cleanJson = JSON.parse(cleanRun.stdout.trim()) as {
          readonly ok: boolean;
          readonly branch: string;
          readonly upstream: string;
          readonly behind: number;
          readonly ahead: number;
          readonly conflicts: ReadonlyArray<string>;
          readonly branchHeadSha: string | null;
          readonly upstreamHeadSha: string | null;
        };
        assert.equal(cleanJson.ok, true);
        assert.equal(cleanJson.branch, "main");
        assert.equal(cleanJson.upstream, "origin/main");
        assert.equal(cleanJson.behind, 0);
        assert.equal(cleanJson.ahead, 1);
        assert.deepStrictEqual(cleanJson.conflicts, []);
        assert.isNotNull(cleanJson.branchHeadSha);
        assert.isNotNull(cleanJson.upstreamHeadSha);
        assert.equal((yield* git(["rev-parse", "HEAD"])).stdout.trim(), headBeforeClean);

        // Introduce a real conflict on shared.txt between origin/main and the trunk.
        yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "hub edit\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "feat: hub shared edit"]);
        const headBeforeConflict = (yield* git(["rev-parse", "HEAD"])).stdout.trim();

        const upstreamClone = path.join(sandbox, "upstream-clone");
        yield* git(["clone", originBare, upstreamClone], sandbox);
        yield* git(["config", "user.name", "Upstream User"], upstreamClone);
        yield* git(["config", "user.email", "upstream@example.com"], upstreamClone);
        yield* fs.writeFileString(path.join(upstreamClone, "shared.txt"), "upstream edit\n");
        yield* git(["add", "shared.txt"], upstreamClone);
        yield* git(["commit", "-m", "fix: upstream shared edit"], upstreamClone);
        yield* git(["push", "origin", "main"], upstreamClone);
        yield* git(["fetch", "origin"]);

        const conflictRun = yield* runCommandCapture({
          command: process.execPath,
          args: [scriptPath, "--dry-run", "--json", "--no-fetch", "--repo-root", repoDir],
          cwd: repoDir,
        });
        assert.equal(conflictRun.exitCode, 1);
        const conflictJson = JSON.parse(conflictRun.stdout.trim()) as {
          readonly status: "clean" | "conflicts" | "error";
          readonly ok: boolean;
          readonly behind: number;
          readonly ahead: number;
          readonly conflicts: ReadonlyArray<string>;
          readonly conflictingCommit: string | null;
          readonly upstreamCommits: ReadonlyArray<string>;
        };
        assert.equal(conflictJson.status, "conflicts");
        assert.equal(conflictJson.ok, false);
        assert.equal(conflictJson.behind, 1);
        assert.equal(conflictJson.ahead, 2);
        assert.deepStrictEqual(conflictJson.conflicts, ["shared.txt"]);
        assert.isNotNull(conflictJson.conflictingCommit);
        assert.isTrue(
          conflictJson.upstreamCommits.some((line) => line.includes("upstream shared edit")),
        );
        // Live checkout HEAD and status remain completely untouched.
        assert.equal((yield* git(["rev-parse", "HEAD"])).stdout.trim(), headBeforeConflict);
        assert.equal((yield* git(["status", "--porcelain"])).stdout.trim(), "");

        // Dry-run WITH fetch enabled (no --no-fetch) MUST NOT touch live repo FETCH_HEAD or refs/remotes/origin/main!
        const fetchHeadPath = path.join(repoDir, ".git", "FETCH_HEAD");
        yield* fs.writeFileString(fetchHeadPath, "SENTINEL_FETCH_HEAD\n");
        const originRefBefore = (yield* git([
          "rev-parse",
          "refs/remotes/origin/main",
        ])).stdout.trim();

        yield* fs.writeFileString(path.join(upstreamClone, "upstream-extra.txt"), "extra\n");
        yield* git(["add", "upstream-extra.txt"], upstreamClone);
        yield* git(["commit", "-m", "chore: extra upstream commit"], upstreamClone);
        yield* git(["push", "origin", "main"], upstreamClone);

        const fetchedDryRun = yield* runCommandCapture({
          command: process.execPath,
          args: [scriptPath, "--dry-run", "--json", "--repo-root", repoDir],
          cwd: repoDir,
        });
        assert.equal(fetchedDryRun.exitCode, 1);
        const fetchedJson = JSON.parse(fetchedDryRun.stdout.trim()) as {
          readonly status: "clean" | "conflicts" | "error";
          readonly behind: number;
          readonly conflicts: ReadonlyArray<string>;
        };
        assert.equal(fetchedJson.status, "conflicts");
        assert.equal(fetchedJson.behind, 2);
        assert.deepStrictEqual(fetchedJson.conflicts, ["shared.txt"]);
        assert.equal(yield* fs.readFileString(fetchHeadPath), "SENTINEL_FETCH_HEAD\n");
        assert.equal(
          (yield* git(["rev-parse", "refs/remotes/origin/main"])).stdout.trim(),
          originRefBefore,
        );
      }),
  );
});
