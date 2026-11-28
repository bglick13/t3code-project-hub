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

export const parseIsoEpochMs = (iso: string): number | null => {
  const parsed = DateTime.make(iso);
  return parsed._tag === "Some" ? DateTime.toEpochMillis(parsed.value) : null;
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
