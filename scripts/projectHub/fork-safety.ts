import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const UPSTREAM_REPO_SLUG = "pingdotgg/t3code";
export const PERSONAL_FORK_DEFAULT_REPO = "bglick13/t3code-project-hub";
export const OFFICIAL_T3_RELAY_URL = "https://relay.t3.codes";
export const OFFICIAL_T3_APPLE_TEAM_ID = "ARK85ZXQ4Z";

export const SENSITIVE_CHECK_ENV_VARS = [
  "T3CODE_PORT",
  "T3CODE_DEV_AUTH_TOKEN",
  "VITE_DEV_SERVER_URL",
] as const;

export const T3_CONNECT_ENV_VARS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

export interface PlannedCommand {
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly unsetEnv?: ReadonlyArray<string>;
}

export interface RemoteSafetyInput {
  readonly upstreamRemote: string;
  readonly upstreamFetchUrl: string | undefined;
  readonly upstreamPushUrl: string | undefined;
  readonly forkRemote: string;
  readonly forkPushUrl: string | undefined;
  readonly requireForkRemote: boolean;
}

export interface RemoteSafetyReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const UPSTREAM_URL_PATTERN =
  /^(?:(?:https?|ssh|git):\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:)pingdotgg\/t3code(?:\.git)?\/?$/iu;

export function isUpstreamRepositoryUrl(rawUrl: string): boolean {
  return UPSTREAM_URL_PATTERN.test(rawUrl.trim());
}

export function isUpstreamRepositorySlug(rawSlug: string): boolean {
  const normalized = rawSlug
    .trim()
    .replace(/\.git$/iu, "")
    .toLowerCase();
  return normalized === UPSTREAM_REPO_SLUG;
}

export function evaluateRemoteSafety(input: RemoteSafetyInput): RemoteSafetyReport {
  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  const upstreamRemote = input.upstreamRemote.trim();
  const forkRemote = input.forkRemote.trim();
  const upstreamFetchUrl = input.upstreamFetchUrl?.trim();
  const upstreamPushUrl = input.upstreamPushUrl?.trim();
  const forkPushUrl = input.forkPushUrl?.trim();

  if (upstreamPushUrl !== "DISABLED") {
    errors.push(
      `Upstream remote "${upstreamRemote}" pushurl must be "DISABLED" (found ${upstreamPushUrl ? JSON.stringify(upstreamPushUrl) : "unset"}). Fix with: git remote set-url --push ${upstreamRemote} DISABLED`,
    );
  }

  if (forkRemote === upstreamRemote) {
    errors.push(
      `Fork remote "${forkRemote}" must be distinct from upstream remote "${upstreamRemote}".`,
    );
  }

  if (forkPushUrl && isUpstreamRepositoryUrl(forkPushUrl)) {
    errors.push(
      `Refusing to target upstream repository ${UPSTREAM_REPO_SLUG} via remote "${forkRemote}" (${forkPushUrl}). Point "${forkRemote}" at your private fork (for example https://github.com/${PERSONAL_FORK_DEFAULT_REPO}.git).`,
    );
  }

  if (input.requireForkRemote && !forkPushUrl) {
    errors.push(
      `Fork remote "${forkRemote}" is not configured. Add it with: git remote add ${forkRemote} https://github.com/${PERSONAL_FORK_DEFAULT_REPO}.git`,
    );
  }

  if (upstreamFetchUrl && !isUpstreamRepositoryUrl(upstreamFetchUrl)) {
    warnings.push(
      `Upstream remote "${upstreamRemote}" fetch URL (${upstreamFetchUrl}) does not match ${UPSTREAM_REPO_SLUG}.`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export function buildSanitizedCheckEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraUnset: ReadonlyArray<string> = [],
): Record<string, string> {
  const blocked = new Set<string>([...SENSITIVE_CHECK_ENV_VARS, ...extraUnset]);
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !blocked.has(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=,@+-]+$/u.test(arg) ? arg : JSON.stringify(arg);
}

export function formatPlannedCommand(step: PlannedCommand): string {
  const unsetPrefix =
    step.unsetEnv && step.unsetEnv.length > 0
      ? ["env", ...step.unsetEnv.flatMap((name) => ["-u", name])]
      : [];
  return [...unsetPrefix, step.command, ...step.args].map(shellQuote).join(" ");
}

export const resolveRepoRoot = Effect.fn("projectHub.resolveRepoRoot")(function* () {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL("../..", import.meta.url));
});

const collectStreamText = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  Stream.mkString(Stream.decodeText(stream));

export const runCommandCapture = Effect.fn("projectHub.runCommandCapture")(function* (options: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(options.command, [...options.args], {
          cwd: options.cwd,
          ...(options.env ? { env: options.env, extendEnv: false } : { extendEnv: true }),
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectStreamText(handle.stdout), collectStreamText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout, stderr } satisfies CommandResult;
    }),
  );
});

export const runGitCapture = Effect.fn("projectHub.runGitCapture")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  return yield* runCommandCapture({
    command: "git",
    args: ["-c", "core.quotePath=false", ...args],
    cwd,
  });
});

export const inspectGitRemotes = Effect.fn("projectHub.inspectGitRemotes")(function* (
  cwd: string,
  upstreamRemote: string,
  forkRemote: string,
) {
  const [upstreamFetch, upstreamPush, forkPush] = yield* Effect.all(
    [
      runGitCapture(cwd, ["remote", "get-url", upstreamRemote]),
      runGitCapture(cwd, ["remote", "get-url", "--push", upstreamRemote]),
      runGitCapture(cwd, ["remote", "get-url", "--push", forkRemote]),
    ],
    { concurrency: 3 },
  );

  return {
    upstreamFetchUrl: upstreamFetch.exitCode === 0 ? upstreamFetch.stdout.trim() : undefined,
    upstreamPushUrl: upstreamPush.exitCode === 0 ? upstreamPush.stdout.trim() : undefined,
    forkPushUrl: forkPush.exitCode === 0 ? forkPush.stdout.trim() : undefined,
  };
});
