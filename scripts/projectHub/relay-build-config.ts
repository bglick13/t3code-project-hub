#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI step helper; synchronous Node APIs keep it small.
//
// Picks the relay and Clerk identifiers each hub-release / hub-web-deploy build bakes in. The Plan
// job resolves them once and pins them in its outputs; every build job applies its pinned entry,
// so a rerun of failed jobs never rebuilds one part of a release against changed repository vars.
//
//   node scripts/projectHub/relay-build-config.ts resolve --entries desktop,ios --github-output <file>
//   RELAY_CONFIG=<pinned json> node scripts/projectHub/relay-build-config.ts apply --entry desktop|ios --github-env <file>
//
// Every build targets our self-hosted relay (mode "hub"):
// - All HUB_* vars set: use those overrides (HUB_RELAY_URL, HUB_CLERK_PUBLISHABLE_KEY,
//   HUB_CLERK_JWT_TEMPLATE, HUB_CLERK_CLI_OAUTH_CLIENT_ID, HUB_HOSTED_APP_URL).
// - No HUB_* vars set: fall back to our non-secret defaults in .env.example.
// - Some HUB_* vars set: fail closed so a build never mixes endpoints from two deployments.
// Every resolved value is checked against T3's official identifiers in fork-safety.ts, failing
// closed if any T3 domain, Clerk instance, or OAuth client is supplied.
//
// Desktop/CLI builds also bake in our product analytics destination from HUB_TELEMETRY_KEY and
// HUB_TELEMETRY_HOST: both or neither, never T3's. Without them the build sends no analytics or
// agent feedback. Web, hosted web and mobile load no analytics SDK; they report through the
// server, so they need neither.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { normalizeHostedAppOrigin } from "@t3tools/shared/connectAuth";

import {
  OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
  OFFICIAL_T3_TELEMETRY_KEY,
  T3_CONNECT_ENV_VARS,
  validateSelfHostedClerkKey,
  validateSelfHostedRelayUrl,
} from "./fork-safety.ts";

type Env = Readonly<Record<string, string | undefined>>;

export const HUB_RELAY_ENV_MAP = {
  HUB_RELAY_URL: "T3CODE_RELAY_URL",
  HUB_CLERK_PUBLISHABLE_KEY: "T3CODE_CLERK_PUBLISHABLE_KEY",
  HUB_CLERK_JWT_TEMPLATE: "T3CODE_CLERK_JWT_TEMPLATE",
  HUB_CLERK_CLI_OAUTH_CLIENT_ID: "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  HUB_HOSTED_APP_URL: "T3CODE_HOSTED_APP_URL",
} as const;

export type RelayBuildTarget = "desktop" | "ios";
export type RelayBuildMode = "hub";

const RELAY_BUILD_ENTRIES = {
  desktop: { target: "desktop" },
  ios: { target: "ios" },
} as const satisfies Record<string, { readonly target: RelayBuildTarget }>;
export type RelayBuildEntry = keyof typeof RELAY_BUILD_ENTRIES;
const isRelayBuildEntry = (value: string): value is RelayBuildEntry =>
  Object.hasOwn(RELAY_BUILD_ENTRIES, value);

export interface PinnedRelayBuildConfig {
  readonly mode: RelayBuildMode;
  readonly env: Readonly<Record<string, string>>;
}

export interface RelayBuildConfig extends PinnedRelayBuildConfig {
  readonly notices: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

const isSingleLine = (value: string) => !/[\r\n]/u.test(value);

/** A bare https origin off T3's domain, or why it is not. */
function validateHubOrigin(value: string, t3Error: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: `(${value}) is not a URL.` } as const;
  }
  const origin = normalizeHostedAppOrigin(value);
  if (origin === null) {
    return { ok: false, error: `(${value}) must be a bare https origin.` } as const;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  if (host === "t3.codes" || host.endsWith(".t3.codes")) {
    return { ok: false, error: `(${value}) ${t3Error}` } as const;
  }
  return { ok: true, origin } as const;
}

/** Our hosted app's https origin, or why it cannot be: T3's app signs in against T3's relay. */
const validateHubHostedAppUrl = (value: string) =>
  validateHubOrigin(value, "is T3's hosted app, which cannot reach hosts on our relay.");

export const HUB_TELEMETRY_ENV_MAP = {
  HUB_TELEMETRY_KEY: "T3CODE_TELEMETRY_KEY",
  HUB_TELEMETRY_HOST: "T3CODE_TELEMETRY_HOST",
} as const;

/** Our analytics destination for a desktop/CLI build: both HUB_TELEMETRY_* or neither. */
function resolveHubTelemetry(vars: Env) {
  const key = vars.HUB_TELEMETRY_KEY?.trim() || undefined;
  const host = vars.HUB_TELEMETRY_HOST?.trim() || undefined;
  if (!key && !host) {
    return {
      env: {},
      notices: ["HUB_TELEMETRY_* is unset, so this build sends no analytics or agent feedback."],
      errors: [],
    };
  }
  if (!key || !host) {
    return {
      env: {},
      notices: [],
      errors: [
        `HUB_TELEMETRY_* is partly set; missing ${!key ? "HUB_TELEMETRY_KEY" : "HUB_TELEMETRY_HOST"}. Set both or neither.`,
      ],
    };
  }
  const errors: Array<string> = [];
  if (!/^phc_[A-Za-z0-9]+$/u.test(key)) {
    errors.push("HUB_TELEMETRY_KEY is not a PostHog project key (phc_...).");
  } else if (key === OFFICIAL_T3_TELEMETRY_KEY) {
    errors.push("HUB_TELEMETRY_KEY is T3's ingest key. Use our PostHog project's key.");
  }
  const origin = validateHubOrigin(host, "is T3's ingest, which must never receive our analytics.");
  if (!origin.ok) errors.push(`HUB_TELEMETRY_HOST ${origin.error}`);
  if (errors.length > 0 || !origin.ok) return { env: {}, notices: [], errors };
  return {
    env: { T3CODE_TELEMETRY_KEY: key, T3CODE_TELEMETRY_HOST: origin.origin },
    notices: [`Analytics and agent feedback go to ${origin.origin}.`],
    errors: [],
  };
}

export function resolveRelayBuildConfig(input: {
  readonly target: RelayBuildTarget;
  /** Repository variables as the workflow passes them. */
  readonly vars: Env;
  /** Parsed .env.example: our non-secret relay/Clerk/hosted-app defaults. */
  readonly envExample: Env;
}): RelayBuildConfig {
  const notices: Array<string> = [];
  const warnings: Array<string> = [];
  const errors: Array<string> = [];
  const value = (env: Env, key: string) => env[key]?.trim() || undefined;

  const telemetry =
    input.target === "desktop"
      ? resolveHubTelemetry(input.vars)
      : { env: {}, notices: [], errors: [] };
  notices.push(...telemetry.notices);
  errors.push(...telemetry.errors);

  const finish = (relayEnv: Record<string, string>): RelayBuildConfig => {
    const env = { ...relayEnv, ...telemetry.env };
    for (const [key, val] of Object.entries(env)) {
      if (!isSingleLine(val)) errors.push(`${key} must be a single line.`);
    }
    return { mode: "hub", env: errors.length > 0 ? {} : env, notices, warnings, errors };
  };

  const entries = Object.entries(HUB_RELAY_ENV_MAP) as ReadonlyArray<
    readonly [
      keyof typeof HUB_RELAY_ENV_MAP,
      (typeof HUB_RELAY_ENV_MAP)[keyof typeof HUB_RELAY_ENV_MAP],
    ]
  >;
  const missingVars = entries
    .filter(([hubKey]) => !value(input.vars, hubKey))
    .map(([hubKey]) => hubKey);

  if (missingVars.length > 0 && missingVars.length < entries.length) {
    errors.push(
      `HUB_* relay variables are partly set; missing ${missingVars.join(", ")}. Set all of them or none, so a build never mixes endpoints from two deployments.`,
    );
    return finish({});
  }

  const fromVars = missingVars.length === 0;
  const label = (hubKey: keyof typeof HUB_RELAY_ENV_MAP) =>
    fromVars ? hubKey : `.env.example's ${HUB_RELAY_ENV_MAP[hubKey]}`;

  const env: Record<string, string> = {};
  if (fromVars) {
    for (const [hubKey, buildKey] of entries) {
      const raw = value(input.vars, hubKey);
      if (raw) env[buildKey] = raw;
    }
  } else {
    const missingDefaults: Array<string> = [];
    for (const [, buildKey] of entries) {
      const raw = value(input.envExample, buildKey);
      if (raw) env[buildKey] = raw;
      else missingDefaults.push(buildKey);
    }
    if (missingDefaults.length > 0) {
      errors.push(
        `HUB_* relay variables are unset and .env.example is missing ${missingDefaults.join(", ")}.`,
      );
      return finish({});
    }
  }

  const relayUrl = env.T3CODE_RELAY_URL;
  if (relayUrl !== undefined && isSingleLine(relayUrl)) {
    const relay = validateSelfHostedRelayUrl(relayUrl);
    if (relay.ok) env.T3CODE_RELAY_URL = relay.origin;
    else errors.push(`${label("HUB_RELAY_URL")}: ${relay.error}`);
  }
  const clerkKey = env.T3CODE_CLERK_PUBLISHABLE_KEY;
  if (clerkKey !== undefined && isSingleLine(clerkKey)) {
    const clerk = validateSelfHostedClerkKey(clerkKey);
    if (!clerk.ok) errors.push(`${label("HUB_CLERK_PUBLISHABLE_KEY")} ${clerk.error}`);
  }
  const hostedAppUrl = env.T3CODE_HOSTED_APP_URL;
  if (hostedAppUrl !== undefined && isSingleLine(hostedAppUrl)) {
    const hostedApp = validateHubHostedAppUrl(hostedAppUrl);
    if (hostedApp.ok) env.T3CODE_HOSTED_APP_URL = hostedApp.origin;
    else errors.push(`${label("HUB_HOSTED_APP_URL")} ${hostedApp.error}`);
  }
  const clientId = env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID;
  if (clientId !== undefined && clientId === OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID) {
    errors.push(
      `${label("HUB_CLERK_CLI_OAUTH_CLIENT_ID")} is T3's OAuth client. Use our Clerk application's client ID.`,
    );
  }

  if (errors.length === 0) {
    notices.push(
      fromVars
        ? `This ${input.target} build uses our relay at ${env.T3CODE_RELAY_URL}.`
        : `HUB_* relay variables are unset; this ${input.target} build uses .env.example defaults (${env.T3CODE_RELAY_URL}).`,
    );
  }
  return finish(env);
}

/** The only writer of $GITHUB_ENV here: one `KEY=value` line per entry, or it throws. */
export function formatGithubEnv(config: PinnedRelayBuildConfig): string {
  const lines = Object.entries(config.env).map(([key, val]) => {
    if (!/^[A-Z][A-Z0-9_]*$/u.test(key)) throw new Error(`Refusing env name "${key}".`);
    if (!isSingleLine(val)) throw new Error(`${key} must be a single line.`);
    return `${key}=${val}`;
  });
  lines.push(`HUB_RELAY_MODE=${config.mode}`);
  return `${lines.join("\n")}\n`;
}

const ALLOWED_BUILD_ENV: ReadonlySet<string> = new Set([
  ...T3_CONNECT_ENV_VARS,
  "T3CODE_HOSTED_APP_URL",
  ...Object.values(HUB_TELEMETRY_ENV_MAP),
]);
const MODES: ReadonlySet<string> = new Set<RelayBuildMode>(["hub"]);

/** Reads one entry back from the Plan job's pinned JSON, refusing anything resolve never writes. */
export function readPinnedEntry(
  json: string,
  entry: RelayBuildEntry,
): PinnedRelayBuildConfig | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return "RELAY_CONFIG is not JSON; it must come from the Plan job's relay_config output.";
  }
  const pinned =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)[entry]
      : undefined;
  if (typeof pinned !== "object" || pinned === null) {
    return `RELAY_CONFIG has no ${entry} entry; the Plan job resolves only the targets this run builds.`;
  }
  const { mode, env } = pinned as { mode?: unknown; env?: unknown };
  if (typeof mode !== "string" || !MODES.has(mode)) {
    return `RELAY_CONFIG ${entry} has an unknown mode.`;
  }
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    return `RELAY_CONFIG ${entry} has no env object.`;
  }
  for (const [key, val] of Object.entries(env)) {
    if (!ALLOWED_BUILD_ENV.has(key))
      return `RELAY_CONFIG ${entry} sets ${key}, which it never pins.`;
    if (typeof val !== "string" || !isSingleLine(val)) {
      return `RELAY_CONFIG ${entry} ${key} must be a single-line string.`;
    }
  }
  return { mode: mode as RelayBuildMode, env: env as Record<string, string> };
}

type ParsedArgs =
  | {
      readonly command: "resolve";
      readonly entries: ReadonlyArray<RelayBuildEntry>;
      readonly file: string;
    }
  | { readonly command: "apply"; readonly entry: RelayBuildEntry; readonly file: string }
  | { readonly error: string };

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!;
    const next = rest[index + 1];
    if (!flag.startsWith("--") || next === undefined) {
      return { error: `Unknown or incomplete argument: ${flag}` };
    }
    flags[flag] = next;
  }
  if (command === "resolve") {
    const entries = (flags["--entries"] ?? "").split(",").filter(Boolean);
    const unknown = entries.filter((entry) => !isRelayBuildEntry(entry));
    if (entries.length === 0 || unknown.length > 0) {
      return {
        error: `--entries takes a comma-separated list of ${Object.keys(RELAY_BUILD_ENTRIES).join(", ")}.`,
      };
    }
    const file = flags["--github-output"];
    if (!file) return { error: "--github-output is required." };
    return { command, entries: entries as Array<RelayBuildEntry>, file };
  }
  if (command === "apply") {
    const entry = flags["--entry"] ?? "";
    if (!isRelayBuildEntry(entry)) {
      return { error: `--entry must be one of ${Object.keys(RELAY_BUILD_ENTRIES).join(", ")}.` };
    }
    const file = flags["--github-env"];
    if (!file) return { error: "--github-env is required." };
    return { command, entry, file };
  }
  return { error: "Usage: relay-build-config.ts resolve|apply ..." };
}

function main(argv: ReadonlyArray<string>): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.log(`::error::relay-build-config: ${args.error}`);
    return 2;
  }

  if (args.command === "apply") {
    const pinned = readPinnedEntry(process.env.RELAY_CONFIG ?? "", args.entry);
    if (typeof pinned === "string") {
      console.log(`::error::${pinned}`);
      return 1;
    }
    NodeFS.appendFileSync(args.file, formatGithubEnv(pinned));
    console.log(
      `Relay config (${args.entry}): ${pinned.mode} (${Object.keys(pinned.env).join(", ") || "no cloud vars"}).`,
    );
    return 0;
  }

  const envExample = NodeUtil.parseEnv(NodeFS.readFileSync(".env.example", "utf8"));
  const pinned: Record<string, PinnedRelayBuildConfig> = {};
  let failed = false;
  for (const entry of args.entries) {
    const config = resolveRelayBuildConfig({
      ...RELAY_BUILD_ENTRIES[entry],
      vars: process.env,
      envExample,
    });
    for (const notice of config.notices) console.log(`::notice::${entry}: ${notice}`);
    for (const warning of config.warnings) console.log(`::warning::${entry}: ${warning}`);
    for (const error of config.errors) console.log(`::error::${entry}: ${error}`);
    if (config.errors.length > 0) failed = true;
    pinned[entry] = { mode: config.mode, env: config.env };
  }
  if (failed) return 1;
  // JSON.stringify escapes newlines, and every value was checked single-line, so this is one line.
  NodeFS.appendFileSync(args.file, `config=${JSON.stringify(pinned)}\n`);
  for (const [entry, config] of Object.entries(pinned)) {
    console.log(
      `${entry}: ${config.mode}${config.env.T3CODE_RELAY_URL ? ` (${config.env.T3CODE_RELAY_URL})` : ""}`,
    );
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
