import {
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
  type ProjectHubArtifactBrowserPreviewUrlInput,
  type ProjectHubArtifactBrowserPreviewUrlResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import { requestUrl } from "../requestUrl.ts";
import { ProjectHubStorageError, ProjectHubValidationError } from "./ProjectHubErrors.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

export const PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX = "/api/project-hub/artifacts/preview";
export const PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS = 30 * 60 * 1000;

const ArtifactBrowserPreviewClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("project-hub-artifact-preview"),
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  version: PositiveInt,
  exp: Schema.Finite,
});
type ArtifactBrowserPreviewClaims = typeof ArtifactBrowserPreviewClaims.Type;

const encodeClaims = Schema.encodeSync(Schema.fromJsonString(ArtifactBrowserPreviewClaims));
const decodeClaimsOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(ArtifactBrowserPreviewClaims),
);

const PRIVATE_ERROR_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
} as const;

function decodeClaims(encodedPayload: string): ArtifactBrowserPreviewClaims | null {
  try {
    const decoded = decodeClaimsOption(base64UrlDecodeUtf8(encodedPayload));
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
}

export const createArtifactBrowserPreviewUrl = Effect.fn("ProjectArtifactBrowserPreview.createUrl")(
  function* (input: ProjectHubArtifactBrowserPreviewUrlInput) {
    const projectHub = yield* ProjectHubService.ProjectHubService;
    const resolved = yield* projectHub.resolveArtifactVersion(
      input.projectId,
      input.artifactId,
      input.version,
    );
    if (resolved.artifact.projectId !== input.projectId || resolved.artifact.kind !== "html") {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: "Only HTML artifacts can be opened in a browser",
      });
    }

    const exp = (yield* Clock.currentTimeMillis) + PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS;
    const encodedPayload = base64UrlEncode(
      encodeClaims({
        v: 1,
        kind: "project-hub-artifact-preview",
        projectId: resolved.artifact.projectId,
        artifactId: resolved.artifact.id,
        version: resolved.version.version,
        exp,
      }),
    );

    const signer = yield* AssetSigner.AssetSigner;
    const signature = yield* signer.sign(encodedPayload).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifact.browserPreviewUrl.sign",
            cause,
          }),
      ),
    );

    return {
      path: `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(exp)),
    } satisfies ProjectHubArtifactBrowserPreviewUrlResult;
  },
);

const validateArtifactBrowserPreviewToken = Effect.fn(
  "ProjectArtifactBrowserPreview.validateToken",
)(function* (token: string) {
  if (token.length === 0 || token.includes("/")) {
    return null;
  }
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment !== undefined) {
    return null;
  }

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to verify project hub artifact preview signature.", { cause }),
    ),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) {
    return null;
  }

  const claims = decodeClaims(encodedPayload);
  if (claims === null || claims.exp <= (yield* Clock.currentTimeMillis)) {
    return null;
  }
  return claims;
});

export const handleProjectHubArtifactPreviewRequest = Effect.fn(
  "ProjectArtifactBrowserPreview.handleHttpRequest",
)(function* (options: { readonly contentSecurityPolicy: string }) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", {
      status: 400,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const prefixWithSlash = `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`;
  if (!url.value.pathname.startsWith(prefixWithSlash)) {
    return HttpServerResponse.text("Not Found", {
      status: 404,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }
  const token = url.value.pathname.slice(prefixWithSlash.length);
  const claims = yield* validateArtifactBrowserPreviewToken(token);
  if (claims === null) {
    return HttpServerResponse.text("Forbidden", {
      status: 403,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const projectHub = yield* ProjectHubService.ProjectHubService;
  const loaded = yield* projectHub
    .readArtifact(claims.projectId, claims.artifactId, claims.version)
    .pipe(
      Effect.catchTags({
        ProjectHubNotFoundError: () => Effect.succeed(null),
        ProjectHubNotEnabledError: () => Effect.succeed(null),
        ProjectHubValidationError: () => Effect.succeed(null),
        ProjectHubConflictError: () => Effect.succeed(null),
        ProjectHubClaimLostError: () => Effect.succeed(null),
        ProjectHubCrossProjectDeniedError: () => Effect.succeed(null),
        ProjectHubStorageError: () => Effect.succeed("storage_error" as const),
      }),
    );

  if (loaded === "storage_error") {
    return HttpServerResponse.text("Internal Server Error", {
      status: 500,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }
  if (
    loaded === null ||
    loaded.artifact.id !== claims.artifactId ||
    loaded.artifact.projectId !== claims.projectId ||
    loaded.artifact.kind !== "html"
  ) {
    return HttpServerResponse.text("Not Found", {
      status: 404,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const body = new TextEncoder().encode(loaded.content);
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": options.contentSecurityPolicy,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    "Content-Length": String(body.byteLength),
  };
  return request.method === "HEAD"
    ? HttpServerResponse.empty({ status: 200, headers })
    : HttpServerResponse.uint8Array(body, { headers });
});
