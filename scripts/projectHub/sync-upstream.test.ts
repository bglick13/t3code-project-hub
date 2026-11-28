import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildSanitizedCheckEnv,
  evaluateRemoteSafety,
  formatPlannedCommand,
  isUpstreamRepositoryUrl,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
} from "./fork-safety.ts";
import {
  parseBehindAheadCounts,
  parseSyncUpstreamArgs,
  planSyncCommands,
  rehearseRebaseInTempWorktree,
  resolveRehearsalWorktreePath,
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
        assert.equal(defaults.options.branch, "feat/project-hub");
        assert.equal(defaults.options.mainBranch, "main");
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
    }),
  );

  it.effect("enforces upstream safety guard against pushing to pingdotgg/t3code", () =>
    Effect.sync(() => {
      assert.equal(isUpstreamRepositoryUrl("https://github.com/pingdotgg/t3code.git"), true);
      assert.equal(isUpstreamRepositoryUrl("git@github.com:pingdotgg/t3code.git"), true);
      assert.equal(isUpstreamRepositoryUrl("ssh://git@github.com/PingDotGG/T3Code"), true);
      assert.equal(
        isUpstreamRepositoryUrl("https://github.com/bglick13/t3code-project-hub.git"),
        false,
      );

      const safe = evaluateRemoteSafety({
        upstreamRemote: "origin",
        upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
        upstreamPushUrl: "DISABLED",
        forkRemote: "fork",
        forkPushUrl: "https://github.com/bglick13/t3code-project-hub.git",
        requireForkRemote: true,
      });
      assert.equal(safe.ok, true);
      assert.deepStrictEqual(safe.errors, []);

      const enabledOriginPush = evaluateRemoteSafety({
        upstreamRemote: "origin",
        upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
        upstreamPushUrl: "https://github.com/pingdotgg/t3code.git",
        forkRemote: "fork",
        forkPushUrl: "https://github.com/bglick13/t3code-project-hub.git",
        requireForkRemote: true,
      });
      assert.equal(enabledOriginPush.ok, false);
      assert.match(enabledOriginPush.errors[0]!, /pushurl must be "DISABLED"/);

      const forkPointingUpstream = evaluateRemoteSafety({
        upstreamRemote: "origin",
        upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
        upstreamPushUrl: "DISABLED",
        forkRemote: "fork",
        forkPushUrl: "git@github.com:pingdotgg/t3code.git",
        requireForkRemote: true,
      });
      assert.equal(forkPointingUpstream.ok, false);
      assert.match(forkPointingUpstream.errors[0]!, /Refusing to target upstream repository/);

      const sameRemoteName = evaluateRemoteSafety({
        upstreamRemote: "origin",
        upstreamFetchUrl: "https://github.com/pingdotgg/t3code.git",
        upstreamPushUrl: "DISABLED",
        forkRemote: "origin",
        forkPushUrl: "https://github.com/bglick13/t3code-project-hub.git",
        requireForkRemote: true,
      });
      assert.equal(sameRemoteName.ok, false);
    }),
  );

  it.effect("plans dry-run rehearsal and live sync commands with sanitized check env", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(parseBehindAheadCounts("4\t17\n"), { behind: 4, ahead: 17 });
      assert.equal(parseBehindAheadCounts("not-a-count"), undefined);
      assert.equal(
        resolveRehearsalWorktreePath("/Users/ben/repos/t3code", "run-1"),
        "/Users/ben/repos/.t3-sync-rehearsal-run-1",
      );

      const dryParsed = parseSyncUpstreamArgs(["--dry-run"]);
      assert.equal(dryParsed.kind, "options");
      if (dryParsed.kind === "options") {
        const dryPlan = planSyncCommands(dryParsed.options, {
          currentBranch: "feat/project-hub",
          rehearsalDir: "/Users/ben/repos/.t3-sync-rehearsal-test",
        });
        assert.deepStrictEqual(dryPlan.map(formatPlannedCommand), [
          "git fetch origin",
          "git worktree add --detach /Users/ben/repos/.t3-sync-rehearsal-test feat/project-hub",
          "git -C /Users/ben/repos/.t3-sync-rehearsal-test rebase origin/main",
          "git worktree remove --force /Users/ben/repos/.t3-sync-rehearsal-test",
        ]);
      }

      const liveParsed = parseSyncUpstreamArgs(["--push"]);
      assert.equal(liveParsed.kind, "options");
      if (liveParsed.kind === "options") {
        const livePlan = planSyncCommands(liveParsed.options, {
          currentBranch: "feat/project-hub",
          lockfileChanged: true,
        });
        assert.deepStrictEqual(livePlan.map(formatPlannedCommand), [
          "git fetch origin",
          "git fetch . origin/main:main",
          "git rebase origin/main",
          "vp i --frozen-lockfile",
          "vp run i18n:check",
          "env -u T3CODE_PORT -u T3CODE_DEV_AUTH_TOKEN -u VITE_DEV_SERVER_URL vp run check:changed",
          "git push fork main",
          "git push --force-with-lease fork feat/project-hub",
        ]);
      }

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

  it.effect("rehearses clean and conflicting rebases in a sibling worktree and cleans it up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-rehearsal-test-" });
      const repoDir = path.join(sandbox, "repo");
      yield* fs.makeDirectory(repoDir, { recursive: true });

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
      yield* fs.writeFileString(path.join(repoDir, "shared.txt"), "base\n");
      yield* git(["add", "shared.txt"]);
      yield* git(["commit", "-m", "base"]);

      yield* git(["checkout", "-b", "feat/project-hub"]);
      yield* fs.writeFileString(path.join(repoDir, "hub.txt"), "hub\n");
      yield* git(["add", "hub.txt"]);
      yield* git(["commit", "-m", "hub feature"]);

      yield* git(["checkout", "main"]);
      yield* fs.writeFileString(path.join(repoDir, "upstream.txt"), "upstream\n");
      yield* git(["add", "upstream.txt"]);
      yield* git(["commit", "-m", "upstream change"]);

      const cleanRehearsal = yield* rehearseRebaseInTempWorktree({
        repoRoot: repoDir,
        branch: "feat/project-hub",
        upstreamRef: "main",
        suffix: "clean",
      });
      assert.equal(cleanRehearsal.ok, true);
      assert.equal(cleanRehearsal.behind, 1);
      assert.equal(cleanRehearsal.ahead, 1);
      assert.deepStrictEqual(cleanRehearsal.conflicts, []);
      assert.equal(yield* fs.exists(resolveRehearsalWorktreePath(repoDir, "clean")), false);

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
        branch: "feat/project-hub",
        upstreamRef: "main",
        suffix: "conflict",
      });
      assert.equal(conflictRehearsal.ok, false);
      assert.equal(conflictRehearsal.behind, 2);
      assert.equal(conflictRehearsal.ahead, 2);
      assert.deepStrictEqual(conflictRehearsal.conflicts, ["shared.txt"]);
      assert.equal(yield* fs.exists(resolveRehearsalWorktreePath(repoDir, "conflict")), false);
    }),
  );
});
