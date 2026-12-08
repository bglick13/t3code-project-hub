import {
  MAX_ARTIFACT_SHARE_GRANTS,
  MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER,
  MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES,
  MAX_ARTIFACT_SHARES_PER_USER,
  isShareableImageMimeType,
  normalizeShareGrant,
  type ActiveShareAccessMode,
  type ArtifactShareGrant,
  type ShareEffectiveRole,
  type ShareReportReason,
  type ShareRole,
  type ShareableArtifactKind,
} from "@t3tools/contracts";
import type {
  RelayPublicShareViewResponse,
  RelayServerSharePublishRequest,
  RelayServerSharePublishResponse,
  RelayServerShareRotateResponse,
  RelayServerShareUpdateConfigRequest,
  RelayServerShareUpdateConfigResponse,
  RelayServerShareUpdateSnapshotRequest,
  RelayServerShareUpdateSnapshotResponse,
  RelayShareContentEncoding,
} from "@t3tools/contracts/relay";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";

import * as RelayShareIdentityAuth from "../auth/ShareIdentityAuth.ts";
import * as RelayDb from "../db.ts";
import {
  relayArtifactShareGrants,
  relayArtifactShareReports,
  relayArtifactShares,
  relayEnvironmentLinks,
} from "../persistence/schema.ts";
import * as SharedArtifactObjects from "./SharedArtifactObjects.ts";

const SHARE_TOKEN_BYTES = 16; // 128-bit unguessable token
const SHARE_PREFIX = "shares/";

const startsWithBytes = (header: Uint8Array, bytes: ReadonlyArray<number>, offset = 0): boolean =>
  header.byteLength >= offset + bytes.length &&
  bytes.every((byte, index) => header[offset + index] === byte);

const asciiBytes = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

const RASTER_IMAGE_SIGNATURES: Readonly<Record<string, (header: Uint8Array) => boolean>> = {
  "image/png": (header) =>
    startsWithBytes(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/jpeg": (header) => startsWithBytes(header, [0xff, 0xd8, 0xff]),
  "image/gif": (header) => startsWithBytes(header, asciiBytes("GIF8")),
  "image/webp": (header) =>
    startsWithBytes(header, asciiBytes("RIFF")) && startsWithBytes(header, asciiBytes("WEBP"), 8),
};

export function matchesRasterImageSignature(mimeType: string, bytes: Uint8Array): boolean {
  const normalized = mimeType.trim().toLowerCase();
  return RASTER_IMAGE_SIGNATURES[normalized]?.(bytes) === true;
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const r2KeyForShareSnapshot = (
  shareId: string,
  snapshotSeq: number,
  contentSha256: string,
): string => `${SHARE_PREFIX}${shareId}/s${snapshotSeq}-${contentSha256}`;

export const r2PrefixForShare = (shareId: string): string => `${SHARE_PREFIX}${shareId}/`;

export class ArtifactShareNotFoundError extends Schema.TaggedError<ArtifactShareNotFoundError>()(
  "ArtifactShareNotFoundError",
  { reason: Schema.String },
) {}

export class ArtifactShareUnauthorizedError extends Schema.TaggedError<ArtifactShareUnauthorizedError>()(
  "ArtifactShareUnauthorizedError",
  { reason: Schema.String },
) {}

export class ArtifactShareSignInRequiredError extends Schema.TaggedError<ArtifactShareSignInRequiredError>()(
  "ArtifactShareSignInRequiredError",
  {},
) {}

export class ArtifactShareAccessDeniedError extends Schema.TaggedError<ArtifactShareAccessDeniedError>()(
  "ArtifactShareAccessDeniedError",
  {},
) {}

export class ArtifactShareIdentityUnavailableError extends Schema.TaggedError<ArtifactShareIdentityUnavailableError>()(
  "ArtifactShareIdentityUnavailableError",
  {},
) {}

export class ArtifactShareValidationError extends Schema.TaggedError<ArtifactShareValidationError>()(
  "ArtifactShareValidationError",
  { reason: Schema.String },
) {}

export class ArtifactShareQuotaExceededError extends Schema.TaggedError<ArtifactShareQuotaExceededError>()(
  "ArtifactShareQuotaExceededError",
  {
    reason: Schema.Literals([
      "snapshot_too_large",
      "max_shares_exceeded",
      "storage_quota_exceeded",
      "max_grants_exceeded",
    ]),
  },
) {}

export class ArtifactSharePersistenceError extends Schema.TaggedError<ArtifactSharePersistenceError>()(
  "ArtifactSharePersistenceError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type ArtifactShareError =
  | ArtifactShareNotFoundError
  | ArtifactShareUnauthorizedError
  | ArtifactShareSignInRequiredError
  | ArtifactShareAccessDeniedError
  | ArtifactShareIdentityUnavailableError
  | ArtifactShareValidationError
  | ArtifactShareQuotaExceededError
  | ArtifactSharePersistenceError;

export interface EnvironmentShareCaller {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}

export interface ViewerShareBlob {
  readonly shareId: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export class ArtifactShares extends Context.Service<
  ArtifactShares,
  {
    readonly resolveOwnerUserId: (
      caller: EnvironmentShareCaller,
    ) => Effect.Effect<string, ArtifactShareUnauthorizedError | ArtifactSharePersistenceError>;
    readonly publish: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly payload: RelayServerSharePublishRequest;
    }) => Effect.Effect<
      RelayServerSharePublishResponse,
      ArtifactShareValidationError | ArtifactShareQuotaExceededError | ArtifactSharePersistenceError
    >;
    readonly updateSnapshot: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly payload: RelayServerShareUpdateSnapshotRequest;
    }) => Effect.Effect<
      RelayServerShareUpdateSnapshotResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareValidationError
      | ArtifactShareQuotaExceededError
      | ArtifactSharePersistenceError
    >;
    readonly updateConfig: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly payload: RelayServerShareUpdateConfigRequest;
    }) => Effect.Effect<
      RelayServerShareUpdateConfigResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareValidationError
      | ArtifactShareQuotaExceededError
      | ArtifactSharePersistenceError
    >;
    readonly rotateToken: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
    }) => Effect.Effect<
      RelayServerShareRotateResponse,
      ArtifactShareNotFoundError | ArtifactSharePersistenceError
    >;
    readonly revoke: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
    }) => Effect.Effect<void, ArtifactShareNotFoundError | ArtifactSharePersistenceError>;
    readonly getForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string | null;
    }) => Effect.Effect<
      RelayPublicShareViewResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly getBlobForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string | null;
    }) => Effect.Effect<
      ViewerShareBlob,
      | ArtifactShareNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly reportAbuse: (input: {
      readonly token: string;
      readonly reporterUserId: string | null;
      readonly reporterIp: string;
      readonly reason: ShareReportReason;
      readonly details: string;
    }) => Effect.Effect<
      { readonly reportId: string },
      ArtifactShareNotFoundError | ArtifactSharePersistenceError
    >;
    readonly deleteAllForUser: (
      userId: string,
    ) => Effect.Effect<number, ArtifactSharePersistenceError>;
  }
>()("t3code-relay/shares/ArtifactShares") {}

function normalizeAndDedupeGrants(
  rawGrants: ReadonlyArray<ArtifactShareGrant>,
): Effect.Effect<
  ReadonlyArray<ArtifactShareGrant>,
  ArtifactShareValidationError | ArtifactShareQuotaExceededError
> {
  if (rawGrants.length > MAX_ARTIFACT_SHARE_GRANTS) {
    return Effect.fail(new ArtifactShareQuotaExceededError({ reason: "max_grants_exceeded" }));
  }
  const byKey = new Map<string, ArtifactShareGrant>();
  for (const grant of rawGrants) {
    const normalized = normalizeShareGrant(grant);
    if (!normalized.ok) {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason:
            normalized.reason === "consumer_webmail_domain"
              ? `Consumer webmail domain wildcards are not allowed (${grant.principal}). Use exact email addresses instead.`
              : `Invalid share grant principal (${grant.principal}).`,
        }),
      );
    }
    const key = `${normalized.grant.grantType}:${normalized.grant.principal}`;
    const existing = byKey.get(key);
    // Keep highest privilege if duplicated in the same request.
    if (!existing || (existing.role === "viewer" && normalized.grant.role === "commenter")) {
      byKey.set(key, normalized.grant);
    }
  }
  return Effect.succeed([...byKey.values()]);
}

function decodeSnapshotPayload(input: {
  readonly kind: ShareableArtifactKind;
  readonly mimeType: string;
  readonly content: string;
  readonly contentEncoding: RelayShareContentEncoding;
}): Effect.Effect<
  { readonly bytes: Uint8Array; readonly mimeType: string },
  ArtifactShareValidationError | ArtifactShareQuotaExceededError
> {
  const normalizedMimeType = input.mimeType.trim().toLowerCase();
  if (input.kind === "image") {
    if (input.contentEncoding !== "base64") {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason: "Image artifacts must be uploaded with base64 encoding.",
        }),
      );
    }
    if (!isShareableImageMimeType(normalizedMimeType)) {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason: `Unsupported image MIME type '${normalizedMimeType}'. Only PNG, JPEG, GIF, and WebP are allowed.`,
        }),
      );
    }
    const decoded = Base64.decode(input.content);
    if (Result.isFailure(decoded)) {
      return Effect.fail(
        new ArtifactShareValidationError({ reason: "Invalid base64 image payload." }),
      );
    }
    const bytes = decoded.success;
    if (bytes.byteLength === 0) {
      return Effect.fail(new ArtifactShareValidationError({ reason: "Image payload is empty." }));
    }
    if (bytes.byteLength > MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES) {
      return Effect.fail(new ArtifactShareQuotaExceededError({ reason: "snapshot_too_large" }));
    }
    if (!matchesRasterImageSignature(normalizedMimeType, bytes)) {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason: "Image bytes do not match the declared raster image format.",
        }),
      );
    }
    return Effect.succeed({ bytes, mimeType: normalizedMimeType });
  }

  if (input.contentEncoding !== "utf8") {
    return Effect.fail(
      new ArtifactShareValidationError({
        reason: "Text artifacts must be uploaded with utf8 encoding.",
      }),
    );
  }
  const bytes = new TextEncoder().encode(input.content);
  if (bytes.byteLength > MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES) {
    return Effect.fail(new ArtifactShareQuotaExceededError({ reason: "snapshot_too_large" }));
  }
  return Effect.succeed({ bytes, mimeType: input.mimeType.trim() || "text/plain" });
}

function higherRole(a: ShareRole | null, b: ShareRole): ShareRole {
  if (a === "commenter" || b === "commenter") return "commenter";
  return "viewer";
}

function resolveGrantRoleForIdentity(
  grants: ReadonlyArray<{
    readonly grantType: "email" | "domain";
    readonly principalNormalized: string;
    readonly role: ShareRole;
  }>,
  verifiedEmails: ReadonlySet<string>,
  verifiedDomains: ReadonlySet<string>,
): ShareRole | null {
  let emailRole: ShareRole | null = null;
  for (const grant of grants) {
    if (grant.grantType === "email" && verifiedEmails.has(grant.principalNormalized)) {
      emailRole = higherRole(emailRole, grant.role);
    }
  }
  if (emailRole !== null) return emailRole;

  let domainRole: ShareRole | null = null;
  for (const grant of grants) {
    if (grant.grantType === "domain" && verifiedDomains.has(grant.principalNormalized)) {
      domainRole = higherRole(domainRole, grant.role);
    }
  }
  return domainRole;
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;
  const objects = yield* SharedArtifactObjects.SharedArtifactObjects;
  const shareIdentity = yield* RelayShareIdentityAuth.RelayShareIdentityAuth;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const sha256Hex = (data: Uint8Array) =>
    digest.digest(Digest.sha256, data).pipe(Effect.map(bytesToHex));

  const sha256TextHex = (text: string) => sha256Hex(new TextEncoder().encode(text));

  const generateShareToken = Effect.gen(function* () {
    const tokenBytes = yield* random.randomBytes(SHARE_TOKEN_BYTES);
    const shareToken = Base64Url.encode(tokenBytes);
    const shareTokenHash = yield* sha256TextHex(shareToken);
    return { shareToken, shareTokenHash };
  });

  const mapPersistenceError =
    (operation: string) =>
    (cause: unknown): ArtifactSharePersistenceError =>
      new ArtifactSharePersistenceError({ operation, cause });

  const resolveOwnerUserId = Effect.fn("ArtifactShares.resolveOwnerUserId")(function* (
    caller: EnvironmentShareCaller,
  ) {
    const rows = yield* db
      .select({ userId: relayEnvironmentLinks.userId })
      .from(relayEnvironmentLinks)
      .where(
        and(
          eq(relayEnvironmentLinks.environmentId, caller.environmentId),
          eq(relayEnvironmentLinks.environmentPublicKey, caller.environmentPublicKey),
          isNull(relayEnvironmentLinks.revokedAt),
        ),
      )
      .orderBy(desc(relayEnvironmentLinks.updatedAt))
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("resolveOwnerUserId")));
    const row = rows[0];
    if (!row) {
      return yield* new ArtifactShareUnauthorizedError({
        reason: "Environment has no active B3 Connect user link.",
      });
    }
    return row.userId;
  });

  const enforceUserQuotas = Effect.fn("ArtifactShares.enforceUserQuotas")(function* (input: {
    readonly ownerUserId: string;
    readonly incomingBytes: number;
    readonly existingShare: { readonly shareId: string; readonly contentByteSize: number } | null;
  }) {
    const [usage] = yield* db
      .select({
        activeCount: sql<number>`count(*)::int`,
        totalBytes: sql<number>`coalesce(sum(${relayArtifactShares.contentByteSize}), 0)::bigint`,
      })
      .from(relayArtifactShares)
      .where(
        and(
          eq(relayArtifactShares.ownerUserId, input.ownerUserId),
          isNull(relayArtifactShares.revokedAt),
        ),
      )
      .pipe(Effect.mapError(mapPersistenceError("enforceUserQuotas")));

    const activeCount = Number(usage?.activeCount ?? 0);
    const totalBytes = Number(usage?.totalBytes ?? 0);

    if (input.existingShare === null && activeCount >= MAX_ARTIFACT_SHARES_PER_USER) {
      return yield* new ArtifactShareQuotaExceededError({ reason: "max_shares_exceeded" });
    }
    const projectedBytes =
      totalBytes - (input.existingShare?.contentByteSize ?? 0) + input.incomingBytes;
    if (projectedBytes > MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER) {
      return yield* new ArtifactShareQuotaExceededError({ reason: "storage_quota_exceeded" });
    }
  });

  const replaceShareGrants = Effect.fn("ArtifactShares.replaceShareGrants")(function* (
    shareId: string,
    grants: ReadonlyArray<ArtifactShareGrant>,
    nowIso: string,
  ) {
    yield* db.delete(relayArtifactShareGrants).where(eq(relayArtifactShareGrants.shareId, shareId));
    if (grants.length === 0) return;
    const rows = yield* Effect.forEach(grants, (grant) =>
      random.uuidV4().pipe(
        Effect.map((id) => ({
          id,
          shareId,
          grantType: grant.grantType,
          principalNormalized: grant.principal,
          role: grant.role,
          createdAt: nowIso,
        })),
      ),
    );
    yield* db.insert(relayArtifactShareGrants).values(rows);
  });

  const publish = Effect.fn("ArtifactShares.publish")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly payload: RelayServerSharePublishRequest;
  }) {
    const grants = yield* normalizeAndDedupeGrants(input.payload.grants);
    const decoded = yield* decodeSnapshotPayload({
      kind: input.payload.kind,
      mimeType: input.payload.mimeType,
      content: input.payload.content,
      contentEncoding: input.payload.contentEncoding,
    });
    const contentSha256 = yield* sha256Hex(decoded.bytes);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    const existingRows = yield* db
      .select()
      .from(relayArtifactShares)
      .where(
        and(
          eq(relayArtifactShares.ownerUserId, input.ownerUserId),
          eq(relayArtifactShares.environmentId, input.caller.environmentId),
          eq(relayArtifactShares.environmentPublicKey, input.caller.environmentPublicKey),
          eq(relayArtifactShares.sourceArtifactId, input.payload.sourceArtifactId),
          isNull(relayArtifactShares.revokedAt),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("publish.findExisting")));
    const existing = existingRows[0] ?? null;

    yield* enforceUserQuotas({
      ownerUserId: input.ownerUserId,
      incomingBytes: decoded.bytes.byteLength,
      existingShare: existing
        ? { shareId: existing.shareId, contentByteSize: existing.contentByteSize }
        : null,
    });

    const shareId = existing?.shareId ?? (yield* random.uuidV4());
    const snapshotSeq = existing ? existing.snapshotSeq + 1 : 1;
    const r2ObjectKey = r2KeyForShareSnapshot(shareId, snapshotSeq, contentSha256);
    const { shareToken, shareTokenHash } = yield* generateShareToken;

    yield* objects
      .put(r2ObjectKey, decoded.bytes, { contentType: decoded.mimeType })
      .pipe(Effect.mapError(mapPersistenceError("publish.putR2")));

    const createdAt = existing?.createdAt ?? nowIso;

    yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          if (existing) {
            yield* db
              .update(relayArtifactShares)
              .set({
                shareTokenHash,
                sourceProjectHash: input.payload.sourceProjectHash,
                slug: input.payload.slug,
                title: input.payload.title,
                kind: input.payload.kind,
                mimeType: decoded.mimeType,
                summary: input.payload.summary,
                tagsJson: [...input.payload.tags],
                ownerDisplayName: input.payload.ownerDisplayName,
                accessMode: input.payload.accessMode,
                defaultRole: input.payload.defaultRole,
                publishedVersion: input.payload.publishedVersion,
                snapshotSeq,
                contentSha256,
                contentByteSize: decoded.bytes.byteLength,
                r2ObjectKey,
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShares.shareId, shareId));
          } else {
            yield* db.insert(relayArtifactShares).values({
              shareId,
              shareTokenHash,
              ownerUserId: input.ownerUserId,
              environmentId: input.caller.environmentId,
              environmentPublicKey: input.caller.environmentPublicKey,
              sourceProjectHash: input.payload.sourceProjectHash,
              sourceArtifactId: input.payload.sourceArtifactId,
              slug: input.payload.slug,
              title: input.payload.title,
              kind: input.payload.kind,
              mimeType: decoded.mimeType,
              summary: input.payload.summary,
              tagsJson: [...input.payload.tags],
              ownerDisplayName: input.payload.ownerDisplayName,
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              publishedVersion: input.payload.publishedVersion,
              snapshotSeq,
              contentSha256,
              contentByteSize: decoded.bytes.byteLength,
              r2ObjectKey,
              commentsSyncCursor: 0,
              revokedAt: null,
              takedownAt: null,
              takedownReason: null,
              createdAt,
              updatedAt: nowIso,
            });
          }
          yield* replaceShareGrants(shareId, grants, nowIso);
        }),
      )
      .pipe(
        Effect.tapError(() => objects.delete([r2ObjectKey]).pipe(Effect.ignore)),
        Effect.mapError(mapPersistenceError("publish.db")),
      );

    if (existing && existing.r2ObjectKey !== r2ObjectKey) {
      yield* objects.delete([existing.r2ObjectKey]).pipe(Effect.ignore);
    }

    return {
      shareId,
      shareToken,
      accessMode: input.payload.accessMode,
      defaultRole: input.payload.defaultRole,
      grants: [...grants],
      publishedVersion: input.payload.publishedVersion,
      snapshotSeq,
      contentSha256,
      contentByteSize: decoded.bytes.byteLength,
      createdAt,
      updatedAt: nowIso,
    } satisfies RelayServerSharePublishResponse;
  });

  const loadOwnedActiveShare = Effect.fn("ArtifactShares.loadOwnedActiveShare")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
  }) {
    const rows = yield* db
      .select()
      .from(relayArtifactShares)
      .where(
        and(
          eq(relayArtifactShares.shareId, input.shareId),
          eq(relayArtifactShares.ownerUserId, input.ownerUserId),
          eq(relayArtifactShares.environmentId, input.caller.environmentId),
          eq(relayArtifactShares.environmentPublicKey, input.caller.environmentPublicKey),
          isNull(relayArtifactShares.revokedAt),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("loadOwnedActiveShare")));
    const row = rows[0];
    if (!row) {
      return yield* new ArtifactShareNotFoundError({ reason: "share_not_found" });
    }
    return row;
  });

  const updateSnapshot = Effect.fn("ArtifactShares.updateSnapshot")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
    readonly payload: RelayServerShareUpdateSnapshotRequest;
  }) {
    const existing = yield* loadOwnedActiveShare(input);
    const decoded = yield* decodeSnapshotPayload({
      kind: input.payload.kind,
      mimeType: input.payload.mimeType,
      content: input.payload.content,
      contentEncoding: input.payload.contentEncoding,
    });
    yield* enforceUserQuotas({
      ownerUserId: input.ownerUserId,
      incomingBytes: decoded.bytes.byteLength,
      existingShare: { shareId: existing.shareId, contentByteSize: existing.contentByteSize },
    });

    const contentSha256 = yield* sha256Hex(decoded.bytes);
    const snapshotSeq = existing.snapshotSeq + 1;
    const r2ObjectKey = r2KeyForShareSnapshot(existing.shareId, snapshotSeq, contentSha256);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* objects
      .put(r2ObjectKey, decoded.bytes, { contentType: decoded.mimeType })
      .pipe(Effect.mapError(mapPersistenceError("updateSnapshot.putR2")));

    yield* db
      .update(relayArtifactShares)
      .set({
        slug: input.payload.slug,
        title: input.payload.title,
        kind: input.payload.kind,
        mimeType: decoded.mimeType,
        summary: input.payload.summary,
        tagsJson: [...input.payload.tags],
        publishedVersion: input.payload.publishedVersion,
        snapshotSeq,
        contentSha256,
        contentByteSize: decoded.bytes.byteLength,
        r2ObjectKey,
        updatedAt: nowIso,
      })
      .where(eq(relayArtifactShares.shareId, existing.shareId))
      .pipe(
        Effect.tapError(() => objects.delete([r2ObjectKey]).pipe(Effect.ignore)),
        Effect.mapError(mapPersistenceError("updateSnapshot.db")),
      );

    if (existing.r2ObjectKey !== r2ObjectKey) {
      yield* objects.delete([existing.r2ObjectKey]).pipe(Effect.ignore);
    }

    return {
      shareId: existing.shareId,
      publishedVersion: input.payload.publishedVersion,
      snapshotSeq,
      contentSha256,
      contentByteSize: decoded.bytes.byteLength,
      updatedAt: nowIso,
    } satisfies RelayServerShareUpdateSnapshotResponse;
  });

  const updateConfig = Effect.fn("ArtifactShares.updateConfig")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
    readonly payload: RelayServerShareUpdateConfigRequest;
  }) {
    const existing = yield* loadOwnedActiveShare(input);
    const grants = yield* normalizeAndDedupeGrants(input.payload.grants);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* db
            .update(relayArtifactShares)
            .set({
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              ownerDisplayName: input.payload.ownerDisplayName,
              updatedAt: nowIso,
            })
            .where(eq(relayArtifactShares.shareId, existing.shareId));
          yield* replaceShareGrants(existing.shareId, grants, nowIso);
        }),
      )
      .pipe(Effect.mapError(mapPersistenceError("updateConfig.db")));

    return {
      shareId: existing.shareId,
      accessMode: input.payload.accessMode,
      defaultRole: input.payload.defaultRole,
      grants: [...grants],
      updatedAt: nowIso,
    } satisfies RelayServerShareUpdateConfigResponse;
  });

  const rotateToken = Effect.fn("ArtifactShares.rotateToken")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
  }) {
    const existing = yield* loadOwnedActiveShare(input);
    const { shareToken, shareTokenHash } = yield* generateShareToken;
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* db
      .update(relayArtifactShares)
      .set({
        shareTokenHash,
        updatedAt: nowIso,
      })
      .where(eq(relayArtifactShares.shareId, existing.shareId))
      .pipe(Effect.mapError(mapPersistenceError("rotateToken.db")));

    return {
      shareId: existing.shareId,
      shareToken,
      updatedAt: nowIso,
    } satisfies RelayServerShareRotateResponse;
  });

  const revoke = Effect.fn("ArtifactShares.revoke")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
  }) {
    const existing = yield* loadOwnedActiveShare(input);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* db
      .update(relayArtifactShares)
      .set({
        revokedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(eq(relayArtifactShares.shareId, existing.shareId))
      .pipe(Effect.mapError(mapPersistenceError("revoke.db")));

    // Purge R2 objects immediately; ignore already-missing keys.
    yield* objects.deletePrefix(r2PrefixForShare(existing.shareId)).pipe(
      Effect.catch(() => objects.delete([existing.r2ObjectKey])),
      Effect.ignore,
    );
  });

  const loadAuthorizedShareForViewer = Effect.fn("ArtifactShares.loadAuthorizedShareForViewer")(
    function* (input: { readonly token: string; readonly viewerUserId: string | null }) {
      const tokenHash = yield* sha256TextHex(input.token);
      const rows = yield* db
        .select()
        .from(relayArtifactShares)
        .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
        .limit(1)
        .pipe(Effect.mapError(mapPersistenceError("viewer.findByToken")));
      const share = rows[0];
      if (!share || share.revokedAt !== null || share.takedownAt !== null) {
        return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
      }

      let effectiveRole: ShareEffectiveRole | null = null;
      let identityUnavailable = false;

      if (input.viewerUserId !== null) {
        const identity = yield* shareIdentity.lookupUser(input.viewerUserId);
        if (identity.status === "unavailable") {
          identityUnavailable = true;
        } else if (identity.status === "active") {
          if (identity.userId === share.ownerUserId) {
            effectiveRole = "owner";
          } else {
            const grants = yield* db
              .select({
                grantType: relayArtifactShareGrants.grantType,
                principalNormalized: relayArtifactShareGrants.principalNormalized,
                role: relayArtifactShareGrants.role,
              })
              .from(relayArtifactShareGrants)
              .where(eq(relayArtifactShareGrants.shareId, share.shareId))
              .pipe(Effect.mapError(mapPersistenceError("viewer.listGrants")));
            effectiveRole = resolveGrantRoleForIdentity(
              grants,
              identity.verifiedEmails,
              identity.verifiedDomains,
            );
          }
        }
      }

      if (effectiveRole === null) {
        if (share.accessMode === "public") {
          effectiveRole = share.defaultRole;
        } else if (input.viewerUserId === null) {
          return yield* new ArtifactShareSignInRequiredError({});
        } else if (identityUnavailable) {
          return yield* new ArtifactShareIdentityUnavailableError({});
        } else {
          return yield* new ArtifactShareAccessDeniedError({});
        }
      }

      return { share, effectiveRole };
    },
  );

  const getForViewer = Effect.fn("ArtifactShares.getForViewer")(function* (input: {
    readonly token: string;
    readonly viewerUserId: string | null;
  }) {
    const { share, effectiveRole } = yield* loadAuthorizedShareForViewer(input);
    const isImage = share.kind === "image";

    let content: string | null = null;
    if (!isImage) {
      const bytes = yield* objects
        .get(share.r2ObjectKey)
        .pipe(Effect.mapError(mapPersistenceError("viewer.getR2")));
      if (bytes === null) {
        return yield* new ArtifactShareNotFoundError({ reason: "snapshot_missing" });
      }
      content = new TextDecoder().decode(bytes);
    }

    return {
      shareId: share.shareId,
      slug: share.slug,
      title: share.title,
      kind: share.kind,
      mimeType: share.mimeType,
      summary: share.summary,
      tags: [...share.tagsJson],
      ownerDisplayName: share.ownerDisplayName,
      accessMode: share.accessMode as ActiveShareAccessMode,
      effectiveRole,
      publishedVersion: share.publishedVersion,
      snapshotSeq: share.snapshotSeq,
      contentByteSize: share.contentByteSize,
      content,
      hasBlob: isImage,
      createdAt: share.createdAt,
      updatedAt: share.updatedAt,
    } satisfies RelayPublicShareViewResponse;
  });

  const getBlobForViewer = Effect.fn("ArtifactShares.getBlobForViewer")(function* (input: {
    readonly token: string;
    readonly viewerUserId: string | null;
  }) {
    const { share } = yield* loadAuthorizedShareForViewer(input);
    if (share.kind !== "image" || !isShareableImageMimeType(share.mimeType)) {
      return yield* new ArtifactShareNotFoundError({ reason: "not_an_image_share" });
    }
    const bytes = yield* objects
      .get(share.r2ObjectKey)
      .pipe(Effect.mapError(mapPersistenceError("viewer.getBlobR2")));
    if (bytes === null || !matchesRasterImageSignature(share.mimeType, bytes)) {
      return yield* new ArtifactShareNotFoundError({ reason: "blob_missing_or_invalid" });
    }
    return {
      shareId: share.shareId,
      mimeType: share.mimeType,
      bytes,
    } satisfies ViewerShareBlob;
  });

  const reportAbuse = Effect.fn("ArtifactShares.reportAbuse")(function* (input: {
    readonly token: string;
    readonly reporterUserId: string | null;
    readonly reporterIp: string;
    readonly reason: ShareReportReason;
    readonly details: string;
  }) {
    const tokenHash = yield* sha256TextHex(input.token);
    const rows = yield* db
      .select({
        shareId: relayArtifactShares.shareId,
        revokedAt: relayArtifactShares.revokedAt,
        takedownAt: relayArtifactShares.takedownAt,
      })
      .from(relayArtifactShares)
      .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("report.findShare")));
    const share = rows[0];
    if (!share || share.revokedAt !== null || share.takedownAt !== null) {
      return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
    }

    const reporterIpHash = yield* sha256TextHex(input.reporterIp || "unknown");
    const reportId = yield* random.uuidV4();
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* db
      .insert(relayArtifactShareReports)
      .values({
        id: reportId,
        shareId: share.shareId,
        reporterUserId: input.reporterUserId,
        reporterIpHash,
        reason: input.reason,
        details: input.details.trim(),
        createdAt: nowIso,
      })
      .pipe(Effect.mapError(mapPersistenceError("report.insert")));

    return { reportId };
  });

  const deleteAllForUser = Effect.fn("ArtifactShares.deleteAllForUser")(function* (userId: string) {
    const rows = yield* db
      .select({
        shareId: relayArtifactShares.shareId,
        r2ObjectKey: relayArtifactShares.r2ObjectKey,
      })
      .from(relayArtifactShares)
      .where(eq(relayArtifactShares.ownerUserId, userId))
      .pipe(Effect.mapError(mapPersistenceError("deleteAllForUser.list")));

    for (const row of rows) {
      yield* objects
        .deletePrefix(r2PrefixForShare(row.shareId))
        .pipe(Effect.mapError(mapPersistenceError("deleteAllForUser.deleteR2")));
    }

    if (rows.length > 0) {
      yield* db
        .delete(relayArtifactShares)
        .where(eq(relayArtifactShares.ownerUserId, userId))
        .pipe(Effect.mapError(mapPersistenceError("deleteAllForUser.deleteRows")));
    }

    return rows.length;
  });

  return ArtifactShares.of({
    resolveOwnerUserId,
    publish,
    updateSnapshot,
    updateConfig,
    rotateToken,
    revoke,
    getForViewer,
    getBlobForViewer,
    reportAbuse,
    deleteAllForUser,
  });
});

export const layer = Layer.effect(ArtifactShares, make);
