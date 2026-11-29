#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI step helper; synchronous Node APIs keep it small.
//
// Picks the relay and Clerk identifiers a hub-release build bakes in, and appends them to $GITHUB_ENV.
//
//   node scripts/projectHub/relay-build-config.ts --flavor personal|public --target desktop|ios --github-env <file>
//
// Reads the repository variables HUB_RELAY_URL, HUB_CLERK_PUBLISHABLE_KEY, HUB_CLERK_JWT_TEMPLATE,
// HUB_CLERK_CLI_OAUTH_CLIENT_ID (our relay, personal flavor only) and CLERK_PUBLISHABLE_KEY (T3's key)
// from the environment, and T3 Connect's other identifiers from .env.example.
//
// - public: always T3 Connect; HUB_* are ignored (decision F1).
// - personal, all HUB_* set: our relay and Clerk; iOS keeps its cloud config.
// - personal, no HUB_* set: today's build. Desktop stays on T3 Connect and iOS strips cloud config
//   (Tailscale-direct, no push), so a build never pairs our Clerk with T3's relay.
// - personal, some HUB_* set: the build fails.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { OFFICIAL_T3_RELAY_URL } from "./fork-safety.ts";

type Env = Readonly<Record<string, string | undefined>>;

export const HUB_RELAY_ENV_MAP = {
  HUB_RELAY_URL: "T3CODE_RELAY_URL",
  HUB_CLERK_PUBLISHABLE_KEY: "T3CODE_CLERK_PUBLISHABLE_KEY",
  HUB_CLERK_JWT_TEMPLATE: "T3CODE_CLERK_JWT_TEMPLATE",
  HUB_CLERK_CLI_OAUTH_CLIENT_ID: "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
} as const;

const T3_CONNECT_EXAMPLE_KEYS = [
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

export type RelayBuildFlavor = "personal" | "public";
export type RelayBuildTarget = "desktop" | "ios";
/** `hub` = our relay, `t3-connect` = T3's relay, `none` = cloud config stripped (iOS only). */
export type RelayBuildMode = "hub" | "t3-connect" | "none";

export interface RelayBuildConfig {
  readonly mode: RelayBuildMode;
  readonly env: Readonly<Record<string, string>>;
  readonly notices: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

const normalizeUrl = (value: string) => value.trim().replace(/\/+$/u, "");

export function resolveRelayBuildConfig(input: {
  readonly flavor: RelayBuildFlavor;
  readonly target: RelayBuildTarget;
  /** Repository variables as the workflow passes them. */
  readonly vars: Env;
  /** Parsed .env.example: T3 Connect's public identifiers. */
  readonly envExample: Env;
}): RelayBuildConfig {
  const notices: Array<string> = [];
  const warnings: Array<string> = [];
  const errors: Array<string> = [];
  const value = (env: Env, key: string) => env[key]?.trim() || undefined;

  if (input.target === "ios" && input.flavor !== "personal") {
    return {
      mode: "none",
      env: {},
      notices,
      warnings,
      errors: ["iOS builds are personal-flavor only."],
    };
  }

  const t3Connect = (): RelayBuildConfig => {
    const env: Record<string, string> = {};
    for (const key of T3_CONNECT_EXAMPLE_KEYS) {
      const example = value(input.envExample, key);
      if (example) env[key] = example;
      else errors.push(`.env.example has no ${key}, so the T3 Connect config is incomplete.`);
    }
    const clerkKey = value(input.vars, "CLERK_PUBLISHABLE_KEY");
    const exampleKey = value(input.envExample, "T3CODE_CLERK_PUBLISHABLE_KEY");
    if (clerkKey) {
      env.T3CODE_CLERK_PUBLISHABLE_KEY = clerkKey;
    } else if (input.flavor === "public") {
      errors.push(
        "The public build needs the CLERK_PUBLISHABLE_KEY repository variable (Settings > Secrets and variables > Actions > Variables).",
      );
    } else if (exampleKey) {
      warnings.push(
        "CLERK_PUBLISHABLE_KEY is unset, so the personal build uses .env.example's key.",
      );
      env.T3CODE_CLERK_PUBLISHABLE_KEY = exampleKey;
    } else {
      errors.push("Neither CLERK_PUBLISHABLE_KEY nor .env.example provides a Clerk key.");
    }
    return { mode: "t3-connect", env, notices, warnings, errors };
  };

  if (input.flavor === "public") return t3Connect();

  const hubKeys = Object.keys(HUB_RELAY_ENV_MAP) as Array<keyof typeof HUB_RELAY_ENV_MAP>;
  const missing = hubKeys.filter((key) => !value(input.vars, key));

  if (missing.length === hubKeys.length) {
    if (input.target === "ios") {
      notices.push(
        "HUB_* relay variables are unset, so this personal iOS build strips cloud config (Tailscale-direct pairing, no push or Live Activities).",
      );
      return { mode: "none", env: {}, notices, warnings, errors };
    }
    notices.push(
      "HUB_* relay variables are unset, so this personal desktop build stays on T3 Connect.",
    );
    return t3Connect();
  }

  if (missing.length > 0) {
    errors.push(
      `HUB_* relay variables are partly set; missing ${missing.join(", ")}. Set all four or none, so a build never mixes our relay or Clerk with T3's.`,
    );
    return { mode: "hub", env: {}, notices, warnings, errors };
  }

  const env: Record<string, string> = {};
  for (const key of hubKeys) {
    const raw = value(input.vars, key)!;
    if (/[\r\n]/u.test(raw)) {
      errors.push(`${key} must be a single line.`);
      continue;
    }
    env[HUB_RELAY_ENV_MAP[key]] = raw;
  }

  const relayUrl = env.T3CODE_RELAY_URL;
  if (relayUrl !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(relayUrl);
    } catch {
      errors.push(`HUB_RELAY_URL "${relayUrl}" is not a URL.`);
    }
    if (parsed && parsed.protocol !== "https:") {
      errors.push(`HUB_RELAY_URL must use https (got "${relayUrl}").`);
    }
    const t3Relays = [OFFICIAL_T3_RELAY_URL, value(input.envExample, "T3CODE_RELAY_URL")];
    if (t3Relays.some((url) => url && normalizeUrl(url) === normalizeUrl(relayUrl))) {
      errors.push(
        `HUB_RELAY_URL points at T3's relay (${relayUrl}). HUB_* configure our self-hosted relay; leave them all unset to stay on T3 Connect.`,
      );
    }
    env.T3CODE_RELAY_URL = normalizeUrl(relayUrl);
  }

  const hubClerkKey = env.T3CODE_CLERK_PUBLISHABLE_KEY;
  if (
    hubClerkKey !== undefined &&
    [
      value(input.vars, "CLERK_PUBLISHABLE_KEY"),
      value(input.envExample, "T3CODE_CLERK_PUBLISHABLE_KEY"),
    ].includes(hubClerkKey)
  ) {
    errors.push(
      "HUB_CLERK_PUBLISHABLE_KEY is T3's Clerk key. Use our relay's Clerk application, or leave every HUB_* unset to stay on T3 Connect.",
    );
  }
  const hubClientId = env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID;
  if (
    hubClientId !== undefined &&
    hubClientId === value(input.envExample, "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID")
  ) {
    errors.push(
      "HUB_CLERK_CLI_OAUTH_CLIENT_ID is T3's OAuth client. Use our Clerk application's client ID.",
    );
  }

  notices.push(`This personal ${input.target} build uses our relay at ${env.T3CODE_RELAY_URL}.`);
  return { mode: "hub", env, notices, warnings, errors };
}

export function formatGithubEnv(config: RelayBuildConfig): string {
  const lines = Object.entries(config.env).map(([key, val]) => `${key}=${val}`);
  lines.push(`HUB_RELAY_MODE=${config.mode}`);
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv: ReadonlyArray<string>) {
  let flavor: string | undefined;
  let target: string | undefined;
  let githubEnv: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if ((arg === "--flavor" || arg === "--target" || arg === "--github-env") && next) {
      if (arg === "--flavor") flavor = next;
      else if (arg === "--target") target = next;
      else githubEnv = next;
      index += 1;
      continue;
    }
    return { error: `Unknown or incomplete argument: ${arg}` };
  }
  if (flavor !== "personal" && flavor !== "public")
    return { error: "--flavor must be personal or public." };
  if (target !== "desktop" && target !== "ios")
    return { error: "--target must be desktop or ios." };
  if (!githubEnv) return { error: "--github-env is required." };
  return { flavor, target, githubEnv } as const;
}

function main(argv: ReadonlyArray<string>): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.log(`::error::relay-build-config: ${args.error}`);
    return 2;
  }
  const config = resolveRelayBuildConfig({
    flavor: args.flavor,
    target: args.target,
    vars: process.env,
    envExample: NodeUtil.parseEnv(NodeFS.readFileSync(".env.example", "utf8")),
  });
  for (const notice of config.notices) console.log(`::notice::${notice}`);
  for (const warning of config.warnings) console.log(`::warning::${warning}`);
  for (const error of config.errors) console.log(`::error::${error}`);
  if (config.errors.length > 0) return 1;
  NodeFS.appendFileSync(args.githubEnv, formatGithubEnv(config));
  console.log(
    `Relay config: ${config.mode} (${Object.keys(config.env).join(", ") || "no cloud vars"}).`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
