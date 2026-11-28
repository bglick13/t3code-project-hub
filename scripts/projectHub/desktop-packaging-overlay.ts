export const PERSONAL_COEXIST_APP_ID = "com.bglick13.t3code.projecthub";
export const PERSONAL_COEXIST_PRODUCT_NAME = "T3 Project Hub";
export const PERSONAL_COEXIST_USER_DATA_DIR = "t3code-project-hub";
export const PERSONAL_COEXIST_DEFAULT_BASE_DIR = "~/.t3-project-hub";

export const PERSONAL_DESKTOP_OVERLAY_ENV_VARS = [
  "T3CODE_DESKTOP_APP_ID",
  "T3CODE_DESKTOP_PRODUCT_NAME",
  "T3CODE_DESKTOP_USER_DATA_DIR",
  "T3CODE_DESKTOP_DEFAULT_BASE_DIR",
  "T3CODE_DESKTOP_DISABLE_AUTO_UPDATE",
] as const;

export interface PersonalDesktopRuntimeOverlay {
  readonly productName?: string;
  readonly userDataDir?: string;
  readonly defaultBaseDir?: string;
  readonly disableAutoUpdate?: boolean;
}

export interface PersonalDesktopBuildOverlay {
  readonly appId?: string;
  readonly productName?: string;
  readonly artifactName?: string;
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

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseOptionalFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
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
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..")) {
    return `Invalid desktop userDataDir "${rawValue}". Directory traversal ("..") is not permitted.`;
  }
  return undefined;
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
  return undefined;
}

export function formatPersonalArtifactName(productName: string): string {
  const slug = productName
    .trim()
    .replace(/[^A-Za-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return `${slug || "T3-Code"}-\${version}-\${arch}.\${ext}`;
}

export function resolvePersonalDesktopBuildOverlay(
  env: Readonly<Record<string, string | undefined>>,
): PersonalDesktopBuildOverlay | undefined {
  const appId = env.T3CODE_DESKTOP_APP_ID?.trim() || undefined;
  const productName = env.T3CODE_DESKTOP_PRODUCT_NAME?.trim() || undefined;
  const userDataDir = env.T3CODE_DESKTOP_USER_DATA_DIR?.trim() || undefined;
  const defaultBaseDir = env.T3CODE_DESKTOP_DEFAULT_BASE_DIR?.trim() || undefined;
  const disableAutoUpdate = parseOptionalFlag(env.T3CODE_DESKTOP_DISABLE_AUTO_UPDATE);

  if (!appId && !productName && !userDataDir && !defaultBaseDir && !disableAutoUpdate) {
    return undefined;
  }

  const runtimeOverlay: PersonalDesktopRuntimeOverlay | undefined =
    productName || userDataDir || defaultBaseDir || disableAutoUpdate
      ? {
          ...(productName ? { productName } : {}),
          ...(userDataDir ? { userDataDir } : {}),
          ...(defaultBaseDir ? { defaultBaseDir } : {}),
          ...(disableAutoUpdate ? { disableAutoUpdate: true } : {}),
        }
      : undefined;

  return {
    ...(appId ? { appId } : {}),
    ...(productName ? { productName, artifactName: formatPersonalArtifactName(productName) } : {}),
    disableAutoUpdate,
    ...(runtimeOverlay ? { runtimeOverlay } : {}),
  };
}

export function evaluatePersonalDesktopOverlay(input: {
  readonly appId?: string | undefined;
  readonly productName?: string | undefined;
  readonly userDataDir?: string | undefined;
  readonly defaultBaseDir?: string | undefined;
  readonly coexist: boolean;
}): DesktopOverlayValidationReport {
  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  if (input.appId !== undefined) {
    const err = validateDesktopAppId(input.appId);
    if (err) errors.push(err);
  }
  if (input.productName !== undefined) {
    const err = validateDesktopProductName(input.productName);
    if (err) errors.push(err);
  }
  if (input.userDataDir !== undefined) {
    const err = validateDesktopUserDataDir(input.userDataDir);
    if (err) errors.push(err);
    const trimmed = input.userDataDir.trim();
    if (input.coexist && (trimmed === "t3code-v2" || trimmed === "t3code-dev")) {
      errors.push(
        `Coexistence build cannot reuse upstream Electron userData directory "${trimmed}". Pick a distinct name such as "${PERSONAL_COEXIST_USER_DATA_DIR}".`,
      );
    }
  }
  if (input.defaultBaseDir !== undefined) {
    const err = validateDesktopDefaultBaseDir(input.defaultBaseDir);
    if (err) errors.push(err);
  }

  if (input.coexist && !input.appId) {
    warnings.push(
      `Coexistence build without --app-id defaults to "${PERSONAL_COEXIST_APP_ID}" to avoid macOS bundle ID collisions with com.t3tools.t3code.`,
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}
