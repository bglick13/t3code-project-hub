import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";

const JsonStringUnknown = Schema.fromJsonString(Schema.Unknown);
const encodeJsonSync = Schema.encodeSync(JsonStringUnknown);
const decodeJsonSync = Schema.decodeUnknownSync(JsonStringUnknown);

export const encodeJson = (value: unknown): string => encodeJsonSync(value);

export const decodeJson = <A>(raw: string): A => decodeJsonSync(raw) as A;

export const nowIso: Effect.Effect<string> = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const nowEpochMs: Effect.Effect<number> = DateTime.now.pipe(
  Effect.map(DateTime.toEpochMillis),
);

export const isoFromEpochMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

export const parseIsoEpochMs = (iso: string): number | null => {
  const trimmed = iso.trim();
  const match = ISO_DATETIME_PATTERN.exec(trimmed);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[7] === undefined ? 0 : Number(match[7]);
  const tzMinute = match[8] === undefined ? 0 : Number(match[8]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return null;
  }
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2
      ? isLeapYear
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  if (day > maxDay) {
    return null;
  }
  const parsed = DateTime.make(trimmed);
  if (parsed._tag !== "Some") return null;
  const epochMs = DateTime.toEpochMillis(parsed.value);
  return Number.isFinite(epochMs) ? epochMs : null;
};

export const normalizeIsoTimestamp = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return parseIsoEpochMs(trimmed) !== null ? trimmed : null;
};

export const makeUuidGenerator: Effect.Effect<
  () => Effect.Effect<string>,
  never,
  SecureRandom.SecureRandom
> = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return () => random.uuidV4();
});

export const makeSha256Hasher: Effect.Effect<
  (text: string) => Effect.Effect<string>,
  never,
  Digest.Digest
> = Effect.gen(function* () {
  const digester = yield* Digest.Digest;
  return (text: string) =>
    digester.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
});

// Shared by rotation and Memory request guards. Only pinned labels count, so a "(Completed)" archive cannot shadow the live list.
const OPEN_USER_REQUESTS_HEADING_PATTERN =
  /^open\s+user\s+requests(?:\s*\(\s*pinned(?:\s+across\s+rotations)?\s*\))?$/i;

export const isOpenUserRequestsHeading = (headingText: string): boolean =>
  OPEN_USER_REQUESTS_HEADING_PATTERN.test(headingText.trim());

export interface TruncatedTextResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalChars: number;
  readonly omittedChars: number;
}

const BARE_TRUNCATION_MARKER = "...[truncated]";

const safeSliceUtf16 = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const lastCodeUnit = text.charCodeAt(maxChars - 1);
  const safeCut = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, safeCut);
};

const formatTruncationMarker = (
  omittedChars: number,
  options: {
    readonly sourceHint?: string | null | undefined;
    readonly withCount: boolean;
    readonly withSource: boolean;
    readonly leadingSeparator: string;
  },
): string => {
  if (options.withCount && options.withSource && options.sourceHint) {
    return `${options.leadingSeparator}${BARE_TRUNCATION_MARKER} (${omittedChars} chars omitted; ${options.sourceHint})`;
  }
  if (options.withCount) {
    return `${options.leadingSeparator}${BARE_TRUNCATION_MARKER} (${omittedChars} chars omitted)`;
  }
  return `${options.leadingSeparator}${BARE_TRUNCATION_MARKER}`;
};

export const truncateWithMarker = (
  raw: string,
  maxChars: number,
  options?: {
    readonly sourceHint?: string | null | undefined;
    readonly newlineBeforeMarker?: boolean | undefined;
    readonly trim?: boolean | undefined;
  },
): TruncatedTextResult => {
  const text = options?.trim === false ? raw : raw.trim();
  const totalChars = text.length;
  if (maxChars <= 0) {
    return { text: "", truncated: totalChars > 0, totalChars, omittedChars: totalChars };
  }
  if (totalChars <= maxChars) {
    return { text, truncated: false, totalChars, omittedChars: 0 };
  }

  const trimmedSourceHint = options?.sourceHint?.trim();
  const sourceHint =
    trimmedSourceHint !== undefined && trimmedSourceHint.length > 0 ? trimmedSourceHint : undefined;
  const sep = options?.newlineBeforeMarker === true ? "\n" : " ";

  const tiers: ReadonlyArray<{ readonly withCount: boolean; readonly withSource: boolean }> =
    sourceHint !== undefined
      ? [
          { withCount: true, withSource: true },
          { withCount: true, withSource: false },
          { withCount: false, withSource: false },
        ]
      : [
          { withCount: true, withSource: false },
          { withCount: false, withSource: false },
        ];

  for (const tier of tiers) {
    const worstWithPreview = formatTruncationMarker(totalChars, {
      sourceHint,
      withCount: tier.withCount,
      withSource: tier.withSource,
      leadingSeparator: sep,
    });
    if (worstWithPreview.length < maxChars) {
      const cut = maxChars - worstWithPreview.length;
      const kept = safeSliceUtf16(text, cut).trimEnd();
      const omittedChars = totalChars - kept.length;
      const marker = formatTruncationMarker(omittedChars, {
        sourceHint,
        withCount: tier.withCount,
        withSource: tier.withSource,
        leadingSeparator: kept.length > 0 ? sep : "",
      });
      return {
        text: `${kept}${marker}`,
        truncated: true,
        totalChars,
        omittedChars,
      };
    }

    const markerOnly = formatTruncationMarker(totalChars, {
      sourceHint,
      withCount: tier.withCount,
      withSource: tier.withSource,
      leadingSeparator: "",
    });
    if (markerOnly.length <= maxChars) {
      return {
        text: markerOnly,
        truncated: true,
        totalChars,
        omittedChars: totalChars,
      };
    }
  }

  const kept = safeSliceUtf16(text, maxChars - 1).trimEnd();
  return {
    text: `${kept}…`,
    truncated: true,
    totalChars,
    omittedChars: totalChars - kept.length,
  };
};
