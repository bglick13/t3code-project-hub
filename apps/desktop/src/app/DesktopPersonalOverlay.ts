// @effect-diagnostics nodeBuiltinImport:off -- Packaged personal overlay metadata is read once pre-ready before Effect FileSystem services exist.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface DesktopPersonalOverlay {
  readonly productName?: string | undefined;
  readonly userDataDir?: string | undefined;
  readonly defaultBaseDir?: string | undefined;
  readonly urlScheme?: string | undefined;
  readonly disableAutoUpdate?: boolean | undefined;
}

export type ParsedDesktopPersonalOverlay =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Valid"; readonly overlay: DesktopPersonalOverlay }
  | { readonly _tag: "Invalid"; readonly reason: string; readonly rawValue: string };

export const OFFICIAL_ELECTRON_PROFILE_NAMES = [
  "t3code-v2",
  "t3code-dev",
  "t3code",
  "T3 Code (Alpha)",
  "T3 Code (Dev)",
] as const;

const FORBIDDEN_PRODUCT_NAME_CHARS = /[/\\:*?"<>|]/u;
const URL_SCHEME_PATTERN = /^t3code(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?$/u;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isParsedPersonalOverlay(value: unknown): value is ParsedDesktopPersonalOverlay {
  if (typeof value !== "object" || value === null || !("_tag" in value)) {
    return false;
  }
  const tag = (value as { readonly _tag?: unknown })._tag;
  return tag === "Absent" || tag === "Valid" || tag === "Invalid";
}

function describeRawValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function validateNonEmptyStringField(
  field: string,
  value: unknown,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string; readonly rawValue: string } {
  if (typeof value !== "string") {
    return {
      ok: false,
      reason: `Invalid baked personal overlay ${field}: expected a non-empty string.`,
      rawValue: describeRawValue(value),
    };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || hasControlChar(value)) {
    return {
      ok: false,
      reason: `Invalid baked personal overlay ${field}: must be non-empty without control characters.`,
      rawValue: value,
    };
  }
  return { ok: true, value: trimmed };
}

function isValidPersonalUserDataDirSyntax(trimmed: string): boolean {
  if (
    trimmed.startsWith("~") &&
    trimmed !== "~" &&
    !trimmed.startsWith("~/") &&
    !trimmed.startsWith("~\\")
  ) {
    return false;
  }
  const normalizedSlashes = trimmed.replaceAll("\\", "/");
  const segments = normalizedSlashes.split("/");
  if (segments.some((segment) => segment === "..")) {
    return false;
  }
  if (normalizedSlashes === "~" || normalizedSlashes === "/") {
    return false;
  }
  const body = normalizedSlashes.startsWith("~/")
    ? normalizedSlashes.slice(2)
    : normalizedSlashes.startsWith("/")
      ? normalizedSlashes.slice(1)
      : normalizedSlashes;
  const meaningfulSegments = body
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  return meaningfulSegments.length > 0;
}

export function parseDesktopPersonalOverlay(raw: unknown): ParsedDesktopPersonalOverlay {
  if (raw === undefined) {
    return { _tag: "Absent" };
  }
  if (isParsedPersonalOverlay(raw)) {
    return raw;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      _tag: "Invalid",
      reason: "Invalid baked personal overlay: expected an object.",
      rawValue: describeRawValue(raw),
    };
  }

  const record = raw as Record<string, unknown>;
  let productName: string | undefined;
  let userDataDir: string | undefined;
  let defaultBaseDir: string | undefined;
  let urlScheme: string | undefined;
  let disableAutoUpdate: boolean | undefined;

  if ("productName" in record && record.productName !== undefined) {
    const parsed = validateNonEmptyStringField("productName", record.productName);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (parsed.value.length > 80 || FORBIDDEN_PRODUCT_NAME_CHARS.test(parsed.value)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay productName "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    productName = parsed.value;
  }

  if ("userDataDir" in record && record.userDataDir !== undefined) {
    const parsed = validateNonEmptyStringField("userDataDir", record.userDataDir);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (!isValidPersonalUserDataDirSyntax(parsed.value)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay userDataDir "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    userDataDir = parsed.value;
  }

  if ("defaultBaseDir" in record && record.defaultBaseDir !== undefined) {
    const parsed = validateNonEmptyStringField("defaultBaseDir", record.defaultBaseDir);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (
      parsed.value.startsWith("~") &&
      parsed.value !== "~" &&
      !parsed.value.startsWith("~/") &&
      !parsed.value.startsWith("~\\")
    ) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay defaultBaseDir "${parsed.value}": unsupported tilde user syntax.`,
        rawValue: parsed.value,
      };
    }
    defaultBaseDir = parsed.value;
  }

  if ("urlScheme" in record && record.urlScheme !== undefined) {
    const parsed = validateNonEmptyStringField("urlScheme", record.urlScheme);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    const lowered = parsed.value.toLowerCase();
    if (!URL_SCHEME_PATTERN.test(lowered)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay urlScheme "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    urlScheme = lowered;
  }

  if ("disableAutoUpdate" in record && record.disableAutoUpdate !== undefined) {
    if (typeof record.disableAutoUpdate !== "boolean") {
      return {
        _tag: "Invalid",
        reason: "Invalid baked personal overlay disableAutoUpdate: expected a boolean.",
        rawValue: describeRawValue(record.disableAutoUpdate),
      };
    }
    if (record.disableAutoUpdate) {
      disableAutoUpdate = true;
    }
  }

  if (!productName && !userDataDir && !defaultBaseDir && !urlScheme && !disableAutoUpdate) {
    return {
      _tag: "Invalid",
      reason: "Invalid baked personal overlay: overlay object has no valid configuration fields.",
      rawValue: describeRawValue(raw),
    };
  }

  return {
    _tag: "Valid",
    overlay: {
      ...(productName ? { productName } : {}),
      ...(userDataDir ? { userDataDir } : {}),
      ...(defaultBaseDir ? { defaultBaseDir } : {}),
      ...(urlScheme ? { urlScheme } : {}),
      ...(disableAutoUpdate ? { disableAutoUpdate } : {}),
    },
  };
}

export function readPackagedPersonalOverlaySync(
  appPath: string,
  readFileSync: (filePath: string) => string = (filePath) => NodeFS.readFileSync(filePath, "utf8"),
): ParsedDesktopPersonalOverlay {
  const packageJsonPath = NodePath.join(appPath, "package.json");
  let rawText: string;
  try {
    rawText = readFileSync(packageJsonPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { _tag: "Absent" };
    }
    return {
      _tag: "Invalid",
      reason: `Could not read packaged package.json at "${packageJsonPath}".`,
      rawValue: packageJsonPath,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      _tag: "Invalid",
      reason: `Could not parse packaged package.json at "${packageJsonPath}".`,
      rawValue: packageJsonPath,
    };
  }

  if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
    return {
      _tag: "Invalid",
      reason: `Packaged package.json at "${packageJsonPath}" must contain a JSON object.`,
      rawValue: packageJsonPath,
    };
  }

  const record = parsedJson as Record<string, unknown>;
  if (!("t3codePersonalOverlay" in record) || record.t3codePersonalOverlay === undefined) {
    return { _tag: "Absent" };
  }

  return parseDesktopPersonalOverlay(record.t3codePersonalOverlay);
}

export function resolvePersonalBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly defaultBaseDir: string;
}): string | undefined {
  const trimmed = input.defaultBaseDir.trim();
  if (!trimmed || hasControlChar(input.defaultBaseDir)) return undefined;
  if (trimmed === "~") return input.homeDirectory;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return input.joinPath(input.homeDirectory, trimmed.slice(2));
  }
  if (trimmed.startsWith("~")) return undefined;
  return trimmed;
}

export function resolvePersonalUserDataDir(input: {
  readonly appDataDirectory: string;
  readonly override: string;
  readonly homeDirectory?: string | undefined;
  readonly isAbsolute: (target: string) => boolean;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly resolvePath: (...segments: string[]) => string;
}): string | undefined {
  const trimmed = input.override.trim();
  if (!trimmed || hasControlChar(input.override)) return undefined;
  if (!isValidPersonalUserDataDirSyntax(trimmed)) {
    return undefined;
  }

  let candidate = trimmed;
  if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    if (!input.homeDirectory) return undefined;
    candidate = input.joinPath(input.homeDirectory, candidate.slice(2));
  }

  if (input.isAbsolute(candidate)) {
    const resolved = input.resolvePath(candidate);
    const resolvedAppData = input.resolvePath(input.appDataDirectory);
    return resolved === resolvedAppData ? undefined : resolved;
  }

  const normalizedSlashes = candidate.replaceAll("\\", "/");
  const meaningfulSegments = normalizedSlashes
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (meaningfulSegments.length === 0) {
    return undefined;
  }
  return input.joinPath(input.appDataDirectory, ...meaningfulSegments);
}
