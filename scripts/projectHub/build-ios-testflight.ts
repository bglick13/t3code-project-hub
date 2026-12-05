#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  DEFAULT_APPLE_TEAM_ID,
  DEFAULT_EAS_PROJECT_ID,
  DEFAULT_EXPO_OWNER,
  DEFAULT_EXPO_SLUG,
  DEFAULT_MOBILE_VERSION,
  DEFAULT_PERSONAL_HUB_APP_NAME,
  DEFAULT_PERSONAL_HUB_ICON_PATH,
  DEFAULT_PERSONAL_HUB_URL_SCHEME,
  MOBILE_CLOUD_CONFIG_ENV_VARS,
  OFFICIAL_T3_ASC_APP_ID,
  isIconComposerBundlePath,
  isOfficialT3AssetPath,
  resolveMobileAppIdentity,
  type MobileAppConfigEnv,
  type ResolvedMobileAppIdentity,
} from "./mobile-ios-overlay.ts";
import { loadRepoEnv } from "../lib/public-config.ts";
import {
  evaluateRemoteSafety,
  formatPlannedCommand,
  inspectGitRemotes,
  resolveRepoRoot,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  shellQuote,
  type CommandResult,
  type PlannedCommand,
  validateSelfHostedClerkKey,
  validateSelfHostedRelayUrl,
} from "./fork-safety.ts";
import {
  brandOverlayBuildProblems,
  isBrandOverlayOnlyDirt,
  parsePorcelainPaths,
  readBrandMarker,
  releaseRepositoryProblem,
} from "./brand-overlay.ts";

export type IosTestFlightBuildMode = "xcodebuild" | "prebuild-only" | "eas-local" | "eas-cloud";
export type IosTestFlightUploadMethod = "xcodebuild" | "altool";

export interface BuildIosTestFlightOptions {
  readonly mode: IosTestFlightBuildMode;
  readonly bundleId: string | undefined;
  readonly teamId: string | undefined;
  readonly appName: string | undefined;
  readonly scheme: string | undefined;
  readonly allowOfficialScheme: boolean;
  readonly version: string | undefined;
  readonly buildNumber: string | undefined;
  readonly iconPath: string | undefined;
  readonly outputDir: string | undefined;
  readonly easProjectId: string | undefined;
  readonly expoOwner: string | undefined;
  readonly expoSlug: string | undefined;
  readonly ascAppId: string | undefined;
  readonly easEnvConfigured: boolean;
  readonly associatedDomains: string | undefined;
  readonly upload: boolean;
  readonly uploadMethod: IosTestFlightUploadMethod;
  readonly ascApiKeyPath: string | undefined;
  readonly ascApiKeyId: string | undefined;
  readonly ascApiIssuerId: string | undefined;
  readonly keepCloudConfig: boolean;
  readonly requirePushEntitlements: boolean;
  readonly minIosSdk: string | undefined;
  readonly forkRemote: string;
  readonly upstreamRemote: string;
  readonly dryRun: boolean;
  readonly allowDirty: boolean;
}

export type ParseIosTestFlightArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: BuildIosTestFlightOptions }
  | { readonly kind: "error"; readonly message: string };

export interface OutputDirValidationReport {
  readonly ok: boolean;
  readonly resolvedPath: string | undefined;
  readonly errors: ReadonlyArray<string>;
}

export interface OutputChildPathsValidationReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

export interface IconValidationReport {
  readonly ok: boolean;
  readonly resolvedAbsolutePath: string | undefined;
  readonly mobileRelativePath: string | undefined;
  readonly isIconBundle: boolean;
  readonly errors: ReadonlyArray<string>;
}

export interface AscCredentialsReport {
  readonly ok: boolean;
  readonly configured: boolean;
  readonly resolvedKeyPath: string | undefined;
  readonly keyId: string | undefined;
  readonly issuerId: string | undefined;
  readonly errors: ReadonlyArray<string>;
}

export interface DiscoveredIosWorkspace {
  readonly workspaceRelativePath: string;
  readonly workspaceAbsolutePath: string;
  readonly scheme: string;
}

export interface PlannedIosTestFlightCommand extends PlannedCommand {
  readonly cwd?: string;
}

export interface RunBuildIosTestFlightOverrides {
  readonly approvedForkPushUrls?: ReadonlyArray<string>;
  readonly homeDir?: string;
  readonly defaultOutputDir?: string;
}

export const DEFAULT_IOS_TESTFLIGHT_OUTPUT_DIR = "/tmp/t3-hub-ios-testflight";
export const DEFAULT_PERSONAL_HUB_ICON_REPO_RELATIVE = "assets/personal-hub/hub-ios-1024.png";
export const EAS_BUILD_ID_PLACEHOLDER = "<BUILD_ID_FROM_EAS_BUILD_JSON>";
export const PERSONAL_EAS_SUBMIT_PROFILE = "personal-testflight";
export const FRESH_EXPORT_DIR_PLACEHOLDER = "export-<unique-run-id>";
export const FRESH_EAS_SUBMIT_DIR_PLACEHOLDER = "eas-submit-<unique-run-id>";

export const SCRUBBED_SECRET_ENV_VARS = [
  ...SENSITIVE_CHECK_ENV_VARS,
  "APP_STORE_CONNECT_API_KEY",
  "ASC_API_KEY_CONTENT",
  "CLERK_SECRET_KEY",
  "EXPO_TOKEN",
  "FASTLANE_APPLE_APPLICATION_SPECIFIC_PASSWORD",
  "MATCH_PASSWORD",
] as const;

export const CLOUD_CONFIG_ENV_VARS = MOBILE_CLOUD_CONFIG_ENV_VARS;

const VALID_MODES: ReadonlySet<string> = new Set<IosTestFlightBuildMode>([
  "xcodebuild",
  "prebuild-only",
  "eas-local",
  "eas-cloud",
]);

const VALID_UPLOAD_METHODS: ReadonlySet<string> = new Set<IosTestFlightUploadMethod>([
  "xcodebuild",
  "altool",
]);

const ASC_KEY_ID_PATTERN = /^[A-Z0-9]{8,20}$/;
const ASC_APP_ID_PATTERN = /^[1-9]\d{5,15}$/;
const IOS_SDK_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_OPTIONS: BuildIosTestFlightOptions = {
  mode: "xcodebuild",
  bundleId: undefined,
  teamId: undefined,
  appName: undefined,
  scheme: undefined,
  allowOfficialScheme: false,
  version: undefined,
  buildNumber: undefined,
  iconPath: undefined,
  outputDir: undefined,
  easProjectId: undefined,
  expoOwner: undefined,
  expoSlug: undefined,
  ascAppId: undefined,
  easEnvConfigured: false,
  associatedDomains: undefined,
  upload: false,
  uploadMethod: "xcodebuild",
  ascApiKeyPath: undefined,
  ascApiKeyId: undefined,
  ascApiIssuerId: undefined,
  keepCloudConfig: false,
  requirePushEntitlements: false,
  minIosSdk: undefined,
  forkRemote: "fork",
  upstreamRemote: "origin",
  dryRun: false,
  allowDirty: false,
};

export function formatBuildIosTestFlightHelp(): string {
  return [
    "Usage: node scripts/projectHub/build-ios-testflight.ts [options]",
    "",
    "Build and optionally upload a personal iOS TestFlight release using the env-gated",
    "personal overlay (zero edits to upstream apps/mobile/eas.json or .github/workflows/).",
    "",
    "Modes (--mode):",
    "  xcodebuild                 expo prebuild --platform ios + xcodebuild archive + exportArchive (default).",
    "  prebuild-only              expo prebuild --clean --platform ios with personal overlay env vars.",
    "  eas-local                  eas build --platform ios --profile production --local into --output-dir (uses EAS remote build numbering).",
    "  eas-cloud                  eas build --platform ios --profile production (requires personal EAS project; uses EAS remote build numbering).",
    "",
    "Identity & Versioning Options (CLI flags override matching T3CODE_MOBILE_* env vars):",
    "  --bundle-id <id>           Personal iOS bundle ID (required; rejects com.t3tools.* / codes.t3.*).",
    "  --team-id <id>             Personal 10-char Apple Developer Team ID (required; rejects official team).",
    `  --app-name <name>          Display name (default: "${DEFAULT_PERSONAL_HUB_APP_NAME}"; rejects T3 marks).`,
    `  --scheme <scheme>          URL scheme (default: "${DEFAULT_PERSONAL_HUB_URL_SCHEME}"; rejects t3code*).`,
    "  --allow-official-scheme    Explicitly allow t3code/t3code-dev scheme (replacement mode only).",
    `  --version <X.Y.Z>          Marketing version CFBundleShortVersionString (default: ${DEFAULT_MOBILE_VERSION}).`,
    "  --build-number <int>       iOS build number CFBundleVersion for xcodebuild/prebuild-only (positive integer, default: 1; in eas-local/eas-cloud modes EAS remote auto-increment controls the embedded IPA build number and --build-number only seeds an uninitialized remote counter).",
    `  --icon <path>              Distinct 1024x1024 .png or Apple .icon bundle (default: ${DEFAULT_PERSONAL_HUB_ICON_REPO_RELATIVE}).`,
    "  --associated-domains <csv> Optional comma-separated associated domains (rejects *.t3.codes).",
    "  --eas-project-id <uuid>    Personal EAS project UUID (required for --mode eas-local and eas-cloud).",
    "  --expo-owner <owner>       Personal Expo account/org owner (required for --mode eas-local and eas-cloud).",
    `  --expo-slug <slug>         Optional Expo project slug (default: "${DEFAULT_EXPO_SLUG}"; overrides T3CODE_MOBILE_EXPO_SLUG).`,
    "  --asc-app-id <id>          Personal App Store Connect App ID (required for EAS --upload; rejects official Ping ID).",
    "  --eas-env-configured       Confirm T3CODE_MOBILE_* env vars are configured in EAS Environment Variables (eas-cloud).",
    "",
    "Output, Upload & Safety Options:",
    `  --output-dir <dir>         Archive/IPA output directory outside ~/.t3 and repo (default: ${DEFAULT_IOS_TESTFLIGHT_OUTPUT_DIR}).`,
    "  --upload                   Upload archive/IPA to TestFlight after building (rejected in prebuild-only mode).",
    "  --upload-method <method>   Upload tool for xcodebuild/eas-local mode: xcodebuild | altool (default: xcodebuild).",
    "  --asc-api-key-path <p8>    Path to App Store Connect API AuthKey_<KEY_ID>.p8 (must live outside the git repo).",
    "  --asc-api-key-id <id>      App Store Connect API Key ID (or ASC_API_KEY_ID).",
    "  --asc-api-issuer-id <uuid> App Store Connect API Issuer UUID (or ASC_API_ISSUER_ID).",
    "  --keep-cloud-config        Keep custom (non-official) relay/Clerk env vars instead of Tailscale-only mode.",
    "  --require-push-entitlements Fail before upload unless the exported IPA's app is signed with production aps-environment and its App Group (xcodebuild mode; uploads need --upload-method altool).",
    "  --min-ios-sdk <X.Y>        Fail before export/upload unless the archived app binary links against iOS SDK >= X.Y via xcrun vtool -show-build (xcodebuild mode).",
    "  --fork-remote <name>       Private personal fork remote (default: fork).",
    "  --upstream-remote <name>   Read-only upstream remote (default: origin).",
    "  --dry-run                  Validate everything and print exact commands with zero side effects.",
    "  --allow-dirty              Allow building with uncommitted working-tree changes.",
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

export function parseBuildIosTestFlightArgs(
  argv: ReadonlyArray<string>,
): ParseIosTestFlightArgsResult {
  let mode: IosTestFlightBuildMode = DEFAULT_OPTIONS.mode;
  let bundleId = DEFAULT_OPTIONS.bundleId;
  let teamId = DEFAULT_OPTIONS.teamId;
  let appName = DEFAULT_OPTIONS.appName;
  let scheme = DEFAULT_OPTIONS.scheme;
  let allowOfficialScheme = DEFAULT_OPTIONS.allowOfficialScheme;
  let version = DEFAULT_OPTIONS.version;
  let buildNumber = DEFAULT_OPTIONS.buildNumber;
  let iconPath = DEFAULT_OPTIONS.iconPath;
  let outputDir = DEFAULT_OPTIONS.outputDir;
  let easProjectId = DEFAULT_OPTIONS.easProjectId;
  let expoOwner = DEFAULT_OPTIONS.expoOwner;
  let expoSlug = DEFAULT_OPTIONS.expoSlug;
  let ascAppId = DEFAULT_OPTIONS.ascAppId;
  let easEnvConfigured = DEFAULT_OPTIONS.easEnvConfigured;
  let associatedDomains = DEFAULT_OPTIONS.associatedDomains;
  let upload = DEFAULT_OPTIONS.upload;
  let uploadMethod: IosTestFlightUploadMethod = DEFAULT_OPTIONS.uploadMethod;
  let ascApiKeyPath = DEFAULT_OPTIONS.ascApiKeyPath;
  let ascApiKeyId = DEFAULT_OPTIONS.ascApiKeyId;
  let ascApiIssuerId = DEFAULT_OPTIONS.ascApiIssuerId;
  let keepCloudConfig = DEFAULT_OPTIONS.keepCloudConfig;
  let requirePushEntitlements = DEFAULT_OPTIONS.requirePushEntitlements;
  let minIosSdk = DEFAULT_OPTIONS.minIosSdk;
  let forkRemote = DEFAULT_OPTIONS.forkRemote;
  let upstreamRemote = DEFAULT_OPTIONS.upstreamRemote;
  let dryRun = DEFAULT_OPTIONS.dryRun;
  let allowDirty = DEFAULT_OPTIONS.allowDirty;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") return { kind: "help" };
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-dirty") {
      allowDirty = true;
      continue;
    }
    if (arg === "--allow-official-scheme") {
      allowOfficialScheme = true;
      continue;
    }
    if (arg === "--upload") {
      upload = true;
      continue;
    }
    if (arg === "--keep-cloud-config") {
      keepCloudConfig = true;
      continue;
    }
    if (arg === "--require-push-entitlements") {
      requirePushEntitlements = true;
      continue;
    }
    if (arg === "--eas-env-configured") {
      easEnvConfigured = true;
      continue;
    }

    if (
      arg === "--mode" ||
      arg === "--bundle-id" ||
      arg === "--team-id" ||
      arg === "--app-name" ||
      arg === "--scheme" ||
      arg === "--version" ||
      arg === "--build-number" ||
      arg === "--icon" ||
      arg === "--output-dir" ||
      arg === "--eas-project-id" ||
      arg === "--expo-owner" ||
      arg === "--expo-slug" ||
      arg === "--asc-app-id" ||
      arg === "--associated-domains" ||
      arg === "--upload-method" ||
      arg === "--asc-api-key-path" ||
      arg === "--asc-api-key-id" ||
      arg === "--asc-api-issuer-id" ||
      arg === "--min-ios-sdk" ||
      arg === "--fork-remote" ||
      arg === "--upstream-remote"
    ) {
      const next = readFlagValue(argv, index, arg);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      switch (arg) {
        case "--mode":
          if (!VALID_MODES.has(next.value)) {
            return {
              kind: "error",
              message: `Invalid --mode "${next.value}". Expected one of: xcodebuild, prebuild-only, eas-local, eas-cloud.`,
            };
          }
          mode = next.value as IosTestFlightBuildMode;
          break;
        case "--upload-method":
          if (!VALID_UPLOAD_METHODS.has(next.value)) {
            return {
              kind: "error",
              message: `Invalid --upload-method "${next.value}". Expected one of: xcodebuild, altool.`,
            };
          }
          uploadMethod = next.value as IosTestFlightUploadMethod;
          break;
        case "--bundle-id":
          bundleId = next.value;
          break;
        case "--team-id":
          teamId = next.value;
          break;
        case "--app-name":
          appName = next.value;
          break;
        case "--scheme":
          scheme = next.value;
          break;
        case "--version":
          version = next.value;
          break;
        case "--build-number":
          buildNumber = next.value;
          break;
        case "--icon":
          iconPath = next.value;
          break;
        case "--output-dir":
          outputDir = next.value;
          break;
        case "--eas-project-id":
          easProjectId = next.value;
          break;
        case "--expo-owner":
          expoOwner = next.value;
          break;
        case "--expo-slug":
          expoSlug = next.value;
          break;
        case "--asc-app-id":
          ascAppId = next.value;
          break;
        case "--associated-domains":
          associatedDomains = next.value;
          break;
        case "--asc-api-key-path":
          ascApiKeyPath = next.value;
          break;
        case "--asc-api-key-id":
          ascApiKeyId = next.value;
          break;
        case "--asc-api-issuer-id":
          ascApiIssuerId = next.value;
          break;
        case "--min-ios-sdk":
          if (!isValidIosSdkVersion(next.value)) {
            return {
              kind: "error",
              message: `Invalid --min-ios-sdk "${next.value}". Expected numeric version like 27.1.`,
            };
          }
          minIosSdk = next.value;
          break;
        case "--fork-remote":
          forkRemote = next.value;
          break;
        case "--upstream-remote":
          upstreamRemote = next.value;
          break;
      }
      continue;
    }

    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  return {
    kind: "options",
    options: {
      mode,
      bundleId,
      teamId,
      appName,
      scheme,
      allowOfficialScheme,
      version,
      buildNumber,
      iconPath,
      outputDir,
      easProjectId,
      expoOwner,
      expoSlug,
      ascAppId,
      easEnvConfigured,
      associatedDomains,
      upload,
      uploadMethod,
      ascApiKeyPath,
      ascApiKeyId,
      ascApiIssuerId,
      keepCloudConfig,
      requirePushEntitlements,
      minIosSdk,
      forkRemote,
      upstreamRemote,
      dryRun,
      allowDirty,
    },
  };
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function expandTildePath(
  rawPath: string,
  homeDir: string | undefined,
  pathApi: Path.Path,
  label: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  if (rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    if (!homeDir) {
      return { ok: false, error: `Cannot expand ~ in ${label} because HOME is unset.` };
    }
    return {
      ok: true,
      value: rawPath === "~" ? homeDir : pathApi.join(homeDir, rawPath.slice(2)),
    };
  }
  if (rawPath.startsWith("~")) {
    return {
      ok: false,
      error: `Unsupported tilde user syntax in ${label}: ${shellQuote(rawPath)}.`,
    };
  }
  return { ok: true, value: rawPath };
}

const canonicalizePathWithExistingParent = Effect.fn(
  "projectHub.iosTestFlight.canonicalizePathWithExistingParent",
)(function* (
  targetPath: string,
  depth = 0,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(targetPath);
  const missingTail: Array<string> = [];

  while (!(yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))) {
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

export const validateIosOutputDir = Effect.fn("projectHub.validateIosOutputDir")(function* (
  rawOutputDir: string | undefined,
  options: {
    readonly repoRoot: string;
    readonly homeDir?: string;
    readonly defaultOutputDir?: string;
  },
) {
  const effectiveRaw =
    rawOutputDir ?? options.defaultOutputDir ?? DEFAULT_IOS_TESTFLIGHT_OUTPUT_DIR;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  if (!effectiveRaw.trim() || hasControlChar(effectiveRaw)) {
    return {
      ok: false,
      resolvedPath: undefined,
      errors: ["Invalid --output-dir path: must be non-empty and contain no control characters."],
    } satisfies OutputDirValidationReport;
  }

  const homeDir = options.homeDir ?? env.HOME ?? env.USERPROFILE;
  const expanded = expandTildePath(effectiveRaw, homeDir, path, "--output-dir");
  if (!expanded.ok) {
    return {
      ok: false,
      resolvedPath: undefined,
      errors: [expanded.error],
    } satisfies OutputDirValidationReport;
  }

  const resolvedCandidate = path.resolve(options.repoRoot, expanded.value);
  const canonicalCandidate = yield* canonicalizePathWithExistingParent(resolvedCandidate);
  const canonicalRepoRoot = yield* canonicalizePathWithExistingParent(options.repoRoot);
  const caseInsensitive = platform === "darwin" || platform === "win32";

  if (isSameOrSubpath(canonicalCandidate, canonicalRepoRoot, path, caseInsensitive)) {
    return {
      ok: false,
      resolvedPath: canonicalCandidate,
      errors: [
        `Refusing --output-dir ${shellQuote(effectiveRaw)} (resolves inside repository ${canonicalRepoRoot}): write iOS archives and IPAs outside the git worktree (for example ${DEFAULT_IOS_TESTFLIGHT_OUTPUT_DIR}).`,
      ],
    } satisfies OutputDirValidationReport;
  }

  if (homeDir) {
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
            `Refusing --output-dir ${shellQuote(effectiveRaw)} (resolves to ${canonicalCandidate}): output directory must never point to live ~/.t3, ~/.t3/userdata, or any directory inside them.`,
          ],
        } satisfies OutputDirValidationReport;
      }
    }
  }

  return {
    ok: true,
    resolvedPath: canonicalCandidate,
    errors: [],
  } satisfies OutputDirValidationReport;
});

/**
 * Validates every fixed child destination inside `--output-dir` before any write or archive runs,
 * rejecting symlinks (including dangling ones) or paths escaping `--output-dir` into the repo or `~/.t3`.
 */
export const validateIosOutputChildPaths = Effect.fn("projectHub.validateIosOutputChildPaths")(
  function* (input: {
    readonly outputDir: string;
    readonly xcodeName: string;
    readonly repoRoot: string;
    readonly homeDir?: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const errors: Array<string> = [];

    const canonicalOutputDir = yield* canonicalizePathWithExistingParent(input.outputDir);
    const canonicalRepoRoot = yield* canonicalizePathWithExistingParent(input.repoRoot);
    const homeDir = input.homeDir ?? env.HOME ?? env.USERPROFILE;
    const caseInsensitive = platform === "darwin" || platform === "win32";

    const forbiddenRoots: Array<string> = [canonicalRepoRoot];
    if (homeDir) {
      const canonicalLiveHome = yield* canonicalizePathWithExistingParent(
        path.join(homeDir, ".t3"),
      );
      const canonicalLiveUserdata = yield* canonicalizePathWithExistingParent(
        path.join(homeDir, ".t3", "userdata"),
      );
      forbiddenRoots.push(
        canonicalLiveHome,
        canonicalLiveUserdata,
        path.join(canonicalLiveHome, "userdata"),
      );
    }

    const outputExists = yield* fs
      .exists(canonicalOutputDir)
      .pipe(Effect.orElseSucceed(() => false));
    if (outputExists) {
      const outputStat = yield* fs
        .stat(canonicalOutputDir)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (outputStat && outputStat.type !== "Directory") {
        errors.push(
          `Refusing --output-dir ${shellQuote(canonicalOutputDir)}: path exists and is not a directory.`,
        );
        return { ok: false, errors } satisfies OutputChildPathsValidationReport;
      }
    }

    const childRelativePaths = [
      "ExportOptions.plist",
      `${input.xcodeName}.xcarchive`,
      `${input.xcodeName}.ipa`,
    ];

    for (const rel of childRelativePaths) {
      const candidate = path.join(canonicalOutputDir, rel);
      const linkTarget = yield* fs
        .readLink(candidate)
        .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
      if (linkTarget !== undefined) {
        errors.push(
          `Refusing symlinked output path "${candidate}" -> "${linkTarget}". Remove the symlink or choose a clean --output-dir.`,
        );
        continue;
      }

      const canonicalChild = yield* canonicalizePathWithExistingParent(candidate);
      if (!isSameOrSubpath(canonicalChild, canonicalOutputDir, path, caseInsensitive)) {
        errors.push(
          `Refusing output path "${candidate}" (resolves to "${canonicalChild}", outside --output-dir "${canonicalOutputDir}").`,
        );
        continue;
      }

      for (const forbidden of forbiddenRoots) {
        if (isSameOrSubpath(canonicalChild, forbidden, path, caseInsensitive)) {
          errors.push(
            `Refusing output path "${candidate}" (resolves inside protected location "${forbidden}").`,
          );
          break;
        }
      }
    }

    return {
      ok: errors.length === 0,
      errors,
    } satisfies OutputChildPathsValidationReport;
  },
);

export const validatePersonalIconPath = Effect.fn("projectHub.validatePersonalIconPath")(function* (
  rawIconPath: string | undefined,
  options: { readonly repoRoot: string; readonly homeDir?: string },
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const effectiveRaw = rawIconPath?.trim() || DEFAULT_PERSONAL_HUB_ICON_REPO_RELATIVE;

  if (hasControlChar(effectiveRaw)) {
    return {
      ok: false,
      resolvedAbsolutePath: undefined,
      mobileRelativePath: undefined,
      isIconBundle: false,
      errors: ["Invalid --icon path: must not contain control characters."],
    } satisfies IconValidationReport;
  }

  const homeDir = options.homeDir ?? env.HOME ?? env.USERPROFILE;
  const expanded = expandTildePath(effectiveRaw, homeDir, path, "--icon");
  if (!expanded.ok) {
    return {
      ok: false,
      resolvedAbsolutePath: undefined,
      mobileRelativePath: undefined,
      isIconBundle: false,
      errors: [expanded.error],
    } satisfies IconValidationReport;
  }

  const resolvedCandidate = path.isAbsolute(expanded.value)
    ? path.resolve(expanded.value)
    : path.resolve(options.repoRoot, expanded.value);
  const exists = yield* fs.exists(resolvedCandidate).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return {
      ok: false,
      resolvedAbsolutePath: resolvedCandidate,
      mobileRelativePath: undefined,
      isIconBundle: false,
      errors: [`Personal icon asset not found at ${resolvedCandidate}.`],
    } satisfies IconValidationReport;
  }

  const canonicalIcon = yield* fs
    .realPath(resolvedCandidate)
    .pipe(Effect.orElseSucceed(() => resolvedCandidate));
  const caseInsensitive = platform === "darwin" || platform === "win32";
  const canonicalRepoRoot = yield* canonicalizePathWithExistingParent(options.repoRoot);
  const canonicalMobileDir = path.join(canonicalRepoRoot, "apps", "mobile");
  const forbiddenAssetDirs = [
    path.join(canonicalRepoRoot, "assets", "prod"),
    path.join(canonicalRepoRoot, "assets", "dev"),
    path.join(canonicalRepoRoot, "assets", "nightly"),
    path.join(canonicalRepoRoot, "apps", "mobile", "assets"),
  ];
  for (const forbidden of forbiddenAssetDirs) {
    if (
      isSameOrSubpath(canonicalIcon, forbidden, path, caseInsensitive) ||
      isOfficialT3AssetPath(effectiveRaw)
    ) {
      return {
        ok: false,
        resolvedAbsolutePath: canonicalIcon,
        mobileRelativePath: undefined,
        isIconBundle: false,
        errors: [
          `Refusing --icon ${shellQuote(effectiveRaw)} (${canonicalIcon}): personal TestFlight builds must use distinct non-T3 artwork outside official brand asset directories (TRADEMARK.md).`,
        ],
      } satisfies IconValidationReport;
    }
  }

  const lower = canonicalIcon.toLowerCase();
  const isIconBundle = lower.endsWith(".icon");
  if (!lower.endsWith(".png") && !isIconBundle) {
    return {
      ok: false,
      resolvedAbsolutePath: canonicalIcon,
      mobileRelativePath: undefined,
      isIconBundle: false,
      errors: [
        `Icon asset "${canonicalIcon}" must be a 1024x1024 opaque .png or Apple Icon Composer .icon bundle.`,
      ],
    } satisfies IconValidationReport;
  }

  const relativeFromMobile = path.relative(canonicalMobileDir, canonicalIcon).replaceAll("\\", "/");
  const mobileRelativePath =
    relativeFromMobile.startsWith(".") || path.isAbsolute(relativeFromMobile)
      ? relativeFromMobile
      : `./${relativeFromMobile}`;

  return {
    ok: true,
    resolvedAbsolutePath: canonicalIcon,
    mobileRelativePath,
    isIconBundle,
    errors: [],
  } satisfies IconValidationReport;
});

export const validateAscCredentials = Effect.fn("projectHub.validateAscCredentials")(function* (
  options: {
    readonly upload: boolean;
    readonly mode: IosTestFlightBuildMode;
    readonly uploadMethod?: IosTestFlightUploadMethod;
    readonly ascApiKeyPath: string | undefined;
    readonly ascApiKeyId: string | undefined;
    readonly ascApiIssuerId: string | undefined;
  },
  env: Readonly<Record<string, string | undefined>>,
  context: { readonly repoRoot: string; readonly homeDir?: string },
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;

  const rawKeyPath =
    options.ascApiKeyPath?.trim() ||
    env.APP_STORE_CONNECT_API_KEY_PATH?.trim() ||
    env.ASC_API_KEY_PATH?.trim() ||
    undefined;
  const keyId =
    options.ascApiKeyId?.trim() ||
    env.APP_STORE_CONNECT_API_KEY_ID?.trim() ||
    env.ASC_API_KEY_ID?.trim() ||
    undefined;
  const issuerId =
    options.ascApiIssuerId?.trim() ||
    env.APP_STORE_CONNECT_API_ISSUER_ID?.trim() ||
    env.ASC_API_ISSUER_ID?.trim() ||
    undefined;

  const uploadMethod = options.uploadMethod ?? "xcodebuild";
  const usesAltoolUpload =
    options.upload &&
    uploadMethod === "altool" &&
    (options.mode === "xcodebuild" || options.mode === "eas-local");
  const anyProvided = Boolean(rawKeyPath || keyId || issuerId);
  const required =
    options.upload &&
    (options.mode === "xcodebuild" || (options.mode === "eas-local" && uploadMethod === "altool"));
  const errors: Array<string> = [];

  if (!anyProvided) {
    if (required) {
      errors.push(
        `TestFlight upload in ${options.mode} mode${usesAltoolUpload ? " (--upload-method altool)" : ""} requires --asc-api-key-path, --asc-api-key-id, and --asc-api-issuer-id (or ASC_API_KEY_PATH / ASC_API_KEY_ID / ASC_API_ISSUER_ID).`,
      );
    }
    return {
      ok: errors.length === 0,
      configured: false,
      resolvedKeyPath: undefined,
      keyId: undefined,
      issuerId: undefined,
      errors,
    } satisfies AscCredentialsReport;
  }

  if (!rawKeyPath) errors.push("Missing App Store Connect API key path (--asc-api-key-path).");
  if (!keyId) errors.push("Missing App Store Connect API Key ID (--asc-api-key-id).");
  if (!issuerId) errors.push("Missing App Store Connect API Issuer UUID (--asc-api-issuer-id).");

  if (keyId && !ASC_KEY_ID_PATTERN.test(keyId)) {
    errors.push(
      `Invalid App Store Connect API Key ID "${keyId}". Expected 8-20 uppercase alphanumeric characters.`,
    );
  }
  if (issuerId && !UUID_PATTERN.test(issuerId)) {
    errors.push(
      `Invalid App Store Connect API Issuer ID "${issuerId}". Expected a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).`,
    );
  }

  let resolvedKeyPath: string | undefined;
  if (rawKeyPath) {
    if (hasControlChar(rawKeyPath)) {
      errors.push("Invalid --asc-api-key-path: must not contain control characters.");
    } else {
      const expanded = expandTildePath(
        rawKeyPath,
        context.homeDir ?? env.HOME ?? env.USERPROFILE,
        path,
        "--asc-api-key-path",
      );
      if (!expanded.ok) {
        errors.push(expanded.error);
      } else {
        const absolute = path.resolve(context.repoRoot, expanded.value);
        const canonicalKey = yield* canonicalizePathWithExistingParent(absolute);
        const canonicalRepoRoot = yield* canonicalizePathWithExistingParent(context.repoRoot);
        const caseInsensitive = platform === "darwin" || platform === "win32";
        resolvedKeyPath = canonicalKey;

        if (!canonicalKey.toLowerCase().endsWith(".p8")) {
          errors.push(
            `App Store Connect API key "${canonicalKey}" must be a .p8 private key file.`,
          );
        }
        if (usesAltoolUpload && keyId && ASC_KEY_ID_PATTERN.test(keyId)) {
          const expectedFilename = `AuthKey_${keyId}.p8`;
          const actualFilename = path.basename(canonicalKey);
          if (actualFilename !== expectedFilename) {
            errors.push(
              `xcrun altool requires the App Store Connect API key file to be named "${expectedFilename}" (received "${actualFilename}"). Rename the key file to "${expectedFilename}" or use --upload-method xcodebuild.`,
            );
          }
        }
        if (isSameOrSubpath(canonicalKey, canonicalRepoRoot, path, caseInsensitive)) {
          errors.push(
            `Refusing App Store Connect API key inside git repository (${canonicalKey}). Store AuthKey_*.p8 strictly outside the repository (for example ~/.appstoreconnect/private_keys/).`,
          );
        } else {
          const exists = yield* fs.exists(canonicalKey).pipe(Effect.orElseSucceed(() => false));
          if (!exists) {
            errors.push(`App Store Connect API key file not found at ${canonicalKey}.`);
          } else {
            const stat = yield* fs.stat(canonicalKey).pipe(Effect.orElseSucceed(() => undefined));
            if (stat && stat.type !== "File") {
              errors.push(
                `App Store Connect API key path "${canonicalKey}" must be a regular file.`,
              );
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    configured: errors.length === 0 && Boolean(resolvedKeyPath && keyId && issuerId),
    resolvedKeyPath,
    keyId,
    issuerId,
    errors,
  } satisfies AscCredentialsReport;
});

export function validatePersonalAscAppId(
  rawAscAppId: string | undefined,
  required: boolean,
): {
  readonly ok: boolean;
  readonly ascAppId: string | undefined;
  readonly errors: ReadonlyArray<string>;
} {
  const trimmed = rawAscAppId?.trim();
  const effective = trimmed && trimmed.length > 0 ? trimmed : undefined;
  const errors: Array<string> = [];

  if (!effective) {
    if (required) {
      errors.push(
        `Personal --asc-app-id (or T3CODE_MOBILE_ASC_APP_ID) is required for EAS TestFlight upload so eas submit never targets upstream Ping ascAppId "${OFFICIAL_T3_ASC_APP_ID}" in apps/mobile/eas.json.`,
      );
    }
    return { ok: errors.length === 0, ascAppId: undefined, errors };
  }

  if (!ASC_APP_ID_PATTERN.test(effective)) {
    errors.push(
      `Invalid --asc-app-id "${effective}". Expected a numeric App Store Connect App ID (6-16 digits).`,
    );
  } else if (effective === OFFICIAL_T3_ASC_APP_ID) {
    errors.push(
      `Refusing official Ping App Store Connect App ID "${OFFICIAL_T3_ASC_APP_ID}" from apps/mobile/eas.json. Pass your personal App Store Connect App ID via --asc-app-id.`,
    );
  }

  return { ok: errors.length === 0, ascAppId: effective, errors };
}

export function parseEasBuildIdFromJson(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;

  const extractId = (parsed: unknown): string | undefined => {
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const id = extractId(item);
        if (id) return id;
      }
      return undefined;
    }
    if (typeof parsed === "object" && parsed !== null && "id" in parsed) {
      const candidate = (parsed as { readonly id?: unknown }).id;
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
    return undefined;
  };

  try {
    const id = extractId(JSON.parse(trimmed));
    if (id) return id;
  } catch {
    // EAS CLI can occasionally emit non-JSON banner lines before the final JSON payload.
  }

  const lines = trimmed.split(/\r?\n/u);
  for (let start = 0; start < lines.length; start += 1) {
    const line = lines[start]!.trim();
    if (!line.startsWith("{") && !line.startsWith("[")) continue;
    try {
      const id = extractId(JSON.parse(lines.slice(start).join("\n")));
      if (id) return id;
    } catch {
      // Keep scanning candidate JSON boundaries.
    }
  }
  return undefined;
}

export function buildPersonalOverlayEnv(input: {
  readonly options: BuildIosTestFlightOptions;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly iconMobileRelativePath: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const blocked = new Set<string>(SCRUBBED_SECRET_ENV_VARS);
  if (!input.options.keepCloudConfig) {
    for (const key of CLOUD_CONFIG_ENV_VARS) {
      blocked.add(key);
    }
  }

  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (value !== undefined && !blocked.has(key)) {
      env[key] = value;
    }
  }

  const bundleId =
    input.options.bundleId ??
    input.baseEnv.T3CODE_MOBILE_IOS_BUNDLE_ID ??
    input.baseEnv.T3_MOBILE_IOS_BUNDLE_ID;
  const teamId =
    input.options.teamId ??
    input.baseEnv.T3CODE_MOBILE_APPLE_TEAM_ID ??
    input.baseEnv.T3_MOBILE_APPLE_TEAM_ID;
  const appName =
    input.options.appName ??
    input.baseEnv.T3CODE_MOBILE_APP_NAME ??
    input.baseEnv.T3_MOBILE_APP_NAME;
  const scheme =
    input.options.scheme ??
    input.baseEnv.T3CODE_MOBILE_URL_SCHEME ??
    input.baseEnv.T3_MOBILE_URL_SCHEME;
  const version = input.options.version ?? input.baseEnv.T3CODE_MOBILE_VERSION;
  const buildNumber = input.options.buildNumber ?? input.baseEnv.T3CODE_MOBILE_BUILD_NUMBER ?? "1";
  const easProjectId =
    input.options.easProjectId ??
    input.baseEnv.T3CODE_MOBILE_EAS_PROJECT_ID ??
    input.baseEnv.T3_MOBILE_EAS_PROJECT_ID;
  const expoOwner =
    input.options.expoOwner ??
    input.baseEnv.T3CODE_MOBILE_EXPO_OWNER ??
    input.baseEnv.T3_MOBILE_EXPO_OWNER;
  const expoSlug =
    input.options.expoSlug ??
    input.baseEnv.T3CODE_MOBILE_EXPO_SLUG ??
    input.baseEnv.T3_MOBILE_EXPO_SLUG;
  const associatedDomains =
    input.options.associatedDomains ??
    input.baseEnv.T3CODE_MOBILE_ASSOCIATED_DOMAINS ??
    input.baseEnv.T3_MOBILE_ASSOCIATED_DOMAINS;

  // Clear legacy alias keys whenever CLI overrides are supplied so mobileAppConfig never sees conflicts.
  delete env.T3_MOBILE_IOS_BUNDLE_ID;
  delete env.T3_MOBILE_APPLE_TEAM_ID;
  delete env.T3_MOBILE_APP_NAME;
  delete env.T3_MOBILE_URL_SCHEME;
  delete env.T3_MOBILE_ICON_PATH;
  delete env.T3_MOBILE_IOS_ICON_PATH;
  delete env.T3_MOBILE_SPLASH_ICON_PATH;
  delete env.T3_MOBILE_ADAPTIVE_ICON_PATH;
  delete env.T3_MOBILE_EAS_PROJECT_ID;
  delete env.T3_MOBILE_EXPO_OWNER;
  delete env.T3_MOBILE_EXPO_SLUG;
  delete env.T3_MOBILE_ASSOCIATED_DOMAINS;
  delete env.T3CODE_IOS_PERSONAL_TEAM;
  delete env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID;
  delete env.T3CODE_MOBILE_IOS_ICON_PATH;
  delete env.T3CODE_MOBILE_SPLASH_ICON_PATH;

  env.APP_VARIANT = "production";
  env.EXPO_NO_GIT_STATUS = "1";
  env.EXPO_NO_TYPESCRIPT_SETUP = "1";
  env.T3CODE_MOBILE_PERSONAL_OVERLAY = "1";
  if (input.options.keepCloudConfig) {
    delete env.T3CODE_MOBILE_DISABLE_CLOUD_CONFIG;
  } else {
    env.T3CODE_MOBILE_DISABLE_CLOUD_CONFIG = "1";
  }

  // Keep splash/app raster icons strictly PNG; only `ios.icon` accepts Apple Icon Composer `.icon` bundles.
  if (isIconComposerBundlePath(input.iconMobileRelativePath)) {
    env.T3CODE_MOBILE_IOS_ICON_PATH = input.iconMobileRelativePath;
    env.T3CODE_MOBILE_ICON_PATH = DEFAULT_PERSONAL_HUB_ICON_PATH;
    env.T3CODE_MOBILE_SPLASH_ICON_PATH = DEFAULT_PERSONAL_HUB_ICON_PATH;
  } else {
    env.T3CODE_MOBILE_ICON_PATH = input.iconMobileRelativePath;
  }

  env.T3CODE_MOBILE_BUILD_NUMBER = buildNumber;
  if (bundleId !== undefined) env.T3CODE_MOBILE_IOS_BUNDLE_ID = bundleId;
  if (teamId !== undefined) env.T3CODE_MOBILE_APPLE_TEAM_ID = teamId;
  if (appName !== undefined) env.T3CODE_MOBILE_APP_NAME = appName;
  if (scheme !== undefined) env.T3CODE_MOBILE_URL_SCHEME = scheme;
  if (input.options.allowOfficialScheme) env.T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME = "1";
  if (version !== undefined) env.T3CODE_MOBILE_VERSION = version;
  if (easProjectId !== undefined) env.T3CODE_MOBILE_EAS_PROJECT_ID = easProjectId;
  if (expoOwner !== undefined) env.T3CODE_MOBILE_EXPO_OWNER = expoOwner;
  if (expoSlug !== undefined) env.T3CODE_MOBILE_EXPO_SLUG = expoSlug;
  if (associatedDomains !== undefined) env.T3CODE_MOBILE_ASSOCIATED_DOMAINS = associatedDomains;

  // Provide build-time widget defaults so expo-widgets' pre-launch layout registry inherits the personal overlay.
  env.EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY = "1";
  env.EXPO_PUBLIC_T3_WIDGET_APP_NAME = appName ?? DEFAULT_PERSONAL_HUB_APP_NAME;
  env.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME =
    scheme ?? (input.options.allowOfficialScheme ? "t3code" : DEFAULT_PERSONAL_HUB_URL_SCHEME);

  return env;
}

export function sanitizeXcodeName(appName: string): string {
  const cleaned = appName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^A-Za-z0-9]/gu, "");
  return cleaned.length > 0 ? cleaned : "ProjectHub";
}

export const discoverIosXcodeWorkspace = Effect.fn("projectHub.discoverIosXcodeWorkspace")(
  function* (iosDir: string, preferredName?: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const exists = yield* fs.exists(iosDir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return {
        ok: false as const,
        error: `Prebuilt iOS directory not found at ${iosDir}.`,
      };
    }

    const entries = yield* fs
      .readDirectory(iosDir)
      .pipe(Effect.orElseSucceed(() => [] as string[]));
    const workspaces = entries
      .filter((entry) => entry.endsWith(".xcworkspace") && entry !== "Pods.xcworkspace")
      .sort();

    if (workspaces.length === 0) {
      return {
        ok: false as const,
        error: `No .xcworkspace found in ${iosDir} after expo prebuild.`,
      };
    }

    let chosen: string | undefined;
    if (workspaces.length === 1) {
      chosen = workspaces[0]!;
    } else if (preferredName) {
      const exact = workspaces.find(
        (candidate) => candidate.toLowerCase() === `${preferredName.toLowerCase()}.xcworkspace`,
      );
      chosen = exact;
    }

    if (!chosen) {
      return {
        ok: false as const,
        error: `Ambiguous iOS workspaces in ${iosDir}: ${workspaces.join(", ")}. Clean apps/mobile/ios and retry.`,
      };
    }

    const workspaceBaseName = chosen.slice(0, -".xcworkspace".length);
    const workspaceAbsolutePath = path.join(iosDir, chosen);

    const schemeDirs = [
      path.join(workspaceAbsolutePath, "xcshareddata", "xcschemes"),
      path.join(iosDir, `${workspaceBaseName}.xcodeproj`, "xcshareddata", "xcschemes"),
    ];
    let discoveredScheme = workspaceBaseName;
    for (const schemeDir of schemeDirs) {
      const schemeEntries = yield* fs
        .readDirectory(schemeDir)
        .pipe(Effect.orElseSucceed(() => [] as string[]));
      const schemes = schemeEntries
        .filter((entry) => entry.endsWith(".xcscheme"))
        .map((entry) => entry.slice(0, -".xcscheme".length))
        .sort();
      if (schemes.length === 1) {
        discoveredScheme = schemes[0]!;
        break;
      }
      const matchingScheme = schemes.find(
        (candidate) => candidate.toLowerCase() === workspaceBaseName.toLowerCase(),
      );
      if (matchingScheme) {
        discoveredScheme = matchingScheme;
        break;
      }
    }

    return {
      ok: true as const,
      workspace: {
        workspaceRelativePath: `ios/${chosen}`,
        workspaceAbsolutePath,
        scheme: discoveredScheme,
      } satisfies DiscoveredIosWorkspace,
    };
  },
);

export const verifyRegularIpaFile = Effect.fn("projectHub.verifyRegularIpaFile")(function* (input: {
  readonly ipaPath: string;
  readonly allowedRootDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const caseInsensitive = platform === "darwin" || platform === "win32";

  const canonicalRoot = yield* canonicalizePathWithExistingParent(input.allowedRootDir);
  const linkTarget = yield* fs
    .readLink(input.ipaPath)
    .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
  if (linkTarget !== undefined) {
    return {
      ok: false as const,
      error: `Refusing symlinked IPA "${input.ipaPath}" -> "${linkTarget}".`,
    };
  }

  const exists = yield* fs.exists(input.ipaPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return {
      ok: false as const,
      error: `Expected exported IPA not found at "${input.ipaPath}".`,
    };
  }

  const stat = yield* fs.stat(input.ipaPath).pipe(Effect.orElseSucceed(() => undefined));
  if (!stat || stat.type !== "File") {
    return {
      ok: false as const,
      error: `Refusing IPA "${input.ipaPath}": expected a regular file (found ${stat?.type ?? "unknown"}).`,
    };
  }

  const canonicalIpa = yield* fs
    .realPath(input.ipaPath)
    .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
  if (!canonicalIpa) {
    return {
      ok: false as const,
      error: `Could not resolve canonical path for IPA "${input.ipaPath}".`,
    };
  }
  if (
    !isSameOrSubpath(canonicalIpa, canonicalRoot, path, caseInsensitive) ||
    (caseInsensitive
      ? canonicalIpa.toLowerCase() === canonicalRoot.toLowerCase()
      : canonicalIpa === canonicalRoot)
  ) {
    return {
      ok: false as const,
      error: `Refusing IPA "${input.ipaPath}" (resolves to "${canonicalIpa}", outside "${canonicalRoot}").`,
    };
  }

  return {
    ok: true as const,
    ipaPath: canonicalIpa,
  };
});

export const verifySingleExportedIpa = Effect.fn("projectHub.verifySingleExportedIpa")(
  function* (input: { readonly exportDir: string; readonly outputDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const caseInsensitive = platform === "darwin" || platform === "win32";

    const canonicalOutputDir = yield* canonicalizePathWithExistingParent(input.outputDir);
    const dirLinkTarget = yield* fs
      .readLink(input.exportDir)
      .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
    if (dirLinkTarget !== undefined) {
      return {
        ok: false as const,
        error: `Refusing symlinked export directory "${input.exportDir}" -> "${dirLinkTarget}".`,
      };
    }

    const dirStat = yield* fs.stat(input.exportDir).pipe(Effect.orElseSucceed(() => undefined));
    if (!dirStat || dirStat.type !== "Directory") {
      return {
        ok: false as const,
        error: `Fresh export directory "${input.exportDir}" is missing or not a directory.`,
      };
    }

    const canonicalExportDir = yield* fs
      .realPath(input.exportDir)
      .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
    if (!canonicalExportDir) {
      return {
        ok: false as const,
        error: `Could not resolve canonical path for export directory "${input.exportDir}".`,
      };
    }
    if (
      !isSameOrSubpath(canonicalExportDir, canonicalOutputDir, path, caseInsensitive) ||
      (caseInsensitive
        ? canonicalExportDir.toLowerCase() === canonicalOutputDir.toLowerCase()
        : canonicalExportDir === canonicalOutputDir)
    ) {
      return {
        ok: false as const,
        error: `Refusing export directory "${input.exportDir}" (resolves to "${canonicalExportDir}", outside --output-dir "${canonicalOutputDir}").`,
      };
    }

    const entries = yield* fs
      .readDirectory(canonicalExportDir)
      .pipe(Effect.orElseSucceed(() => [] as string[]));
    const ipas = entries.filter((entry) => entry.toLowerCase().endsWith(".ipa")).sort();
    if (ipas.length === 0) {
      return {
        ok: false as const,
        error: `Expected exactly one exported .ipa in fresh export directory "${canonicalExportDir}", found 0.`,
      };
    }
    if (ipas.length > 1) {
      return {
        ok: false as const,
        error: `Expected exactly one exported .ipa in fresh export directory "${canonicalExportDir}", found ${ipas.length} (${ipas.join(", ")}).`,
      };
    }

    const candidatePath = path.join(canonicalExportDir, ipas[0]!);
    return yield* verifyRegularIpaFile({
      ipaPath: candidatePath,
      allowedRootDir: canonicalExportDir,
    });
  },
);

const decodeEntitlementsJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** --keep-cloud-config bakes the relay and Clerk config in, so both must be ours, not T3's. */
export function keepCloudConfigProblems(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const relay = validateSelfHostedRelayUrl(env.T3CODE_RELAY_URL?.trim() ?? "");
  if (!relay.ok) {
    problems.push(
      `--keep-cloud-config needs T3CODE_RELAY_URL to be a self-hosted relay: ${relay.error} Ping's relay only signs APNs push for Ping's Apple Team ID (${DEFAULT_APPLE_TEAM_ID}). Omit --keep-cloud-config for Tailscale direct pairing.`,
    );
  }
  const clerk = validateSelfHostedClerkKey(env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() ?? "");
  if (!clerk.ok) {
    problems.push(`--keep-cloud-config: T3CODE_CLERK_PUBLISHABLE_KEY ${clerk.error}`);
  }
  return problems;
}

export function pushEntitlementProblems(
  entitlements: unknown,
  appGroupId: string,
): ReadonlyArray<string> {
  const record =
    typeof entitlements === "object" && entitlements !== null && !Array.isArray(entitlements)
      ? (entitlements as Record<string, unknown>)
      : {};
  const problems: Array<string> = [];
  const apsEnvironment = record["aps-environment"];
  if (apsEnvironment !== "production") {
    problems.push(
      `The exported app is signed with aps-environment ${typeof apsEnvironment === "string" && apsEnvironment.length > 0 ? `"${apsEnvironment}"` : "missing"}, not "production", so TestFlight installs cannot receive push or Live Activity updates. Enable Push Notifications on the App ID and export with an App Store profile.`,
    );
  }
  const groups = record["com.apple.security.application-groups"];
  if (!Array.isArray(groups) || !groups.includes(appGroupId)) {
    problems.push(
      `The exported app's App Groups (${Array.isArray(groups) && groups.length > 0 ? groups.join(", ") : "none"}) do not include ${appGroupId}. Register the group and assign it to the App ID.`,
    );
  }
  return problems;
}

/**
 * Reads the signed entitlements of the app inside an exported IPA. Export re-signs the archive
 * with its own distribution profile, so this IPA, not the archive, is what TestFlight receives.
 */
export const verifyExportedIpaPushEntitlements = Effect.fn(
  "projectHub.verifyExportedIpaPushEntitlements",
)(function* (input: { readonly ipaPath: string; readonly appGroupId: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectory({ prefix: "t3-ios-entitlements-" });
  return yield* Effect.gen(function* () {
    const unzip = yield* runCommandCapture({
      command: "unzip",
      args: ["-q", input.ipaPath, "Payload/*", "-d", scratch],
      cwd: scratch,
    });
    if (unzip.exitCode !== 0) {
      return [
        `unzip could not read "${input.ipaPath}" (exit ${unzip.exitCode}): ${unzip.stderr.trim() || "no output"}`,
      ] as ReadonlyArray<string>;
    }
    const payloadDir = path.join(scratch, "Payload");
    const apps = (yield* fs
      .readDirectory(payloadDir)
      .pipe(Effect.orElseSucceed(() => [] as string[]))).filter((entry) => entry.endsWith(".app"));
    if (apps.length !== 1) {
      return [
        `Expected exactly one .app in the Payload of "${input.ipaPath}", found ${apps.length}.`,
      ] as ReadonlyArray<string>;
    }
    const appPath = path.join(payloadDir, apps[0]!);

    const codesign = yield* runCommandCapture({
      command: "codesign",
      args: ["-d", "--entitlements", "-", "--xml", appPath],
      cwd: scratch,
    });
    if (codesign.exitCode !== 0 || codesign.stdout.trim().length === 0) {
      return [
        `codesign could not read the entitlements of "${appPath}" (exit ${codesign.exitCode}): ${codesign.stderr.trim() || "no output"}`,
      ] as ReadonlyArray<string>;
    }
    const plistPath = path.join(scratch, "entitlements.plist");
    yield* fs.writeFileString(plistPath, codesign.stdout);
    const plutil = yield* runCommandCapture({
      command: "plutil",
      args: ["-convert", "json", "-o", "-", plistPath],
      cwd: scratch,
    });
    if (plutil.exitCode !== 0) {
      return [
        `plutil could not parse the entitlements of "${appPath}": ${plutil.stderr.trim() || plutil.stdout.trim()}`,
      ] as ReadonlyArray<string>;
    }
    const entitlements = decodeEntitlementsJson(plutil.stdout);
    if (Option.isNone(entitlements)) {
      return [`plutil printed invalid JSON for "${appPath}".`] as ReadonlyArray<string>;
    }
    return pushEntitlementProblems(entitlements.value, input.appGroupId);
  }).pipe(
    Effect.ensuring(fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

export interface VtoolBuildEntry {
  readonly cmd: string | undefined;
  readonly platform: string | undefined;
  readonly sdk: string | undefined;
}

export function isValidIosSdkVersion(value: string): boolean {
  return IOS_SDK_VERSION_PATTERN.test(value);
}

export function compareNumericVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  const len = Math.max(partsA.length, partsB.length);
  for (let index = 0; index < len; index += 1) {
    const diff = (partsA[index] ?? 0) - (partsB[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function parseVtoolShowBuild(output: string): ReadonlyArray<VtoolBuildEntry> {
  const entries: Array<{
    cmd: string | undefined;
    platform: string | undefined;
    sdk: string | undefined;
  }> = [];
  let current:
    | { cmd: string | undefined; platform: string | undefined; sdk: string | undefined }
    | undefined;

  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Load command\b/u.test(line)) {
      current = { cmd: undefined, platform: undefined, sdk: undefined };
      entries.push(current);
      continue;
    }
    const cmdMatch = /^cmd\s+(\S+)$/u.exec(line);
    if (cmdMatch) {
      if (!current || current.cmd !== undefined) {
        current = { cmd: undefined, platform: undefined, sdk: undefined };
        entries.push(current);
      }
      current.cmd = cmdMatch[1];
      continue;
    }
    const platformMatch = /^platform\s+(\S+)$/u.exec(line);
    if (platformMatch) {
      if (!current) {
        current = { cmd: undefined, platform: undefined, sdk: undefined };
        entries.push(current);
      }
      current.platform = platformMatch[1];
      continue;
    }
    const sdkMatch = /^sdk\s+(\S+)$/u.exec(line);
    if (sdkMatch) {
      if (!current) {
        current = { cmd: undefined, platform: undefined, sdk: undefined };
        entries.push(current);
      }
      current.sdk = sdkMatch[1];
      continue;
    }
  }
  return entries;
}

/** Validates `xcrun vtool -show-build` output against a minimum iOS SDK version. */
export function iosSdkProblems(
  vtoolOutput: string,
  minSdk: string,
): {
  readonly ok: boolean;
  readonly sdkVersions: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
} {
  if (!isValidIosSdkVersion(minSdk)) {
    return {
      ok: false,
      sdkVersions: [],
      problems: [
        `Invalid minimum iOS SDK version "${minSdk}". Expected format X.Y (for example 27.1).`,
      ],
    };
  }
  const entries = parseVtoolShowBuild(vtoolOutput);
  if (entries.length === 0) {
    return {
      ok: false,
      sdkVersions: [],
      problems: [
        `xcrun vtool -show-build produced no build version load commands; cannot confirm iOS SDK >= ${minSdk}.`,
      ],
    };
  }
  const problems: Array<string> = [];
  const sdkVersions: Array<string> = [];
  for (const entry of entries) {
    if (entry.platform !== undefined && entry.platform.toUpperCase() !== "IOS") {
      problems.push(`Archived app binary reports platform "${entry.platform}", expected "IOS".`);
    }
    if (
      entry.cmd !== undefined &&
      entry.cmd.startsWith("LC_VERSION_MIN_") &&
      entry.cmd !== "LC_VERSION_MIN_IPHONEOS"
    ) {
      problems.push(
        `Archived app binary reports load command "${entry.cmd}", expected iOS build version.`,
      );
    }
    if (!entry.sdk || !isValidIosSdkVersion(entry.sdk)) {
      problems.push(
        `Archived app binary reports invalid or missing iOS SDK "${entry.sdk ?? "missing"}"; expected >= ${minSdk}.`,
      );
      continue;
    }
    sdkVersions.push(entry.sdk);
    if (compareNumericVersions(entry.sdk, minSdk) < 0) {
      problems.push(
        `Archived app binary was built with iOS SDK ${entry.sdk}, older than required minimum ${minSdk} (iPhone Duo APIs in T3LayoutMetricsView.swift require SDK 27.1+ / Xcode 27.1+).`,
      );
    }
  }
  const uniqueSdks = [...new Set(sdkVersions)];
  return {
    ok: problems.length === 0 && uniqueSdks.length > 0,
    sdkVersions: uniqueSdks,
    problems,
  };
}

/**
 * Inspects the compiled Mach-O executable inside an `.xcarchive` with `xcrun vtool -show-build`
 * so builds using an older SDK fail before export or TestFlight upload.
 */
export const verifyArchivedAppIosSdk = Effect.fn("projectHub.verifyArchivedAppIosSdk")(
  function* (input: {
    readonly archivePath: string;
    readonly minSdk: string;
    readonly runCommand?: (options: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
    }) => Effect.Effect<CommandResult>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const execCommand = (options: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
    }) =>
      input.runCommand
        ? input.runCommand(options)
        : runCommandCapture(options).pipe(
            Effect.catch((error) =>
              Effect.succeed({
                exitCode: 127,
                stdout: "",
                stderr: error instanceof Error ? error.message : String(error),
              } satisfies CommandResult),
            ),
          );

    const appsDir = path.join(input.archivePath, "Products", "Applications");
    const entries = yield* fs
      .readDirectory(appsDir)
      .pipe(Effect.orElseSucceed(() => [] as string[]));
    const apps = entries.filter((entry) => entry.endsWith(".app")).sort();
    if (apps.length !== 1) {
      return {
        ok: false as const,
        sdkVersions: [] as ReadonlyArray<string>,
        problems: [
          `Expected exactly one .app in "${appsDir}", found ${apps.length}${apps.length > 0 ? ` (${apps.join(", ")})` : ""}.`,
        ],
      };
    }

    const appPath = path.join(appsDir, apps[0]!);
    const infoPlistPath = path.join(appPath, "Info.plist");
    const infoExists = yield* fs.exists(infoPlistPath).pipe(Effect.orElseSucceed(() => false));
    if (!infoExists) {
      return {
        ok: false as const,
        sdkVersions: [] as ReadonlyArray<string>,
        problems: [`Archived app is missing Info.plist at "${infoPlistPath}".`],
      };
    }

    const plistResult = yield* execCommand({
      command: "/usr/libexec/PlistBuddy",
      args: ["-c", "Print :CFBundleExecutable", infoPlistPath],
      cwd: appPath,
    });
    if (plistResult.exitCode !== 0) {
      return {
        ok: false as const,
        sdkVersions: [] as ReadonlyArray<string>,
        problems: [
          `PlistBuddy could not read CFBundleExecutable from "${infoPlistPath}" (exit ${plistResult.exitCode}): ${plistResult.stderr.trim() || "no output"}`,
        ],
      };
    }

    const executable = plistResult.stdout.trim();
    if (
      !executable ||
      executable.includes("/") ||
      executable.includes("\\") ||
      executable === "." ||
      executable === ".."
    ) {
      return {
        ok: false as const,
        sdkVersions: [] as ReadonlyArray<string>,
        problems: [`Invalid CFBundleExecutable "${executable}" in "${infoPlistPath}".`],
      };
    }

    const executablePath = path.join(appPath, executable);
    const executableExists = yield* fs
      .exists(executablePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!executableExists) {
      return {
        ok: false as const,
        sdkVersions: [] as ReadonlyArray<string>,
        problems: [`Archived app executable not found at "${executablePath}".`],
      };
    }

    const vtool = yield* execCommand({
      command: "xcrun",
      args: ["vtool", "-show-build", executablePath],
      cwd: appPath,
    });
    if (vtool.exitCode !== 0) {
      return {
        ok: false as const,
        sdkVersions: [] as ReadonlyArray<string>,
        problems: [
          `xcrun vtool -show-build failed for "${executablePath}" (exit ${vtool.exitCode}): ${vtool.stderr.trim() || "no output"}`,
        ],
      };
    }

    return iosSdkProblems(vtool.stdout, input.minSdk);
  },
);

export function formatPersonalEasSubmitConfig(input: {
  readonly identity: ResolvedMobileAppIdentity;
  readonly ascAppId: string;
  readonly asc: AscCredentialsReport;
  readonly profile?: string;
}): {
  readonly packageJson: Record<string, unknown>;
  readonly appJson: Record<string, unknown>;
  readonly easJson: Record<string, unknown>;
  readonly packageJsonText: string;
  readonly appJsonText: string;
  readonly easJsonText: string;
} {
  const profile = input.profile ?? PERSONAL_EAS_SUBMIT_PROFILE;
  const iosSubmit: Record<string, string> = {
    ascAppId: input.ascAppId,
    appleTeamId: input.identity.appleTeamId,
    bundleIdentifier: input.identity.iosBundleIdentifier,
  };
  if (input.asc.configured && input.asc.resolvedKeyPath && input.asc.keyId && input.asc.issuerId) {
    iosSubmit.ascApiKeyPath = input.asc.resolvedKeyPath;
    iosSubmit.ascApiKeyId = input.asc.keyId;
    iosSubmit.ascApiKeyIssuerId = input.asc.issuerId;
  }

  const packageJson: Record<string, unknown> = {
    name: "personal-ios-testflight-submit",
    private: true,
  };
  const appJson: Record<string, unknown> = {
    expo: {
      name: input.identity.appName,
      slug: input.identity.expoSlug,
      owner: input.identity.expoOwner,
      ios: {
        bundleIdentifier: input.identity.iosBundleIdentifier,
      },
      extra: {
        eas: {
          projectId: input.identity.easProjectId,
        },
      },
    },
  };
  const easJson: Record<string, unknown> = {
    cli: {
      version: ">= 18.4.0",
    },
    submit: {
      [profile]: {
        ios: iosSubmit,
      },
    },
  };

  return {
    packageJson,
    appJson,
    easJson,
    packageJsonText: `${JSON.stringify(packageJson, null, 2)}\n`,
    appJsonText: `${JSON.stringify(appJson, null, 2)}\n`,
    easJsonText: `${JSON.stringify(easJson, null, 2)}\n`,
  };
}

export function buildEasSubmitArgs(input: {
  readonly target:
    | { readonly kind: "id"; readonly buildId: string }
    | { readonly kind: "path"; readonly ipaPath: string };
  readonly profile?: string;
}): ReadonlyArray<string> {
  const args: Array<string> = [
    "submit",
    "--platform",
    "ios",
    "--profile",
    input.profile ?? PERSONAL_EAS_SUBMIT_PROFILE,
  ];
  if (input.target.kind === "id") {
    args.push("--id", input.target.buildId);
  } else {
    args.push("--path", input.target.ipaPath);
  }
  args.push("--non-interactive");
  return args;
}

export function formatExportOptionsPlist(input: {
  readonly teamId: string;
  readonly upload: boolean;
}): string {
  const destination = input.upload ? "upload" : "export";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>destination</key>",
    `  <string>${destination}</string>`,
    "  <key>method</key>",
    "  <string>app-store-connect</string>",
    "  <key>signingStyle</key>",
    "  <string>automatic</string>",
    "  <key>stripSwiftSymbols</key>",
    "  <true/>",
    "  <key>teamID</key>",
    `  <string>${input.teamId}</string>`,
    "  <key>uploadSymbols</key>",
    "  <true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function planIosTestFlightCommands(input: {
  readonly options: BuildIosTestFlightOptions;
  readonly identity: ResolvedMobileAppIdentity;
  readonly outputDir: string;
  readonly asc: AscCredentialsReport;
  readonly ascAppId?: string | undefined;
  readonly easBuildId?: string | undefined;
  readonly discoveredWorkspace?: DiscoveredIosWorkspace | undefined;
  readonly exportDir?: string | undefined;
  readonly easSubmitDir?: string | undefined;
}): ReadonlyArray<PlannedIosTestFlightCommand> {
  const xcodeName = sanitizeXcodeName(input.identity.appName);
  const workspacePath =
    input.discoveredWorkspace?.workspaceRelativePath ?? `ios/${xcodeName}.xcworkspace`;
  const xcodeScheme = input.discoveredWorkspace?.scheme ?? xcodeName;
  const archivePath = `${input.outputDir}/${xcodeName}.xcarchive`;
  const exportDir = input.exportDir ?? `${input.outputDir}/${FRESH_EXPORT_DIR_PLACEHOLDER}`;
  const easSubmitDir =
    input.easSubmitDir ?? `${input.outputDir}/${FRESH_EAS_SUBMIT_DIR_PLACEHOLDER}`;
  const exportOptionsPath = `${input.outputDir}/ExportOptions.plist`;
  const ipaPath = `${exportDir}/${xcodeScheme}.ipa`;
  const localEasIpaPath = `${input.outputDir}/${xcodeName}.ipa`;

  if (input.options.mode === "prebuild-only") {
    return [
      {
        label: "Prebuild personal iOS native project",
        command: "npx",
        args: ["expo", "prebuild", "--clean", "--platform", "ios"],
      },
    ];
  }

  if (input.options.mode === "eas-local") {
    const steps: Array<PlannedIosTestFlightCommand> = [
      {
        label: "Build personal iOS IPA locally with EAS CLI",
        command: "eas",
        args: [
          "build",
          "--platform",
          "ios",
          "--profile",
          "production",
          "--local",
          "--non-interactive",
          "--output",
          localEasIpaPath,
        ],
      },
    ];
    if (input.options.upload) {
      if (input.options.uploadMethod === "altool" && input.asc.keyId && input.asc.issuerId) {
        steps.push({
          label: "Upload local EAS IPA to TestFlight via xcrun altool",
          command: "xcrun",
          args: [
            "altool",
            "--upload-app",
            "--type",
            "ios",
            "--file",
            localEasIpaPath,
            "--apiKey",
            input.asc.keyId,
            "--apiIssuer",
            input.asc.issuerId,
          ],
        });
      } else if (input.ascAppId) {
        steps.push({
          label: "Submit local EAS IPA via isolated personal submit profile",
          command: "eas",
          args: buildEasSubmitArgs({
            target: { kind: "path", ipaPath: localEasIpaPath },
          }),
          cwd: easSubmitDir,
        });
      }
    }
    return steps;
  }

  if (input.options.mode === "eas-cloud") {
    const steps: Array<PlannedIosTestFlightCommand> = [
      {
        label: "Build personal iOS release via personal EAS project",
        command: "eas",
        args: [
          "build",
          "--platform",
          "ios",
          "--profile",
          "production",
          "--non-interactive",
          ...(input.options.upload ? ["--wait", "--json"] : []),
        ],
      },
    ];
    if (input.options.upload && input.ascAppId) {
      steps.push({
        label: "Submit pinned personal EAS build ID via isolated personal submit profile",
        command: "eas",
        args: buildEasSubmitArgs({
          target: { kind: "id", buildId: input.easBuildId ?? EAS_BUILD_ID_PLACEHOLDER },
        }),
        cwd: easSubmitDir,
      });
    }
    return steps;
  }

  const ascAuthArgs =
    input.asc.configured && input.asc.resolvedKeyPath && input.asc.keyId && input.asc.issuerId
      ? [
          "-authenticationKeyPath",
          input.asc.resolvedKeyPath,
          "-authenticationKeyID",
          input.asc.keyId,
          "-authenticationKeyIssuerID",
          input.asc.issuerId,
        ]
      : [];

  const steps: Array<PlannedIosTestFlightCommand> = [
    {
      label: "Prebuild personal iOS native project",
      command: "npx",
      args: ["expo", "prebuild", "--clean", "--platform", "ios"],
    },
    {
      label: "Archive personal iOS Release build",
      command: "xcodebuild",
      args: [
        "-workspace",
        workspacePath,
        "-scheme",
        xcodeScheme,
        "-configuration",
        "Release",
        "-destination",
        "generic/platform=iOS",
        "-archivePath",
        archivePath,
        `DEVELOPMENT_TEAM=${input.identity.appleTeamId}`,
        `MARKETING_VERSION=${input.identity.version}`,
        ...(input.identity.iosBuildNumber
          ? [`CURRENT_PROJECT_VERSION=${input.identity.iosBuildNumber}`]
          : []),
        "-allowProvisioningUpdates",
        ...ascAuthArgs,
        "archive",
      ],
    },
    {
      label:
        input.options.upload && input.options.uploadMethod === "xcodebuild"
          ? "Export and upload iOS archive to TestFlight"
          : "Export signed App Store Connect IPA",
      command: "xcodebuild",
      args: [
        "-exportArchive",
        "-archivePath",
        archivePath,
        "-exportPath",
        exportDir,
        "-exportOptionsPlist",
        exportOptionsPath,
        "-allowProvisioningUpdates",
        ...ascAuthArgs,
      ],
    },
  ];

  if (
    input.options.upload &&
    input.options.uploadMethod === "altool" &&
    input.asc.keyId &&
    input.asc.issuerId
  ) {
    steps.push({
      label: "Upload exported IPA to TestFlight via xcrun altool",
      command: "xcrun",
      args: [
        "altool",
        "--upload-app",
        "--type",
        "ios",
        "--file",
        ipaPath,
        "--apiKey",
        input.asc.keyId,
        "--apiIssuer",
        input.asc.issuerId,
      ],
    });
  }

  return steps;
}

export function formatEasRemoteVersionWarning(input: {
  readonly mode: "eas-local" | "eas-cloud";
  readonly explicitBuildNumber: string | undefined;
  readonly identity?: Pick<
    ResolvedMobileAppIdentity,
    "iosBundleIdentifier" | "appleTeamId" | "expoOwner" | "expoSlug" | "easProjectId"
  >;
}): string {
  const bundleId = input.identity?.iosBundleIdentifier ?? "$T3CODE_MOBILE_IOS_BUNDLE_ID";
  const teamId = input.identity?.appleTeamId ?? "$T3CODE_MOBILE_APPLE_TEAM_ID";
  const expoOwner =
    input.identity && input.identity.expoOwner !== DEFAULT_EXPO_OWNER
      ? input.identity.expoOwner
      : "<your-expo-handle>";
  const expoSlugPart =
    input.identity && input.identity.expoSlug !== DEFAULT_EXPO_SLUG
      ? ` T3CODE_MOBILE_EXPO_SLUG=${input.identity.expoSlug}`
      : "";
  const easProjectId =
    input.identity && input.identity.easProjectId !== DEFAULT_EAS_PROJECT_ID
      ? input.identity.easProjectId
      : "<your-personal-eas-project-uuid>";
  const scopedEnv = `T3CODE_MOBILE_PERSONAL_OVERLAY=1 T3CODE_MOBILE_IOS_BUNDLE_ID=${bundleId} T3CODE_MOBILE_APPLE_TEAM_ID=${teamId} T3CODE_MOBILE_EXPO_OWNER=${expoOwner}${expoSlugPart} T3CODE_MOBILE_EAS_PROJECT_ID=${easProjectId}`;
  const counterHint = `(from apps/mobile with your personal overlay env, inspect/adjust via \`${scopedEnv} eas build:version:get --platform ios\` / \`${scopedEnv} eas build:version:set --platform ios\`)`;
  return input.explicitBuildNumber !== undefined
    ? `--mode ${input.mode} uses apps/mobile/eas.json profile "production" (appVersionSource: "remote", autoIncrement: true): EAS remote auto-increment controls the embedded IPA CFBundleVersion. Local --build-number (${input.explicitBuildNumber}) only seeds an uninitialized remote counter and does NOT pin the final embedded IPA build number ${counterHint}.`
    : `--mode ${input.mode} uses apps/mobile/eas.json profile "production" (appVersionSource: "remote", autoIncrement: true): EAS remote auto-increment controls the embedded IPA CFBundleVersion ${counterHint}.`;
}

export function formatOverlaySummary(input: {
  readonly identity: ResolvedMobileAppIdentity;
  readonly outputDir: string;
  readonly mode: IosTestFlightBuildMode;
  readonly keepCloudConfig: boolean;
  readonly upload: boolean;
  readonly asc: AscCredentialsReport;
  readonly ascAppId?: string | undefined;
}): string {
  const uploadSummary = !input.upload
    ? "disabled (local archive/IPA only)"
    : input.asc.configured
      ? `enabled (ASC Key ID ${input.asc.keyId}, key file outside repo${input.ascAppId ? `, ASC App ID ${input.ascAppId}` : ""})`
      : `enabled (EAS submit to ASC App ID ${input.ascAppId ?? "unset"})`;
  const isEasRemoteBuildNumberMode = input.mode === "eas-local" || input.mode === "eas-cloud";
  const buildNumberSummary = isEasRemoteBuildNumberMode
    ? "EAS remote auto-increment (apps/mobile/eas.json appVersionSource=remote, autoIncrement=true; --build-number only seeds an uninitialized remote counter)"
    : (input.identity.iosBuildNumber ?? "default");

  return [
    "Resolved Personal iOS TestFlight Overlay:",
    `  mode:             ${input.mode}`,
    `  appName:          ${input.identity.appName}`,
    `  bundleId:         ${input.identity.iosBundleIdentifier}`,
    `  urlScheme:        ${input.identity.scheme}://`,
    `  appleTeamId:      ${input.identity.appleTeamId}`,
    `  version/build:    ${input.identity.version} (${buildNumberSummary})`,
    `  icon:             ${input.identity.iosIcon ?? "default"}`,
    `  splashIcon:       ${input.identity.splashIcon ?? "default"}`,
    `  keychainGroups:   ${input.identity.keychainAccessGroups.join(", ")}`,
    `  associatedDomain: ${input.identity.associatedDomains ? input.identity.associatedDomains.join(", ") : "(omitted — Tailscale/direct pairing)"}`,
    `  expoUpdates:      ${input.identity.updatesEnabled ? (input.identity.updatesUrl ?? "enabled") : "disabled"}`,
    `  cloudConfig:      ${input.keepCloudConfig ? "custom relay/Clerk preserved" : "stripped (Tailscale-direct mode, T3CODE_MOBILE_DISABLE_CLOUD_CONFIG=1)"}`,
    `  outputDir:        ${input.outputDir}`,
    `  upload:           ${uploadSummary}`,
  ].join("\n");
}

const probeCommandExists = Effect.fn("projectHub.iosTestFlight.probeCommandExists")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  return yield* runCommandCapture({ command, args, cwd }).pipe(
    Effect.map((result) => result.exitCode === 0),
    Effect.orElseSucceed(() => false),
  );
});

/** Why a mode that builds an app cannot use this tree: Metro embeds the source as it is, so an
 * unbranded tree ships upstream's release repository and copy under the Hub identity. */
export function brandOverlayProblem(
  mode: IosTestFlightBuildMode,
  hasMarker: boolean,
): string | null {
  if (mode === "prebuild-only" || hasMarker) return null;
  return `--mode ${mode} needs a worktree made by \`node scripts/projectHub/brand-overlay.ts apply\`, or the app would install and update servers from upstream's releases.`;
}

export const runBuildIosTestFlight = Effect.fn("projectHub.runBuildIosTestFlight")(function* (
  options: BuildIosTestFlightOptions,
  repoRootOverride?: string,
  overrides?: RunBuildIosTestFlightOverrides,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const baseEnv = yield* HostProcess.Environment;
  const repoRoot = repoRootOverride ? path.resolve(repoRootOverride) : yield* resolveRepoRoot();
  const mobileDir = path.join(repoRoot, "apps", "mobile");

  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  if (options.mode === "prebuild-only" && options.upload) {
    errors.push(
      "--upload is not supported with --mode prebuild-only. Use --mode xcodebuild, --mode eas-local, or --mode eas-cloud.",
    );
  }
  if (options.requirePushEntitlements && options.mode !== "xcodebuild") {
    errors.push("--require-push-entitlements is only supported with --mode xcodebuild.");
  }
  if (options.minIosSdk !== undefined && options.mode !== "xcodebuild") {
    errors.push("--min-ios-sdk is only supported with --mode xcodebuild.");
  }
  if (options.requirePushEntitlements && options.upload && options.uploadMethod !== "altool") {
    errors.push(
      "--require-push-entitlements checks the exported IPA before it is uploaded, so it needs --upload-method altool. Exporting with xcodebuild's upload destination re-signs and uploads in one step, leaving nothing to check.",
    );
  }

  const statusResult = yield* runGitCapture(repoRoot, [
    "--no-optional-locks",
    "status",
    "--porcelain",
  ]);
  if (statusResult.exitCode !== 0) {
    errors.push(
      `Failed to inspect git working tree status (exit ${statusResult.exitCode}): ${statusResult.stderr.trim() || "unknown error"}`,
    );
  } else if (
    statusResult.stdout.trim().length > 0 &&
    isBrandOverlayOnlyDirt(readBrandMarker(repoRoot), parsePorcelainPaths(statusResult.stdout))
  ) {
    // The defaults (app name, projecthub scheme, hub icon path) already match the overlay.
    warnings.push("Working tree carries the brand overlay.");
    errors.push(...brandOverlayBuildProblems(repoRoot));
  } else if (statusResult.stdout.trim().length > 0) {
    if (options.allowDirty || options.dryRun) {
      warnings.push("Working tree has uncommitted changes.");
    } else {
      errors.push("Working tree is dirty. Commit/stash changes or pass --allow-dirty.");
    }
  }

  const overlayProblem =
    brandOverlayProblem(options.mode, readBrandMarker(repoRoot) !== undefined) ??
    (options.mode === "prebuild-only" ? null : releaseRepositoryProblem(repoRoot));
  if (overlayProblem !== null) (options.dryRun ? warnings : errors).push(overlayProblem);

  const remotes = yield* inspectGitRemotes(repoRoot, options.upstreamRemote, options.forkRemote);
  const remoteSafety = evaluateRemoteSafety({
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
  errors.push(...remoteSafety.errors);
  warnings.push(...remoteSafety.warnings);

  const outputDirReport = yield* validateIosOutputDir(options.outputDir, {
    repoRoot,
    ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
    ...(overrides?.defaultOutputDir ? { defaultOutputDir: overrides.defaultOutputDir } : {}),
  });
  errors.push(...outputDirReport.errors);

  const iconReport = yield* validatePersonalIconPath(options.iconPath, {
    repoRoot,
    ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
  });
  errors.push(...iconReport.errors);

  const mergedRepoEnv = loadRepoEnv({ baseEnv, repoRoot });
  if (options.keepCloudConfig) {
    errors.push(...keepCloudConfigProblems(mergedRepoEnv));
  } else if (mergedRepoEnv.T3CODE_RELAY_URL?.trim()) {
    warnings.push(
      "Official/repo cloud config detected in .env; stripping cloud vars and setting T3CODE_MOBILE_DISABLE_CLOUD_CONFIG=1 for Tailscale-direct personal TestFlight build (pass --keep-cloud-config only with a self-hosted relay).",
    );
  }

  const ascReport = yield* validateAscCredentials(
    {
      upload: options.upload,
      mode: options.mode,
      uploadMethod: options.uploadMethod,
      ascApiKeyPath: options.ascApiKeyPath,
      ascApiKeyId: options.ascApiKeyId,
      ascApiIssuerId: options.ascApiIssuerId,
    },
    baseEnv,
    {
      repoRoot,
      ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
    },
  );
  errors.push(...ascReport.errors);

  const rawAscAppId =
    options.ascAppId ?? baseEnv.T3CODE_MOBILE_ASC_APP_ID ?? baseEnv.ASC_APP_ID ?? undefined;
  const requiresPersonalAscAppId =
    options.upload &&
    (options.mode === "eas-cloud" ||
      (options.mode === "eas-local" && options.uploadMethod !== "altool"));
  const ascAppIdReport = validatePersonalAscAppId(rawAscAppId, requiresPersonalAscAppId);
  errors.push(...ascAppIdReport.errors);

  const overlayEnv = buildPersonalOverlayEnv({
    options,
    baseEnv: mergedRepoEnv,
    iconMobileRelativePath:
      iconReport.mobileRelativePath ?? "../../assets/personal-hub/hub-ios-1024.png",
  });

  const identityResolution = yield* Effect.try({
    try: () =>
      resolveMobileAppIdentity({
        variant: {
          appName: "T3 Code",
          scheme: "t3code",
          iosBundleIdentifier: "com.t3tools.t3code",
          relyingParty: "clerk.t3.codes",
          hostedAppHost: "app.t3.codes",
        },
        env: overlayEnv as MobileAppConfigEnv,
      }),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.match({
      onFailure: (message) => ({ ok: false as const, message }),
      onSuccess: (value) => ({ ok: true as const, value }),
    }),
  );
  const identity: ResolvedMobileAppIdentity | undefined = identityResolution.ok
    ? identityResolution.value
    : undefined;
  if (!identityResolution.ok) {
    errors.push(identityResolution.message);
  }

  if ((options.mode === "eas-cloud" || options.mode === "eas-local") && identity) {
    if (identity.easProjectId === DEFAULT_EAS_PROJECT_ID) {
      errors.push(
        `--mode ${options.mode} requires a personal --eas-project-id (cannot target upstream EAS project ${DEFAULT_EAS_PROJECT_ID}).`,
      );
    }
    if (identity.expoOwner === DEFAULT_EXPO_OWNER) {
      errors.push(
        `--mode ${options.mode} requires a personal --expo-owner (cannot target upstream Expo owner "${DEFAULT_EXPO_OWNER}").`,
      );
    }
  }

  if (options.mode === "eas-local" || options.mode === "eas-cloud") {
    const explicitBuildNumber = options.buildNumber ?? mergedRepoEnv.T3CODE_MOBILE_BUILD_NUMBER;
    warnings.push(
      formatEasRemoteVersionWarning({
        mode: options.mode,
        explicitBuildNumber,
        ...(identity !== undefined ? { identity } : {}),
      }),
    );
  }

  if (options.mode === "eas-cloud") {
    const easEnvMessage =
      "EAS Cloud workers do NOT receive local shell env vars (T3CODE_MOBILE_PERSONAL_OVERLAY, T3CODE_MOBILE_IOS_BUNDLE_ID, T3CODE_MOBILE_APPLE_TEAM_ID, T3CODE_MOBILE_DISABLE_CLOUD_CONFIG=1, etc.). Configure them in EAS Environment Variables for your personal project and pass --eas-env-configured.";
    if (!options.easEnvConfigured) {
      if (options.dryRun) warnings.push(easEnvMessage);
      else errors.push(easEnvMessage);
    } else {
      warnings.push(
        "Reminder: ensure your EAS Environment Variables match the personal overlay values shown below before cloud workers evaluate app.config.ts.",
      );
    }
  }

  if (outputDirReport.ok && outputDirReport.resolvedPath && identity) {
    const childPathsReport = yield* validateIosOutputChildPaths({
      outputDir: outputDirReport.resolvedPath,
      xcodeName: sanitizeXcodeName(identity.appName),
      repoRoot,
      ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
    });
    errors.push(...childPathsReport.errors);
  }

  if (options.mode === "xcodebuild" && platform !== "darwin") {
    const message = "Local xcodebuild TestFlight builds require macOS with Xcode installed.";
    if (options.dryRun) warnings.push(message);
    else errors.push(message);
  }

  if (!options.dryRun && errors.length === 0) {
    if (options.mode === "xcodebuild") {
      const [hasXcodebuild, hasXcrun] = yield* Effect.all(
        [
          probeCommandExists(mobileDir, "xcodebuild", ["-version"]),
          probeCommandExists(mobileDir, "xcrun", ["--version"]),
        ],
        { concurrency: 2 },
      );
      if (!hasXcodebuild)
        errors.push("Missing `xcodebuild` (install full Xcode from the App Store).");
      if (!hasXcrun) errors.push("Missing `xcrun` (install Xcode Command Line Tools).");
    } else if (options.mode === "eas-local" || options.mode === "eas-cloud") {
      const hasEas = yield* probeCommandExists(mobileDir, "eas", ["--version"]);
      if (!hasEas) errors.push("Missing `eas` CLI (`npm i -g eas-cli`).");
    }
  }

  if (warnings.length > 0) {
    yield* Console.log("Preflight warnings:");
    for (const warning of warnings) {
      yield* Console.log(`  - ${warning}`);
    }
  }

  if (errors.length > 0 || !identity || !outputDirReport.resolvedPath) {
    yield* Console.error("Personal iOS TestFlight preflight failed:");
    for (const error of errors) {
      yield* Console.error(`  - ${error}`);
    }
    return 1;
  }

  const outputDir = outputDirReport.resolvedPath;
  const plannedSteps = planIosTestFlightCommands({
    options,
    identity,
    outputDir,
    asc: ascReport,
    ascAppId: ascAppIdReport.ascAppId,
  });

  yield* Console.log(
    formatOverlaySummary({
      identity,
      outputDir,
      mode: options.mode,
      keepCloudConfig: options.keepCloudConfig,
      upload: options.upload,
      asc: ascReport,
      ascAppId: ascAppIdReport.ascAppId,
    }),
  );
  yield* Console.log("");
  yield* Console.log(
    options.dryRun
      ? "Dry-run command plan (zero side effects; no directories or files written):"
      : "Executing personal iOS TestFlight build plan:",
  );
  for (const step of plannedSteps) {
    yield* Console.log(`  [${step.label}] (cwd: ${step.cwd ?? mobileDir})`);
    yield* Console.log(`    ${formatPlannedCommand(step)}`);
  }

  if (options.dryRun) {
    return 0;
  }

  yield* fs.makeDirectory(outputDir, { recursive: true });
  const preWriteChildCheck = yield* validateIosOutputChildPaths({
    outputDir,
    xcodeName: sanitizeXcodeName(identity.appName),
    repoRoot,
    ...(overrides?.homeDir ? { homeDir: overrides.homeDir } : {}),
  });
  if (!preWriteChildCheck.ok) {
    yield* Console.error("Personal iOS TestFlight output path safety check failed:");
    for (const error of preWriteChildCheck.errors) {
      yield* Console.error(`  - ${error}`);
    }
    return 1;
  }

  if (options.mode === "xcodebuild") {
    const plistPath = path.join(outputDir, "ExportOptions.plist");
    yield* fs.writeFileString(
      plistPath,
      formatExportOptionsPlist({
        teamId: identity.appleTeamId,
        upload: options.upload && options.uploadMethod === "xcodebuild",
      }),
    );
  }

  const runStep = Effect.fn("projectHub.iosTestFlight.runStep")(function* (
    step: PlannedIosTestFlightCommand,
  ) {
    const stepEnv = { ...overlayEnv };
    if (
      step.command === "xcrun" &&
      step.args[0] === "altool" &&
      ascReport.resolvedKeyPath !== undefined
    ) {
      stepEnv.API_PRIVATE_KEYS_DIR = path.dirname(ascReport.resolvedKeyPath);
    }
    if (step.command === "eas" && step.args[0] === "submit") {
      stepEnv.EAS_NO_VCS = "1";
    }
    const stepCwd = step.cwd ?? mobileDir;
    yield* Console.log(`\n==> ${step.label}`);
    const result = yield* runCommandCapture({
      command: step.command,
      args: step.args,
      cwd: stepCwd,
      env: stepEnv,
    });
    if (result.stdout.trim()) yield* Console.log(result.stdout.trimEnd());
    if (result.stderr.trim()) yield* Console.error(result.stderr.trimEnd());
    if (result.exitCode !== 0) {
      yield* Console.error(`Step "${step.label}" failed with exit code ${result.exitCode}.`);
    }
    return result;
  });

  const runIsolatedEasSubmit = Effect.fn("projectHub.iosTestFlight.runIsolatedEasSubmit")(
    function* (
      target:
        | { readonly kind: "id"; readonly buildId: string }
        | { readonly kind: "path"; readonly ipaPath: string },
    ) {
      const ascAppId = ascAppIdReport.ascAppId;
      if (!ascAppId) {
        yield* Console.error("Personal --asc-app-id is required for EAS TestFlight submission.");
        return 1;
      }
      const stagingDir = yield* fs.makeTempDirectory({
        directory: outputDir,
        prefix: "eas-submit-",
      });
      return yield* Effect.gen(function* () {
        const submitFiles = formatPersonalEasSubmitConfig({
          identity,
          ascAppId,
          asc: ascReport,
        });
        yield* fs.writeFileString(
          path.join(stagingDir, "package.json"),
          submitFiles.packageJsonText,
        );
        yield* fs.writeFileString(path.join(stagingDir, "app.json"), submitFiles.appJsonText);
        yield* fs.writeFileString(path.join(stagingDir, "eas.json"), submitFiles.easJsonText);
        const submitResult = yield* runStep({
          label:
            target.kind === "id"
              ? "Submit pinned personal EAS build ID via isolated personal submit profile"
              : "Submit local EAS IPA via isolated personal submit profile",
          command: "eas",
          args: buildEasSubmitArgs({ target }),
          cwd: stagingDir,
        });
        return submitResult.exitCode;
      }).pipe(
        Effect.ensuring(
          fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      );
    },
  );

  if (options.mode === "xcodebuild") {
    const prebuildStep = plannedSteps[0]!;
    const prebuildResult = yield* runStep(prebuildStep);
    if (prebuildResult.exitCode !== 0) return prebuildResult.exitCode;

    const discovered = yield* discoverIosXcodeWorkspace(
      path.join(mobileDir, "ios"),
      sanitizeXcodeName(identity.appName),
    );
    if (!discovered.ok) {
      yield* Console.error(discovered.error);
      return 1;
    }

    const freshExportDir = yield* fs.makeTempDirectory({
      directory: outputDir,
      prefix: "export-",
    });
    const postPrebuildSteps = planIosTestFlightCommands({
      options,
      identity,
      outputDir,
      asc: ascReport,
      ascAppId: ascAppIdReport.ascAppId,
      discoveredWorkspace: discovered.workspace,
      exportDir: freshExportDir,
    });
    for (const step of postPrebuildSteps.slice(1)) {
      let effectiveStep = step;
      if (step.command === "xcrun" && step.args[0] === "altool") {
        const verified = yield* verifySingleExportedIpa({
          exportDir: freshExportDir,
          outputDir,
        });
        if (!verified.ok) {
          yield* Console.error(verified.error);
          return 1;
        }
        effectiveStep = {
          ...step,
          args: step.args.map((arg, index) =>
            step.args[index - 1] === "--file" ? verified.ipaPath : arg,
          ),
        };
      }
      const result = yield* runStep(effectiveStep);
      if (result.exitCode !== 0) return result.exitCode;
      if (
        options.minIosSdk !== undefined &&
        step.command === "xcodebuild" &&
        step.args[step.args.length - 1] === "archive"
      ) {
        yield* Console.log(`\n==> Verify archived app iOS SDK (>= ${options.minIosSdk})`);
        const archivePath = path.join(
          outputDir,
          `${sanitizeXcodeName(identity.appName)}.xcarchive`,
        );
        const sdkCheck = yield* verifyArchivedAppIosSdk({
          archivePath,
          minSdk: options.minIosSdk,
        });
        if (!sdkCheck.ok) {
          for (const problem of sdkCheck.problems) yield* Console.error(`error: ${problem}`);
          return 1;
        }
        yield* Console.log(
          `Archived app iOS SDK verified: ${sdkCheck.sdkVersions.join(", ")} (>= ${options.minIosSdk}).`,
        );
      }
      if (
        options.requirePushEntitlements &&
        step.command === "xcodebuild" &&
        step.args[0] === "-exportArchive"
      ) {
        yield* Console.log("\n==> Verify exported IPA push entitlements");
        const exported = yield* verifySingleExportedIpa({
          exportDir: freshExportDir,
          outputDir,
        });
        if (!exported.ok) {
          yield* Console.error(exported.error);
          return 1;
        }
        const problems = yield* verifyExportedIpaPushEntitlements({
          ipaPath: exported.ipaPath,
          appGroupId: identity.sharingAppGroupId,
        });
        if (problems.length > 0) {
          for (const problem of problems) yield* Console.error(`error: ${problem}`);
          return 1;
        }
        yield* Console.log(
          `Exported IPA is signed with aps-environment production and ${identity.sharingAppGroupId}.`,
        );
      }
    }
  } else if (options.mode === "eas-cloud" && options.upload) {
    const buildResult = yield* runStep(plannedSteps[0]!);
    if (buildResult.exitCode !== 0) return buildResult.exitCode;

    const parsedBuildId = parseEasBuildIdFromJson(buildResult.stdout);
    if (!parsedBuildId) {
      yield* Console.error(
        "Failed to parse build ID from `eas build --json` output; refusing to fall back to `eas submit --latest`.",
      );
      return 1;
    }
    const submitExitCode = yield* runIsolatedEasSubmit({ kind: "id", buildId: parsedBuildId });
    if (submitExitCode !== 0) return submitExitCode;
  } else if (options.mode === "eas-local" && options.upload) {
    const buildResult = yield* runStep(plannedSteps[0]!);
    if (buildResult.exitCode !== 0) return buildResult.exitCode;

    const localEasIpaPath = path.join(outputDir, `${sanitizeXcodeName(identity.appName)}.ipa`);
    const verifiedLocalIpa = yield* verifyRegularIpaFile({
      ipaPath: localEasIpaPath,
      allowedRootDir: outputDir,
    });
    if (!verifiedLocalIpa.ok) {
      yield* Console.error(verifiedLocalIpa.error);
      return 1;
    }
    if (options.uploadMethod === "altool") {
      const altoolStep = plannedSteps[1]!;
      const uploadResult = yield* runStep({
        ...altoolStep,
        args: altoolStep.args.map((arg, index) =>
          altoolStep.args[index - 1] === "--file" ? verifiedLocalIpa.ipaPath : arg,
        ),
      });
      if (uploadResult.exitCode !== 0) return uploadResult.exitCode;
    } else {
      const submitExitCode = yield* runIsolatedEasSubmit({
        kind: "path",
        ipaPath: verifiedLocalIpa.ipaPath,
      });
      if (submitExitCode !== 0) return submitExitCode;
    }
  } else {
    for (const step of plannedSteps) {
      const result = yield* runStep(step);
      if (result.exitCode !== 0) return result.exitCode;
    }
  }

  yield* Console.log(`\nPersonal iOS TestFlight build completed in ${outputDir}.`);
  return 0;
});

const main = Effect.fn("projectHub.buildIosTestFlight.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseBuildIosTestFlightArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatBuildIosTestFlightHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`Error: ${parsed.message}`);
    yield* Console.error("Run with --help for usage.");
    process.exitCode = 2;
    return;
  }
  const code = yield* runBuildIosTestFlight(parsed.options);
  if (code !== 0) {
    process.exitCode = code;
  }
});

if (import.meta.main) {
  main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
