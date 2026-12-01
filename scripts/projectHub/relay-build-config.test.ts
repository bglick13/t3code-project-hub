// @effect-diagnostics nodeBuiltinImport:off - Runs the CLI against a scratch .env.example, $GITHUB_OUTPUT and $GITHUB_ENV.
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

const clerkKey = (frontendApi: string) => `pk_live_${btoa(`${frontendApi}$`)}`;
const HUB_KEY = clerkKey("clerk.relay.example.dev");
const T3_KEY = envExample.T3CODE_CLERK_PUBLISHABLE_KEY!;
const HUB = {
  HUB_RELAY_URL: "https://relay.example.dev/",
  HUB_CLERK_PUBLISHABLE_KEY: HUB_KEY,
  HUB_CLERK_JWT_TEMPLATE: "t3-relay",
  HUB_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
  HUB_HOSTED_APP_URL: "https://app.example.dev/",
};
const HUB_ENV = {
  T3CODE_RELAY_URL: "https://relay.example.dev",
  T3CODE_CLERK_PUBLISHABLE_KEY: HUB_KEY,
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
  T3CODE_HOSTED_APP_URL: "https://app.example.dev",
};
const T3_CLERK_VAR = { CLERK_PUBLISHABLE_KEY: T3_KEY };

const personalDesktop = (vars: Record<string, string>) =>
  resolveRelayBuildConfig({ flavor: "personal", target: "desktop", vars, envExample });
const personalIos = (vars: Record<string, string>) =>
  resolveRelayBuildConfig({ flavor: "personal", target: "ios", vars, envExample });
const publicDesktop = (vars: Record<string, string>, example = envExample) =>
  resolveRelayBuildConfig({ flavor: "public", target: "desktop", vars, envExample: example });

describe("resolveRelayBuildConfig", () => {
  it("maps every HUB_* var onto personal desktop and iOS", () => {
    for (const config of [personalDesktop({ ...HUB, ...T3_CLERK_VAR }), personalIos(HUB)]) {
      expect(config.errors).toEqual([]);
      expect(config.mode).toBe("hub");
      expect(config.env).toEqual(HUB_ENV);
    }
  });

  it("keeps the public flavor on T3 Connect by default, even with HUB_* set", () => {
    const config = publicDesktop({ ...HUB, ...T3_CLERK_VAR });
    expect(config.errors).toEqual([]);
    expect(config.mode).toBe("t3-connect");
    expect(config.env).toEqual({
      T3CODE_CLERK_JWT_TEMPLATE: envExample.T3CODE_CLERK_JWT_TEMPLATE,
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: envExample.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
      T3CODE_RELAY_URL: envExample.T3CODE_RELAY_URL,
      T3CODE_CLERK_PUBLISHABLE_KEY: T3_KEY,
      T3CODE_HOSTED_APP_URL: "https://app.t3.codes",
    });
    expect(publicDesktop({}).errors.join("\n")).toContain("CLERK_PUBLISHABLE_KEY");
  });

  it("keeps today's builds when no HUB_* is set", () => {
    const desktop = personalDesktop({});
    expect(desktop.errors).toEqual([]);
    expect(desktop.mode).toBe("t3-connect");
    expect(desktop.env.T3CODE_RELAY_URL).toBe(envExample.T3CODE_RELAY_URL);
    expect(desktop.env.T3CODE_CLERK_PUBLISHABLE_KEY).toBe(T3_KEY);
    expect(desktop.env.T3CODE_HOSTED_APP_URL).toBe("https://app.t3.codes");
    expect(desktop.warnings.join("\n")).toContain("CLERK_PUBLISHABLE_KEY is unset");

    const ios = personalIos({ ...T3_CLERK_VAR, HUB_RELAY_URL: "  " });
    expect(ios.errors).toEqual([]);
    expect(ios.mode).toBe("none");
    expect(ios.env).toEqual({});
  });

  it("fails when only some HUB_* are set", () => {
    for (const config of [
      personalDesktop({ HUB_RELAY_URL: HUB.HUB_RELAY_URL, HUB_CLERK_JWT_TEMPLATE: "t3-relay" }),
      personalIos({ HUB_RELAY_URL: HUB.HUB_RELAY_URL, HUB_CLERK_JWT_TEMPLATE: "t3-relay" }),
    ]) {
      expect(config.errors.join("\n")).toContain(
        "missing HUB_CLERK_PUBLISHABLE_KEY, HUB_CLERK_CLI_OAUTH_CLIENT_ID, HUB_HOSTED_APP_URL",
      );
      expect(config.env).toEqual({});
    }
  });

  it("rejects every spelling of T3's relay in HUB_RELAY_URL", () => {
    for (const url of [
      "https://relay.t3.codes",
      "https://RELAY.T3.CODES",
      "https://relay.t3.codes/",
      "https://relay.t3.codes.",
      "https://relay.t3.codes.:443/",
      "https://relay.t3.codes:443",
      "https://relay.t3.codes/v1/",
      "https://user:pass@relay.t3.codes",
      "https://relay%2Et3.codes",
      "  https://Relay.T3.Codes//  ",
      "https://nightly-relay.t3.codes",
      "https://t3.codes",
    ]) {
      for (const config of [
        personalDesktop({ ...HUB, HUB_RELAY_URL: url }),
        personalIos({ ...HUB, HUB_RELAY_URL: url }),
      ]) {
        expect(config.errors.join("\n"), url).toContain("is T3's relay");
      }
    }
  });

  it("requires our own hosted app as a bare https origin, never T3's", () => {
    for (const url of [
      "https://app.t3.codes",
      "https://nightly.app.t3.codes/",
      "https://T3.CODES.",
      "http://app.example.dev",
      "https://user:pass@app.example.dev",
      "https://@app.example.dev",
      "https://app.example.dev/approve-agent",
      "https://app.example.dev/?x=1",
      "https://app.example.dev?",
      "https://app.example.dev#",
      "app.example.dev",
    ]) {
      const config = personalDesktop({ ...HUB, HUB_HOSTED_APP_URL: url });
      expect(config.errors.join("\n"), url).toContain("HUB_HOSTED_APP_URL");
      expect(config.env, url).toEqual({});
    }
    const canonical = personalDesktop({
      ...HUB,
      HUB_HOSTED_APP_URL: "https://App.Example.dev:443",
    });
    expect(canonical.env.T3CODE_HOSTED_APP_URL).toBe("https://app.example.dev");
  });

  it("rejects a relay URL the clients would refuse", () => {
    for (const url of [
      "http://relay.example.dev",
      "relay.example.dev",
      "https://relay.example.dev/v1",
      "https://relay.example.dev/?x=1",
      "https://relay.example.dev/#x",
      "https://me@relay.example.dev",
    ]) {
      expect(personalDesktop({ ...HUB, HUB_RELAY_URL: url }).errors.join("\n"), url).toContain(
        "is not an https origin",
      );
    }
    const canonical = personalDesktop({ ...HUB, HUB_RELAY_URL: "https://Relay.Example.dev:443/" });
    expect(canonical.errors).toEqual([]);
    expect(canonical.env.T3CODE_RELAY_URL).toBe("https://relay.example.dev");
  });

  it("rejects T3's Clerk instance and OAuth client in HUB_*, however the key is spelled", () => {
    for (const key of [
      T3_KEY,
      clerkKey("CLERK.T3.CODES"),
      clerkKey("clerk.t3.codes."),
      clerkKey("clerk.t3.codes:443"),
    ]) {
      expect(
        personalDesktop({ ...HUB, HUB_CLERK_PUBLISHABLE_KEY: key }).errors.join("\n"),
      ).toContain("is T3's Clerk instance");
    }
    expect(
      personalDesktop({ ...HUB, HUB_CLERK_PUBLISHABLE_KEY: "pk_live_notbase64!" }).errors.join(
        "\n",
      ),
    ).toContain("is not a Clerk publishable key");
    expect(
      personalDesktop({
        ...HUB,
        HUB_CLERK_CLI_OAUTH_CLIENT_ID: envExample.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID!,
      }).errors.join("\n"),
    ).toContain("is T3's OAuth client");
  });

  it("exports .env.example's relay as a canonical origin, or fails", () => {
    for (const config of [
      publicDesktop(T3_CLERK_VAR, {
        ...envExample,
        T3CODE_RELAY_URL: "https://Relay.T3.codes:443/",
      }),
      resolveRelayBuildConfig({
        flavor: "personal",
        target: "desktop",
        vars: {},
        envExample: { ...envExample, T3CODE_RELAY_URL: "https://relay.t3.codes/" },
      }),
    ]) {
      expect(config.errors).toEqual([]);
      expect(config.env.T3CODE_RELAY_URL).toBe("https://relay.t3.codes");
    }
    for (const relay of ["https://relay.t3.codes/path", "http://relay.t3.codes"]) {
      const example = { ...envExample, T3CODE_RELAY_URL: relay };
      for (const config of [
        publicDesktop(T3_CLERK_VAR, example),
        resolveRelayBuildConfig({
          flavor: "personal",
          target: "desktop",
          vars: {},
          envExample: example,
        }),
      ]) {
        expect(config.errors.join("\n"), relay).toContain("is not an https origin");
        expect(config.env).toEqual({});
      }
    }
  });

  it("rejects our Clerk key on the T3 Connect path", () => {
    // F1: a Hub key copied into CLERK_PUBLISHABLE_KEY would pair our Clerk with T3's relay.
    for (const config of [
      publicDesktop({ CLERK_PUBLISHABLE_KEY: HUB_KEY }),
      publicDesktop({ ...HUB, CLERK_PUBLISHABLE_KEY: HUB_KEY }),
      personalDesktop({ CLERK_PUBLISHABLE_KEY: HUB_KEY }),
    ]) {
      expect(config.errors.join("\n")).toContain("is not T3's Clerk instance");
    }
  });

  it("moves the public flavor to our relay with PUBLIC_RELAY=hub alone (F2)", () => {
    // F2 changes one variable. CLERK_PUBLISHABLE_KEY may stay T3's or even hold ours.
    for (const clerkVar of [T3_KEY, HUB_KEY]) {
      const vars = { ...HUB, PUBLIC_RELAY: "hub", CLERK_PUBLISHABLE_KEY: clerkVar };
      for (const config of [publicDesktop(vars), personalDesktop(vars), personalIos(vars)]) {
        expect(config.errors).toEqual([]);
        expect(config.mode).toBe("hub");
        expect(config.env).toEqual(HUB_ENV);
      }
    }
    expect(publicDesktop({ PUBLIC_RELAY: "hub", ...T3_CLERK_VAR }).errors.join("\n")).toContain(
      "PUBLIC_RELAY=hub needs every HUB_*",
    );
    expect(publicDesktop({ PUBLIC_RELAY: "Hub", ...T3_CLERK_VAR }).errors.join("\n")).toContain(
      'PUBLIC_RELAY must be "t3-connect" or "hub"',
    );
    expect(publicDesktop({ PUBLIC_RELAY: "t3-connect", ...T3_CLERK_VAR }).mode).toBe("t3-connect");
  });

  it("rejects a multi-line value on every path", () => {
    const injection = "\nNODE_OPTIONS=--require=/tmp/x";
    const configs = [
      personalDesktop({ ...HUB, HUB_CLERK_JWT_TEMPLATE: `t3-relay${injection}` }),
      personalIos({ ...HUB, HUB_CLERK_CLI_OAUTH_CLIENT_ID: `ourClientId\r${injection}` }),
      publicDesktop({ CLERK_PUBLISHABLE_KEY: `${T3_KEY}${injection}` }),
      personalDesktop({ CLERK_PUBLISHABLE_KEY: `${T3_KEY}${injection}` }),
      publicDesktop(T3_CLERK_VAR, {
        ...envExample,
        T3CODE_CLERK_JWT_TEMPLATE: `t3-relay${injection}`,
      }),
      // The personal fallback reads its key from .env.example.
      resolveRelayBuildConfig({
        flavor: "personal",
        target: "desktop",
        vars: {},
        envExample: { ...envExample, T3CODE_CLERK_PUBLISHABLE_KEY: `${T3_KEY}${injection}` },
      }),
    ];
    for (const config of configs) {
      expect(config.errors.join("\n")).toMatch(/must be a single line/u);
    }
  });

  it("refuses an iOS build for the public flavor", () => {
    expect(
      resolveRelayBuildConfig({ flavor: "public", target: "ios", vars: HUB, envExample }).errors,
    ).toEqual(["iOS builds are personal-flavor only."]);
  });

  it("bakes our analytics destination into personal desktop builds only", () => {
    const TELEMETRY = {
      HUB_TELEMETRY_KEY: "phc_ourProjectKey123",
      HUB_TELEMETRY_HOST: "https://US.i.posthog.com/",
    };
    const ours = {
      T3CODE_TELEMETRY_KEY: "phc_ourProjectKey123",
      T3CODE_TELEMETRY_HOST: "https://us.i.posthog.com",
    };
    for (const config of [
      personalDesktop({ ...HUB, ...TELEMETRY }),
      personalDesktop({ ...T3_CLERK_VAR, ...TELEMETRY }),
    ]) {
      expect(config.errors).toEqual([]);
      expect(config.env).toMatchObject(ours);
    }
    expect(personalIos({ ...HUB, ...TELEMETRY }).env).toEqual(HUB_ENV);
    expect(publicDesktop({ ...T3_CLERK_VAR, ...TELEMETRY }).env).not.toHaveProperty(
      "T3CODE_TELEMETRY_KEY",
    );

    const off = personalDesktop(HUB);
    expect(off.errors).toEqual([]);
    expect(off.env).toEqual(HUB_ENV);
    expect(off.notices.join("\n")).toContain("sends no analytics");
  });

  it("refuses a partial, malformed or T3 analytics destination", () => {
    const cases: ReadonlyArray<readonly [Record<string, string>, string]> = [
      [{ HUB_TELEMETRY_KEY: "phc_ourKey" }, "missing HUB_TELEMETRY_HOST"],
      [{ HUB_TELEMETRY_HOST: "https://us.i.posthog.com" }, "missing HUB_TELEMETRY_KEY"],
      [
        { HUB_TELEMETRY_KEY: "phx_secret", HUB_TELEMETRY_HOST: "https://us.i.posthog.com" },
        "not a PostHog project key",
      ],
      [
        {
          HUB_TELEMETRY_KEY: "phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m",
          HUB_TELEMETRY_HOST: "https://us.i.posthog.com",
        },
        "is T3's ingest key",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "http://us.i.posthog.com" },
        "bare https origin",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://us.i.posthog.com/batch" },
        "bare https origin",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://Ingest.T3.codes." },
        "is T3's ingest",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://t3.codes" },
        "is T3's ingest",
      ],
    ];
    for (const [vars, error] of cases) {
      const config = personalDesktop({ ...HUB, ...vars });
      expect(config.errors.join("\n"), JSON.stringify(vars)).toContain(error);
      expect(config.env).toEqual({});
    }
  });

  it("formats $GITHUB_ENV lines with the mode last, and refuses a multi-line value", () => {
    const config = { mode: "hub", env: { T3CODE_RELAY_URL: "https://relay.example.dev" } } as const;
    expect(formatGithubEnv(config)).toBe(
      "T3CODE_RELAY_URL=https://relay.example.dev\nHUB_RELAY_MODE=hub\n",
    );
    expect(() =>
      formatGithubEnv({ mode: "hub", env: { T3CODE_RELAY_URL: "https://a\nX=1" } }),
    ).toThrow(/single line/u);
    expect(() => formatGithubEnv({ mode: "hub", env: { "X\nY": "1" } })).toThrow(/name/u);
  });
});

describe("relay-build-config CLI", () => {
  const ENTRIES = "personal-desktop,public-desktop,personal-ios";
  const baseEnv = () => {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "NODE_OPTIONS"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key]!;
    }
    return env;
  };
  const withScratch = <A>(body: (dir: string) => A): A => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-build-config-"));
    try {
      NodeFS.writeFileSync(NodePath.join(dir, ".env.example"), ENV_EXAMPLE_TEXT);
      return body(dir);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };
  const spawn = (dir: string, args: ReadonlyArray<string>, vars: Record<string, string>) =>
    NodeChildProcess.spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
      env: { ...baseEnv(), ...vars },
      encoding: "utf8",
    });

  const resolve = (vars: Record<string, string>, entries = ENTRIES) =>
    withScratch((dir) => {
      const output = NodePath.join(dir, "github-output");
      NodeFS.writeFileSync(output, "existing=1\n");
      const result = spawn(dir, ["resolve", "--entries", entries, "--github-output", output], vars);
      return {
        status: result.status,
        stdout: result.stdout,
        output: NodeFS.readFileSync(output, "utf8"),
      };
    });

  const apply = (config: string, entry: string) =>
    withScratch((dir) => {
      const githubEnv = NodePath.join(dir, "github-env");
      NodeFS.writeFileSync(githubEnv, "EXISTING=1\n");
      const result = spawn(dir, ["apply", "--entry", entry, "--github-env", githubEnv], {
        RELAY_CONFIG: config,
      });
      return {
        status: result.status,
        stdout: result.stdout,
        githubEnv: NodeFS.readFileSync(githubEnv, "utf8"),
      };
    });

  const pinnedConfig = (output: string) => {
    const line = output.split("\n").find((entry) => entry.startsWith("config="));
    expect(line).toBeDefined();
    return line!.slice("config=".length);
  };

  it("pins every entry in one output line, and apply writes exactly that entry", () => {
    const resolved = resolve({ ...HUB, ...T3_CLERK_VAR });
    expect(resolved.status).toBe(0);
    expect(resolved.output.split("\n").filter(Boolean)).toHaveLength(2);
    const config = pinnedConfig(resolved.output);
    expect(JSON.parse(config)).toEqual({
      "personal-desktop": { mode: "hub", env: HUB_ENV },
      "public-desktop": {
        mode: "t3-connect",
        env: {
          T3CODE_CLERK_JWT_TEMPLATE: envExample.T3CODE_CLERK_JWT_TEMPLATE,
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: envExample.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
          T3CODE_RELAY_URL: envExample.T3CODE_RELAY_URL,
          T3CODE_CLERK_PUBLISHABLE_KEY: T3_KEY,
          T3CODE_HOSTED_APP_URL: "https://app.t3.codes",
        },
      },
      "personal-ios": { mode: "hub", env: HUB_ENV },
    });

    const ios = apply(config, "personal-ios");
    expect(ios.status).toBe(0);
    expect(NodeUtil.parseEnv(ios.githubEnv)).toEqual({
      EXISTING: "1",
      ...HUB_ENV,
      HUB_RELAY_MODE: "hub",
    });
  });

  it("resolves only the entries a run builds", () => {
    // An iOS-only dry run does not need the public build's CLERK_PUBLISHABLE_KEY.
    const resolved = resolve({}, "personal-ios");
    expect(resolved.status).toBe(0);
    const config = pinnedConfig(resolved.output);
    expect(JSON.parse(config)).toEqual({ "personal-ios": { mode: "none", env: {} } });
    expect(apply(config, "personal-ios").githubEnv).toBe("EXISTING=1\nHUB_RELAY_MODE=none\n");
    expect(apply(config, "personal-desktop").status).toBe(1);
  });

  it("pins and applies our analytics destination for the personal desktop build", () => {
    const resolved = resolve(
      { ...HUB, HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://us.i.posthog.com" },
      "personal-desktop",
    );
    expect(resolved.status).toBe(0);
    expect(
      NodeUtil.parseEnv(apply(pinnedConfig(resolved.output), "personal-desktop").githubEnv),
    ).toEqual({
      EXISTING: "1",
      ...HUB_ENV,
      T3CODE_TELEMETRY_KEY: "phc_ourKey",
      T3CODE_TELEMETRY_HOST: "https://us.i.posthog.com",
      HUB_RELAY_MODE: "hub",
    });
  });

  it("fails and writes nothing when any entry is invalid", () => {
    for (const vars of [
      { HUB_RELAY_URL: HUB.HUB_RELAY_URL, ...T3_CLERK_VAR },
      { CLERK_PUBLISHABLE_KEY: `${T3_KEY}\nNODE_OPTIONS=--require=/tmp/x` },
      { ...HUB, ...T3_CLERK_VAR, HUB_RELAY_URL: "https://RELAY.T3.CODES:443/" },
    ]) {
      const resolved = resolve(vars);
      expect(resolved.status).toBe(1);
      expect(resolved.stdout).toContain("::error::");
      expect(resolved.output).toBe("existing=1\n");
    }
  });

  it("refuses a pinned config that is malformed or would inject", () => {
    for (const config of [
      "",
      "not json",
      JSON.stringify({ "personal-ios": { mode: "cloud", env: {} } }),
      JSON.stringify({ "personal-ios": { mode: "hub", env: { NODE_OPTIONS: "--require=/x" } } }),
      JSON.stringify({
        "personal-ios": { mode: "hub", env: { T3CODE_RELAY_URL: "https://a\nNODE_OPTIONS=x" } },
      }),
    ]) {
      const applied = apply(config, "personal-ios");
      expect(applied.status, config).toBe(1);
      expect(applied.githubEnv).toBe("EXISTING=1\n");
    }
  });

  it("rejects bad arguments", () => {
    const result = withScratch((dir) => spawn(dir, ["resolve", "--entries", "public-ios"], {}));
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("::error::relay-build-config:");
  });
});
