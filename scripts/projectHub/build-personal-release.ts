#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { vitePlusCommand } from "../check-changed-command.ts";
import { loadRepoEnv } from "../lib/public-config.ts";
import {
  buildSanitizedCheckEnv,
  evaluateRemoteSafety,
  formatPlannedCommand,
  inspectGitRemotes,
  isUpstreamRepositorySlug,
  OFFICIAL_T3_APPLE_TEAM_ID,
  OFFICIAL_T3_RELAY_URL,
  PERSONAL_FORK_DEFAULT_REPO,
  resolveRepoRoot,
  runCommandCapture,
  runGitCapture,
  SENSITIVE_CHECK_ENV_VARS,
  T3_CONNECT_ENV_VARS,
  UPSTREAM_REPO_SLUG,
  type PlannedCommand,
} from "./fork-safety.ts";

export type PersonalReleaseTarget = "desktop-dmg" | "devbox-server" | "check";
export type DesktopArch = "arm64" | "x64" | "universal";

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

const VALID_TARGETS: ReadonlySet<string> = new Set<PersonalReleaseTarget>([
  "desktop-dmg",
  "devbox-server",
  "check",
]);

const VALID_ARCHES: ReadonlySet<string> = new Set<DesktopArch>(["arm64", "x64", "universal"]);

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
    "  --base-dir, --home-dir <p> Optional isolated T3CODE_HOME / --base-dir path for staging tests.",
    "  --fork-remote <name>       Private personal fork remote (default: fork).",
    "  --upstream-remote <name>   Read-only upstream remote (default: origin).",
    "  --dry-run                  Run preflight checks and print commands without building.",
    "  --allow-dirty              Allow running with uncommitted working-tree changes.",
    "  --allow-upstream-updater   Allow T3CODE_DESKTOP_UPDATE_REPOSITORY=pingdotgg/t3code.",
    "  --skip-connect-env         Skip warning when .env T3 Connect identifiers are absent.",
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
    if (
      arg === "--target" ||
      arg === "--tag" ||
      arg === "--arch" ||
      arg === "--base-dir" ||
      arg === "--home-dir" ||
      arg === "--fork-remote" ||
      arg === "--upstream-remote"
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
      } else if (arg === "--tag") {
        tag = next.value;
      } else if (arg === "--base-dir" || arg === "--home-dir") {
        baseDir = next.value;
      } else if (arg === "--fork-remote") {
        forkRemote = next.value;
      } else {
        upstreamRemote = next.value;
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
    },
  };
}

export function resolveDesktopRustTargets(arch: DesktopArch): ReadonlyArray<string> {
  if (arch === "universal") return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
  return [arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
}

export function validatePersonalReleaseTag(tag: string | undefined): TagValidationReport {
  if (tag === undefined) {
    return { ok: true, errors: [], warnings: [] };
  }
  const trimmed = tag.trim();
  if (!trimmed || !/^[A-Za-z0-9._-]+$/u.test(trimmed)) {
    return {
      ok: false,
      errors: [
        `Invalid tag "${tag}". Use ASCII letters, digits, ".", "_", or "-" (for example hub-v1.0.0).`,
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

export function evaluateConnectEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly target: PersonalReleaseTarget; readonly skipConnectEnv: boolean },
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
        "T3 Connect public config is absent (.env not configured). Run `cp .env.example .env` before building to enable official T3 Connect, or pass --skip-connect-env for Tailscale/direct-only builds.",
      );
    }
  } else if (missingKeys.length > 0) {
    mode = "partial";
    errors.push(
      `Incomplete T3 Connect config in environment/.env: missing ${missingKeys.join(", ")}. Copy .env.example to .env or clear all four T3CODE_* cloud variables.`,
    );
  } else {
    const relayUrl = env.T3CODE_RELAY_URL?.trim().replace(/\/+$/u, "");
    mode = relayUrl === OFFICIAL_T3_RELAY_URL ? "official-t3-connect" : "custom-relay";
  }

  if (options.target === "desktop-dmg" && mode === "official-t3-connect") {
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

export function evaluateDesktopUpdaterEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowUpstreamUpdater: boolean,
): DesktopUpdaterReport {
  const updateRepo = env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim();
  const githubRepo = env.GITHUB_REPOSITORY?.trim();
  const repository = updateRepo || githubRepo || undefined;
  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  if (repository && isUpstreamRepositorySlug(repository) && !allowUpstreamUpdater) {
    errors.push(
      `Desktop auto-update repository resolves to upstream "${UPSTREAM_REPO_SLUG}". Unset T3CODE_DESKTOP_UPDATE_REPOSITORY/GITHUB_REPOSITORY or point T3CODE_DESKTOP_UPDATE_REPOSITORY=${PERSONAL_FORK_DEFAULT_REPO} so official Nightly releases do not overwrite your personal fork .app.`,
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

export function planPersonalReleaseCommands(
  options: BuildPersonalReleaseOptions,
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
    const unsetEnv = options.allowUpstreamUpdater
      ? undefined
      : (["T3CODE_DESKTOP_UPDATE_REPOSITORY", "GITHUB_REPOSITORY"] as const);
    if (options.arch === "arm64" || options.arch === "x64") {
      return [
        {
          label: `Build macOS ${options.arch} DMG`,
          command: "vp",
          args: ["run", `dist:desktop:dmg:${options.arch}`],
          ...(unsetEnv ? { unsetEnv } : {}),
        },
      ];
    }
    return [
      {
        label: "Build macOS universal DMG",
        command: "node",
        args: [
          "scripts/build-desktop-artifact.ts",
          "--platform",
          "mac",
          "--target",
          "dmg",
          "--arch",
          "universal",
        ],
        ...(unsetEnv ? { unsetEnv } : {}),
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

export function formatTrademarkReminder(): string {
  return [
    "TRADEMARK.md compliance reminder:",
    "  - Private personal use (private bglick13/t3code-project-hub fork on your own devices): OK.",
    "  - Any public fork, shared build, website, npm package, or App Store/TestFlight distribution:",
    '    MUST replace "T3 Code"/"T3 Connect" names, assets/ icons, com.t3tools.t3code, and t3code:// scheme,',
    "    and prominently mark the derivative as unofficial.",
  ].join("\n");
}

export function formatDevboxStatePreservationGuide(baseDir?: string): string {
  const isolatedDir = baseDir ?? "~/.t3-hub-staging";
  return [
    "Devbox state preservation & update guide (per ADR-003 / T-109):",
    "  1. Preserve existing ~/.t3/userdata/{environment-id,statev2.sqlite,secrets} — never reset or wipe them.",
    "  2. Project Hub stores all Hub tables in ~/.t3/userdata/project-hub.sqlite (zero edits to Migrations.ts).",
    "  3. Existing Tailscale routes, T3 Connect cloud-relay-* secrets, and t3code-peer-link sessions survive upgrades/rollbacks with zero re-pairing.",
    `  4. Optional isolated smoke test before switching your live Devbox service:`,
    `     node apps/server/dist/bin.mjs serve --base-dir ${isolatedDir} --port 3779`,
    "  5. Live Devbox restart against existing state: stop the existing t3 service cleanly (never pkill -f),",
    "     then launch `node apps/server/dist/bin.mjs serve` against the Devbox's existing T3CODE_HOME (default ~/.t3).",
  ].join("\n");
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
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const baseEnv = yield* HostProcess.Environment;
  const repoRoot = repoRootOverride ? path.resolve(repoRootOverride) : yield* resolveRepoRoot();

  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  const statusResult = yield* runGitCapture(repoRoot, ["status", "--porcelain"]);
  const isDirty = statusResult.exitCode === 0 && statusResult.stdout.trim().length > 0;
  if (isDirty) {
    if (options.allowDirty || options.dryRun) {
      warnings.push("Working tree has uncommitted changes.");
    } else {
      errors.push("Working tree is dirty. Commit/stash changes or pass --allow-dirty.");
    }
  }

  const remotes = yield* inspectGitRemotes(repoRoot, options.upstreamRemote, options.forkRemote);
  const remoteSafety = evaluateRemoteSafety({
    upstreamRemote: options.upstreamRemote,
    upstreamFetchUrl: remotes.upstreamFetchUrl,
    upstreamPushUrl: remotes.upstreamPushUrl,
    forkRemote: options.forkRemote,
    forkPushUrl: remotes.forkPushUrl,
    requireForkRemote: true,
  });
  errors.push(...remoteSafety.errors);
  warnings.push(...remoteSafety.warnings);

  const tagReport = validatePersonalReleaseTag(options.tag);
  errors.push(...tagReport.errors);
  warnings.push(...tagReport.warnings);

  const mergedRepoEnv = loadRepoEnv({ baseEnv, repoRoot });
  const connectReport = evaluateConnectEnv(mergedRepoEnv, {
    target: options.target,
    skipConnectEnv: options.skipConnectEnv,
  });
  errors.push(...connectReport.errors);
  warnings.push(...connectReport.warnings);

  if (options.target === "desktop-dmg" || options.target === "check") {
    const updaterReport = evaluateDesktopUpdaterEnv(baseEnv, options.allowUpstreamUpdater);
    if (options.target === "desktop-dmg") {
      errors.push(...updaterReport.errors);
    } else {
      warnings.push(...updaterReport.errors);
    }
    warnings.push(...updaterReport.warnings);
  }

  if (options.target === "desktop-dmg") {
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

  const planned = planPersonalReleaseCommands(options);

  yield* Console.log("build-personal-release preflight");
  yield* Console.log(`  target:        ${options.target}`);
  if (options.target === "desktop-dmg") {
    yield* Console.log(`  arch:          ${options.arch}`);
  }
  if (options.tag) {
    yield* Console.log(`  tag:           ${options.tag}`);
  }
  yield* Console.log(`  working tree:  ${isDirty ? "DIRTY" : "CLEAN"}`);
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

  yield* Console.log("Planned commands:");
  for (const step of planned) {
    yield* Console.log(`  $ ${formatPlannedCommand(step)}`);
  }

  if (options.target === "devbox-server" || options.target === "check") {
    yield* Console.log("");
    yield* Console.log(formatDevboxStatePreservationGuide(options.baseDir));
  }

  if (options.dryRun) {
    return true;
  }

  for (const step of planned) {
    yield* Console.log(`\n> ${formatPlannedCommand(step)}`);
    const [command, commandArgs] =
      step.command === "vp" ? vitePlusCommand(step.args, platform) : [step.command, [...step.args]];
    const env = step.unsetEnv ? buildSanitizedCheckEnv(baseEnv, step.unsetEnv) : undefined;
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
    yield* Console.log("");
    yield* Console.log(`Next step to record milestone tag on your private fork:`);
    yield* Console.log(`  git tag -a ${options.tag} -m "Personal fork milestone ${options.tag}"`);
    yield* Console.log(`  git push ${options.forkRemote} ${options.tag}`);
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
