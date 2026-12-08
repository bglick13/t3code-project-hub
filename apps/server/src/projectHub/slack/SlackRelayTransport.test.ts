// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- loopback HTTP test double for Slack relay endpoints
import * as NodeHttp from "node:http";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type {
  RelaySlackDeliveryEnvelope,
  RelaySlackEventProofPayload,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_SLACK_EVENT_HEADER,
  RELAY_SLACK_EVENT_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../../cloud/config.ts";
import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ServerHttp from "../../http.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";

const ENV_ID = EnvironmentId.make("env-relay-test-1");
const CLOUD_USER_ID = "user_cloud_ben";
const ENV_CREDENTIAL = "t3env_test_credential_secret";
const TEST_PROJECT_ID = ProjectId.make("project-relay-alpha");

const makeInMemorySecretStoreLayer = (initial?: ReadonlyArray<readonly [string, string]>) =>
  Layer.sync(ServerSecretStore.ServerSecretStore, () => {
    const store = new Map<string, Uint8Array>();
    for (const [key, value] of initial ?? []) {
      store.set(key, new TextEncoder().encode(value));
    }
    return ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          store.set(name, new Uint8Array(value));
        }),
      create: (name, value) =>
        Effect.sync(() => {
          if (store.has(name)) return false;
          store.set(name, new Uint8Array(value));
          return true;
        }),
      getOrCreateRandom: (name, byteLength) =>
        Effect.sync(() => {
          const existing = store.get(name);
          if (existing !== undefined) return existing;
          const bytes = new Uint8Array(byteLength);
          store.set(name, bytes);
          return bytes;
        }),
      remove: (name) =>
        Effect.sync(() => {
          store.delete(name);
        }),
    });
  });

const makeEndpointRuntimeLayer = (readyConnectionsRef: Ref.Ref<number | null>) =>
  Layer.succeed(
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig: () => Effect.succeed({ status: "disabled" }),
      inspectConnector: Ref.get(readyConnectionsRef).pipe(
        Effect.map((readyConnections) =>
          readyConnections === null
            ? null
            : {
                pid: 4242,
                readyConnections,
                hostname: "env-test.relay.b3hub.dev",
                origin: "http://127.0.0.1:3773",
                protocol: "quic",
              },
        ),
      ),
      readinessChanged: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );

const makeServerEnvironmentLayer = (environmentId: EnvironmentId = ENV_ID) =>
  Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
      getCapabilities: Effect.die("unused"),
      setLabel: () => Effect.void,
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
  );

interface LoopbackRelayFixture {
  readonly baseUrl: string;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly auth: string | undefined;
    readonly body: unknown;
  }>;
  readonly state: {
    nextStartAttemptId: string | null;
    statusResponse: {
      readonly connected: boolean;
      readonly installation: {
        readonly installationId: string;
        readonly teamId: string;
        readonly teamName: string;
        readonly appId: string;
        readonly botUserId: string;
        readonly slackUserId: string;
        readonly status: "active" | "reauth_required";
        readonly dmChannelId: string | null;
        readonly homeChannelIds: ReadonlyArray<string>;
        readonly completedAttemptId: string | null;
        readonly updatedAt: string;
      } | null;
    };
    syncChannelsError: "none" | "forbidden" | "reauth_required";
    proxyMode: "ok" | "reauth_required";
  };
}

const startLoopbackRelayFixture = () =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: LoopbackRelayFixture["requests"] = [];
      const state: LoopbackRelayFixture["state"] = {
        nextStartAttemptId: null,
        statusResponse: { connected: false, installation: null },
        syncChannelsError: "none",
        proxyMode: "ok",
      };

      const server = NodeHttp.createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          let parsedBody: unknown = null;
          if (rawBody.length > 0) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              parsedBody = rawBody;
            }
          }
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          requests.push({
            method: req.method ?? "GET",
            path: url.pathname,
            auth: req.headers.authorization,
            body: parsedBody,
          });

          if (req.method === "POST" && url.pathname === "/v1/server/slack/oauth/start") {
            const payload = parsedBody as { readonly clientAttemptId?: string };
            state.nextStartAttemptId = payload.clientAttemptId ?? null;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                authorizeUrl: `${baseUrl}/v1/slack/oauth/authorize?t=launch_ticket_123`,
                expiresAt: "2099-12-08T22:00:00.000Z",
              }),
            );
            return;
          }

          if (req.method === "GET" && url.pathname === "/v1/server/slack/status") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(state.statusResponse));
            return;
          }

          if (req.method === "DELETE" && url.pathname === "/v1/server/slack/installation") {
            state.statusResponse = { connected: false, installation: null };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (req.method === "PUT" && url.pathname === "/v1/server/slack/channels") {
            if (state.syncChannelsError === "forbidden") {
              res.writeHead(403, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  _tag: "RelaySlackForbiddenError",
                  code: "slack_forbidden",
                  reason: "Home channels must first receive a routed Slack event.",
                  traceId: "trace-1",
                }),
              );
              return;
            }
            if (state.syncChannelsError === "reauth_required") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  _tag: "RelaySlackReauthRequiredError",
                  code: "slack_reauth_required",
                  reason: "tokens_revoked",
                  traceId: "trace-1",
                }),
              );
              return;
            }
            const payload = parsedBody as { readonly channelIds?: ReadonlyArray<string> };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, channelIds: payload.channelIds ?? [] }));
            return;
          }

          if (req.method === "POST" && url.pathname.startsWith("/v1/server/slack/api/")) {
            if (state.proxyMode === "reauth_required") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  code: "slack_reauth_required",
                  reason: "token_revoked",
                }),
              );
              return;
            }
            const method = decodeURIComponent(url.pathname.slice("/v1/server/slack/api/".length));
            if (method === "users.info") {
              const payload = parsedBody as { readonly user?: string };
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: true,
                  user: {
                    id: payload.user ?? "U01BEN",
                    profile: { display_name: "Ben" },
                  },
                }),
              );
              return;
            }
            if (method === "chat.postMessage") {
              const payload = parsedBody as { readonly channel?: string };
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: true,
                  channel: payload.channel ?? "D01DM",
                  ts: "1733660100.000100",
                }),
              );
              return;
            }
            if (method === "reactions.add" || method === "reactions.remove") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
              return;
            }
            if (method === "conversations.history" || method === "conversations.replies") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true, messages: [] }));
              return;
            }
          }

          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false }));
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      return { server, fixture: { baseUrl, requests, state } satisfies LoopbackRelayFixture };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ fixture }) => fixture));

const generateEd25519PemPair = Effect.sync(() =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  }),
);

const signRelaySlackEvent = (input: {
  readonly privateKey: string;
  readonly issuer: string;
  readonly environmentId: EnvironmentId;
  readonly cloudUserId?: string;
  readonly envelope: RelaySlackDeliveryEnvelope;
  readonly bodyTextOverride?: string;
  readonly expOffsetSeconds?: number;
  readonly jti?: string;
}) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const now = yield* DateTime.now;
    const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
    const bodyText = input.bodyTextOverride ?? JSON.stringify(input.envelope);
    const bodyBytes = new TextEncoder().encode(bodyText);
    const bodySha256 = yield* digest.digestHex(Digest.sha256, bodyBytes);
    const jti = input.jti ?? (yield* random.uuidV4());
    const claims: RelaySlackEventProofPayload = {
      iss: normalizeRelayIssuer(input.issuer),
      aud: `t3-env:${input.environmentId}`,
      sub: input.cloudUserId ?? CLOUD_USER_ID,
      jti,
      iat: nowSeconds,
      exp: nowSeconds + (input.expOffsetSeconds ?? 120),
      environmentId: input.environmentId,
      deliveryId: input.envelope.deliveryId,
      kind: input.envelope.kind,
      bodySha256,
    };
    const token = yield* signRelayJwt({
      privateKey: input.privateKey,
      typ: RELAY_SLACK_EVENT_TYP,
      payload: claims,
    });
    return { token, bodyText, bodyBytes };
  });

const buildRelayTestRuntime = (options: {
  readonly relayBaseUrl: string;
  readonly publicKey: string;
  readonly readyConnections?: number | null;
  readonly copiedFrom?: EnvironmentId | null;
  readonly linked?: boolean;
}) =>
  Effect.gen(function* () {
    const readyRef = yield* Ref.make<number | null>(
      options.readyConnections === undefined ? 2 : options.readyConnections,
    );
    const secrets: Array<readonly [string, string]> =
      options.linked === false
        ? []
        : [
            [RELAY_URL_SECRET, options.relayBaseUrl],
            [RELAY_ISSUER_SECRET, options.relayBaseUrl],
            [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, ENV_CREDENTIAL],
            [CLOUD_LINKED_USER_ID, CLOUD_USER_ID],
            [CLOUD_MINT_PUBLIC_KEY, options.publicKey],
            [
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              JSON.stringify({
                providerKind: "cloudflare_tunnel",
                connectorToken: "cf-connector-token",
              }),
            ],
          ];

    const dbLayer = ProjectHubDb.layerMemory("/tmp/t3-slack-relay-test");
    const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
    const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
    const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(inboxLayer));
    const secretLayer = makeInMemorySecretStoreLayer(secrets);
    const ownershipLayer = StateOwnership.layerCopiedFrom(options.copiedFrom ?? null);
    const clientLayer = SlackClient.layer.pipe(Layer.provide(FetchHttpClient.layer));
    const mirrorLayer = SlackOutboundMirror.layer.pipe(
      Layer.provideMerge(outboxLayer),
      Layer.provideMerge(clientLayer),
      Layer.provideMerge(secretLayer),
      Layer.provideMerge(ownershipLayer),
      Layer.provide(PlatformNodeCrypto.layer),
    );
    const slackLayer = ProjectHubSlackService.layer.pipe(
      Layer.provideMerge(mirrorLayer),
      Layer.provideMerge(makeServerEnvironmentLayer(ENV_ID)),
      Layer.provideMerge(makeEndpointRuntimeLayer(readyRef)),
      Layer.provide(PlatformNodeCrypto.layer),
    );

    return { slackLayer, readyRef };
  });

it.live(
  "SlackClient relay proxy sends POST JSON with bearer credential and maps 401 slack_reauth_required",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const client = yield* SlackClient.makeSlackClient().pipe(
          Effect.provide(FetchHttpClient.layer),
        );
        const relayAuth: SlackClient.SlackApiAuth = {
          mode: "relay",
          relayBaseUrl: relay.baseUrl,
          environmentCredential: ENV_CREDENTIAL,
        };

        const user = yield* client.usersInfo({ botToken: relayAuth, user: "U01BEN" });
        expect(user).toEqual({ id: "U01BEN", displayName: "Ben" });
        expect(relay.requests[0]).toEqual({
          method: "POST",
          path: "/v1/server/slack/api/users.info",
          auth: `Bearer ${ENV_CREDENTIAL}`,
          body: { user: "U01BEN" },
        });

        relay.state.proxyMode = "reauth_required";
        const exit = yield* Effect.exit(
          client.chatPostMessage({
            botToken: relayAuth,
            channel: "D01DM",
            text: "Hello from relay",
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
          expect(failure?._tag === "Fail" && failure.error._tag).toBe("SlackReauthRequiredError");
        }
      }),
    ),
);

it.live(
  "POST /api/project-hub/slack/relay-event verifies Ed25519 JWT + SHA-256 and rejects tampered, expired, wrong-aud, replayed, and oversized payloads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const { slackLayer } = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });

        const { handler } = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              ServerHttp.layerProjectHubSlackRelayEventRoute.pipe(
                Layer.provideMerge(slackLayer),
                Layer.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
              ),
              { disableLogger: true },
            ),
          ),
          ({ dispose }) => Effect.promise(dispose),
        );

        const post = (request: Request) => Effect.promise(() => handler(request));

        // Unsigned request fails closed with 401.
        const missingProofRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            body: "{}",
          }),
        );
        expect(missingProofRes.status).toBe(401);

        // Oversized (>256 KiB) request fails closed with 413.
        const oversizedRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: { [RELAY_SLACK_EVENT_HEADER]: "dummy.jwt.value" },
            body: "a".repeat(256 * 1024 + 16),
          }),
        );
        expect(oversizedRes.status).toBe(413);

        const revokedEnvelope: RelaySlackDeliveryEnvelope = {
          kind: "revoked",
          deliveryId: "del-1",
          teamId: "T01TEAM",
          installationId: "inst-1",
          reason: "tokens_revoked",
        };

        // Valid signed request succeeds with 202.
        const valid = yield* signRelaySlackEvent({
          privateKey: keys.privateKey,
          issuer: relay.baseUrl,
          environmentId: ENV_ID,
          envelope: revokedEnvelope,
          jti: "jti-fixed-1",
        });
        const okRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: valid.token,
            },
            body: valid.bodyText,
          }),
        );
        expect(okRes.status).toBe(202);

        // Exact replay of the same jti fails closed with 401.
        const replayRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: valid.token,
            },
            body: valid.bodyText,
          }),
        );
        expect(replayRes.status).toBe(401);

        // Tampered body (bodySha256 mismatch) fails closed with 401.
        const tamperedRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: valid.token,
            },
            body: JSON.stringify({ ...revokedEnvelope, reason: "app_uninstalled" }),
          }),
        );
        expect(tamperedRes.status).toBe(401);

        // Expired JWT fails closed with 401.
        const expired = yield* signRelaySlackEvent({
          privateKey: keys.privateKey,
          issuer: relay.baseUrl,
          environmentId: ENV_ID,
          envelope: revokedEnvelope,
          expOffsetSeconds: -180,
        });
        const expiredRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: expired.token,
            },
            body: expired.bodyText,
          }),
        );
        expect(expiredRes.status).toBe(401);

        // Wrong audience / environmentId fails closed with 401.
        const wrongAud = yield* signRelaySlackEvent({
          privateKey: keys.privateKey,
          issuer: relay.baseUrl,
          environmentId: EnvironmentId.make("env-other"),
          envelope: revokedEnvelope,
        });
        const wrongAudRes = yield* post(
          new Request("http://127.0.0.1/api/project-hub/slack/relay-event", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [RELAY_SLACK_EVENT_HEADER]: wrongAud.token,
            },
            body: wrongAud.bodyText,
          }),
        );
        expect(wrongAudRes.status).toBe(401);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService runs 4-state Relay OAuth lifecycle, auto-enrolls installer, rejects unsolicited oauth_completed, and tracks tunnelReachable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const { slackLayer, readyRef } = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          readyConnections: 2,
        });

        yield* Effect.gen(function* () {
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          const initial = yield* slack.getStatus();
          expect(initial.connectionState).toBe("disconnected");
          expect(initial.relayAvailable).toBe(true);
          expect(initial.tunnelReachable).toBe(true);

          // Unsolicited oauth_completed without a live attempt is rejected fail-closed.
          const unsolicited = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-unsolicited",
              clientAttemptId: "attempt-unknown",
              installationId: "inst-1",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T21:55:00.000Z",
            },
          });
          const rejected = yield* slack.handleRelayEvent({
            proofToken: unsolicited.token,
            rawBodyBytes: unsolicited.bodyBytes,
            rawBodyText: unsolicited.bodyText,
          });
          expect(rejected).toEqual({
            accepted: false,
            status: 403,
            reason: "unexpected_oauth_completion",
          });

          // Start OAuth transitions to connecting.
          const started = yield* slack.startOAuth({ returnSurface: "desktop" });
          expect(started.authorizeUrl).toContain("/v1/slack/oauth/authorize?t=");
          expect(started.status.connectionState).toBe("connecting");
          expect(started.status.transportMode).toBe("relay");
          expect(relay.state.nextStartAttemptId).not.toBeNull();

          // Signed oauth_completed with matching attemptId completes connection + auto-enrolls user.
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-1",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T21:56:00.000Z",
            },
          };
          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-complete",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-1",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T21:56:00.000Z",
            },
          });
          const accepted = yield* slack.handleRelayEvent({
            proofToken: completed.token,
            rawBodyBytes: completed.bodyBytes,
            rawBodyText: completed.bodyText,
          });
          expect(accepted).toEqual({ accepted: true, kind: "oauth_completed" });

          const connected = yield* slack.getStatus();
          expect(connected.connectionState).toBe("connected");
          expect(connected.transportMode).toBe("relay");
          expect(connected.teamId).toBe("T05PANGRAM");
          expect(connected.installedByUserId).toBe("U05BEN");
          expect(connected.tunnelReachable).toBe(true);
          expect(connected.users).toEqual([
            expect.objectContaining({
              userId: "U05BEN",
              displayName: "Ben",
              addedBy: "slack_oauth",
            }),
          ]);

          // Tunnel drop flips tunnelReachable to false WITHOUT requiring reauth.
          yield* Ref.set(readyRef, 0);
          const offlineTunnel = yield* slack.getStatus();
          expect(offlineTunnel.connectionState).toBe("connected");
          expect(offlineTunnel.tunnelReachable).toBe(false);
          expect(offlineTunnel.reauthReason).toBeNull();

          // Revoked event transitions to reauth_required.
          const revoked = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "revoked",
              deliveryId: "del-revoked",
              teamId: "T05PANGRAM",
              installationId: "inst-1",
              reason: "app_uninstalled",
            },
          });
          yield* slack.handleRelayEvent({
            proofToken: revoked.token,
            rawBodyBytes: revoked.bodyBytes,
            rawBodyText: revoked.bodyText,
          });
          const reauth = yield* slack.getStatus();
          expect(reauth.connectionState).toBe("reauth_required");
          expect(reauth.reauthReason).toBe("app_uninstalled");

          // Superseded event transitions cleanly to disconnected.
          const superseded = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "superseded",
              deliveryId: "del-superseded",
              teamId: "T05PANGRAM",
              installationId: "inst-1",
              supersededByEnvironmentId: EnvironmentId.make("env-mac"),
            },
          });
          yield* slack.handleRelayEvent({
            proofToken: superseded.token,
            rawBodyBytes: superseded.bodyBytes,
            rawBodyText: superseded.bodyText,
          });
          const afterSuperseded = yield* slack.getStatus();
          expect(afterSuperseded.connectionState).toBe("disconnected");
          expect(afterSuperseded.teamId).toBeNull();
        }).pipe(Effect.provide(slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService reconciles pending OAuth via GET /v1/server/slack/status, syncs home channels with 403 error, and preserves hubs on disconnect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const { slackLayer } = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });

        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          yield* configService.upsert({
            projectId: TEST_PROJECT_ID,
            goal: "Test Hub",
          });

          // Start OAuth, then simulate callback pushed while tunnel was briefly down:
          // relay /v1/server/slack/status holds completedAttemptId.
          yield* slack.startOAuth({ returnSurface: "web" });
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-2",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T21:57:00.000Z",
            },
          };

          const reconciled = yield* slack.getStatus();
          expect(reconciled.connectionState).toBe("connected");
          expect(reconciled.teamId).toBe("T05PANGRAM");
          expect(reconciled.users[0]?.displayName).toBe("Ben");

          // Home channel sync surfaces 403 slack_forbidden clearly.
          relay.state.syncChannelsError = "forbidden";
          const forbiddenExit = yield* Effect.exit(
            slack.updateHub({
              projectId: TEST_PROJECT_ID,
              enabled: true,
              handle: "alpha",
              homeChannelId: "C01UNSEEN",
            }),
          );
          expect(Exit.isFailure(forbiddenExit)).toBe(true);

          // Once channel has been seen by relay, sync succeeds and persists handle + homeChannelId.
          relay.state.syncChannelsError = "none";
          const updated = yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01HOME01",
          });
          expect(updated.hubs[0]?.handle).toBe("alpha");
          expect(updated.hubs[0]?.homeChannelId).toBe("C01HOME01");

          // Disconnect clears local workspace + notifies relay, while preserving Hub handle/homeChannelId.
          const afterDisconnect = yield* slack.disconnect({ clearTokens: true });
          expect(afterDisconnect.connectionState).toBe("disconnected");
          expect(afterDisconnect.teamId).toBeNull();
          expect(afterDisconnect.hubs[0]?.handle).toBe("alpha");
          expect(afterDisconnect.hubs[0]?.homeChannelId).toBe("C01HOME01");
          expect(
            relay.requests.some(
              (req) => req.method === "DELETE" && req.path === "/v1/server/slack/installation",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService transitions relay workspace to reauth_required on outbound proxy 401 and blocks copied state",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;

        // 1. Copied state blocks startOAuth and handleRelayEvent.
        const copiedRuntime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
          copiedFrom: EnvironmentId.make("env-original"),
        });
        yield* Effect.gen(function* () {
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
          const startExit = yield* Effect.exit(slack.startOAuth());
          expect(Exit.isFailure(startExit)).toBe(true);

          const signed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "revoked",
              deliveryId: "del-copied",
              teamId: "T05PANGRAM",
              installationId: "inst-1",
              reason: "tokens_revoked",
            },
          });
          const result = yield* slack.handleRelayEvent({
            proofToken: signed.token,
            rawBodyBytes: signed.bodyBytes,
            rawBodyText: signed.bodyText,
          });
          expect(result).toEqual({ accepted: false, status: 403, reason: "copied_state" });
        }).pipe(Effect.provide(copiedRuntime.slackLayer));

        // 2. Outbound mirror proxy 401 transitions active relay workspace to reauth_required.
        const liveRuntime = yield* buildRelayTestRuntime({
          relayBaseUrl: relay.baseUrl,
          publicKey: keys.publicKey,
        });
        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
          const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Relay Mirror" });
          yield* slack.startOAuth({ returnSurface: "web" });
          relay.state.statusResponse = {
            connected: true,
            installation: {
              installationId: "inst-3",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              status: "active",
              dmChannelId: "D05BEN",
              homeChannelIds: [],
              completedAttemptId: relay.state.nextStartAttemptId,
              updatedAt: "2026-12-08T21:58:00.000Z",
            },
          };
          expect((yield* slack.getStatus()).connectionState).toBe("connected");

          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
            homeChannelId: "C01HOME01",
            mirrorOutboxMode: "attention",
          });

          // Simulate relay returning 401 slack_reauth_required during proactive home-channel outbox send.
          relay.state.proxyMode = "reauth_required";
          const published = yield* outboxService.publish({
            projectId: TEST_PROJECT_ID,
            level: "urgent",
            title: "Build failed",
            body: "Check CI logs.",
            slackReplyEligible: true,
          });
          const delivery = yield* mirror.deliverOutboxMessage(published);
          expect(delivery).toEqual({ delivered: false, reason: "send_failed" });

          const after401 = yield* slack.getStatus();
          expect(after401.connectionState).toBe("reauth_required");
          expect(after401.reauthReason).toBe("tokens_revoked");
        }).pipe(Effect.provide(liveRuntime.slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);

it.live(
  "ProjectHubSlackService routes relay events_api DMs through existing allowlist and supports reversible Relay <-> BYO Socket Mode switching",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startLoopbackRelayFixture();
        const keys = yield* generateEd25519PemPair;
        const readyRef = yield* Ref.make<number | null>(2);
        const socketOpenedRef = yield* Ref.make(0);

        const secrets: Array<readonly [string, string]> = [
          [RELAY_URL_SECRET, relay.baseUrl],
          [RELAY_ISSUER_SECRET, relay.baseUrl],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, ENV_CREDENTIAL],
          [CLOUD_LINKED_USER_ID, CLOUD_USER_ID],
          [CLOUD_MINT_PUBLIC_KEY, keys.publicKey],
          [
            CLOUD_ENDPOINT_RUNTIME_CONFIG,
            JSON.stringify({
              providerKind: "cloudflare_tunnel",
              connectorToken: "cf-connector-token",
            }),
          ],
        ];

        const dbLayer = ProjectHubDb.layerMemory("/tmp/t3-slack-relay-switch-test");
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(inboxLayer));
        const secretLayer = makeInMemorySecretStoreLayer(secrets);
        const ownershipLayer = StateOwnership.layerOwned;
        const clientLayer = Layer.effect(
          SlackClient.SlackClient,
          Effect.gen(function* () {
            const real = yield* SlackClient.makeSlackClient().pipe(
              Effect.provide(FetchHttpClient.layer),
            );
            return SlackClient.SlackClient.of({
              ...real,
              authTest: () =>
                Effect.succeed({
                  teamId: "T05PANGRAM",
                  teamName: "Pangram Labs",
                  botUserId: "U05BYOBOT",
                  botId: "B05BYOBOT",
                }),
              botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A05BYOAPP" }),
              openSocketConnection: () =>
                Ref.update(socketOpenedRef, (n) => n + 1).pipe(
                  Effect.as({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
                ),
              runSocketSession: () => Effect.never,
            });
          }),
        );
        const mirrorLayer = SlackOutboundMirror.layer.pipe(
          Layer.provideMerge(outboxLayer),
          Layer.provideMerge(clientLayer),
          Layer.provideMerge(secretLayer),
          Layer.provideMerge(ownershipLayer),
          Layer.provide(PlatformNodeCrypto.layer),
        );
        const slackLayer = ProjectHubSlackService.layer.pipe(
          Layer.provideMerge(mirrorLayer),
          Layer.provideMerge(makeServerEnvironmentLayer(ENV_ID)),
          Layer.provideMerge(makeEndpointRuntimeLayer(readyRef)),
          Layer.provide(PlatformNodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inboxService = yield* ProjectInboxService.ProjectInboxService;
          const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

          yield* configService.upsert({ projectId: TEST_PROJECT_ID, goal: "Relay DM Routing" });
          yield* slack.startOAuth({ returnSurface: "web" });

          // Complete OAuth in Relay mode; Socket Mode loop must NOT start.
          const completed = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: {
              kind: "oauth_completed",
              deliveryId: "del-oauth-1",
              clientAttemptId: relay.state.nextStartAttemptId!,
              installationId: "inst-switch",
              teamId: "T05PANGRAM",
              teamName: "Pangram Labs",
              appId: "A05B3HUB",
              botUserId: "U05BOT",
              slackUserId: "U05BEN",
              slackUserDisplayName: "Ben",
              installedAt: "2026-12-08T21:59:00.000Z",
            },
          });
          expect(
            (yield* slack.handleRelayEvent({
              proofToken: completed.token,
              rawBodyBytes: completed.bodyBytes,
              rawBodyText: completed.bodyText,
            })).accepted,
          ).toBe(true);
          yield* slack.start();
          expect(yield* Ref.get(socketOpenedRef)).toBe(0);

          yield* slack.updateHub({
            projectId: TEST_PROJECT_ID,
            enabled: true,
            handle: "alpha",
          });

          // Subscribe to inbox change signal before delivering so we await deterministically without polling.
          const inboxChangeFiber = yield* Effect.forkScoped(
            configService.changes.pipe(
              Stream.filter(
                (signal) => signal.projectId === TEST_PROJECT_ID && signal.area === "inbox",
              ),
              Stream.take(1),
              Stream.runDrain,
            ),
            { startImmediately: true },
          );

          // Deliver a signed events_api DM from the auto-enrolled user U05BEN.
          const dmEnvelope: RelaySlackDeliveryEnvelope = {
            kind: "events_api",
            deliveryId: "del-dm-1",
            teamId: "T05PANGRAM",
            installationId: "inst-switch",
            envelope: {
              type: "event_callback",
              team_id: "T05PANGRAM",
              api_app_id: "A05B3HUB",
              event_id: "EvRelayDm1",
              event: {
                type: "message",
                channel: "D05BEN",
                channel_type: "im",
                user: "U05BEN",
                text: "Ship PR 1B",
                ts: "1733660200.000100",
              },
            },
          };
          const dmSigned = yield* signRelaySlackEvent({
            privateKey: keys.privateKey,
            issuer: relay.baseUrl,
            environmentId: ENV_ID,
            envelope: dmEnvelope,
          });
          expect(
            yield* slack.handleRelayEvent({
              proofToken: dmSigned.token,
              rawBodyBytes: dmSigned.bodyBytes,
              rawBodyText: dmSigned.bodyText,
            }),
          ).toEqual({ accepted: true, kind: "events_api" });

          yield* Fiber.join(inboxChangeFiber);
          const inboxEvents = yield* inboxService.listRecent(TEST_PROJECT_ID, 10);
          expect(inboxEvents).toHaveLength(1);
          const firstEvent = inboxEvents[0];
          expect((firstEvent?.payload as { readonly text?: string } | undefined)?.text).toBe(
            "Ship PR 1B",
          );

          // Switch Relay -> BYO Socket Mode cleanly calls DELETE on relay and sets transport_mode = socket_mode.
          const switched = yield* slack.connect({
            appToken: "xapp-1-A05BYOAPP-1234",
            botToken: "xoxb-byo-9876",
            enabled: true,
          });
          expect(switched.transportMode).toBe("socket_mode");
          expect(switched.appId).toBe("A05BYOAPP");
          expect(switched.installedByUserId).toBeNull();
          expect(
            relay.requests.some(
              (req) => req.method === "DELETE" && req.path === "/v1/server/slack/installation",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(slackLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
);
