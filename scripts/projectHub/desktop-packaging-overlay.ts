import {
  isBareOwnerRepoSlug,
  isUpstreamRepositorySlug,
  isUpstreamRepositoryUrl,
  PERSONAL_FORK_DEFAULT_REPO,
  UPSTREAM_REPO_SLUG,
} from "./fork-safety.ts";

export const PERSONAL_COEXIST_APP_ID = "com.bglick13.t3code.projecthub";
export const PERSONAL_COEXIST_PRODUCT_NAME = "T3 Project Hub";
export const PERSONAL_COEXIST_USER_DATA_DIR = "t3code-project-hub";
export const PERSONAL_COEXIST_DEFAULT_BASE_DIR = "~/.t3-project-hub";
export const PERSONAL_COEXIST_URL_SCHEME = "t3code-hub";

export const PERSONAL_DESKTOP_OVERLAY_ENV_VARS = [
  "T3CODE_DESKTOP_COEXIST",
  "T3CODE_DESKTOP_APP_ID",
  "T3CODE_DESKTOP_PRODUCT_NAME",
  "T3CODE_DESKTOP_USER_DATA_DIR",
  "T3CODE_DESKTOP_DEFAULT_BASE_DIR",
  "T3CODE_DESKTOP_URL_SCHEME",
  "T3CODE_DESKTOP_EXTRA_URL_SCHEMES",
  "T3CODE_DESKTOP_DISABLE_AUTO_UPDATE",
] as const;

export type PersonalDesktopOverlayMode = "coexist" | "replace";

export interface PersonalDesktopRuntimeOverlay {
  readonly mode: PersonalDesktopOverlayMode;
  readonly productName?: string;
  readonly userDataDir?: string;
  readonly defaultBaseDir?: string;
  readonly urlScheme?: string;
  /** The other schemes the package registers, so the app accepts links on all of them. */
  readonly extraUrlSchemes?: ReadonlyArray<string>;
  readonly disableAutoUpdate?: boolean;
}

export interface PersonalDesktopBuildOverlay {
  readonly mode?: PersonalDesktopOverlayMode;
  readonly appId?: string;
  readonly productName?: string;
  readonly artifactName?: string;
  readonly urlScheme?: string;
  /** Every scheme the OS should route here; `urlScheme` (first) is the one the app produces. */
  readonly urlSchemes?: ReadonlyArray<string>;
  readonly disableAutoUpdate: boolean;
  readonly runtimeOverlay?: PersonalDesktopRuntimeOverlay;
}

export interface DesktopOverlayValidationReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/u;
const FORBIDDEN_PRODUCT_NAME_CHARS = /[/\\:*?"<>|]/u;
// Keep in sync with the app-link parsers in packages/shared (promptLinks, remote, codexAuthHandoff).
const URL_SCHEME_PATTERN = /^(?:t3code(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?|projecthub)$/u;
const OFFICIAL_ELECTRON_USER_DATA_NAMES: ReadonlySet<string> = new Set([
  "t3code-v2",
  "t3code-dev",
  "t3code",
  "t3 code (alpha)",
  "t3 code (dev)",
]);

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseStrictOptionalBoolean(
  envVarName: string,
  value: string | undefined,
): boolean | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const normalized = trimmed.toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  throw new Error(
    `Invalid ${envVarName} value "${value}". Expected one of: 1, true, yes, 0, false, no.`,
  );
}

export function isOfficialDesktopAppId(rawValue: string): boolean {
  const normalized = rawValue.trim().toLowerCase();
  return normalized === "com.t3tools.t3code" || normalized.startsWith("com.t3tools.t3code.");
}

export function isOfficialDesktopUrlScheme(rawValue: string): boolean {
  const normalized = rawValue.trim().toLowerCase();
  return normalized === "t3code" || normalized === "t3code-dev";
}

function isOfficialDesktopProductName(rawValue: string): boolean {
  const normalized = rawValue.trim().replace(/\s+/gu, " ").toLowerCase();
  return normalized === "t3 code" || /^t3 code \((?:beta|nightly|alpha|dev)\)$/u.test(normalized);
}

function normalizeSlashPath(rawValue: string): string {
  const slashed = rawValue.trim().replaceAll("\\", "/");
  const isTilde = slashed === "~" || slashed.startsWith("~/");
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/u.exec(slashed);
  const isRootAbsolute = !driveMatch && slashed.startsWith("/");
  const body = isTilde
    ? slashed.slice(2)
    : driveMatch
      ? (driveMatch[2] ?? "")
      : isRootAbsolute
        ? slashed.slice(1)
        : slashed;
  const segments: Array<string> = [];
  for (const segment of body.split("/")) {
    if (!segment || segment === ".") continue;
    segments.push(segment);
  }
  if (isTilde) {
    return segments.length > 0 ? `~/${segments.join("/")}` : "~";
  }
  if (driveMatch) {
    return `${driveMatch[1]}/${segments.join("/")}`;
  }
  if (isRootAbsolute) {
    return `/${segments.join("/")}`;
  }
  return segments.join("/");
}

function isSameOrSubSlashPath(candidate: string, forbiddenRoot: string): boolean {
  const normalizedCandidate = candidate.toLowerCase();
  const normalizedRoot = forbiddenRoot.toLowerCase();
  return (
    normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

export function matchesOfficialElectronUserDataDir(
  rawValue: string,
  options?: {
    readonly homeDir?: string | undefined;
    readonly appDataDirectory?: string | undefined;
  },
): boolean {
  const normalized = normalizeSlashPath(rawValue);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();

  // Relative profile path (resolved under Electron's appData directory).
  const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  const isTilde = normalized === "~" || normalized.startsWith("~/");
  if (!isAbsolute && !isTilde) {
    const firstSegment = lower.split("/")[0];
    return firstSegment !== undefined && OFFICIAL_ELECTRON_USER_DATA_NAMES.has(firstSegment);
  }

  const candidatePaths = new Set<string>([lower]);
  if (isTilde && options?.homeDir?.trim()) {
    const normalizedHome = normalizeSlashPath(options.homeDir).replace(/\/+$/u, "");
    const tail = normalized === "~" ? "" : normalized.slice(2);
    candidatePaths.add((tail ? `${normalizedHome}/${tail}` : normalizedHome).toLowerCase());
  }

  const forbiddenBases: Array<string> = [];
  if (options?.appDataDirectory?.trim()) {
    forbiddenBases.push(normalizeSlashPath(options.appDataDirectory).replace(/\/+$/u, ""));
  }
  if (options?.homeDir?.trim()) {
    const normalizedHome = normalizeSlashPath(options.homeDir).replace(/\/+$/u, "");
    forbiddenBases.push(
      `${normalizedHome}/Library/Application Support`,
      `${normalizedHome}/.config`,
      `${normalizedHome}/AppData/Roaming`,
    );
  }

  for (const candidate of candidatePaths) {
    for (const base of forbiddenBases) {
      for (const officialName of OFFICIAL_ELECTRON_USER_DATA_NAMES) {
        if (isSameOrSubSlashPath(candidate, `${base}/${officialName}`)) {
          return true;
        }
      }
    }

    // Match standard macOS/Linux/Windows Electron profile locations even when homeDir is omitted.
    const wellKnownMatch =
      /^(?:~\/library\/application support\/|~\/\.config\/|~\/appdata\/roaming\/|\/users\/[^/]+\/library\/application support\/|\/home\/[^/]+\/\.config\/|[a-z]:\/users\/[^/]+\/appdata\/roaming\/)([^/]+)(?:\/|$)/u.exec(
        candidate,
      );
    if (wellKnownMatch?.[1] && OFFICIAL_ELECTRON_USER_DATA_NAMES.has(wellKnownMatch[1])) {
      return true;
    }
  }

  return false;
}

export function validateDesktopAppId(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || hasControlChar(trimmed) || !APP_ID_PATTERN.test(trimmed)) {
    return `Invalid desktop appId "${rawValue}". Expected a reverse-DNS bundle identifier such as "${PERSONAL_COEXIST_APP_ID}".`;
  }
  return undefined;
}

export function validateDesktopProductName(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (
    !trimmed ||
    trimmed.length > 80 ||
    hasControlChar(trimmed) ||
    FORBIDDEN_PRODUCT_NAME_CHARS.test(trimmed)
  ) {
    return `Invalid desktop productName "${rawValue}". Must be 1-80 printable characters without path separators or reserved filename characters.`;
  }
  return undefined;
}

export function validateDesktopUserDataDir(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || hasControlChar(trimmed)) {
    return `Invalid desktop userDataDir "${rawValue}". Must be a non-empty directory name or absolute path without control characters.`;
  }
  const slashed = trimmed.replaceAll("\\", "/");
  const segments = slashed.split("/");
  if (segments.some((segment) => segment === "..")) {
    return `Invalid desktop userDataDir "${rawValue}". Directory traversal ("..") is not permitted.`;
  }
  const normalized = normalizeSlashPath(trimmed);
  if (!normalized || normalized === "/" || normalized === "~") {
    return `Invalid desktop userDataDir "${rawValue}". Must resolve to a dedicated profile directory.`;
  }
  return undefined;
}

export function matchesOfficialDefaultBaseDir(
  rawValue: string,
  homeDir?: string | undefined,
): boolean {
  const normalized = normalizeSlashPath(rawValue);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  const isTilde = normalized === "~" || normalized.startsWith("~/");
  if (
    lower === "~/.t3" ||
    lower.startsWith("~/.t3/") ||
    (!isAbsolute && !isTilde && (lower === ".t3" || lower.startsWith(".t3/")))
  ) {
    return true;
  }
  if (homeDir?.trim()) {
    const normalizedHome = normalizeSlashPath(homeDir).replace(/\/+$/u, "");
    const candidate =
      normalized === "~"
        ? normalizedHome
        : normalized.startsWith("~/")
          ? `${normalizedHome}/${normalized.slice(2)}`
          : !isAbsolute
            ? `${normalizedHome}/${normalized}`
            : normalized;
    if (isSameOrSubSlashPath(candidate, `${normalizedHome}/.t3`)) {
      return true;
    }
  }
  return false;
}

export function validateDesktopDefaultBaseDir(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || hasControlChar(trimmed)) {
    return `Invalid desktop defaultBaseDir "${rawValue}". Must be a non-empty path without control characters.`;
  }
  if (
    trimmed.startsWith("~") &&
    trimmed !== "~" &&
    !trimmed.startsWith("~/") &&
    !trimmed.startsWith("~\\")
  ) {
    return `Invalid desktop defaultBaseDir "${rawValue}". Unsupported tilde user syntax; use "~/<dir>" or an absolute path.`;
  }
  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.split("/").some((segment) => segment === "..")) {
    return `Invalid desktop defaultBaseDir "${rawValue}". Directory traversal ("..") is not permitted.`;
  }
  const normalized = normalizeSlashPath(trimmed);
  if (!normalized || normalized === "/" || normalized === "~") {
    return `Invalid desktop defaultBaseDir "${rawValue}". Must resolve to a dedicated base directory.`;
  }
  return undefined;
}

export function validateDesktopUrlScheme(rawValue: string): string | undefined {
  const trimmed = rawValue.trim().toLowerCase();
  if (!trimmed || hasControlChar(trimmed) || !URL_SCHEME_PATTERN.test(trimmed)) {
    return `Invalid desktop urlScheme "${rawValue}". Expected "projecthub" or a lowercase t3code-* scheme such as "${PERSONAL_COEXIST_URL_SCHEME}".`;
  }
  return undefined;
}

export function formatPersonalArtifactName(productName: string): string {
  const slug = productName
    .trim()
    .replace(/[^A-Za-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return `${slug || "T3-Code"}-\${version}-\${arch}.\${ext}`;
}

function validateNonOfficialUpdateFeed(env: Readonly<Record<string, string | undefined>>): void {
  const rawRepo = (
    env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
    env.GITHUB_REPOSITORY?.trim() ||
    ""
  ).trim();
  if (!rawRepo) {
    throw new Error(
      `Personal desktop overlay cannot enable auto-updates without a validated non-official update feed. Set T3CODE_DESKTOP_UPDATE_REPOSITORY=${PERSONAL_FORK_DEFAULT_REPO} or leave T3CODE_DESKTOP_DISABLE_AUTO_UPDATE enabled.`,
    );
  }
  if (isUpstreamRepositorySlug(rawRepo) || isUpstreamRepositoryUrl(rawRepo)) {
    throw new Error(
      `Personal desktop overlay cannot enable auto-updates against official upstream repository "${UPSTREAM_REPO_SLUG}". Set T3CODE_DESKTOP_UPDATE_REPOSITORY to your private fork or keep T3CODE_DESKTOP_DISABLE_AUTO_UPDATE=1.`,
    );
  }
  if (!isBareOwnerRepoSlug(rawRepo)) {
    throw new Error(
      `Invalid desktop auto-update repository "${rawRepo}". Expected a bare non-official "owner/repo" slug such as "${PERSONAL_FORK_DEFAULT_REPO}".`,
    );
  }
}

export function resolvePersonalDesktopBuildOverlay(
  env: Readonly<Record<string, string | undefined>>,
): PersonalDesktopBuildOverlay | undefined {
  const appId = env.T3CODE_DESKTOP_APP_ID?.trim() || undefined;
  const productName = env.T3CODE_DESKTOP_PRODUCT_NAME?.trim() || undefined;
  const userDataDir = env.T3CODE_DESKTOP_USER_DATA_DIR?.trim() || undefined;
  const defaultBaseDir = env.T3CODE_DESKTOP_DEFAULT_BASE_DIR?.trim() || undefined;
  const rawUrlScheme = env.T3CODE_DESKTOP_URL_SCHEME?.trim() || undefined;
  const extraUrlSchemes = (env.T3CODE_DESKTOP_EXTRA_URL_SCHEMES ?? "")
    .split(",")
    .map((scheme) => scheme.trim().toLowerCase())
    .filter((scheme) => scheme.length > 0);
  const explicitCoexist = parseStrictOptionalBoolean(
    "T3CODE_DESKTOP_COEXIST",
    env.T3CODE_DESKTOP_COEXIST,
  );
  const explicitDisableAutoUpdate = parseStrictOptionalBoolean(
    "T3CODE_DESKTOP_DISABLE_AUTO_UPDATE",
    env.T3CODE_DESKTOP_DISABLE_AUTO_UPDATE,
  );

  const hasIdentityOverlay = Boolean(
    appId || productName || userDataDir || defaultBaseDir || rawUrlScheme || extraUrlSchemes.length,
  );
  // T3CODE_DESKTOP_COEXIST=0 with an identity is a rebranded build that replaces Nightly in place.
  const isReplaceIdentity = explicitCoexist === false && hasIdentityOverlay;
  const isCoexist = !isReplaceIdentity && (explicitCoexist === true || hasIdentityOverlay);
  if (!isCoexist && !isReplaceIdentity && explicitDisableAutoUpdate !== true) {
    return undefined;
  }
  if (extraUrlSchemes.length > 0 && !rawUrlScheme) {
    throw new Error(
      "T3CODE_DESKTOP_EXTRA_URL_SCHEMES needs T3CODE_DESKTOP_URL_SCHEME, the scheme the app produces.",
    );
  }
  const schemeErrors = extraUrlSchemes.flatMap((scheme) => {
    const err = validateDesktopUrlScheme(scheme);
    if (err) return [err];
    return isCoexist && isOfficialDesktopUrlScheme(scheme)
      ? [`Coexistence build cannot claim official URL scheme "${scheme}".`]
      : [];
  });
  if (schemeErrors.length > 0) throw new Error(schemeErrors.join(" "));

  // Any personal overlay defaults to auto-update disabled unless explicitly opted into a validated non-official feed.
  let disableAutoUpdate = true;
  if (explicitDisableAutoUpdate === false) {
    validateNonOfficialUpdateFeed(env);
    disableAutoUpdate = false;
  }

  if (isReplaceIdentity) {
    const report = evaluateReplaceIdentityOverlay({
      appId,
      productName,
      userDataDir,
      defaultBaseDir,
      urlScheme: rawUrlScheme,
    });
    if (!report.ok) {
      throw new Error(report.errors.join(" "));
    }
    const urlScheme = rawUrlScheme?.toLowerCase();
    return {
      mode: "replace",
      appId: appId!,
      productName: productName!,
      artifactName: formatPersonalArtifactName(productName!),
      ...(urlScheme ? { urlScheme, urlSchemes: [urlScheme, ...extraUrlSchemes] } : {}),
      disableAutoUpdate,
      runtimeOverlay: {
        mode: "replace",
        productName: productName!,
        ...(urlScheme ? { urlScheme } : {}),
        ...(extraUrlSchemes.length > 0 ? { extraUrlSchemes } : {}),
        ...(disableAutoUpdate ? { disableAutoUpdate: true } : {}),
      },
    };
  }

  if (!isCoexist) {
    return {
      mode: "replace",
      disableAutoUpdate: true,
      runtimeOverlay: {
        mode: "replace",
        disableAutoUpdate: true,
      },
    };
  }

  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || undefined;
  const report = evaluatePersonalDesktopOverlay({
    appId,
    productName,
    userDataDir,
    defaultBaseDir,
    urlScheme: rawUrlScheme,
    coexist: true,
    homeDir,
  });
  if (!report.ok) {
    throw new Error(report.errors.join(" "));
  }

  const urlScheme = rawUrlScheme!.toLowerCase();
  const runtimeOverlay: PersonalDesktopRuntimeOverlay = {
    mode: "coexist",
    productName: productName!,
    userDataDir: userDataDir!,
    defaultBaseDir: defaultBaseDir!,
    urlScheme,
    ...(extraUrlSchemes.length > 0 ? { extraUrlSchemes } : {}),
    ...(disableAutoUpdate ? { disableAutoUpdate: true } : {}),
  };

  return {
    mode: "coexist",
    appId: appId!,
    productName: productName!,
    artifactName: formatPersonalArtifactName(productName!),
    urlScheme,
    urlSchemes: [urlScheme, ...extraUrlSchemes],
    disableAutoUpdate,
    runtimeOverlay,
  };
}

/** A rebranded replacement: its own bundle ID and name, upstream's state directories. */
export function evaluateReplaceIdentityOverlay(input: {
  readonly appId?: string | undefined;
  readonly productName?: string | undefined;
  readonly userDataDir?: string | undefined;
  readonly defaultBaseDir?: string | undefined;
  readonly urlScheme?: string | undefined;
}): DesktopOverlayValidationReport {
  const errors: Array<string> = [];
  if (!input.appId) {
    errors.push("A rebranded replace build requires T3CODE_DESKTOP_APP_ID.");
  } else {
    const err = validateDesktopAppId(input.appId);
    if (err) errors.push(err);
    else if (isOfficialDesktopAppId(input.appId)) {
      errors.push(
        `A rebranded build cannot reuse official bundle identifier "${input.appId.trim()}".`,
      );
    }
  }
  if (!input.productName) {
    errors.push("A rebranded replace build requires T3CODE_DESKTOP_PRODUCT_NAME.");
  } else {
    const err = validateDesktopProductName(input.productName);
    if (err) errors.push(err);
    else if (isOfficialDesktopProductName(input.productName)) {
      errors.push(
        `A rebranded build cannot reuse official product name "${input.productName.trim()}".`,
      );
    }
  }
  if (input.userDataDir || input.defaultBaseDir) {
    errors.push(
      "A replace build shares upstream state, so it cannot set T3CODE_DESKTOP_USER_DATA_DIR or T3CODE_DESKTOP_DEFAULT_BASE_DIR. Set T3CODE_DESKTOP_COEXIST=1 to isolate it instead.",
    );
  }
  if (input.urlScheme) {
    const err = validateDesktopUrlScheme(input.urlScheme);
    if (err) errors.push(err);
  }
  return { ok: errors.length === 0, errors, warnings: [] };
}

export function evaluatePersonalDesktopOverlay(input: {
  readonly appId?: string | undefined;
  readonly productName?: string | undefined;
  readonly userDataDir?: string | undefined;
  readonly defaultBaseDir?: string | undefined;
  readonly urlScheme?: string | undefined;
  readonly coexist: boolean;
  readonly homeDir?: string | undefined;
  readonly appDataDirectory?: string | undefined;
}): DesktopOverlayValidationReport {
  const errors: Array<string> = [];
  const warnings: Array<string> = [];
  const hasIdentityOverlay = Boolean(
    input.appId?.trim() ||
    input.productName?.trim() ||
    input.userDataDir?.trim() ||
    input.defaultBaseDir?.trim() ||
    input.urlScheme?.trim(),
  );
  const enforceCoexist = input.coexist || hasIdentityOverlay;

  if (input.appId !== undefined) {
    const err = validateDesktopAppId(input.appId);
    if (err) {
      errors.push(err);
    } else if (enforceCoexist && isOfficialDesktopAppId(input.appId)) {
      errors.push(
        `Coexistence build cannot reuse official bundle identifier "${input.appId.trim()}". Pick a distinct bundle ID such as "${PERSONAL_COEXIST_APP_ID}".`,
      );
    }
  } else if (enforceCoexist) {
    errors.push(
      `Coexistence personal overlay requires T3CODE_DESKTOP_APP_ID (for example "${PERSONAL_COEXIST_APP_ID}") to avoid macOS bundle ID collisions with com.t3tools.t3code.`,
    );
  }
  if (input.productName !== undefined) {
    const err = validateDesktopProductName(input.productName);
    if (err) {
      errors.push(err);
    } else if (enforceCoexist && isOfficialDesktopProductName(input.productName)) {
      errors.push(
        `Coexistence build cannot reuse official product name "${input.productName.trim()}". Pick a distinct name such as "${PERSONAL_COEXIST_PRODUCT_NAME}".`,
      );
    }
  } else if (enforceCoexist) {
    errors.push(
      `Coexistence personal overlay requires T3CODE_DESKTOP_PRODUCT_NAME (for example "${PERSONAL_COEXIST_PRODUCT_NAME}") to stay distinct from official T3 Code.`,
    );
  }
  if (input.userDataDir !== undefined) {
    const err = validateDesktopUserDataDir(input.userDataDir);
    if (err) {
      errors.push(err);
    } else if (
      enforceCoexist &&
      matchesOfficialElectronUserDataDir(input.userDataDir, {
        homeDir: input.homeDir,
        appDataDirectory: input.appDataDirectory,
      })
    ) {
      errors.push(
        `Coexistence build cannot reuse upstream Electron userData directory "${input.userDataDir.trim()}". Pick a distinct name such as "${PERSONAL_COEXIST_USER_DATA_DIR}".`,
      );
    }
  } else if (enforceCoexist) {
    errors.push(
      `Coexistence personal overlay requires T3CODE_DESKTOP_USER_DATA_DIR (for example "${PERSONAL_COEXIST_USER_DATA_DIR}") to stay isolated from official Electron profiles.`,
    );
  }
  if (input.defaultBaseDir !== undefined) {
    const err = validateDesktopDefaultBaseDir(input.defaultBaseDir);
    if (err) {
      errors.push(err);
    } else if (
      enforceCoexist &&
      matchesOfficialDefaultBaseDir(input.defaultBaseDir, input.homeDir)
    ) {
      errors.push(
        `Coexistence build cannot reuse official base directory "${input.defaultBaseDir.trim()}". Pick a distinct directory such as "${PERSONAL_COEXIST_DEFAULT_BASE_DIR}".`,
      );
    }
  } else if (enforceCoexist) {
    errors.push(
      `Coexistence personal overlay requires T3CODE_DESKTOP_DEFAULT_BASE_DIR (for example "${PERSONAL_COEXIST_DEFAULT_BASE_DIR}") to stay isolated from live ~/.t3/userdata.`,
    );
  }
  if (input.urlScheme !== undefined) {
    const err = validateDesktopUrlScheme(input.urlScheme);
    if (err) {
      errors.push(err);
    } else if (enforceCoexist && isOfficialDesktopUrlScheme(input.urlScheme)) {
      errors.push(
        `Coexistence build cannot reuse official URL scheme "${input.urlScheme.trim()}". Pick a distinct scheme such as "${PERSONAL_COEXIST_URL_SCHEME}".`,
      );
    }
  } else if (enforceCoexist) {
    errors.push(
      `Coexistence personal overlay requires T3CODE_DESKTOP_URL_SCHEME (for example "${PERSONAL_COEXIST_URL_SCHEME}") to avoid Launch Services collisions with t3code://.`,
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}
