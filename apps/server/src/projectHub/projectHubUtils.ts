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
