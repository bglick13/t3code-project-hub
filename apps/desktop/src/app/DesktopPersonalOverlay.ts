// @effect-diagnostics nodeBuiltinImport:off -- Packaged personal overlay metadata is read once pre-ready before Effect FileSystem services exist.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

export const DesktopPersonalOverlaySchema = Schema.Struct({
  productName: Schema.optional(Schema.String),
  userDataDir: Schema.optional(Schema.String),
  defaultBaseDir: Schema.optional(Schema.String),
  urlScheme: Schema.optional(Schema.String),
  disableAutoUpdate: Schema.optional(Schema.Boolean),
});

export type DesktopPersonalOverlay = typeof DesktopPersonalOverlaySchema.Type;

const PackageJsonWithOverlaySchema = Schema.Struct({
  t3codePersonalOverlay: Schema.optional(DesktopPersonalOverlaySchema),
});

const decodePackageJsonWithOverlay = Schema.decodeUnknownSync(
  Schema.fromJsonString(PackageJsonWithOverlaySchema),
);

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && !hasControlChar(trimmed) ? trimmed : undefined;
}

export function normalizeDesktopPersonalOverlay(
  raw: DesktopPersonalOverlay | undefined,
): DesktopPersonalOverlay | undefined {
  if (!raw) return undefined;
  const productName = normalizeOptionalString(raw.productName);
  const userDataDir = normalizeOptionalString(raw.userDataDir);
  const defaultBaseDir = normalizeOptionalString(raw.defaultBaseDir);
  const urlScheme = normalizeOptionalString(raw.urlScheme)?.toLowerCase();
  const disableAutoUpdate = raw.disableAutoUpdate === true ? true : undefined;

  if (!productName && !userDataDir && !defaultBaseDir && !urlScheme && !disableAutoUpdate) {
    return undefined;
  }

  return {
    ...(productName ? { productName } : {}),
    ...(userDataDir ? { userDataDir } : {}),
    ...(defaultBaseDir ? { defaultBaseDir } : {}),
    ...(urlScheme ? { urlScheme } : {}),
    ...(disableAutoUpdate ? { disableAutoUpdate } : {}),
  };
}

export function readPackagedPersonalOverlaySync(
  appPath: string,
  readFileSync: (filePath: string) => string = (filePath) => NodeFS.readFileSync(filePath, "utf8"),
): DesktopPersonalOverlay | undefined {
  try {
    const raw = readFileSync(NodePath.join(appPath, "package.json"));
    const parsed = decodePackageJsonWithOverlay(raw);
    return normalizeDesktopPersonalOverlay(parsed.t3codePersonalOverlay);
  } catch {
    return undefined;
  }
}

export function resolvePersonalBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly defaultBaseDir: string;
}): string | undefined {
  const trimmed = normalizeOptionalString(input.defaultBaseDir);
  if (!trimmed) return undefined;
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
  readonly isAbsolute: (target: string) => boolean;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly resolvePath: (...segments: string[]) => string;
}): string | undefined {
  const trimmed = normalizeOptionalString(input.override);
  if (!trimmed) return undefined;
  const normalizedSlashes = trimmed.replaceAll("\\", "/");
  const segments = normalizedSlashes.split("/");
  if (segments.some((segment) => segment === "..")) {
    return undefined;
  }
  if (input.isAbsolute(trimmed)) {
    const resolved = input.resolvePath(trimmed);
    const resolvedAppData = input.resolvePath(input.appDataDirectory);
    return resolved === resolvedAppData ? undefined : resolved;
  }
  const meaningfulSegments = segments.filter((segment) => segment.length > 0 && segment !== ".");
  if (meaningfulSegments.length === 0) {
    return undefined;
  }
  return input.joinPath(input.appDataDirectory, ...meaningfulSegments);
}
