#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { vitePlusCommand } from "../check-changed-command.ts";
import { loadRepoEnv, resolveBuildHostedAppUrl } from "../lib/public-config.ts";
import {
  brandOverlayBuildProblems,
  brandOverlayClearedDesktopEnv,
  brandOverlayEnv,
  isBrandOverlayOnlyDirt,
  parsePorcelainPaths,
  readBrandMarker,
  readManifest,
} from "./brand-overlay.ts";
import {
  evaluatePersonalDesktopOverlay,
  evaluateReplaceIdentityOverlay,
  PERSONAL_COEXIST_APP_ID,
  PERSONAL_COEXIST_DEFAULT_BASE_DIR,
  PERSONAL_COEXIST_PRODUCT_NAME,
  PERSONAL_COEXIST_URL_SCHEME,
  PERSONAL_COEXIST_USER_DATA_DIR,
} from "./desktop-packaging-overlay.ts";
import {
  buildSanitizedCheckEnv,
  evaluateRemoteSafety,
  formatPlannedCommand,
  inspectGitRemotes,
  isBareOwnerRepoSlug,
  isT3RelayUrl,
  isUpstreamRepositorySlug,
  isUpstreamRepositoryUrl,
  normalizeRepositorySlug,
  OFFICIAL_T3_APPLE_TEAM_ID,
  PERSONAL_FORK_DEFAULT_REPO,
  resolveRepoRoot,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  shellQuote,
  T3_CONNECT_ENV_VARS,
  UPSTREAM_REPO_SLUG,
  type PlannedCommand,
} from "./fork-safety.ts";
import {
  resolveHubTelemetryEnv,
  validateHubConnectValues,
  validateHubHostedAppUrl,
} from "./relay-build-config.ts";

export type PersonalReleaseTarget = "desktop-dmg" | "devbox-server" | "check";
export type DesktopArch = "arm64" | "x64" | "universal";
export type DesktopSigningMode = "ad-hoc" | "developer-id";

export interface BuildPersonalReleaseOptions {
  readonly target: PersonalReleaseTarget;
  readonly tag: string | undefined;
  readonly arch: DesktopArch;
  readonly baseDir: string | undefined;
  readonly forkRemote: string;
  readonly upstreamRemote: string;
  readonly dryRun: boolean;
  readonly allowDirty: boolean;
  readonly allowUpstreamUpdater: boolean;
  readonly skipConnectEnv: boolean;
  readonly coexist?: boolean;
  readonly appId?: string | undefined;
  readonly productName?: string | undefined;
  readonly userDataDir?: string | undefined;
  readonly appBaseDir?: string | undefined;
  readonly urlScheme?: string | undefined;
  readonly disableAutoUpdate?: boolean;
  readonly signing?: DesktopSigningMode;
  readonly buildVersion?: string | undefined;
  readonly outputDir?: string | undefined;
  /** Use the B3 Project Hub brand identity; the tree must already carry the overlay (brand-overlay apply). */
  readonly branded?: boolean;
}

export type ParseBuildArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: BuildPersonalReleaseOptions }
  | { readonly kind: "error"; readonly message: string };

export interface ConnectEnvReport {
  readonly mode: "official-t3-connect" | "custom-relay" | "partial" | "disabled";
  readonly presentKeys: ReadonlyArray<string>;
  readonly missingKeys: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface DesktopUpdaterReport {
  readonly ok: boolean;
  readonly repository: string | undefined;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface TagValidationReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface BaseDirValidationReport {
  readonly ok: boolean;
  readonly resolvedPath: string | undefined;
  readonly errors: ReadonlyArray<string>;
}

export interface RunBuildPersonalReleaseOverrides {
  readonly approvedForkPushUrls?: ReadonlyArray<string>;
  readonly homeDir?: string;
  readonly defaultBaseDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const VALID_TARGETS: ReadonlySet<string> = new Set<PersonalReleaseTarget>([
  "desktop-dmg",
  "devbox-server",
  "check",
]);

const VALID_ARCHES: ReadonlySet<string> = new Set<DesktopArch>(["arm64", "x64", "universal"]);
const VALID_SIGNING_MODES: ReadonlySet<string> = new Set<DesktopSigningMode>([
  "ad-hoc",
  "developer-id",
]);

const DESKTOP_UPDATER_ENV_VARS = ["T3CODE_DESKTOP_UPDATE_REPOSITORY", "GITHUB_REPOSITORY"] as const;
const FALSY_CONFIG_BOOLEAN_VALUES: ReadonlySet<string> = new Set(["0", "false", "no", "off", "n"]);

export const AD_HOC_SCRUBBED_SIGNING_ENV_VARS = [
  "T3CODE_DESKTOP_SIGNED",
  "T3CODE_SIGNED_BUILD",
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "CSC_NAME",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "T3CODE_APPLE_TEAM_ID",
  "T3CODE_MACOS_PROVISIONING_PROFILE",
  "T3CODE_MACOS_PASSKEY_RP_DOMAINS",
] as const;

const OFFICIAL_ELECTRON_PROFILE_DIRS = [
  "t3code-v2",
  "t3code-dev",
  "t3code",
  "T3 Code (Alpha)",
  "T3 Code (Dev)",
] as const;

const TAG_SEMVER_PATTERN =
  /^hub-v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/u;

export const DEFAULT_STAGING_BASE_DIR = "/tmp/t3-hub-staging";

const DEFAULT_BUILD_OPTIONS: BuildPersonalReleaseOptions = {
  target: "check",
  tag: undefined,
  arch: "arm64",
  baseDir: undefined,
  forkRemote: "fork",
  upstreamRemote: "origin",
  dryRun: false,
  allowDirty: false,
  allowUpstreamUpdater: false,
  skipConnectEnv: false,
  coexist: false,
  appId: undefined,
  productName: undefined,
  userDataDir: undefined,
  appBaseDir: undefined,
  urlScheme: undefined,
  disableAutoUpdate: false,
  signing: "ad-hoc",
  buildVersion: undefined,
  outputDir: undefined,
};

export function formatBuildPersonalReleaseHelp(): string {
  return [
    "Usage: node scripts/projectHub/build-personal-release.ts --target <target> [options]",
    "",
    "Validate and build tagged personal fork releases for Mac Desktop and Devbox.",
    "",
    "Targets:",
    "  desktop-dmg                Preflight + build personal macOS .dmg (requires Rust/Cargo + Xcode CLT).",
    "  devbox-server              Preflight + build server & bundled web client for Devbox deployment.",
    "  check                      Preflight + run i18n:check and sanitized check:changed.",
    "",
    "Options:",
    "  --target <name>            Build target: desktop-dmg | devbox-server | check (default: check).",
    "  --tag <tag>                Personal milestone tag to validate/record (e.g. hub-v1.0.0).",
    "  --arch <arch>              macOS DMG architecture: arm64 | x64 | universal (default: arm64).",
    "  --coexist                  Desktop coexistence preset: isolates appId, productName, Electron userData,",
    "                             default state dir (~/.t3-project-hub), and disables auto-update so the app",
    "                             runs cleanly alongside official T3 Code Nightly without touching ~/.t3/userdata.",
    "  --app-id <id>              Custom macOS bundle ID overlay (e.g. com.bglick13.t3code.projecthub).",
    "  --product-name <name>      Custom macOS .app display name overlay (e.g. 'T3 Project Hub').",
    "  --user-data-dir <dir>      Custom Electron userData dir name or absolute path (e.g. t3code-project-hub).",
    "  --app-base-dir <path>      Optional baked default base dir for Finder launches (e.g. ~/.t3-project-hub).",
    "  --url-scheme <scheme>      Custom macOS URL scheme overlay (e.g. t3code-hub; defaulted in --coexist mode).",
    "  --disable-auto-update      Bake disableAutoUpdate=true and omit app-update.yml from the .app bundle.",
    "  --signing <mode>           macOS signing mode: ad-hoc | developer-id (default: ad-hoc).",
    "  --build-version <ver>      Optional semver build version passed to build-desktop-artifact.",
    "  --output-dir <path>        Optional output directory for built macOS DMG/ZIP artifacts.",
    "  --branded                  Use the B3 Project Hub brand identity from brand/brand.json. Run inside a",
    "                             worktree made by `brand-overlay.ts apply`; sets the desktop identity and",
    "                             accepts the overlay's uncommitted changes.",
    "  --base-dir, --home-dir <p> Optional isolated staging --base-dir path (must not point to ~/.t3).",
    "  --fork-remote <name>       Private personal fork remote (default: fork).",
    "  --upstream-remote <name>   Read-only upstream remote (default: origin).",
    "  --dry-run                  Run preflight checks and print commands without building.",
    "  --allow-dirty              Allow running with uncommitted working-tree changes.",
    "  --allow-upstream-updater   Allow T3CODE_DESKTOP_UPDATE_REPOSITORY=pingdotgg/t3code.",
    "  --skip-connect-env         Suppress the missing-.env preflight warning (does not disable",
    "                             T3 Connect at runtime if .env or T3CODE_* cloud vars exist).",
    "  -h, --help                 Show this help.",
  ].join("\n");
}

function readFlagValue(
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    return { ok: false, message: `Missing value for ${flag}.` };
  }
  return { ok: true, value };
}

export function parseBuildPersonalReleaseArgs(argv: ReadonlyArray<string>): ParseBuildArgsResult {
  let target: PersonalReleaseTarget = DEFAULT_BUILD_OPTIONS.target;
  let tag = DEFAULT_BUILD_OPTIONS.tag;
  let arch: DesktopArch = DEFAULT_BUILD_OPTIONS.arch;
  let baseDir = DEFAULT_BUILD_OPTIONS.baseDir;
  let forkRemote = DEFAULT_BUILD_OPTIONS.forkRemote;
  let upstreamRemote = DEFAULT_BUILD_OPTIONS.upstreamRemote;
  let dryRun = DEFAULT_BUILD_OPTIONS.dryRun;
  let allowDirty = DEFAULT_BUILD_OPTIONS.allowDirty;
  let allowUpstreamUpdater = DEFAULT_BUILD_OPTIONS.allowUpstreamUpdater;
  let skipConnectEnv = DEFAULT_BUILD_OPTIONS.skipConnectEnv;
  let coexist = false;
  let appId: string | undefined;
  let productName: string | undefined;
  let userDataDir: string | undefined;
  let appBaseDir: string | undefined;
  let urlScheme: string | undefined;
  let disableAutoUpdate = false;
  let signing: DesktopSigningMode = "ad-hoc";
  let buildVersion: string | undefined;
  let outputDir: string | undefined;
  let branded = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-dirty") {
      allowDirty = true;
      continue;
    }
    if (arg === "--allow-upstream-updater") {
      allowUpstreamUpdater = true;
      continue;
    }
    if (arg === "--skip-connect-env") {
      skipConnectEnv = true;
      continue;
    }
    if (arg === "--coexist") {
      coexist = true;
      continue;
    }
    if (arg === "--branded") {
      branded = true;
      continue;
    }
    if (arg === "--disable-auto-update" || arg === "--no-auto-update") {
      disableAutoUpdate = true;
      continue;
    }
    if (
      arg === "--target" ||
      arg === "--tag" ||
      arg === "--arch" ||
      arg === "--base-dir" ||
      arg === "--home-dir" ||
      arg === "--fork-remote" ||
      arg === "--upstream-remote" ||
      arg === "--app-id" ||
      arg === "--product-name" ||
      arg === "--user-data-dir" ||
      arg === "--app-base-dir" ||
      arg === "--url-scheme" ||
      arg === "--signing" ||
      arg === "--build-version" ||
      arg === "--output-dir"
    ) {
      const next = readFlagValue(argv, index, arg);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      if (arg === "--target") {
        if (!VALID_TARGETS.has(next.value)) {
          return {
            kind: "error",
            message: `Invalid --target "${next.value}". Expected one of: desktop-dmg, devbox-server, check.`,
          };
        }
        target = next.value as PersonalReleaseTarget;
      } else if (arg === "--arch") {
        if (!VALID_ARCHES.has(next.value)) {
          return {
            kind: "error",
            message: `Invalid --arch "${next.value}". Expected one of: arm64, x64, universal.`,
          };
        }
        arch = next.value as DesktopArch;
      } else if (arg === "--signing") {
        if (!VALID_SIGNING_MODES.has(next.value)) {
          return {
            kind: "error",
            message: `Invalid --signing "${next.value}". Expected one of: ad-hoc, developer-id.`,
          };
        }
        signing = next.value as DesktopSigningMode;
      } else if (arg === "--tag") {
        tag = next.value;
      } else if (arg === "--base-dir" || arg === "--home-dir") {
        baseDir = next.value;
      } else if (arg === "--fork-remote") {
        forkRemote = next.value;
      } else if (arg === "--upstream-remote") {
        upstreamRemote = next.value;
      } else if (arg === "--app-id") {
        appId = next.value;
      } else if (arg === "--product-name") {
        productName = next.value;
      } else if (arg === "--user-data-dir") {
        userDataDir = next.value;
      } else if (arg === "--app-base-dir") {
        appBaseDir = next.value;
      } else if (arg === "--url-scheme") {
        urlScheme = next.value;
      } else if (arg === "--build-version") {
        buildVersion = next.value;
      } else {
        outputDir = next.value;
      }
      continue;
    }
    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  return {
    kind: "options",
    options: {
      target,
      tag,
      arch,
      baseDir,
      forkRemote,
      upstreamRemote,
      dryRun,
      allowDirty,
      allowUpstreamUpdater,
      skipConnectEnv,
      coexist,
      appId,
      productName,
      userDataDir,
      appBaseDir,
      urlScheme,
      disableAutoUpdate,
      signing,
      buildVersion,
      outputDir,
      ...(branded ? { branded } : {}),
    },
  };
}

export function resolveDesktopRustTargets(arch: DesktopArch): ReadonlyArray<string> {
  if (arch === "universal") return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
  return [arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasInvalidGitTagSyntax(trimmed: string): boolean {
  if (!trimmed || trimmed.startsWith("-")) return true;
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".")) return true;
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.includes("@{")) return true;
  if (hasControlChar(trimmed) || /[ ~^:?*[\\\s]/u.test(trimmed)) return true;
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (!part || part.startsWith(".") || part.endsWith(".lock")) return true;
  }
  return false;
}

export function validatePersonalReleaseTag(tag: string | undefined): TagValidationReport {
  if (tag === undefined) {
    return { ok: true, errors: [], warnings: [] };
  }
  const trimmed = tag.trim();
  if (hasInvalidGitTagSyntax(trimmed) || !/^[A-Za-z0-9._/+-]+$/u.test(trimmed)) {
    return {
      ok: false,
      errors: [
        `Invalid Git tag "${tag}". Must satisfy Git ref rules and avoid leading "-" or invalid characters (for example hub-v1.0.0).`,
      ],
      warnings: [],
    };
  }
  if (/^hub-v/iu.test(trimmed) && !TAG_SEMVER_PATTERN.test(trimmed)) {
    return {
      ok: false,
      errors: [
        `Invalid versioned milestone tag "${tag}". Tags starting with "hub-v" must use strict semver (for example "hub-v2.0.0" or "hub-v2.0.0-rc.1").`,
      ],
      warnings: [],
    };
  }
  const warnings: Array<string> = [];
  if (!trimmed.startsWith("hub-")) {
    warnings.push(
      `Personal milestone tag "${trimmed}" does not start with "hub-". Prefixing personal tags (e.g. hub-v1.0.0) prevents collisions with upstream v* release tags.`,
    );
  }
  return { ok: true, errors: [], warnings };
}

export const validatePersonalReleaseTagWithGit = Effect.fn(
  "projectHub.validatePersonalReleaseTagWithGit",
)(function* (cwd: string, tag: string | undefined) {
  const staticReport = validatePersonalReleaseTag(tag);
  if (!staticReport.ok || tag === undefined) {
    return staticReport;
  }
  const trimmed = tag.trim();
  const refCheck = yield* runGitCapture(cwd, ["check-ref-format", `refs/tags/${trimmed}`]);
  if (refCheck.exitCode !== 0) {
    return {
      ok: false,
      errors: [
        `Tag "${tag}" failed \`git check-ref-format refs/tags/${trimmed}\`: ${refCheck.stderr.trim() || "invalid Git tag ref"}`,
      ],
      warnings: staticReport.warnings,
    } satisfies TagValidationReport;
  }
  return staticReport;
});

export function evaluateConnectEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: {
    readonly target: PersonalReleaseTarget;
    readonly skipConnectEnv: boolean;
    readonly branded?: boolean;
  },
): ConnectEnvReport {
  const presentKeys = T3_CONNECT_ENV_VARS.filter((key) => Boolean(env[key]?.trim()));
  const missingKeys = T3_CONNECT_ENV_VARS.filter((key) => !env[key]?.trim());
  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  let mode: ConnectEnvReport["mode"];
  if (presentKeys.length === 0) {
    mode = "disabled";
    if (!options.skipConnectEnv) {
      warnings.push(
        options.branded
          ? "B3 Project Hub relay config is absent (.env not configured). Run `cp .env.example .env` before building to enable the B3 Project Hub relay, or pass --skip-connect-env to suppress this warning."
          : "T3 Connect public config is absent (.env not configured). Run `cp .env.example .env` before building to enable official T3 Connect, or pass --skip-connect-env to suppress this warning.",
      );
    }
  } else if (missingKeys.length > 0) {
    mode = "partial";
    errors.push(
      options.branded
        ? `Incomplete B3 Project Hub relay config in environment/.env: missing ${missingKeys.join(", ")}. Copy .env.example to .env or clear all four T3CODE_* cloud variables.`
        : `Incomplete T3 Connect config in environment/.env: missing ${missingKeys.join(", ")}. Copy .env.example to .env or clear all four T3CODE_* cloud variables.`,
    );
  } else {
    const relayUrl = env.T3CODE_RELAY_URL?.trim();
    mode = relayUrl && isT3RelayUrl(relayUrl) ? "official-t3-connect" : "custom-relay";
  }

  if (options.branded) {
    const hubValidation = validateHubConnectValues({
      relayUrl: env.T3CODE_RELAY_URL,
      clerkPublishableKey: env.T3CODE_CLERK_PUBLISHABLE_KEY,
      clerkJwtTemplate: env.T3CODE_CLERK_JWT_TEMPLATE,
      clerkCliOAuthClientId: env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
      hostedAppUrl: env.T3CODE_HOSTED_APP_URL,
    });
    errors.push(...hubValidation.errors);

    const viteHostedAppUrl = env.VITE_HOSTED_APP_URL?.trim();
    if (viteHostedAppUrl) {
      if (/[\r\n]/u.test(viteHostedAppUrl)) {
        errors.push("VITE_HOSTED_APP_URL must be a single line.");
      } else {
        const viteHostedApp = validateHubHostedAppUrl(viteHostedAppUrl);
        if (!viteHostedApp.ok) {
          errors.push(`VITE_HOSTED_APP_URL ${viteHostedApp.error}`);
        } else if (
          hubValidation.normalizedHostedAppUrl !== undefined &&
          viteHostedApp.origin !== hubValidation.normalizedHostedAppUrl
        ) {
          errors.push(
            `Conflicting hosted app URLs: T3CODE_HOSTED_APP_URL (${hubValidation.normalizedHostedAppUrl}) !== VITE_HOSTED_APP_URL (${viteHostedApp.origin}).`,
          );
        }
      }
    }

    const hasExplicitHostedAppUrl = Boolean(env.T3CODE_HOSTED_APP_URL?.trim() || viteHostedAppUrl);
    if (!hasExplicitHostedAppUrl) {
      for (const vercelKey of ["VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_URL"] as const) {
        const rawVercelHost = env[vercelKey]?.trim();
        if (!rawVercelHost) continue;
        if (/[\r\n]/u.test(rawVercelHost)) {
          errors.push(`${vercelKey} must be a single line.`);
          continue;
        }
        const vercelHostedApp = validateHubHostedAppUrl(`https://${rawVercelHost}`);
        if (!vercelHostedApp.ok) {
          errors.push(`${vercelKey} ${vercelHostedApp.error}`);
        }
      }
      let resolvedWebHostedApp: string | undefined;
      try {
        resolvedWebHostedApp = resolveBuildHostedAppUrl(env, { includeVercel: true });
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      if (resolvedWebHostedApp !== undefined) {
        const resolvedCheck = validateHubHostedAppUrl(resolvedWebHostedApp);
        if (!resolvedCheck.ok && !errors.some((message) => message.includes(resolvedCheck.error))) {
          errors.push(`Resolved web hosted app URL ${resolvedCheck.error}`);
        }
      }
    }

    const telemetry = resolveHubTelemetryEnv({
      key: env.T3CODE_TELEMETRY_KEY,
      host: env.T3CODE_TELEMETRY_HOST,
      keyName: "T3CODE_TELEMETRY_KEY",
      hostName: "T3CODE_TELEMETRY_HOST",
      groupLabel: "T3CODE_TELEMETRY_*",
    });
    errors.push(...telemetry.errors);

    if (env.T3CODE_POSTHOG_KEY?.trim() || env.T3CODE_POSTHOG_HOST?.trim()) {
      const legacyPosthog = resolveHubTelemetryEnv({
        key: env.T3CODE_POSTHOG_KEY,
        host: env.T3CODE_POSTHOG_HOST,
        keyName: "T3CODE_POSTHOG_KEY",
        hostName: "T3CODE_POSTHOG_HOST",
        groupLabel: "T3CODE_POSTHOG_*",
      });
      errors.push(...legacyPosthog.errors);
    }
  }

  if (options.target === "desktop-dmg" && mode === "official-t3-connect" && !options.branded) {
    const appleTeamId = env.T3CODE_APPLE_TEAM_ID?.trim();
    const provisioningProfile = env.T3CODE_MACOS_PROVISIONING_PROFILE?.trim();
    if (
      (appleTeamId && appleTeamId !== OFFICIAL_T3_APPLE_TEAM_ID) ||
      Boolean(provisioningProfile)
    ) {
      warnings.push(
        `macOS passkey signing vars are set alongside official clerk.t3.codes, whose AASA only authorizes Ping's Team ID (${OFFICIAL_T3_APPLE_TEAM_ID}). Omit T3CODE_APPLE_TEAM_ID and T3CODE_MACOS_PROVISIONING_PROFILE for personal builds.`,
      );
    }
  }

  return { mode, presentKeys, missingKeys, errors, warnings };
}

export function evaluateBrandedDesktopSkipBuildEnv(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  const raw = env.T3CODE_DESKTOP_SKIP_BUILD;
  if (raw === undefined) return [];
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || FALSY_CONFIG_BOOLEAN_VALUES.has(normalized)) {
    return [];
  }
  return [
    `T3CODE_DESKTOP_SKIP_BUILD=${JSON.stringify(raw)} is not allowed for --branded desktop builds: branded Hub builds must rebuild desktop/server/web bundles rather than packaging reused dist artifacts that might carry unverified or official T3 config. Unset T3CODE_DESKTOP_SKIP_BUILD and retry.`,
  ];
}

function isUpstreamUpdaterValue(value: string): boolean {
  return isUpstreamRepositorySlug(value) || isUpstreamRepositoryUrl(value);
}

export function resolveDesktopUpdaterUnsetEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowUpstreamUpdater: boolean,
): ReadonlyArray<string> | undefined {
  if (allowUpstreamUpdater) return undefined;
  const toUnset: Array<string> = [];
  for (const key of DESKTOP_UPDATER_ENV_VARS) {
    const value = env[key]?.trim();
    if (value && isUpstreamUpdaterValue(value)) {
      toUnset.push(key);
    }
  }
  return toUnset.length > 0 ? toUnset : undefined;
}

export function evaluateDesktopUpdaterEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowUpstreamUpdater: boolean,
): DesktopUpdaterReport {
  const updateRepo = env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim();
  const githubRepo = env.GITHUB_REPOSITORY?.trim();
  const repository = updateRepo || githubRepo || undefined;
  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  if (repository && isUpstreamUpdaterValue(repository) && !allowUpstreamUpdater) {
    errors.push(
      `Desktop auto-update repository resolves to upstream "${UPSTREAM_REPO_SLUG}". Unset T3CODE_DESKTOP_UPDATE_REPOSITORY/GITHUB_REPOSITORY or point T3CODE_DESKTOP_UPDATE_REPOSITORY=${PERSONAL_FORK_DEFAULT_REPO} so official Nightly releases do not overwrite your personal fork .app.`,
    );
  } else if (repository && !isBareOwnerRepoSlug(repository)) {
    const normalized = normalizeRepositorySlug(repository);
    const suggestion = normalized ?? PERSONAL_FORK_DEFAULT_REPO;
    errors.push(
      `Desktop auto-update repository "${repository}" must be a bare "owner/repo" slug without URL scheme or ".git" suffix (pass "${suggestion}", e.g. T3CODE_DESKTOP_UPDATE_REPOSITORY=${PERSONAL_FORK_DEFAULT_REPO}).`,
    );
  } else if (!repository) {
    warnings.push(
      "Desktop auto-update feed is unmanaged (T3CODE_DESKTOP_UPDATE_REPOSITORY unset) — recommended for local personal DMG builds so upstream releases never overwrite your app.",
    );
  }

  return {
    ok: errors.length === 0,
    repository,
    errors,
    warnings,
  };
}

export function deriveBuildVersionFromTag(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  const match = TAG_SEMVER_PATTERN.exec(tag.trim());
  return match?.[1];
}

const BRAND_REPO_ROOT = `${import.meta.dirname}/../..`;

const brandDesktopMode = () => readManifest(BRAND_REPO_ROOT).desktop.mode;

export function resolveDesktopOverlaySetEnv(
  options: BuildPersonalReleaseOptions,
): Readonly<Record<string, string>> | undefined {
  if (options.branded) {
    return brandOverlayEnv(readManifest(BRAND_REPO_ROOT)).desktop;
  }
  const coexist = options.coexist === true;
  const appId = options.appId?.trim() || (coexist ? PERSONAL_COEXIST_APP_ID : undefined);
  const productName =
    options.productName?.trim() || (coexist ? PERSONAL_COEXIST_PRODUCT_NAME : undefined);
  const userDataDir =
    options.userDataDir?.trim() || (coexist ? PERSONAL_COEXIST_USER_DATA_DIR : undefined);
  const defaultBaseDir =
    options.appBaseDir?.trim() || (coexist ? PERSONAL_COEXIST_DEFAULT_BASE_DIR : undefined);
  const urlScheme =
    options.urlScheme?.trim() || (coexist ? PERSONAL_COEXIST_URL_SCHEME : undefined);
  const disableAutoUpdate = options.disableAutoUpdate === true || coexist;

  const setEnv: Record<string, string> = {};
  if (appId) setEnv.T3CODE_DESKTOP_APP_ID = appId;
  if (productName) setEnv.T3CODE_DESKTOP_PRODUCT_NAME = productName;
  if (userDataDir) setEnv.T3CODE_DESKTOP_USER_DATA_DIR = userDataDir;
  if (defaultBaseDir) setEnv.T3CODE_DESKTOP_DEFAULT_BASE_DIR = defaultBaseDir;
  if (urlScheme) setEnv.T3CODE_DESKTOP_URL_SCHEME = urlScheme;
  if (disableAutoUpdate) setEnv.T3CODE_DESKTOP_DISABLE_AUTO_UPDATE = "1";

  return Object.keys(setEnv).length > 0 ? setEnv : undefined;
}

export function resolveRawReleaseOutputDir(
  options: { readonly outputDir?: string | undefined },
  env: Readonly<Record<string, string | undefined>> = {},
): { readonly source: "flag" | "env" | "default"; readonly rawValue: string } {
  if (options.outputDir !== undefined) {
    return { source: "flag", rawValue: options.outputDir };
  }
  if (env.T3CODE_DESKTOP_OUTPUT_DIR !== undefined && env.T3CODE_DESKTOP_OUTPUT_DIR.length > 0) {
    return { source: "env", rawValue: env.T3CODE_DESKTOP_OUTPUT_DIR };
  }
  const mockUpdates = env.T3CODE_DESKTOP_MOCK_UPDATES?.trim().toLowerCase();
  const defaultDir =
    mockUpdates === "1" || mockUpdates === "true" || mockUpdates === "yes"
      ? "release-mock"
      : "release";
  return { source: "default", rawValue: defaultDir };
}

export function planPersonalReleaseCommands(
  options: BuildPersonalReleaseOptions,
  env: Readonly<Record<string, string | undefined>> = {},
  planOverrides?: { readonly effectiveOutputDir?: string | undefined },
): ReadonlyArray<PlannedCommand> {
  if (options.target === "check") {
    return [
      {
        label: "Verify i18n catalogs",
        command: "vp",
        args: ["run", "i18n:check"],
      },
      {
        label: "Verify changed files",
        command: "vp",
        args: ["run", "check:changed"],
        unsetEnv: SENSITIVE_CHECK_ENV_VARS,
      },
    ];
  }

  if (options.target === "desktop-dmg") {
    const setEnv = resolveDesktopOverlaySetEnv(options);
    const disableAutoUpdate = setEnv?.T3CODE_DESKTOP_DISABLE_AUTO_UPDATE === "1";
    const unsetSet = new Set<string>(
      resolveDesktopUpdaterUnsetEnv(env, options.allowUpstreamUpdater) ?? [],
    );
    if (options.branded) {
      // The preset owns every overlay field: stale overlay env in the shell must not leak in.
      const cleared = brandOverlayClearedDesktopEnv(brandOverlayEnv(readManifest(BRAND_REPO_ROOT)));
      for (const key of cleared) if (env[key] !== undefined) unsetSet.add(key);
      if ("T3CODE_DESKTOP_SKIP_BUILD" in env && env.T3CODE_DESKTOP_SKIP_BUILD !== undefined) {
        unsetSet.add("T3CODE_DESKTOP_SKIP_BUILD");
      }
    }
    if (disableAutoUpdate) {
      for (const key of DESKTOP_UPDATER_ENV_VARS) {
        if (env[key]?.trim()) {
          unsetSet.add(key);
        }
      }
    }
    const signing = options.signing ?? "ad-hoc";
    if (signing === "ad-hoc") {
      for (const key of AD_HOC_SCRUBBED_SIGNING_ENV_VARS) {
        if (key in env && env[key] !== undefined) {
          unsetSet.add(key);
        }
      }
    }
    const effectiveOutputDir =
      planOverrides?.effectiveOutputDir?.trim() ||
      options.outputDir?.trim() ||
      env.T3CODE_DESKTOP_OUTPUT_DIR?.trim() ||
      undefined;
    if (
      effectiveOutputDir &&
      "T3CODE_DESKTOP_OUTPUT_DIR" in env &&
      env.T3CODE_DESKTOP_OUTPUT_DIR !== undefined
    ) {
      unsetSet.add("T3CODE_DESKTOP_OUTPUT_DIR");
    }
    const unsetEnv = unsetSet.size > 0 ? [...unsetSet] : undefined;
    const effectiveBuildVersion =
      options.buildVersion?.trim() || deriveBuildVersionFromTag(options.tag);
    const useDirectArtifactCli =
      options.arch === "universal" ||
      signing === "developer-id" ||
      Boolean(effectiveBuildVersion) ||
      Boolean(effectiveOutputDir);

    if (!useDirectArtifactCli && (options.arch === "arm64" || options.arch === "x64")) {
      return [
        {
          label: `Build macOS ${options.arch} DMG`,
          command: "vp",
          args: ["run", `dist:desktop:dmg:${options.arch}`],
          ...(unsetEnv ? { unsetEnv } : {}),
          ...(setEnv ? { setEnv } : {}),
        },
      ];
    }

    const args = [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--target",
      "dmg",
      "--arch",
      options.arch,
    ];
    if (signing === "developer-id") {
      args.push("--signed");
    }
    if (effectiveBuildVersion) {
      args.push("--build-version", effectiveBuildVersion);
    }
    if (effectiveOutputDir) {
      args.push("--output-dir", effectiveOutputDir);
    }
    return [
      {
        label: `Build macOS ${options.arch} DMG`,
        command: "node",
        args,
        ...(unsetEnv ? { unsetEnv } : {}),
        ...(setEnv ? { setEnv } : {}),
      },
    ];
  }

  return [
    {
      label: "Build Devbox server and bundled web client",
      command: "vp",
      args: ["run", "--filter", "t3", "build"],
    },
  ];
}

const canonicalizePathWithExistingParent = Effect.fn(
  "projectHub.canonicalizePathWithExistingParent",
)(function* (
  targetPath: string,
  depth = 0,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(targetPath);
  const missingTail: Array<string> = [];

  while (!(yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))) {
    // Follow dangling symlinks so a symlink targeting a not-yet-created ~/.t3/userdata is still resolved.
    if (depth < 32) {
      const linkTarget = yield* fs
        .readLink(current)
        .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
      if (linkTarget !== undefined) {
        const resolvedLink = path.resolve(path.dirname(current), linkTarget);
        const canonicalTarget = yield* canonicalizePathWithExistingParent(resolvedLink, depth + 1);
        return missingTail.length > 0
          ? path.join(canonicalTarget, ...missingTail)
          : canonicalTarget;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missingTail.unshift(path.basename(current));
    current = parent;
  }

  const realAncestor = (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))
    ? yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current))
    : current;

  return missingTail.length > 0 ? path.join(realAncestor, ...missingTail) : realAncestor;
});

function isSameOrSubpath(
  candidate: string,
  forbiddenRoot: string,
  pathApi: Path.Path,
  caseInsensitive: boolean,
): boolean {
  const normalizedCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normalizedRoot = caseInsensitive ? forbiddenRoot.toLowerCase() : forbiddenRoot;
  const relative = pathApi.relative(normalizedRoot, normalizedCandidate);
  const isOutside =
    relative === ".." || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative);
  return !isOutside;
}

const resolveEffectiveHomeDir = Effect.fn("projectHub.resolveEffectiveHomeDir")(function* (
  overrideHomeDir: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
) {
  const fromOverride = overrideHomeDir?.trim();
  if (fromOverride) return fromOverride;
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (fromEnv) return fromEnv;
  const fromHost = yield* Effect.service(HostProcess.HomeDirectory).pipe(
    Effect.catchCause(() => Effect.succeed("")),
  );
  const trimmedHost = fromHost.trim();
  return trimmedHost.length > 0 ? trimmedHost : undefined;
});

export const validateStagingBaseDir = Effect.fn("projectHub.validateStagingBaseDir")(function* (
  rawBaseDir: string | undefined,
  options?: {
    readonly cwd?: string;
    readonly homeDir?: string;
    readonly defaultBaseDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) {
  const effectiveRawBaseDir = rawBaseDir ?? options?.defaultBaseDir ?? DEFAULT_STAGING_BASE_DIR;

  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const processEnv = yield* HostProcess.Environment;
  const effectiveEnv = options?.env ?? processEnv;
  const trimmed = effectiveRawBaseDir.trim();
  if (!trimmed || hasControlChar(effectiveRawBaseDir)) {
    return {
      ok: false,
      resolvedPath: undefined,
      errors: ["Invalid --base-dir path: must be non-empty and contain no control characters."],
    } satisfies BaseDirValidationReport;
  }

  const homeDir = yield* resolveEffectiveHomeDir(options?.homeDir, effectiveEnv);
  let expanded = trimmed;
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    if (!homeDir) {
      return {
        ok: false,
        resolvedPath: undefined,
        errors: ["Cannot expand ~ in --base-dir because no home directory could be resolved."],
      } satisfies BaseDirValidationReport;
    }
    expanded = expanded === "~" ? homeDir : path.join(homeDir, expanded.slice(2));
  } else if (expanded.startsWith("~")) {
    return {
      ok: false,
      resolvedPath: undefined,
      errors: [`Unsupported tilde user syntax in --base-dir: ${shellQuote(effectiveRawBaseDir)}.`],
    } satisfies BaseDirValidationReport;
  }

  const cwd = options?.cwd ?? process.cwd();
  const resolvedCandidate = path.resolve(cwd, expanded);
  const canonicalCandidate = yield* canonicalizePathWithExistingParent(resolvedCandidate);
  const canonicalUserdata = yield* canonicalizePathWithExistingParent(
    path.join(resolvedCandidate, "userdata"),
  );

  if (!homeDir) {
    return {
      ok: false,
      resolvedPath: canonicalCandidate,
      errors: [
        "Cannot verify live ~/.t3 protection for --base-dir because no home directory could be resolved (HOME, USERPROFILE, and OS home directory are unavailable).",
      ],
    } satisfies BaseDirValidationReport;
  }

  const caseInsensitive = platform === "darwin" || platform === "win32";
  const canonicalLiveHome = yield* canonicalizePathWithExistingParent(path.join(homeDir, ".t3"));
  const canonicalLiveUserdata = yield* canonicalizePathWithExistingParent(
    path.join(homeDir, ".t3", "userdata"),
  );
  const derivedLiveUserdata = path.join(canonicalLiveHome, "userdata");

  const forbiddenRoots = [canonicalLiveHome, canonicalLiveUserdata, derivedLiveUserdata];
  const candidatesToCheck: ReadonlyArray<readonly [label: string, canonicalPath: string]> = [
    [effectiveRawBaseDir, canonicalCandidate],
    [path.join(effectiveRawBaseDir, "userdata"), canonicalUserdata],
  ];

  for (const [label, candidatePath] of candidatesToCheck) {
    for (const forbidden of forbiddenRoots) {
      if (isSameOrSubpath(candidatePath, forbidden, path, caseInsensitive)) {
        return {
          ok: false,
          resolvedPath: canonicalCandidate,
          errors: [
            `Refusing --base-dir ${shellQuote(effectiveRawBaseDir)} (${label} resolves to ${candidatePath}): staging --base-dir and its userdata subdirectory must never point to live ~/.t3, ~/.t3/userdata, or any directory inside them.`,
          ],
        } satisfies BaseDirValidationReport;
      }
    }
  }

  return {
    ok: true,
    resolvedPath: canonicalCandidate,
    errors: [],
  } satisfies BaseDirValidationReport;
});

export const validateReleaseOutputDir = Effect.fn("projectHub.validateReleaseOutputDir")(function* (
  rawOutputDir: string | undefined,
  options?: {
    readonly cwd?: string;
    readonly homeDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const processEnv = yield* HostProcess.Environment;
  const effectiveEnv = options?.env ?? processEnv;
  const { source, rawValue } = resolveRawReleaseOutputDir(
    { outputDir: rawOutputDir },
    effectiveEnv,
  );
  const label =
    source === "flag"
      ? "--output-dir"
      : source === "env"
        ? "T3CODE_DESKTOP_OUTPUT_DIR"
        : "default release output directory";
  const trimmed = rawValue.trim();
  if (!trimmed || hasControlChar(rawValue)) {
    return {
      ok: false,
      resolvedPath: undefined,
      errors: [`Invalid ${label} path: must be non-empty and contain no control characters.`],
    } satisfies BaseDirValidationReport;
  }

  const homeDir = yield* resolveEffectiveHomeDir(options?.homeDir, effectiveEnv);
  let expanded = trimmed;
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    if (!homeDir) {
      return {
        ok: false,
        resolvedPath: undefined,
        errors: [`Cannot expand ~ in ${label} because no home directory could be resolved.`],
      } satisfies BaseDirValidationReport;
    }
    expanded = expanded === "~" ? homeDir : path.join(homeDir, expanded.slice(2));
  } else if (expanded.startsWith("~")) {
    return {
      ok: false,
      resolvedPath: undefined,
      errors: [`Unsupported tilde user syntax in ${label}: ${shellQuote(rawValue)}.`],
    } satisfies BaseDirValidationReport;
  }

  const cwd = options?.cwd ?? process.cwd();
  const resolvedCandidate = path.resolve(cwd, expanded);
  const canonicalCandidate = yield* canonicalizePathWithExistingParent(resolvedCandidate);

  if (!homeDir) {
    return {
      ok: false,
      resolvedPath: canonicalCandidate,
      errors: [
        `Cannot verify live ~/.t3 protection for ${label} because no home directory could be resolved (HOME, USERPROFILE, and OS home directory are unavailable).`,
      ],
    } satisfies BaseDirValidationReport;
  }

  const caseInsensitive = platform === "darwin" || platform === "win32";
  const canonicalLiveHome = yield* canonicalizePathWithExistingParent(path.join(homeDir, ".t3"));
  const canonicalLiveUserdata = yield* canonicalizePathWithExistingParent(
    path.join(homeDir, ".t3", "userdata"),
  );
  const derivedLiveUserdata = path.join(canonicalLiveHome, "userdata");

  for (const forbidden of [canonicalLiveHome, canonicalLiveUserdata, derivedLiveUserdata]) {
    if (isSameOrSubpath(canonicalCandidate, forbidden, path, caseInsensitive)) {
      return {
        ok: false,
        resolvedPath: canonicalCandidate,
        errors: [
          `Refusing ${label} ${shellQuote(rawValue)} (resolves to ${canonicalCandidate}): build artifact output directory must never target live ~/.t3, ~/.t3/userdata, or any directory inside them.`,
        ],
      } satisfies BaseDirValidationReport;
    }
  }

  return {
    ok: true,
    resolvedPath: canonicalCandidate,
    errors: [],
  } satisfies BaseDirValidationReport;
});

const validateCoexistUserDataCanonicalPath = Effect.fn(
  "projectHub.validateCoexistUserDataCanonicalPath",
)(function* (
  rawUserDataDir: string,
  options?: {
    readonly homeDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const processEnv = yield* HostProcess.Environment;
  const effectiveEnv = options?.env ?? processEnv;
  const homeDir = yield* resolveEffectiveHomeDir(options?.homeDir, effectiveEnv);
  if (!homeDir) {
    return [
      "Cannot verify official Electron profile isolation for coexistence --user-data-dir because no home directory could be resolved (HOME, USERPROFILE, and OS home directory are unavailable).",
    ] as ReadonlyArray<string>;
  }

  const appDataDirectory =
    platform === "win32"
      ? (effectiveEnv.APPDATA ?? path.join(homeDir, "AppData", "Roaming"))
      : platform === "darwin"
        ? path.join(homeDir, "Library", "Application Support")
        : (effectiveEnv.XDG_CONFIG_HOME ?? path.join(homeDir, ".config"));

  const trimmed = rawUserDataDir.trim();
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  const candidateResolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(appDataDirectory, expanded);
  const canonicalCandidate = yield* canonicalizePathWithExistingParent(candidateResolved);
  const caseInsensitive = platform === "darwin" || platform === "win32";

  for (const profileName of OFFICIAL_ELECTRON_PROFILE_DIRS) {
    const canonicalOfficial = yield* canonicalizePathWithExistingParent(
      path.join(appDataDirectory, profileName),
    );
    if (isSameOrSubpath(canonicalCandidate, canonicalOfficial, path, caseInsensitive)) {
      return [
        `Refusing coexistence --user-data-dir ${shellQuote(rawUserDataDir)} (resolves to ${canonicalCandidate}): must not collide with official Electron profile "${profileName}".`,
      ];
    }
  }
  return [];
});

export function formatTrademarkReminder(): string {
  return [
    "TRADEMARK.md compliance reminder:",
    "  - Private personal use (private pangramlabs/t3code-project-hub fork on your own devices): OK.",
    "  - Any public fork, shared build, website, npm package, or App Store/TestFlight distribution:",
    '    MUST replace "T3 Code"/"T3 Connect" names, assets/ icons, com.t3tools.t3code, and t3code:// scheme,',
    "    and prominently mark the derivative as unofficial.",
  ].join("\n");
}

export function formatDevboxStatePreservationGuide(baseDir?: string): string {
  const isolatedDir = baseDir ?? DEFAULT_STAGING_BASE_DIR;
  const smokeTestCmd = formatPlannedCommand({
    label: "Isolated staging smoke test",
    command: "node",
    args: ["apps/server/dist/bin.mjs", "serve", "--base-dir", isolatedDir, "--port", "3779"],
  });
  return [
    "Devbox state preservation & staged cutover guide (per ADR-003 / T-109):",
    "  1. Build in a separate staging checkout/worktree (never `git checkout -B` or rebuild in-place over an active production checkout).",
    "  2. Preserve existing <T3CODE_HOME>/userdata/{environment-id,statev2.sqlite,secrets} AND the complete <T3CODE_HOME>/userdata/project-hub/ subtree — never reset or wipe them.",
    "  3. Project Hub stores its DB at <stateDir>/project-hub/project-hub.sqlite (default ~/.t3/userdata/project-hub/project-hub.sqlite; zero edits to Migrations.ts).",
    "  4. Existing Tailscale routes, T3 Connect cloud-relay-* secrets, and t3code-peer-link sessions survive upgrades/rollbacks with zero re-pairing.",
    "  5. Smoke-test the newly built artifact against a fresh isolated --base-dir (never ~/.t3 or ~/.t3/userdata):",
    `     ${smokeTestCmd}`,
    "  6. Live Devbox cutover: never stop the service or repoint its unit by hand. Stage and upgrade with",
    "     `scripts/projectHub/devbox-release.sh stage` / `upgrade` (docs/operations/06_devbox-project-hub.md).",
  ].join("\n");
}

export function formatMilestoneTagCommands(forkRemote: string, tag: string): ReadonlyArray<string> {
  const trimmedTag = tag.trim();
  return [
    formatPlannedCommand({
      label: "Create annotated milestone tag",
      command: "git",
      args: ["tag", "-a", trimmedTag, "-m", `Personal fork milestone ${trimmedTag}`],
    }),
    formatPlannedCommand({
      label: "Push milestone tag to private fork",
      command: "git",
      args: ["push", forkRemote, `refs/tags/${trimmedTag}`],
    }),
  ];
}

const probeCommandExists = Effect.fn("projectHub.probeCommandExists")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  return yield* runCommandCapture({ command, args, cwd }).pipe(
    Effect.map((result) => result.exitCode === 0),
    Effect.orElseSucceed(() => false),
  );
});

const probeMacDesktopTools = Effect.fn("projectHub.probeMacDesktopTools")(function* (
  cwd: string,
  arch: DesktopArch,
) {
  const missing: Array<string> = [];
  const rustTargets = resolveDesktopRustTargets(arch);
  const [hasCargo, hasClang, hasMake, hasSips, hasIconutil, hasLipo] = yield* Effect.all(
    [
      probeCommandExists(cwd, "cargo", ["--version"]),
      probeCommandExists(cwd, "clang", ["--version"]),
      probeCommandExists(cwd, "make", ["--version"]),
      probeCommandExists(cwd, "sips", ["--help"]),
      probeCommandExists(cwd, "xcrun", ["--find", "iconutil"]),
      arch === "universal" ? probeCommandExists(cwd, "lipo", ["-version"]) : Effect.succeed(true),
    ],
    { concurrency: 6 },
  );

  if (!hasCargo) {
    missing.push(
      `cargo/rustc (optional for dev/devbox-server, required for macOS .dmg; install via https://rustup.rs and run: rustup target add ${rustTargets.join(" ")})`,
    );
  } else {
    const targetList = yield* runCommandCapture({
      command: "rustup",
      args: ["target", "list", "--installed"],
      cwd,
    }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
    if (targetList.exitCode === 0) {
      const installed = new Set(
        targetList.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      );
      const missingTargets = rustTargets.filter((target) => !installed.has(target));
      if (missingTargets.length > 0) {
        missing.push(
          `Rust target(s) ${missingTargets.join(", ")} (install with: rustup target add ${missingTargets.join(" ")})`,
        );
      }
    }
  }

  if (!hasClang || !hasMake) missing.push("Xcode Command Line Tools (`xcode-select --install`)");
  if (!hasSips) missing.push("macOS `sips` tool");
  if (!hasIconutil) missing.push("macOS `iconutil` tool");
  if (arch === "universal" && !hasLipo) missing.push("Xcode `lipo` tool");

  return missing;
});

export const runBuildPersonalRelease = Effect.fn("projectHub.runBuildPersonalRelease")(function* (
  options: BuildPersonalReleaseOptions,
  repoRootOverride?: string,
  overrides?: RunBuildPersonalReleaseOverrides,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const baseEnv = overrides?.env ?? (yield* HostProcess.Environment);
  const repoRoot = repoRootOverride ? path.resolve(repoRootOverride) : yield* resolveRepoRoot();

  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  const statusResult = yield* runGitCapture(repoRoot, ["status", "--porcelain"]);
  const statusFailed = statusResult.exitCode !== 0;
  const isDirty = !statusFailed && statusResult.stdout.trim().length > 0;
  if (statusFailed) {
    errors.push(
      `Failed to inspect git working tree status (exit ${statusResult.exitCode}): ${statusResult.stderr.trim() || statusResult.stdout.trim() || "unknown error"}`,
    );
  } else if (
    isDirty &&
    options.branded &&
    isBrandOverlayOnlyDirt(readBrandMarker(repoRoot), parsePorcelainPaths(statusResult.stdout))
  ) {
    warnings.push("Working tree carries the brand overlay.");
  } else if (isDirty) {
    if (options.allowDirty || options.dryRun) {
      warnings.push("Working tree has uncommitted changes.");
    } else {
      errors.push("Working tree is dirty. Commit/stash changes or pass --allow-dirty.");
    }
  }

  const baseDirReport = yield* validateStagingBaseDir(options.baseDir, {
    cwd: repoRoot,
    ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
    ...(overrides?.defaultBaseDir ? { defaultBaseDir: overrides.defaultBaseDir } : {}),
    env: baseEnv,
  });
  errors.push(...baseDirReport.errors);

  const checkRemotes = Effect.gen(function* () {
    const remotes = yield* inspectGitRemotes(repoRoot, options.upstreamRemote, options.forkRemote);
    return evaluateRemoteSafety({
      upstreamRemote: options.upstreamRemote,
      upstreamFetchUrl: remotes.upstreamFetchUrl,
      upstreamPushUrls: remotes.upstreamPushUrls,
      upstreamExplicitPushUrls: remotes.upstreamExplicitPushUrls,
      originPushUrls: remotes.originPushUrls,
      originExplicitPushUrls: remotes.originExplicitPushUrls,
      forkRemote: options.forkRemote,
      forkPushUrls: remotes.forkPushUrls,
      requireForkRemote: true,
      urlRewriteRules: remotes.urlRewriteRules,
      ...(remotes.urlRewriteInspectionError
        ? { urlRewriteInspectionError: remotes.urlRewriteInspectionError }
        : {}),
      ...(overrides?.approvedForkPushUrls
        ? { approvedForkPushUrls: overrides.approvedForkPushUrls }
        : {}),
    });
  });

  const remoteSafety = yield* checkRemotes;
  errors.push(...remoteSafety.errors);
  warnings.push(...remoteSafety.warnings);

  const tagReport = yield* validatePersonalReleaseTagWithGit(repoRoot, options.tag);
  errors.push(...tagReport.errors);
  warnings.push(...tagReport.warnings);

  const mergedRepoEnv = loadRepoEnv({ baseEnv, repoRoot });
  const connectReport = evaluateConnectEnv(mergedRepoEnv, {
    target: options.target,
    skipConnectEnv: options.skipConnectEnv,
    ...(options.branded ? { branded: true } : {}),
  });
  errors.push(...connectReport.errors);
  warnings.push(...connectReport.warnings);

  if (options.target === "desktop-dmg" || options.target === "check") {
    if (options.branded) {
      errors.push(...evaluateBrandedDesktopSkipBuildEnv(mergedRepoEnv));
    }
    const updaterReport = evaluateDesktopUpdaterEnv(baseEnv, options.allowUpstreamUpdater);
    if (options.target === "desktop-dmg") {
      errors.push(...updaterReport.errors);
    } else {
      warnings.push(...updaterReport.errors);
    }
    warnings.push(...updaterReport.warnings);
  }

  let validatedOutputDir: string | undefined;
  if (options.target === "desktop-dmg" || options.outputDir !== undefined) {
    const outputDirReport = yield* validateReleaseOutputDir(options.outputDir, {
      cwd: repoRoot,
      ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
      env: baseEnv,
    });
    errors.push(...outputDirReport.errors);
    validatedOutputDir = outputDirReport.resolvedPath;
  }

  if (options.branded) {
    const marker = readBrandMarker(repoRoot);
    if (!marker) {
      errors.push(
        "--branded needs a worktree made by `node scripts/projectHub/brand-overlay.ts apply`.",
      );
    } else {
      errors.push(...brandOverlayBuildProblems(repoRoot));
    }
    if (
      options.coexist ||
      options.appId ||
      options.productName ||
      options.userDataDir ||
      options.appBaseDir ||
      options.urlScheme
    ) {
      errors.push(
        "--branded sets the desktop identity itself; drop --coexist and the identity flags.",
      );
    }
  }

  if (options.target === "desktop-dmg") {
    const resolvedOverlayEnv = resolveDesktopOverlaySetEnv(options);
    const effectiveHomeDir = yield* resolveEffectiveHomeDir(overrides?.homeDir, baseEnv);
    const brandedMode = options.branded ? brandDesktopMode() : undefined;
    const coexist = options.coexist === true || brandedMode === "coexist";
    const overlayInput = {
      appId: resolvedOverlayEnv?.T3CODE_DESKTOP_APP_ID,
      productName: resolvedOverlayEnv?.T3CODE_DESKTOP_PRODUCT_NAME,
      userDataDir: resolvedOverlayEnv?.T3CODE_DESKTOP_USER_DATA_DIR,
      defaultBaseDir: resolvedOverlayEnv?.T3CODE_DESKTOP_DEFAULT_BASE_DIR,
      urlScheme: resolvedOverlayEnv?.T3CODE_DESKTOP_URL_SCHEME,
    };
    const overlayReport =
      brandedMode === "replace"
        ? evaluateReplaceIdentityOverlay(overlayInput)
        : evaluatePersonalDesktopOverlay({ ...overlayInput, coexist, homeDir: effectiveHomeDir });
    errors.push(...overlayReport.errors);
    warnings.push(...overlayReport.warnings);

    if (coexist && resolvedOverlayEnv?.T3CODE_DESKTOP_USER_DATA_DIR && overlayReport.ok) {
      const canonicalUserDataErrors = yield* validateCoexistUserDataCanonicalPath(
        resolvedOverlayEnv.T3CODE_DESKTOP_USER_DATA_DIR,
        {
          ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
          env: baseEnv,
        },
      );
      errors.push(...canonicalUserDataErrors);
    }

    if (coexist && resolvedOverlayEnv?.T3CODE_DESKTOP_DEFAULT_BASE_DIR) {
      const appBaseDirReport = yield* validateStagingBaseDir(
        resolvedOverlayEnv.T3CODE_DESKTOP_DEFAULT_BASE_DIR,
        {
          cwd: repoRoot,
          ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
          env: baseEnv,
        },
      );
      errors.push(...appBaseDirReport.errors);
    }

    if (options.signing === "developer-id" && !baseEnv.CSC_LINK?.trim()) {
      warnings.push(
        "Developer ID signing requested without CSC_LINK: electron-builder will auto-discover a Developer ID Application certificate from your macOS login keychain.",
      );
    }

    if (platform !== "darwin") {
      errors.push(`Target "desktop-dmg" requires macOS (current host: ${platform}).`);
    } else {
      const missingTools = yield* probeMacDesktopTools(repoRoot, options.arch);
      if (missingTools.length > 0) {
        if (options.dryRun) {
          for (const item of missingTools) {
            warnings.push(`Missing desktop DMG prerequisite: ${item}`);
          }
        } else {
          for (const item of missingTools) {
            errors.push(`Missing desktop DMG prerequisite: ${item}`);
          }
        }
      }
    }
  }

  yield* Console.log("build-personal-release preflight");
  yield* Console.log(`  target:        ${options.target}`);
  if (options.target === "desktop-dmg") {
    yield* Console.log(`  arch:          ${options.arch}`);
  }
  if (options.tag) {
    yield* Console.log(`  tag:           ${options.tag}`);
  }
  yield* Console.log(`  working tree:  ${statusFailed ? "ERROR" : isDirty ? "DIRTY" : "CLEAN"}`);
  yield* Console.log(`  remote safety: ${remoteSafety.ok ? "PASS" : "FAIL"}`);
  yield* Console.log(`  T3 Connect:    ${connectReport.mode}`);
  yield* Console.log("");
  yield* Console.log(formatTrademarkReminder());
  yield* Console.log("");

  for (const warning of warnings) {
    yield* Console.warn(`WARN: ${warning}`);
  }
  for (const error of errors) {
    yield* Console.error(`ERROR: ${error}`);
  }

  if (errors.length > 0) {
    return false;
  }

  const planned = planPersonalReleaseCommands(
    options,
    baseEnv,
    validatedOutputDir ? { effectiveOutputDir: validatedOutputDir } : undefined,
  );

  yield* Console.log("Planned commands:");
  for (const step of planned) {
    yield* Console.log(`  $ ${formatPlannedCommand(step)}`);
  }

  if (options.target === "devbox-server" || options.target === "check") {
    yield* Console.log("");
    yield* Console.log(formatDevboxStatePreservationGuide(baseDirReport.resolvedPath));
  }

  if (options.dryRun) {
    if (options.tag) {
      yield* Console.log("");
      yield* Console.log(
        `Milestone tag commands for approved fork remote ${shellQuote(options.forkRemote)}:`,
      );
      for (const cmd of formatMilestoneTagCommands(options.forkRemote, options.tag)) {
        yield* Console.log(`  ${cmd}`);
      }
    }
    return true;
  }

  for (const step of planned) {
    yield* Console.log(`\n> ${formatPlannedCommand(step)}`);
    const [command, commandArgs] =
      step.command === "vp" ? vitePlusCommand(step.args, platform) : [step.command, [...step.args]];
    const extraUnset = [
      ...(step.unsetEnv ?? []),
      ...(validatedOutputDir ? ["T3CODE_DESKTOP_OUTPUT_DIR"] : []),
      ...(options.branded && options.target === "desktop-dmg" ? ["T3CODE_DESKTOP_SKIP_BUILD"] : []),
      ...(options.target === "desktop-dmg" && (options.signing ?? "ad-hoc") === "ad-hoc"
        ? AD_HOC_SCRUBBED_SIGNING_ENV_VARS
        : []),
    ];
    const env =
      extraUnset.length > 0 || step.setEnv
        ? {
            ...buildSanitizedCheckEnv(baseEnv, extraUnset),
            ...step.setEnv,
          }
        : undefined;
    const result = yield* runCommandCapture({
      command,
      args: commandArgs,
      cwd: repoRoot,
      ...(env ? { env } : {}),
    });
    if (result.stdout.trim()) yield* Console.log(result.stdout.trimEnd());
    if (result.exitCode !== 0) {
      yield* Console.error(
        result.stderr.trim() || `${step.label} failed (exit ${result.exitCode}).`,
      );
      return false;
    }
  }

  if (options.tag) {
    const postBuildSafety = yield* checkRemotes;
    if (!postBuildSafety.ok) {
      for (const error of postBuildSafety.errors) {
        yield* Console.error(`ERROR: ${error}`);
      }
      return false;
    }
    yield* Console.log("");
    yield* Console.log(
      `Next step to record milestone tag on approved fork remote ${shellQuote(options.forkRemote)}:`,
    );
    for (const cmd of formatMilestoneTagCommands(options.forkRemote, options.tag)) {
      yield* Console.log(`  ${cmd}`);
    }
  }

  return true;
});

const main = Effect.fn("projectHub.buildPersonalRelease.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseBuildPersonalReleaseArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatBuildPersonalReleaseHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`build-personal-release: ${parsed.message}`);
    yield* Console.error(formatBuildPersonalReleaseHelp());
    process.exitCode = 1;
    return;
  }
  const ok = yield* runBuildPersonalRelease(parsed.options);
  if (!ok) {
    process.exitCode = 1;
  }
});

if (import.meta.main) {
  main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
