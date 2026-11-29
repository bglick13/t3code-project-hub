// @effect-diagnostics nodeBuiltinImport:off - Drives the real shell script against stubbed host commands.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const SCRIPT = NodePath.join(import.meta.dirname, "devbox-release.sh");
const OLD = "aaaaaaaaaaaa-20261101000000";
const NEW = "bbbbbbbbbbbb-20261102000000";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function writeExecutable(file: string, body: string) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

// A fake devbox: $HOME, the pinned Node, vp/pnpm, and systemctl/ss/curl/sqlite3 stubs.
function makeHost() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devbox-release-test-"));
  cleanups.push(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const home = NodePath.join(root, "home");
  const stubs = NodePath.join(root, "stubs");
  const state = NodePath.join(root, "state");
  const releaseRoot = NodePath.join(home, ".t3/fork-releases");
  NodeFS.mkdirSync(state, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(home, ".t3/userdata/project-hub/projects/p1"), {
    recursive: true,
  });
  NodeFS.writeFileSync(NodePath.join(home, ".t3/userdata/project-hub/project-hub.sqlite"), "db");
  NodeFS.writeFileSync(NodePath.join(state, "mainpid"), "4242");
  NodeFS.writeFileSync(NodePath.join(state, "listenerpid"), "4242");

  const calls = NodePath.join(state, "calls");
  writeExecutable(
    NodePath.join(home, ".local/share/vite-plus/js_runtime/node/26.13.1/bin/node"),
    `[ "$1" = -e ] && exec "${process.execPath}" "$@"
case " $* " in
  *" serve "*) exec sleep 30 ;;
  *" connect status "*) echo '{"desired":true,"reachability":{"status":"reachable"}}' ;;
esac`,
  );
  writeExecutable(
    NodePath.join(home, ".local/share/vite-plus/bin/vp"),
    `echo "vp $*" >> "${calls}"`,
  );
  writeExecutable(
    NodePath.join(home, ".local/share/vite-plus/bin/pnpm"),
    `echo "pnpm $*" >> "${calls}"
out="\${@: -1}"
mkdir -p "$out/dist/client" "$out/node_modules"
touch "$out/dist/bin.mjs" "$out/dist/client/index.html"`,
  );
  writeExecutable(
    NodePath.join(stubs, "systemctl"),
    `echo "systemctl $*" >> "${calls}"
case "$*" in
  *ActiveState*) echo active ;;
  *MainPID*) cat "${state}/mainpid" ;;
esac`,
  );
  writeExecutable(
    NodePath.join(stubs, "ss"),
    `case "$*" in *":3773"*) echo "LISTEN 0 511 0.0.0.0:3773 0.0.0.0:* users:((\\"node\\",pid=$(cat "${state}/listenerpid"),fd=23))" ;; esac`,
  );
  writeExecutable(
    NodePath.join(stubs, "curl"),
    `url="\${@: -1}"
case "$url" in
  *127.0.0.1:3773*) [ ! -e "$(readlink -f "${releaseRoot}/current")/UNHEALTHY" ] ;;
esac`,
  );
  writeExecutable(
    NodePath.join(stubs, "sqlite3"),
    `dst="\${3#.backup \\'}"; cp "$2" "\${dst%\\'}"`,
  );

  const env = {
    HOME: home,
    PATH: `${stubs}:${process.env.PATH ?? ""}`,
    TMPDIR: root,
    HUB_HEALTH_TRIES: "3",
    HUB_HEALTH_INTERVAL: "0",
    HUB_TAILSCALE_URL: "https://devbox.ts.test/",
    INVOCATION_ID: "test",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };

  const run = (args: ReadonlyArray<string>, extraEnv: Record<string, string | undefined> = {}) => {
    const result = NodeChildProcess.spawnSync("bash", [SCRIPT, ...args], {
      env: { ...env, ...extraEnv },
      encoding: "utf8",
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  const makeRelease = (name: string, options: { unhealthy?: boolean } = {}) => {
    const dir = NodePath.join(releaseRoot, name);
    NodeFS.mkdirSync(NodePath.join(dir, "dist/client"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(dir, "node_modules"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, "dist/bin.mjs"), "");
    NodeFS.writeFileSync(NodePath.join(dir, "dist/client/index.html"), "");
    if (options.unhealthy) NodeFS.writeFileSync(NodePath.join(dir, "UNHEALTHY"), "");
    return dir;
  };

  const setCurrent = (target: string) => {
    NodeFS.mkdirSync(releaseRoot, { recursive: true });
    NodeFS.rmSync(NodePath.join(releaseRoot, "current"), { force: true });
    NodeFS.symlinkSync(target, NodePath.join(releaseRoot, "current"));
  };

  const git = (cwd: string, ...args: Array<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };

  return {
    root,
    home,
    state,
    releaseRoot,
    run,
    makeRelease,
    setCurrent,
    git,
    current: () => NodeFS.realpathSync(NodePath.join(releaseRoot, "current")),
    calls: () => (NodeFS.existsSync(calls) ? NodeFS.readFileSync(calls, "utf8") : ""),
    status: () => NodeFS.readFileSync(NodePath.join(releaseRoot, "last-upgrade.status"), "utf8"),
  };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("devbox-release.sh stage", () => {
  function makeCheckouts(host: ReturnType<typeof makeHost>) {
    const main = NodePath.join(host.root, "t3code");
    NodeFS.mkdirSync(main);
    host.git(main, "init", "-q", "-b", "main");
    NodeFS.writeFileSync(NodePath.join(main, ".gitignore"), ".env\n");
    host.git(main, "add", ".gitignore");
    host.git(main, "commit", "-qm", "init");
    host.git(main, "branch", "feat/project-hub");
    host.git(main, "remote", "add", "fork", main);
    NodeFS.writeFileSync(NodePath.join(main, ".env"), "T3CODE_RELAY_URL=x\n");
    const release = NodePath.join(host.root, "t3code-release");
    host.git(main, "worktree", "add", "-q", "--detach", release);
    return { main, release };
  }

  it("refuses to build in the main checkout", () => {
    const host = makeHost();
    const { main } = makeCheckouts(host);
    const result = host.run(["stage", "--checkout", main]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("refusing to build in the main checkout");
    expect(host.calls()).toBe("");
  });

  it("builds in the linked worktree, smoke-tests, and moves the release into place", () => {
    const host = makeHost();
    const { release } = makeCheckouts(host);
    const result = host.run(["stage", "--checkout", release]);
    expect(result.code, result.stderr).toBe(0);
    const releases = NodeFS.readdirSync(host.releaseRoot);
    expect(releases).toHaveLength(1);
    const [name] = releases;
    expect(name).toMatch(/^[0-9a-f]{12}-[0-9]{14}$/);
    const dir = NodePath.join(host.releaseRoot, name!);
    expect(NodeFS.existsSync(NodePath.join(dir, "devbox-release.sh"))).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(release, ".env"), "utf8")).toContain(
      "T3CODE_RELAY_URL",
    );
    expect(host.calls()).toContain("vp run --filter t3 build");
    expect(result.stdout).toContain("smoke test ok");
    expect(result.stdout).toContain(`systemd-run --user --collect --unit=hub-upgrade-`);
    expect(result.stdout).toContain(
      `--on-active=30s /bin/bash ${dir}/devbox-release.sh upgrade --detached ${dir}`,
    );
    expect(host.calls()).not.toContain("systemctl");
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "devbox-release.sh upgrade",
  () => {
    it("only prints the detached systemd-run command without --detached", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      const next = host.makeRelease(NEW);
      host.setCurrent(old);
      const result = host.run(["upgrade", NEW]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        `--on-active=30s /bin/bash ${SCRIPT} upgrade --detached ${next}`,
      );
      expect(host.current()).toBe(old);
      expect(host.calls()).toBe("");
    });

    it("refuses --detached outside a systemd unit", () => {
      const host = makeHost();
      host.setCurrent(host.makeRelease(OLD));
      host.makeRelease(NEW);
      const result = host.run(["upgrade", "--detached", NEW], { INVOCATION_ID: undefined });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("must run under systemd-run");
      expect(host.calls()).toBe("");
    });

    it("refuses when the rollback target is missing", () => {
      const host = makeHost();
      host.makeRelease(NEW);
      host.setCurrent(NodePath.join(host.releaseRoot, "deleted-release"));
      for (const args of [
        ["upgrade", NEW],
        ["upgrade", "--detached", NEW],
      ]) {
        const result = host.run(args);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("rollback target missing");
      }
      expect(host.calls()).toBe("");
    });

    it("backs up, flips current, and checks both client paths", () => {
      const host = makeHost();
      host.setCurrent(host.makeRelease(OLD));
      const next = host.makeRelease(NEW);
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(0);
      expect(host.current()).toBe(next);
      expect(host.calls().match(/restart/g)).toHaveLength(1);
      const [backup] = NodeFS.readdirSync(NodePath.join(host.releaseRoot, "backups"));
      const backupDir = NodePath.join(host.releaseRoot, "backups", backup!);
      expect(NodeFS.readFileSync(NodePath.join(backupDir, "project-hub.sqlite"), "utf8")).toBe(
        "db",
      );
      expect(NodeFS.existsSync(NodePath.join(backupDir, "projects/p1"))).toBe(true);
      const status = host.status();
      expect(status).toContain("healthy MainPID=4242");
      expect(status).toContain("tailscale serve ok https://devbox.ts.test/");
      expect(status).toContain("t3 connect ok");
      expect(status).toContain(`DONE current=${next}`);
    });

    it("rolls back when the new release is unhealthy", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW, { unhealthy: true });
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      expect(host.calls().match(/restart/g)).toHaveLength(2);
      expect(host.status()).toContain("rolling back");
      expect(host.status()).toContain("ROLLED BACK ok");
    });

    it("reports a foreign listener on the port and never kills it", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      const foreign = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
      cleanups.push(() => foreign.kill());
      NodeFS.writeFileSync(NodePath.join(host.state, "listenerpid"), String(foreign.pid));

      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      const status = host.status();
      expect(status).toContain(`held by pid ${foreign.pid} (sleep 60 )`);
      expect(status).toContain("not killing it");
      expect(status).toContain("ROLLBACK UNHEALTHY");
      expect(host.current()).toBe(old);
      expect(() => process.kill(foreign.pid!, 0)).not.toThrow();
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("devbox-release.sh prune", () => {
  it("keeps current plus the N newest other releases", () => {
    const host = makeHost();
    const names = [
      "111111111111-20261101000000",
      "222222222222-20261102000000",
      "333333333333-20261103000000",
      "000000000000-20261104000000",
    ];
    for (const name of names) host.makeRelease(name);
    host.setCurrent(NodePath.join(host.releaseRoot, names[0]!));
    NodeFS.mkdirSync(NodePath.join(host.releaseRoot, ".stage-x"));

    const result = host.run(["prune"]);
    expect(result.code).toBe(0);
    expect(NodeFS.readdirSync(host.releaseRoot).toSorted()).toEqual(
      [".stage-x", names[0], names[2], names[3], "current"].toSorted(),
    );
  });

  it("refuses when current does not resolve or --keep is 0", () => {
    const host = makeHost();
    host.makeRelease(OLD);
    host.setCurrent(NodePath.join(host.releaseRoot, "gone"));
    expect(host.run(["prune"]).stderr).toContain("refusing to prune");
    host.setCurrent(NodePath.join(host.releaseRoot, OLD));
    expect(host.run(["prune", "--keep", "0"]).code).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(host.releaseRoot, OLD))).toBe(true);
  });
});
