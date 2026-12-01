#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI step helper; synchronous Node APIs keep it small.
//
// Picks the relay and Clerk identifiers each hub-release build bakes in. The Plan job resolves
// them once and pins them in its outputs; every build job applies its pinned entry, so a rerun
// of failed jobs never rebuilds one part of a release against changed repository variables.
//
//   node scripts/projectHub/relay-build-config.ts resolve --entries <entry,...> --github-output <file>
//   RELAY_CONFIG=<pinned json> node scripts/projectHub/relay-build-config.ts apply --entry <entry> --github-env <file>
//
// resolve reads the repository variables HUB_RELAY_URL, HUB_CLERK_PUBLISHABLE_KEY,
// HUB_CLERK_JWT_TEMPLATE, HUB_CLERK_CLI_OAUTH_CLIENT_ID, HUB_HOSTED_APP_URL (our relay and the
// hosted app that approves agent sign-ins through it), PUBLIC_RELAY and
// CLERK_PUBLISHABLE_KEY (T3's key) from the environment, and T3 Connect's other identifiers
// from .env.example.
//
// - public: T3 Connect unless PUBLIC_RELAY=hub, which moves it to the HUB_* tuple (decision F2).
// - personal, all HUB_* set: our relay and Clerk; iOS keeps its cloud config.
// - personal, no HUB_* set: today's build. Desktop stays on T3 Connect and iOS strips cloud config
//   (Tailscale-direct, no push), so a build never pairs our Clerk with T3's relay.
// - personal, some HUB_* set: the build fails.
// T3's identity (relay host, Clerk instance, OAuth client) comes from fork-safety.ts and
// .env.example, never from the variables above, so changing them cannot redefine it.
//
// Personal desktop builds (and the CLI built from them) also bake in our product analytics
// destination from HUB_TELEMETRY_KEY and HUB_TELEMETRY_HOST: both or neither, never T3's.
// Without them the build sends no analytics or agent feedback. Web, hosted web and mobile
// load no analytics SDK; they report through the server, so they need neither.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { normalizeHostedAppOrigin } from "@t3tools/shared/connectAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

import {
  isT3ClerkPublishableKey,
  isT3RelayUrl,
  clerkPublishableKeyHost,
  OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
  OFFICIAL_T3_HOSTED_APP_URL,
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

const T3_CONNECT_EXAMPLE_KEYS = [
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

export type RelayBuildFlavor = "personal" | "public";
export type RelayBuildTarget = "desktop" | "ios";
/** `hub` = our relay, `t3-connect` = T3's relay, `none` = cloud config stripped (iOS only). */
export type RelayBuildMode = "hub" | "t3-connect" | "none";

const RELAY_BUILD_ENTRIES = {
  "personal-desktop": { flavor: "personal", target: "desktop" },
  "public-desktop": { flavor: "public", target: "desktop" },
  "personal-ios": { flavor: "personal", target: "ios" },
} as const satisfies Record<
  string,
  { readonly flavor: RelayBuildFlavor; readonly target: RelayBuildTarget }
>;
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

/** Our analytics destination for a personal desktop build: both HUB_TELEMETRY_* or neither. */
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
  const t3RelayUrls = [input.envExample.T3CODE_RELAY_URL];
  const t3ClerkKeys = [input.envExample.T3CODE_CLERK_PUBLISHABLE_KEY];
  const t3OAuthClients = [
    OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
    value(input.envExample, "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID"),
  ];

  // Only the personal desktop server reports analytics; the public flavor forces DO_NOT_TRACK.
  const telemetry =
    input.flavor === "personal" && input.target === "desktop"
      ? resolveHubTelemetry(input.vars)
      : { env: {}, notices: [], errors: [] };
  notices.push(...telemetry.notices);
  errors.push(...telemetry.errors);

  const finish = (mode: RelayBuildMode, relayEnv: Record<string, string>): RelayBuildConfig => {
    const env = { ...relayEnv, ...telemetry.env };
    for (const [key, val] of Object.entries(env)) {
      if (!isSingleLine(val)) errors.push(`${key} must be a single line.`);
    }
    return { mode, env: errors.length > 0 ? {} : env, notices, warnings, errors };
  };

  if (input.target === "ios" && input.flavor !== "personal") {
    errors.push("iOS builds are personal-flavor only.");
    return finish("none", {});
  }

  const publicRelay = value(input.vars, "PUBLIC_RELAY") ?? "t3-connect";
  if (publicRelay !== "t3-connect" && publicRelay !== "hub") {
    errors.push(`PUBLIC_RELAY must be "t3-connect" or "hub" (got "${publicRelay}").`);
    return finish("none", {});
  }

  const t3Connect = (): RelayBuildConfig => {
    const env: Record<string, string> = {};
    for (const key of T3_CONNECT_EXAMPLE_KEYS) {
      const example = value(input.envExample, key);
      if (example) env[key] = example;
      else errors.push(`.env.example has no ${key}, so the T3 Connect config is incomplete.`);
    }
    const exampleRelay = env.T3CODE_RELAY_URL;
    if (exampleRelay !== undefined && isSingleLine(exampleRelay)) {
      const origin = normalizeSecureRelayUrl(exampleRelay);
      if (!isT3RelayUrl(exampleRelay)) {
        errors.push(
          `.env.example's T3CODE_RELAY_URL (${exampleRelay}) is not T3's relay, so it cannot be the T3 Connect config.`,
        );
      } else if (origin === null) {
        errors.push(
          `.env.example's T3CODE_RELAY_URL (${exampleRelay}) is not an https origin, so the clients would discard it.`,
        );
      } else {
        env.T3CODE_RELAY_URL = origin;
      }
    }
    let clerkKey = value(input.vars, "CLERK_PUBLISHABLE_KEY");
    let clerkSource = "CLERK_PUBLISHABLE_KEY";
    if (!clerkKey && input.flavor === "public") {
      errors.push(
        "The public build needs the CLERK_PUBLISHABLE_KEY repository variable (Settings > Secrets and variables > Actions > Variables).",
      );
    } else if (!clerkKey) {
      clerkKey = value(input.envExample, "T3CODE_CLERK_PUBLISHABLE_KEY");
      clerkSource = ".env.example's T3CODE_CLERK_PUBLISHABLE_KEY";
      if (clerkKey) {
        warnings.push(
          "CLERK_PUBLISHABLE_KEY is unset, so the personal build uses .env.example's key.",
        );
      } else {
        errors.push("Neither CLERK_PUBLISHABLE_KEY nor .env.example provides a Clerk key.");
      }
    }
    if (clerkKey) {
      env.T3CODE_CLERK_PUBLISHABLE_KEY = clerkKey;
      if (isSingleLine(clerkKey) && !isT3ClerkPublishableKey(clerkKey, t3ClerkKeys)) {
        errors.push(
          `${clerkSource} is not T3's Clerk instance (it encodes ${clerkPublishableKeyHost(clerkKey) ?? "no Frontend API"}), and T3's relay only accepts T3's Clerk sessions. To move this build to our relay, set PUBLIC_RELAY=hub instead.`,
        );
      }
    }
    env.T3CODE_HOSTED_APP_URL = OFFICIAL_T3_HOSTED_APP_URL;
    return finish("t3-connect", env);
  };

  const hub = (): RelayBuildConfig => {
    const env: Record<string, string> = {};
    for (const [hubKey, buildKey] of Object.entries(HUB_RELAY_ENV_MAP)) {
      const raw = value(input.vars, hubKey);
      if (raw) env[buildKey] = raw;
    }

    const relayUrl = env.T3CODE_RELAY_URL;
    if (relayUrl !== undefined && isSingleLine(relayUrl)) {
      const relay = validateSelfHostedRelayUrl(relayUrl, t3RelayUrls);
      if (relay.ok) env.T3CODE_RELAY_URL = relay.origin;
      else errors.push(`HUB_RELAY_URL: ${relay.error}`);
    }
    const clerkKey = env.T3CODE_CLERK_PUBLISHABLE_KEY;
    if (clerkKey !== undefined && isSingleLine(clerkKey)) {
      const clerk = validateSelfHostedClerkKey(clerkKey, t3ClerkKeys);
      if (!clerk.ok) errors.push(`HUB_CLERK_PUBLISHABLE_KEY ${clerk.error}`);
    }
    const hostedAppUrl = env.T3CODE_HOSTED_APP_URL;
    if (hostedAppUrl !== undefined && isSingleLine(hostedAppUrl)) {
      const hostedApp = validateHubHostedAppUrl(hostedAppUrl);
      if (hostedApp.ok) env.T3CODE_HOSTED_APP_URL = hostedApp.origin;
      else errors.push(`HUB_HOSTED_APP_URL ${hostedApp.error}`);
    }
    const clientId = env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID;
    if (clientId !== undefined && t3OAuthClients.includes(clientId)) {
      errors.push(
        "HUB_CLERK_CLI_OAUTH_CLIENT_ID is T3's OAuth client. Use our Clerk application's client ID.",
      );
    }

    if (errors.length === 0) {
      notices.push(
        `This ${input.flavor} ${input.target} build uses our relay at ${env.T3CODE_RELAY_URL}.`,
      );
    }
    return finish("hub", env);
  };

  const hubKeys = Object.keys(HUB_RELAY_ENV_MAP);
  const missing = hubKeys.filter((key) => !value(input.vars, key));

  if (input.flavor === "public") {
    if (publicRelay === "t3-connect") return t3Connect();
    if (missing.length > 0) {
      errors.push(`PUBLIC_RELAY=hub needs every HUB_* variable; missing ${missing.join(", ")}.`);
      return finish("hub", {});
    }
    return hub();
  }

  if (missing.length === hubKeys.length) {
    if (input.target === "ios") {
      notices.push(
        "HUB_* relay variables are unset, so this personal iOS build strips cloud config (Tailscale-direct pairing, no push or Live Activities).",
      );
      return finish("none", {});
    }
    notices.push(
      "HUB_* relay variables are unset, so this personal desktop build stays on T3 Connect.",
    );
    return t3Connect();
  }

  if (missing.length > 0) {
    errors.push(
      `HUB_* relay variables are partly set; missing ${missing.join(", ")}. Set all of them or none, so a build never mixes our relay, Clerk or hosted app with T3's.`,
    );
    return finish("hub", {});
  }
  return hub();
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
const MODES: ReadonlySet<string> = new Set<RelayBuildMode>(["hub", "t3-connect", "none"]);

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
