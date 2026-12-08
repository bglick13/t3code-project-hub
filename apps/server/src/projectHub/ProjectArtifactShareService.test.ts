import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CLIENT_GUARDED_RPC_SCOPES,
  EnvironmentId,
  ProjectId,
  WS_METHODS,
} from "@t3tools/contracts";
import type {
  RelayServerSharePublishRequest,
  RelayServerShareUpdateConfigRequest,
  RelayServerShareUpdateSnapshotRequest,
} from "@t3tools/contracts/relay";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectArtifactShareService from "./ProjectArtifactShareService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_PNG_DATA_URI = `data:image/png;base64,${Base64.encode(VALID_PNG_BYTES)}`;

interface RecordedRelayCalls {
  readonly publishes: Array<RelayServerSharePublishRequest>;
  readonly snapshotUpdates: Array<RelayServerShareUpdateSnapshotRequest>;
  readonly configUpdates: Array<RelayServerShareUpdateConfigRequest>;
  readonly rotations: Array<string>;
  readonly revokes: Array<string>;
  revokeReturns404: boolean;
}

const makeMockRelayLayer = (recorded: RecordedRelayCalls) => {
  let tokenSeq = 0;
  let snapshotSeq = 0;
  return Layer.succeed(ProjectArtifactShareService.ArtifactShareRelayTransport, {
    isConnected: () => Effect.succeed(true),
    getEnvironmentId: () => Effect.succeed(EnvironmentId.make("env-test-1")),
    getHostedAppOrigin: () => Effect.succeed("https://app.b3hub.dev"),
    publish: (_envId, payload) =>
      Effect.sync(() => {
        recorded.publishes.push(payload);
        tokenSeq += 1;
        snapshotSeq = 1;
        return {
          shareId: `share-${tokenSeq}`,
          shareToken: `tok-${tokenSeq}`,
          accessMode: payload.accessMode,
          defaultRole: payload.defaultRole,
          grants: [...payload.grants],
          publishedVersion: payload.publishedVersion,
          snapshotSeq,
          contentSha256: "a".repeat(64),
          contentByteSize: payload.content.length,
          createdAt: "2026-12-08T01:00:00.000Z",
          updatedAt: "2026-12-08T01:00:00.000Z",
        };
      }),
    updateSnapshot: (_envId, shareId, payload) =>
      Effect.sync(() => {
        recorded.snapshotUpdates.push(payload);
        snapshotSeq += 1;
        return {
          shareId,
          publishedVersion: payload.publishedVersion,
          snapshotSeq,
          contentSha256: "b".repeat(64),
          contentByteSize: payload.content.length,
          updatedAt: "2026-12-08T02:00:00.000Z",
        };
      }),
    updateConfig: (_envId, shareId, payload) =>
      Effect.sync(() => {
        recorded.configUpdates.push(payload);
        return {
          shareId,
          accessMode: payload.accessMode,
          defaultRole: payload.defaultRole,
          grants: [...payload.grants],
          updatedAt: "2026-12-08T02:30:00.000Z",
        };
      }),
    rotateToken: (_envId, shareId) =>
      Effect.sync(() => {
        recorded.rotations.push(shareId);
        tokenSeq += 1;
        return {
          shareId,
          shareToken: `tok-rotated-${tokenSeq}`,
          updatedAt: "2026-12-08T03:00:00.000Z",
        };
      }),
    revoke: (_envId, shareId) =>
      Effect.suspend(() => {
        recorded.revokes.push(shareId);
        if (recorded.revokeReturns404) {
          return Effect.fail(
            new ProjectArtifactShareService.ArtifactShareRelayError({
              operation: "revoke",
              status: 404,
              message: "Not found",
            }),
          );
        }
        return Effect.succeed({ ok: true });
      }),
  });
};

const makeTestLayer = (rootDir: string, recorded: RecordedRelayCalls) => {
  const dbLayer = ProjectHubDb.layerMemory(rootDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
  const feedersLayer = ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inboxLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const artifactLayer = ProjectArtifactService.layer.pipe(
    Layer.provideMerge(feedersLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return ProjectArtifactShareService.layer.pipe(
    Layer.provideMerge(artifactLayer),
    Layer.provide(makeMockRelayLayer(recorded)),
    Layer.provide(NodeCrypto.layer),
  );
};

describe("ProjectArtifactShareService", () => {
  it("aligns server RPC scopes with client guarded RPC scopes for all artifact share methods", () => {
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.projectHubArtifactShareGet]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubArtifactShareGet]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.projectHubArtifactShareList]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubArtifactShareList]).toBe(
      AuthOrchestrationReadScope,
    );
    for (const method of [
      WS_METHODS.projectHubArtifactSharePublish,
      WS_METHODS.projectHubArtifactShareUpdate,
      WS_METHODS.projectHubArtifactShareRotate,
      WS_METHODS.projectHubArtifactShareRevoke,
    ] as const) {
      expect(RPC_REQUIRED_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
    }
  });

  it.effect("scrubs local metadata, gates on secret warnings, updates, rotates, and revokes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-svc-" });
      const recorded: RecordedRelayCalls = {
        publishes: [],
        snapshotUpdates: [],
        configUpdates: [],
        rotations: [],
        revokes: [],
        revokeReturns404: false,
      };
      const projectId = ProjectId.make("proj-secret-internal-id");

      yield* Effect.gen(function* () {
        const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;

        yield* configSvc.upsert({ projectId, enabled: true, goal: "Test shareable artifacts" });

        // Publish a markdown artifact with a local sourcePath and a secret token.
        const created = yield* artifacts.publish({
          projectId,
          slug: "runbook",
          title: "Deploy Runbook",
          kind: "markdown",
          sourcePath: "/home/ben/private/runbook.md",
          content: "# Runbook\nAWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE\n",
        });

        // Without acknowledgeSecrets, secret-scan returns warnings and never calls relay.
        const warningResult = yield* shares.publishShare({
          projectId,
          artifactId: created.artifact.id,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          showOwnerName: false,
        });
        expect(warningResult.status).toBe("secret_warning");
        if (warningResult.status === "secret_warning") {
          expect(warningResult.warnings.length).toBe(1);
          expect(warningResult.warnings[0]?.ruleId).toBe("aws_access_key");
        }
        expect(recorded.publishes.length).toBe(0);

        // Consumer webmail domain wildcards are rejected before calling relay.
        const webmailErr = yield* shares
          .publishShare({
            projectId,
            artifactId: created.artifact.id,
            accessMode: "email_list",
            defaultRole: "viewer",
            grants: [{ grantType: "domain", principal: "gmail.com", role: "viewer" }],
            showOwnerName: false,
            acknowledgeSecrets: true,
          })
          .pipe(Effect.flip);
        expect(webmailErr._tag).toBe("ProjectHubValidationError");

        // With acknowledgeSecrets: true, publishes cleanly with scrubbed payload.
        const published = yield* shares.publishShare({
          projectId,
          artifactId: created.artifact.id,
          accessMode: "email_list",
          defaultRole: "viewer",
          grants: [{ grantType: "email", principal: "Alice@Acme.com", role: "commenter" }],
          showOwnerName: true,
          ownerDisplayName: "Ben",
          acknowledgeSecrets: true,
        });
        expect(published.status).toBe("published");
        if (published.status === "published") {
          expect(published.share.shareUrl).toBe("https://app.b3hub.dev/s/tok-1");
          expect(published.share.publishedVersion).toBe(1);
          expect(published.share.grants).toEqual([
            { grantType: "email", principal: "alice@acme.com", role: "commenter" },
          ]);
        }
        expect(recorded.publishes.length).toBe(1);
        const sentPayload = recorded.publishes[0]!;
        expect("sourcePath" in sentPayload).toBe(false);
        expect("projectId" in sentPayload).toBe(false);
        expect(sentPayload.sourceProjectHash).toMatch(/^[0-9a-f]{64}$/u);
        expect(sentPayload.sourceProjectHash).not.toContain(projectId);

        // Publish v2 locally and republish snapshot.
        yield* artifacts.publish({
          projectId,
          slug: "runbook",
          title: "Deploy Runbook v2",
          kind: "markdown",
          content: "# Runbook v2\nClean content without secrets.\n",
        });
        const updated = yield* shares.updateShare({
          projectId,
          artifactId: created.artifact.id,
          republishSnapshot: true,
          accessMode: "public",
          defaultRole: "commenter",
          grants: [],
        });
        expect(updated.status).toBe("updated");
        if (updated.status === "updated") {
          expect(updated.share.publishedVersion).toBe(2);
          expect(updated.share.snapshotSeq).toBe(2);
          expect(updated.share.accessMode).toBe("public");
          expect(updated.share.defaultRole).toBe("commenter");
        }

        // Rotate link updates local shareUrl.
        const rotated = yield* shares.rotateShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(rotated.share.shareUrl).toBe("https://app.b3hub.dev/s/tok-rotated-2");

        // List & get share reflect current DB state.
        const listed = yield* shares.listShares({ projectId });
        expect(listed.relayConnected).toBe(true);
        expect(listed.shares.length).toBe(1);
        expect(listed.shares[0]?.shareUrl).toBe("https://app.b3hub.dev/s/tok-rotated-2");

        // Revoke cleans local row even if relay returns 404.
        recorded.revokeReturns404 = true;
        const revoked = yield* shares.revokeShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(revoked.revoked).toBe(true);
        const afterRevoke = yield* shares.getShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(afterRevoke.share).toBeNull();
      }).pipe(Effect.provide(makeTestLayer(rootDir, recorded)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("validates raster image magic bytes and rejects SVG, remote URLs, and file_ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-img-" });
      const recorded: RecordedRelayCalls = {
        publishes: [],
        snapshotUpdates: [],
        configUpdates: [],
        rotations: [],
        revokes: [],
        revokeReturns404: false,
      };
      const projectId = ProjectId.make("proj-img-test");

      yield* Effect.gen(function* () {
        const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;
        yield* configSvc.upsert({ projectId, enabled: true, goal: "Image test" });

        // Reject inline SVG.
        const svg = yield* artifacts.publish({
          projectId,
          slug: "svg-img",
          title: "SVG",
          kind: "image",
          mimeType: "image/svg+xml",
          content: `data:image/svg+xml;base64,${Base64.encode(new TextEncoder().encode("<svg/>"))}`,
        });
        const svgErr = yield* shares
          .publishShare({
            projectId,
            artifactId: svg.artifact.id,
            accessMode: "public",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(svgErr._tag).toBe("ProjectHubValidationError");

        // Reject remote image URL (SSRF prevention).
        const remote = yield* artifacts.publish({
          projectId,
          slug: "remote-img",
          title: "Remote",
          kind: "image",
          mimeType: "image/png",
          content: "https://internal.local/secret.png",
        });
        const remoteErr = yield* shares
          .publishShare({
            projectId,
            artifactId: remote.artifact.id,
            accessMode: "public",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(remoteErr._tag).toBe("ProjectHubValidationError");

        // Reject file_ref artifacts.
        const fileRef = yield* artifacts.publish({
          projectId,
          slug: "local-ref",
          title: "Local File",
          kind: "file_ref",
          content: "/etc/passwd",
        });
        const fileRefErr = yield* shares
          .publishShare({
            projectId,
            artifactId: fileRef.artifact.id,
            accessMode: "public",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(fileRefErr._tag).toBe("ProjectHubValidationError");

        // Accept valid raster PNG.
        const png = yield* artifacts.publish({
          projectId,
          slug: "valid-png",
          title: "Screenshot",
          kind: "image",
          mimeType: "image/png",
          content: VALID_PNG_DATA_URI,
        });
        const ok = yield* shares.publishShare({
          projectId,
          artifactId: png.artifact.id,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          showOwnerName: false,
        });
        expect(ok.status).toBe("published");
        expect(recorded.publishes[0]?.contentEncoding).toBe("base64");
        expect(recorded.publishes[0]?.mimeType).toBe("image/png");
      }).pipe(Effect.provide(makeTestLayer(rootDir, recorded)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
