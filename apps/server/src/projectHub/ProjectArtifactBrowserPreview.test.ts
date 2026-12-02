import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  CLIENT_GUARDED_RPC_SCOPES,
  ProjectId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import { layerProjectHubArtifactPreviewRoute } from "../http.ts";
import {
  createArtifactBrowserPreviewUrl,
  handleProjectHubArtifactPreviewRequest,
  PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX,
  PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS,
} from "./ProjectArtifactBrowserPreview.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

const PROJECT_ID = ProjectId.make("proj-artifact-preview");
const OTHER_PROJECT_ID = ProjectId.make("proj-other-preview");
const EXPECTED_CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

const SAMPLE_HTML_V1 = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Dashboard v1</title></head>
<body><h1>Metrics v1</h1><script>window.__rendered = "v1";</script></body>
</html>`;

const SAMPLE_HTML_V2 = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Dashboard v2</title></head>
<body><h1>Metrics v2</h1><script>window.__rendered = "v2";</script></body>
</html>`;

const makeTestLayer = (rootDir: string) =>
  Layer.mergeAll(
    ProjectHubLayer.layerTest(rootDir),
    AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  ).pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(rootDir, { prefix: "t3-artifact-preview-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withTestContext = <A, E>(
  run: (deps: {
    readonly projectHub: ProjectHubService.ProjectHubService["Service"];
    readonly db: ProjectHubDb.ProjectHubDb["Service"];
    readonly signer: AssetSigner.AssetSigner["Service"];
    readonly rootDir: string;
  }) => Effect.Effect<
    A,
    E,
    ProjectHubService.ProjectHubService | ProjectHubDb.ProjectHubDb | AssetSigner.AssetSigner
  >,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-preview-hub-" });
      const layer = makeTestLayer(rootDir);
      return yield* Effect.gen(function* () {
        const projectHub = yield* ProjectHubService.ProjectHubService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const signer = yield* AssetSigner.AssetSigner;
        yield* projectHub.enable({ projectId: PROJECT_ID });
        yield* projectHub.enable({ projectId: OTHER_PROJECT_ID });
        return yield* run({ projectHub, db, signer, rootDir });
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const dispatchPreviewRequest = (path: string, method: "GET" | "HEAD" = "GET") =>
  handleProjectHubArtifactPreviewRequest({ contentSecurityPolicy: EXPECTED_CSP }).pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request(`http://localhost:3773${path}`, { method })),
    ),
    Effect.map(HttpServerResponse.toWeb),
  );

describe("ProjectArtifactBrowserPreview", () => {
  it("guards the browser preview RPC with orchestration:read on server and client", () => {
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.projectHubArtifactBrowserPreviewUrl]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubArtifactBrowserPreviewUrl]).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it.effect(
    "mints a signed relative preview URL and serves HTML verbatim with sandbox CSP headers",
    () =>
      withTestContext(({ projectHub }) =>
        Effect.gen(function* () {
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "metrics-dashboard",
            title: "Metrics Dashboard",
            kind: "html",
            content: SAMPLE_HTML_V1,
          });

          const minted = yield* createArtifactBrowserPreviewUrl({
            projectId: PROJECT_ID,
            artifactId: published.artifact.id,
          });

          expect(minted.path.startsWith(`${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`)).toBe(
            true,
          );
          expect(Date.parse(minted.expiresAt)).toBeGreaterThan(0);

          const response = yield* dispatchPreviewRequest(minted.path);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
          expect(response.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
          expect(response.headers.get("x-content-type-options")).toBe("nosniff");
          expect(response.headers.get("referrer-policy")).toBe("no-referrer");
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(yield* Effect.promise(() => response.text())).toBe(SAMPLE_HTML_V1);

          const headResponse = yield* dispatchPreviewRequest(minted.path, "HEAD");
          expect(headResponse.status).toBe(200);
          expect(headResponse.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
          expect(yield* Effect.promise(() => headResponse.text())).toBe("");
        }),
      ),
  );

  it.live("serves the HTTP route through layerProjectHubArtifactPreviewRoute", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-preview-route-" });
        const context = yield* Layer.build(makeTestLayer(rootDir));
        const sharedLayer = Layer.succeedContext(context);
        const minted = yield* Effect.gen(function* () {
          const projectHub = yield* ProjectHubService.ProjectHubService;
          yield* projectHub.enable({ projectId: PROJECT_ID });
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "route-check",
            title: "Route Check",
            kind: "html",
            content: SAMPLE_HTML_V1,
          });
          return yield* createArtifactBrowserPreviewUrl({
            projectId: PROJECT_ID,
            artifactId: published.artifact.id,
          });
        }).pipe(Effect.provide(sharedLayer));

        const routeLayer = Layer.merge(layerProjectHubArtifactPreviewRoute, sharedLayer);
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

        const response = yield* Effect.promise(() =>
          handler(new Request(`http://localhost:3773${minted.path}`)),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("content-security-policy")).toBe(EXPECTED_CSP);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(yield* Effect.promise(() => response.text())).toBe(SAMPLE_HTML_V1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("pins the minted URL to the requested artifact version", () =>
    withTestContext(({ projectHub }) =>
      Effect.gen(function* () {
        const v1 = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "versioned-html",
          title: "Versioned HTML",
          kind: "html",
          content: SAMPLE_HTML_V1,
        });
        yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "versioned-html",
          title: "Versioned HTML",
          kind: "html",
          content: SAMPLE_HTML_V2,
        });

        const mintedV1 = yield* createArtifactBrowserPreviewUrl({
          projectId: PROJECT_ID,
          artifactId: v1.artifact.id,
          version: 1,
        });
        const responseV1 = yield* dispatchPreviewRequest(mintedV1.path);
        expect(responseV1.status).toBe(200);
        expect(yield* Effect.promise(() => responseV1.text())).toBe(SAMPLE_HTML_V1);

        const mintedLatest = yield* createArtifactBrowserPreviewUrl({
          projectId: PROJECT_ID,
          artifactId: v1.artifact.id,
        });
        const responseLatest = yield* dispatchPreviewRequest(mintedLatest.path);
        expect(responseLatest.status).toBe(200);
        expect(yield* Effect.promise(() => responseLatest.text())).toBe(SAMPLE_HTML_V2);
      }),
    ),
  );

  it.effect("rejects non-HTML artifacts, missing artifacts, and wrong projectId at mint time", () =>
    withTestContext(({ projectHub }) =>
      Effect.gen(function* () {
        const markdown = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "arch-doc",
          title: "Architecture",
          kind: "markdown",
          content: "# Spec",
        });
        const html = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "real-html",
          title: "Real HTML",
          kind: "html",
          content: SAMPLE_HTML_V1,
        });

        const nonHtmlExit = yield* Effect.exit(
          createArtifactBrowserPreviewUrl({
            projectId: PROJECT_ID,
            artifactId: markdown.artifact.id,
          }),
        );
        expect(Exit.isFailure(nonHtmlExit)).toBe(true);
        if (Exit.isFailure(nonHtmlExit)) {
          expect(String(nonHtmlExit.cause)).toContain("ProjectHubValidationError");
        }

        const wrongProjectExit = yield* Effect.exit(
          createArtifactBrowserPreviewUrl({
            projectId: OTHER_PROJECT_ID,
            artifactId: html.artifact.id,
          }),
        );
        expect(Exit.isFailure(wrongProjectExit)).toBe(true);
        if (Exit.isFailure(wrongProjectExit)) {
          expect(String(wrongProjectExit.cause)).toContain("ProjectHubNotFoundError");
        }

        const missingExit = yield* Effect.exit(
          createArtifactBrowserPreviewUrl({
            projectId: PROJECT_ID,
            artifactId: "does-not-exist",
          }),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);
        if (Exit.isFailure(missingExit)) {
          expect(String(missingExit.cause)).toContain("ProjectHubNotFoundError");
        }
      }),
    ),
  );

  it.effect(
    "rejects tampered, malformed, expired, and cross-domain tokens with 403 without leaking tokens",
    () =>
      withTestContext(({ projectHub, signer }) =>
        Effect.gen(function* () {
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "security-check",
            title: "Security Check",
            kind: "html",
            content: SAMPLE_HTML_V1,
          });
          const minted = yield* createArtifactBrowserPreviewUrl({
            projectId: PROJECT_ID,
            artifactId: published.artifact.id,
          });
          const rawToken = minted.path.slice(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`.length,
          );
          const [encodedPayload, signature] = rawToken.split(".");
          expect(encodedPayload).toBeTruthy();
          expect(signature).toBeTruthy();

          const tamperedSig = `${signature!.startsWith("a") ? "b" : "a"}${signature!.slice(1)}`;
          const tamperedRes = yield* dispatchPreviewRequest(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/${encodedPayload}.${tamperedSig}`,
          );
          expect(tamperedRes.status).toBe(403);
          expect(tamperedRes.headers.get("cache-control")).toBe("private, no-store");
          expect(tamperedRes.headers.get("x-content-type-options")).toBe("nosniff");
          expect(tamperedRes.headers.get("referrer-policy")).toBe("no-referrer");
          const tamperedText = yield* Effect.promise(() => tamperedRes.text());
          expect(tamperedText).not.toContain(encodedPayload!);
          expect(tamperedText).not.toContain(tamperedSig);

          const malformedRes = yield* dispatchPreviewRequest(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/not-a-valid-token`,
          );
          expect(malformedRes.status).toBe(403);

          const crossDomainPayload = base64UrlEncode(
            JSON.stringify({
              version: 1,
              kind: "attachment-upload",
              attachmentId: "att-1",
              name: "test.png",
              mimeType: "image/png",
              sizeBytes: 10,
              expiresAt: 60_000,
            }),
          );
          const crossDomainSig = yield* signer.sign(crossDomainPayload);
          const crossDomainRes = yield* dispatchPreviewRequest(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/${crossDomainPayload}.${crossDomainSig}`,
          );
          expect(crossDomainRes.status).toBe(403);

          yield* TestClock.adjust(`${PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS + 1_000} millis`);
          const expiredRes = yield* dispatchPreviewRequest(minted.path);
          expect(expiredRes.status).toBe(403);
        }),
      ),
  );

  it.effect("returns 404 when a previously signed artifact is deleted or no longer HTML", () =>
    withTestContext(({ projectHub, db }) =>
      Effect.gen(function* () {
        const published = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "ephemeral-html",
          title: "Ephemeral HTML",
          kind: "html",
          content: SAMPLE_HTML_V1,
        });
        const minted = yield* createArtifactBrowserPreviewUrl({
          projectId: PROJECT_ID,
          artifactId: published.artifact.id,
        });

        yield* db.sql`UPDATE hub_artifacts SET kind = 'markdown' WHERE id = ${published.artifact.id}`;
        const nonHtmlRes = yield* dispatchPreviewRequest(minted.path);
        expect(nonHtmlRes.status).toBe(404);

        yield* db.sql`DELETE FROM hub_artifacts WHERE id = ${published.artifact.id}`;
        const deletedRes = yield* dispatchPreviewRequest(minted.path);
        expect(deletedRes.status).toBe(404);
      }),
    ),
  );
});
