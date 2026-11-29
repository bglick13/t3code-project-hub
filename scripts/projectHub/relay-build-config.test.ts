// @effect-diagnostics nodeBuiltinImport:off - Runs the CLI against a scratch .env.example and $GITHUB_ENV.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "vite-plus/test";

import { formatGithubEnv, resolveRelayBuildConfig } from "./relay-build-config.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "relay-build-config.ts");
const ENV_EXAMPLE_TEXT = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../.env.example"),
  "utf8",
);
const envExample = NodeUtil.parseEnv(ENV_EXAMPLE_TEXT);

const HUB = {
  HUB_RELAY_URL: "https://relay.example.dev/",
  HUB_CLERK_PUBLISHABLE_KEY: "pk_live_ourclerk",
  HUB_CLERK_JWT_TEMPLATE: "t3-relay",
  HUB_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
};
const T3_CLERK_VAR = { CLERK_PUBLISHABLE_KEY: "pk_live_t3var" };

describe("resolveRelayBuildConfig", () => {
  it("maps every HUB_* var onto the personal desktop build", () => {
    const config = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, ...T3_CLERK_VAR },
      envExample,
    });
    expect(config.errors).toEqual([]);
    expect(config.mode).toBe("hub");
    expect(config.env).toEqual({
      T3CODE_RELAY_URL: "https://relay.example.dev",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_ourclerk",
      T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
    });
  });

  it("uses the same mapping for personal iOS", () => {
    const config = resolveRelayBuildConfig({
      flavor: "personal",
      target: "ios",
      vars: HUB,
      envExample,
    });
    expect(config.errors).toEqual([]);
    expect(config.mode).toBe("hub");
    expect(config.env.T3CODE_RELAY_URL).toBe("https://relay.example.dev");
  });

  it("keeps the public flavor on T3 Connect even when HUB_* are set", () => {
    const config = resolveRelayBuildConfig({
      flavor: "public",
      target: "desktop",
      vars: { ...HUB, ...T3_CLERK_VAR },
      envExample,
    });
    expect(config.errors).toEqual([]);
    expect(config.mode).toBe("t3-connect");
    expect(config.env).toEqual({
      T3CODE_CLERK_JWT_TEMPLATE: envExample.T3CODE_CLERK_JWT_TEMPLATE,
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: envExample.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
      T3CODE_RELAY_URL: envExample.T3CODE_RELAY_URL,
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_t3var",
    });
  });

  it("still requires CLERK_PUBLISHABLE_KEY for the public flavor", () => {
    const config = resolveRelayBuildConfig({
      flavor: "public",
      target: "desktop",
      vars: {},
      envExample,
    });
    expect(config.errors.join("\n")).toContain("CLERK_PUBLISHABLE_KEY");
  });

  it("keeps today's builds when no HUB_* is set", () => {
    const desktop = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: {},
      envExample,
    });
    expect(desktop.errors).toEqual([]);
    expect(desktop.mode).toBe("t3-connect");
    expect(desktop.env.T3CODE_RELAY_URL).toBe(envExample.T3CODE_RELAY_URL);
    expect(desktop.env.T3CODE_CLERK_PUBLISHABLE_KEY).toBe(envExample.T3CODE_CLERK_PUBLISHABLE_KEY);
    expect(desktop.warnings.join("\n")).toContain("CLERK_PUBLISHABLE_KEY is unset");
    expect(desktop.notices.join("\n")).toContain("stays on T3 Connect");

    const ios = resolveRelayBuildConfig({
      flavor: "personal",
      target: "ios",
      vars: { ...T3_CLERK_VAR, HUB_RELAY_URL: "  " },
      envExample,
    });
    expect(ios.errors).toEqual([]);
    expect(ios.mode).toBe("none");
    expect(ios.env).toEqual({});
    expect(ios.notices.join("\n")).toContain("strips cloud config");
  });

  it("fails when only some HUB_* are set", () => {
    for (const target of ["desktop", "ios"] as const) {
      const config = resolveRelayBuildConfig({
        flavor: "personal",
        target,
        vars: { HUB_RELAY_URL: HUB.HUB_RELAY_URL, HUB_CLERK_JWT_TEMPLATE: "t3-relay" },
        envExample,
      });
      expect(config.errors).toHaveLength(1);
      expect(config.errors[0]).toContain(
        "missing HUB_CLERK_PUBLISHABLE_KEY, HUB_CLERK_CLI_OAUTH_CLIENT_ID",
      );
      expect(config.env).toEqual({});
    }
  });

  it("rejects T3's relay and T3's Clerk identifiers in HUB_*", () => {
    const t3Relay = resolveRelayBuildConfig({
      flavor: "personal",
      target: "ios",
      vars: { ...HUB, HUB_RELAY_URL: "https://relay.t3.codes/" },
      envExample,
    });
    expect(t3Relay.errors.join("\n")).toContain("points at T3's relay");

    const t3Key = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, ...T3_CLERK_VAR, HUB_CLERK_PUBLISHABLE_KEY: "pk_live_t3var" },
      envExample,
    });
    expect(t3Key.errors.join("\n")).toContain("is T3's Clerk key");

    const exampleKey = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, HUB_CLERK_PUBLISHABLE_KEY: envExample.T3CODE_CLERK_PUBLISHABLE_KEY },
      envExample,
    });
    expect(exampleKey.errors.join("\n")).toContain("is T3's Clerk key");

    const t3Client = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, HUB_CLERK_CLI_OAUTH_CLIENT_ID: envExample.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID },
      envExample,
    });
    expect(t3Client.errors.join("\n")).toContain("is T3's OAuth client");
  });

  it("rejects a non-https relay and multi-line values", () => {
    const http = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, HUB_RELAY_URL: "http://relay.example.dev" },
      envExample,
    });
    expect(http.errors.join("\n")).toContain("must use https");

    const notUrl = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, HUB_RELAY_URL: "relay.example.dev" },
      envExample,
    });
    expect(notUrl.errors.join("\n")).toContain("is not a URL");

    const injected = resolveRelayBuildConfig({
      flavor: "personal",
      target: "desktop",
      vars: { ...HUB, HUB_CLERK_JWT_TEMPLATE: "t3-relay\nNODE_OPTIONS=--require=/tmp/x" },
      envExample,
    });
    expect(injected.errors).toEqual(["HUB_CLERK_JWT_TEMPLATE must be a single line."]);
  });

  it("refuses an iOS build for the public flavor", () => {
    const config = resolveRelayBuildConfig({
      flavor: "public",
      target: "ios",
      vars: HUB,
      envExample,
    });
    expect(config.errors).toEqual(["iOS builds are personal-flavor only."]);
  });

  it("formats $GITHUB_ENV lines with the mode last", () => {
    expect(
      formatGithubEnv({
        mode: "hub",
        env: { T3CODE_RELAY_URL: "https://relay.example.dev" },
        notices: [],
        warnings: [],
        errors: [],
      }),
    ).toBe("T3CODE_RELAY_URL=https://relay.example.dev\nHUB_RELAY_MODE=hub\n");
  });
});

describe("relay-build-config CLI", () => {
  const run = (args: ReadonlyArray<string>, vars: Record<string, string>) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-build-config-"));
    try {
      NodeFS.writeFileSync(NodePath.join(dir, ".env.example"), ENV_EXAMPLE_TEXT);
      const githubEnv = NodePath.join(dir, "github-env");
      NodeFS.writeFileSync(githubEnv, "EXISTING=1\n");
      const env: Record<string, string> = {};
      for (const key of ["PATH", "HOME", "NODE_OPTIONS"]) {
        if (process.env[key] !== undefined) env[key] = process.env[key]!;
      }
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [SCRIPT, ...args, "--github-env", githubEnv],
        { cwd: dir, env: { ...env, ...vars }, encoding: "utf8" },
      );
      return {
        status: result.status,
        stdout: result.stdout,
        githubEnv: NodeFS.readFileSync(githubEnv, "utf8"),
      };
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("appends the HUB_* mapping and mode for a personal iOS build", () => {
    const result = run(["--flavor", "personal", "--target", "ios"], HUB);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::notice::This personal ios build uses our relay");
    expect(NodeUtil.parseEnv(result.githubEnv)).toEqual({
      EXISTING: "1",
      T3CODE_RELAY_URL: "https://relay.example.dev",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_ourclerk",
      T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
      HUB_RELAY_MODE: "hub",
    });
  });

  it("writes only the mode for a personal iOS build without HUB_*", () => {
    const result = run(["--flavor", "personal", "--target", "ios"], {});
    expect(result.status).toBe(0);
    expect(result.githubEnv).toBe("EXISTING=1\nHUB_RELAY_MODE=none\n");
  });

  it("fails and writes nothing on a partial HUB_* config", () => {
    const result = run(["--flavor", "personal", "--target", "desktop"], {
      HUB_RELAY_URL: HUB.HUB_RELAY_URL,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::HUB_* relay variables are partly set");
    expect(result.githubEnv).toBe("EXISTING=1\n");
  });

  it("rejects bad arguments", () => {
    const result = run(["--flavor", "nightly", "--target", "desktop"], {});
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("::error::relay-build-config: --flavor must be");
  });
});
