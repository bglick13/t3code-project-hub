import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";

import * as WebCrypto from "../WebCrypto.ts";

export const SLACK_TOKEN_KEY_VERSION = 1;
const SLACK_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;
const AES_GCM_IV_BYTES = 12;
const AES_256_KEY_BYTES = 32;
const SLACK_V0_SIGNATURE_PATTERN = /^v0=([0-9a-f]{64})$/i;

export class SlackCryptoError extends Schema.TaggedError<SlackCryptoError>()("SlackCryptoError", {
  operation: Schema.Literals(["import_key", "encrypt", "decrypt", "hash"]),
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Slack crypto ${this.operation} failed: ${this.reason}`;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export const sha256Hex = Effect.fn("relay.slack.crypto.sha256Hex")(function* (
  input: string | Uint8Array,
) {
  const digest = yield* Digest.Digest;
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const hash = yield* digest.digest(Digest.sha256, bytes).pipe(
    Effect.mapError(
      (cause) =>
        new SlackCryptoError({
          operation: "hash",
          reason: "SHA-256 digest failed",
          cause,
        }),
    ),
  );
  return bytesToHex(hash);
});

export const generateRandomTokenBase64Url = Effect.fn(
  "relay.slack.crypto.generateRandomTokenBase64Url",
)(function* (byteLength = 32) {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(byteLength);
  return Base64Url.encode(bytes);
});

function decodeAes256KeyBytes(rawKey: string): Uint8Array | null {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) return null;
  // Support both standard base64 and base64url encoded 32-byte keys.
  const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const decoded = Base64.decode(padded);
  if (Result.isFailure(decoded) || decoded.success.length !== AES_256_KEY_BYTES) {
    return null;
  }
  return decoded.success;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

const importAesGcmKey = Effect.fn("relay.slack.crypto.importAesGcmKey")(function* (
  rawKey: Redacted.Redacted<string>,
  usage: "encrypt" | "decrypt",
) {
  const keyBytes = decodeAes256KeyBytes(Redacted.value(rawKey));
  if (keyBytes === null) {
    return yield* new SlackCryptoError({
      operation: "import_key",
      reason: "SLACK_TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes",
    });
  }
  const webCrypto = yield* WebCrypto.WebCrypto;
  return yield* Effect.tryPromise({
    try: () =>
      webCrypto.subtle.importKey(
        "raw",
        toArrayBuffer(keyBytes),
        { name: "AES-GCM", length: 256 },
        false,
        [usage],
      ),
    catch: (cause) =>
      new SlackCryptoError({
        operation: "import_key",
        reason: "Failed to import AES-256-GCM key",
        cause,
      }),
  });
});

export const encryptBotToken = Effect.fn("relay.slack.crypto.encryptBotToken")(function* (input: {
  readonly key: Redacted.Redacted<string>;
  readonly plaintext: string;
  readonly teamId: string;
  readonly appId: string;
}) {
  const cryptoKey = yield* importAesGcmKey(input.key, "encrypt");
  const random = yield* SecureRandom.SecureRandom;
  const webCrypto = yield* WebCrypto.WebCrypto;
  const iv = yield* random.randomBytes(AES_GCM_IV_BYTES);
  const aad = new TextEncoder().encode(`${input.teamId}:${input.appId}`);
  const encoded = new TextEncoder().encode(input.plaintext);
  const ciphertextBuffer = yield* Effect.tryPromise({
    try: () =>
      webCrypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(iv),
          additionalData: toArrayBuffer(aad),
        },
        cryptoKey,
        toArrayBuffer(encoded),
      ),
    catch: (cause) =>
      new SlackCryptoError({
        operation: "encrypt",
        reason: "AES-256-GCM encryption failed",
        cause,
      }),
  });
  return {
    ciphertextBase64: Base64.encode(new Uint8Array(ciphertextBuffer)),
    ivBase64: Base64.encode(iv),
    keyVersion: SLACK_TOKEN_KEY_VERSION,
  };
});

export const decryptBotToken = Effect.fn("relay.slack.crypto.decryptBotToken")(function* (input: {
  readonly key: Redacted.Redacted<string>;
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly teamId: string;
  readonly appId: string;
}) {
  const ciphertext = Base64.decode(input.ciphertextBase64);
  const iv = Base64.decode(input.ivBase64);
  if (
    Result.isFailure(ciphertext) ||
    Result.isFailure(iv) ||
    iv.success.length !== AES_GCM_IV_BYTES
  ) {
    return yield* new SlackCryptoError({
      operation: "decrypt",
      reason: "Malformed ciphertext or IV",
    });
  }
  const cryptoKey = yield* importAesGcmKey(input.key, "decrypt");
  const webCrypto = yield* WebCrypto.WebCrypto;
  const aad = new TextEncoder().encode(`${input.teamId}:${input.appId}`);
  const plaintextBuffer = yield* Effect.tryPromise({
    try: () =>
      webCrypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(iv.success),
          additionalData: toArrayBuffer(aad),
        },
        cryptoKey,
        toArrayBuffer(ciphertext.success),
      ),
    catch: (cause) =>
      new SlackCryptoError({
        operation: "decrypt",
        reason: "AES-256-GCM decryption failed",
        cause,
      }),
  });
  return new TextDecoder().decode(new Uint8Array(plaintextBuffer));
});

/** Constant-time HMAC-SHA256 verification of Slack's `X-Slack-Signature` + 5-min replay check. */
export const verifySlackWebhookSignature = Effect.fn("relay.slack.crypto.verifyWebhookSignature")(
  function* (input: {
    readonly signingSecret: Redacted.Redacted<string>;
    readonly timestampHeader: string | undefined;
    readonly signatureHeader: string | undefined;
    readonly rawBody: Uint8Array | string;
  }) {
    const rawTs = input.timestampHeader?.trim();
    const rawSig = input.signatureHeader?.trim();
    if (!rawTs || !rawSig) return false;
    if (!/^\d+$/.test(rawTs)) return false;
    const timestampSeconds = Number.parseInt(rawTs, 10);
    const nowSeconds = (yield* Clock.currentTimeMillis) / 1_000;
    if (
      !Number.isSafeInteger(timestampSeconds) ||
      Math.abs(nowSeconds - timestampSeconds) > SLACK_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS
    ) {
      return false;
    }
    const match = SLACK_V0_SIGNATURE_PATTERN.exec(rawSig);
    if (!match?.[1]) return false;
    const tagBytes = hexToBytes(match[1]);
    if (tagBytes === null) return false;

    const mac = yield* Mac.Mac;
    const key = yield* Mac.key(
      Mac.hmacSha256,
      new TextEncoder().encode(Redacted.value(input.signingSecret)),
    );
    const prefixBytes = new TextEncoder().encode(`v0:${rawTs}:`);
    const bodyBytes =
      typeof input.rawBody === "string" ? new TextEncoder().encode(input.rawBody) : input.rawBody;
    const basestring = new Uint8Array(prefixBytes.byteLength + bodyBytes.byteLength);
    basestring.set(prefixBytes, 0);
    basestring.set(bodyBytes, prefixBytes.byteLength);
    return yield* mac.verify(key, tagBytes, basestring);
  },
  Effect.orElseSucceed(() => false),
);
