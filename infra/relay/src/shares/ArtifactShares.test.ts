import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as RelayShareIdentityAuth from "../auth/ShareIdentityAuth.ts";
import * as RelayDb from "../db.ts";
import { isRelaySharePath, redactRelayShareUrl } from "../http/Api.ts";
import { relayEnvironmentLinks } from "../persistence/schema.ts";
import * as ArtifactShares from "./ArtifactShares.ts";
import * as SharedArtifactObjects from "./SharedArtifactObjects.ts";

// Minimal valid 1x1 PNG header + bytes.
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function wrapDrizzleBuilderAsEffect(target: unknown): unknown {
  if (target === null || typeof target !== "object") return target;
  const isThenable = typeof (target as { then?: unknown }).then === "function";
  if (isThenable) {
    const effect = Effect.suspend(() => Effect.promise(() => target as Promise<unknown>));
    return new Proxy(effect, {
      get(effTarget, prop) {
        if (prop in effTarget) {
          const val = Reflect.get(effTarget, prop, effTarget);
          return typeof val === "function" ? val.bind(effTarget) : val;
        }
        const builderVal = Reflect.get(target as object, prop);
        if (typeof builderVal === "function") {
          return (...args: Array<unknown>) =>
            wrapDrizzleBuilderAsEffect(
              (builderVal as (...inner: Array<unknown>) => unknown).apply(target, args),
            );
        }
        return builderVal;
      },
    });
  }
  return new Proxy(target as object, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: Array<unknown>) =>
        wrapDrizzleBuilderAsEffect(
          (value as (...inner: Array<unknown>) => unknown).apply(obj, args),
        );
    },
  });
}

const makePgliteTestDb = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.promise(() => PGlite.create()),
    (client) => Effect.promise(() => client.close()),
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrationsDir = yield* path.fromFileUrl(
    new URL("../../migrations/postgres/", import.meta.url),
  );
  for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
    const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
    yield* Effect.promise(() => pg.exec(migration));
  }
  const pgDrizzle = drizzle({ client: pg });
  const effectDb = wrapDrizzleBuilderAsEffect(pgDrizzle) as RelayDb.RelayDb["Service"];
  const dbLayer = Layer.mergeAll(
    Layer.succeed(RelayDb.RelayDb, effectDb),
    Layer.succeed(RelayDb.RelayTransactions, {
      withTransaction: (effect) => effect,
    }),
  );
  return { pg, pgDrizzle, dbLayer };
});

describe("ArtifactShares service & URL redaction", () => {
  it("redacts share tokens in Axiom trace paths", () => {
    expect(isRelaySharePath("/v1/shares/secret-token-123")).toBe(true);
    expect(redactRelayShareUrl("/v1/shares/secret-token-123")).toBe("/v1/shares/<redacted>");
    expect(redactRelayShareUrl("/v1/shares/secret-token-123/blob?foo=bar")).toBe(
      "/v1/shares/<redacted>/blob",
    );
    expect(redactRelayShareUrl("/v1/shares/secret-token-123/report")).toBe(
      "/v1/shares/<redacted>/report",
    );
    expect(isRelaySharePath("/v1/environments")).toBe(false);
  });

  it.effect(
    "publishes, enforces email_list/domain/public access, rotates, updates, reports, and revokes",
    () =>
      Effect.gen(function* () {
        const { pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identities = new Map<string, RelayShareIdentityAuth.ShareIdentityResult>([
          [
            "user_owner",
            {
              status: "active",
              userId: "user_owner",
              displayName: "Ben",
              verifiedEmails: new Set(["ben@b3hub.dev"]),
              verifiedDomains: new Set(["b3hub.dev"]),
            },
          ],
          [
            "user_invited_email",
            {
              status: "active",
              userId: "user_invited_email",
              displayName: "Alice",
              verifiedEmails: new Set(["alice@gmail.com"]),
              verifiedDomains: new Set(["gmail.com"]),
            },
          ],
          [
            "user_domain_member",
            {
              status: "active",
              userId: "user_domain_member",
              displayName: "Corp Reviewer",
              verifiedEmails: new Set(["rev@acme.com"]),
              verifiedDomains: new Set(["acme.com"]),
            },
          ],
          [
            "user_stranger",
            {
              status: "active",
              userId: "user_stranger",
              displayName: "Stranger",
              verifiedEmails: new Set(["stranger@other.io"]),
              verifiedDomains: new Set(["other.io"]),
            },
          ],
          ["user_outage", { status: "unavailable" }],
        ]);

        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: (userId) =>
            Effect.succeed(identities.get(userId) ?? { status: "blocked" as const }),
        });

        const caller = {
          environmentId: "env-1",
          environmentPublicKey: "pub-key-1",
        };
        yield* Effect.promise(() =>
          pgDrizzle.insert(relayEnvironmentLinks).values({
            userId: "user_owner",
            environmentId: caller.environmentId,
            environmentPublicKey: caller.environmentPublicKey,
            endpointHttpBaseUrl: "https://env.test",
            endpointWsBaseUrl: "wss://env.test",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: "2026-12-08T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          }),
        );

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;
          const ownerUserId = yield* shares.resolveOwnerUserId(caller);
          expect(ownerUserId).toBe("user_owner");

          // Consumer webmail domain wildcard must be rejected.
          const webmailErr = yield* shares
            .publish({
              caller,
              ownerUserId,
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-1",
                slug: "design-spec",
                title: "Design Spec",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "Summary",
                tags: ["design"],
                ownerDisplayName: "Ben",
                accessMode: "email_list",
                defaultRole: "viewer",
                grants: [{ grantType: "domain", principal: "gmail.com", role: "viewer" }],
                publishedVersion: 1,
                content: "# Hello",
                contentEncoding: "utf8",
              },
            })
            .pipe(Effect.flip);
          expect(webmailErr._tag).toBe("ArtifactShareValidationError");

          // Publish an email_list share with an exact gmail grant and a corporate @acme.com grant.
          const published = yield* shares.publish({
            caller,
            ownerUserId,
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-1",
              slug: "design-spec",
              title: "Design Spec",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Summary",
              tags: ["design"],
              ownerDisplayName: "Ben",
              accessMode: "email_list",
              defaultRole: "viewer",
              grants: [
                { grantType: "email", principal: "Alice@gmail.com", role: "commenter" },
                { grantType: "domain", principal: "acme.com", role: "viewer" },
              ],
              publishedVersion: 1,
              content: "# Hello v1",
              contentEncoding: "utf8",
            },
          });
          expect(published.snapshotSeq).toBe(1);
          expect(memoryR2.store.size).toBe(1);

          // Anonymous visitor on email_list → 401 sign_in_required.
          const anonErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(anonErr._tag).toBe("ArtifactShareSignInRequiredError");

          // Signed-in stranger → 403 access_denied.
          const deniedErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: "user_stranger" })
            .pipe(Effect.flip);
          expect(deniedErr._tag).toBe("ArtifactShareAccessDeniedError");

          // Clerk outage → 503 identity_unavailable.
          const outageErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: "user_outage" })
            .pipe(Effect.flip);
          expect(outageErr._tag).toBe("ArtifactShareIdentityUnavailableError");

          // Owner sees effectiveRole: "owner".
          const ownerView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
          });
          expect(ownerView.effectiveRole).toBe("owner");
          expect(ownerView.content).toBe("# Hello v1");

          // Exact email grant gets commenter role.
          const emailView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: "user_invited_email",
          });
          expect(emailView.effectiveRole).toBe("commenter");

          // Corporate domain grant gets viewer role.
          const domainView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: "user_domain_member",
          });
          expect(domainView.effectiveRole).toBe("viewer");

          // Update snapshot replaces R2 object and removes old snapshot object.
          const updatedSnap = yield* shares.updateSnapshot({
            caller,
            ownerUserId,
            shareId: published.shareId,
            payload: {
              slug: "design-spec",
              title: "Design Spec v2",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Updated",
              tags: ["design"],
              publishedVersion: 2,
              content: "# Hello v2",
              contentEncoding: "utf8",
            },
          });
          expect(updatedSnap.snapshotSeq).toBe(2);
          expect(memoryR2.store.size).toBe(1);

          // Update config to public viewer and verify anonymous read succeeds.
          yield* shares.updateConfig({
            caller,
            ownerUserId,
            shareId: published.shareId,
            payload: {
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              ownerDisplayName: null,
            },
          });
          const publicView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: null,
          });
          expect(publicView.effectiveRole).toBe("viewer");
          expect(publicView.content).toBe("# Hello v2");
          expect(publicView.ownerDisplayName).toBeNull();

          // Rotate token invalidates old token immediately.
          const rotated = yield* shares.rotateToken({
            caller,
            ownerUserId,
            shareId: published.shareId,
          });
          expect(rotated.shareToken).not.toBe(published.shareToken);
          const oldTokenErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(oldTokenErr._tag).toBe("ArtifactShareNotFoundError");

          // Report abuse succeeds on the active token.
          const report = yield* shares.reportAbuse({
            token: rotated.shareToken,
            reporterUserId: null,
            reporterIp: "203.0.113.1",
            reason: "spam",
            details: "Suspicious link",
          });
          expect(report.reportId.length).toBeGreaterThan(0);

          // Raster image share accepts valid PNG and rejects spoofed/SVG image payloads.
          const svgErr = yield* shares
            .publish({
              caller,
              ownerUserId,
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-img",
                slug: "bad-svg",
                title: "Bad SVG",
                kind: "image",
                mimeType: "image/svg+xml",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: Base64.encode(new TextEncoder().encode("<svg></svg>")),
                contentEncoding: "base64",
              },
            })
            .pipe(Effect.flip);
          expect(svgErr._tag).toBe("ArtifactShareValidationError");

          const spoofedPngErr = yield* shares
            .publish({
              caller,
              ownerUserId,
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-img",
                slug: "spoofed",
                title: "Spoofed",
                kind: "image",
                mimeType: "image/png",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: Base64.encode(new TextEncoder().encode("<html>xss</html>")),
                contentEncoding: "base64",
              },
            })
            .pipe(Effect.flip);
          expect(spoofedPngErr._tag).toBe("ArtifactShareValidationError");

          const validImg = yield* shares.publish({
            caller,
            ownerUserId,
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-img",
              slug: "shot",
              title: "Shot",
              kind: "image",
              mimeType: "image/png",
              summary: "",
              tags: [],
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              publishedVersion: 1,
              content: Base64.encode(VALID_PNG_BYTES),
              contentEncoding: "base64",
            },
          });
          const imgMeta = yield* shares.getForViewer({
            token: validImg.shareToken,
            viewerUserId: null,
          });
          expect(imgMeta.hasBlob).toBe(true);
          expect(imgMeta.content).toBeNull();
          const imgBlob = yield* shares.getBlobForViewer({
            token: validImg.shareToken,
            viewerUserId: null,
          });
          expect(imgBlob.mimeType).toBe("image/png");
          expect(imgBlob.bytes).toEqual(VALID_PNG_BYTES);

          // Revoke markdown share → immediate 404 & R2 blob purged.
          yield* shares.revoke({ caller, ownerUserId, shareId: published.shareId });
          const revokedErr = yield* shares
            .getForViewer({ token: rotated.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(revokedErr._tag).toBe("ArtifactShareNotFoundError");

          // deleteAllForUser sweeps remaining shares & R2 objects.
          expect(memoryR2.store.size).toBe(1);
          const deletedCount = yield* shares.deleteAllForUser(ownerUserId);
          expect(deletedCount).toBe(2);
          expect(memoryR2.store.size).toBe(0);
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
