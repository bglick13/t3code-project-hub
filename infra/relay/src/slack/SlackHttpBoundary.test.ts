import {
  RelayApi,
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { RELAY_HTTP_ROUTER_CONFIG } from "../http/Api.ts";
import * as SlackApiProxy from "./SlackApiProxy.ts";
import { SlackDeliveryQueueSender } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";
import * as SlackWebhookIngest from "./SlackWebhookIngest.ts";
import {
  layerAllowAllUsers,
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  TEST_SLACK_APP_ID,
} from "./slackTestHelpers.ts";

const layerStubHttpPlatform = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (res) => Effect.succeed(res),
  },
  fileResponse: () => Effect.die("unused"),
  fileWebResponse: () => Effect.die("unused"),
});

describe("Slack HTTP boundary", () => {
  it.effect(
    "enforces __Host-b3_slack_oauth CSRF cookie on OAuth HTTP routes and body caps on proxy/webhooks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-http-test",
                  bot_user_id: "U_BOT_1",
                  team: { id: "T_HTTP", name: "Pangram <Labs>" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 202,
              headers: { "content-type": "application/json" },
            });
          });

          const layerServices = Layer.mergeAll(
            SlackOAuth.layer,
            SlackApiProxy.layer,
            SlackWebhookIngest.layer,
          ).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const layerEnvAuthStub = Layer.succeed(RelayEnvironmentAuth, {
            environmentBearer: (httpEffect) =>
              httpEffect.pipe(
                Effect.provideService(RelayEnvironmentPrincipal, {
                  environmentId: "env-ben",
                  environmentPublicKey: "pub-ben",
                }),
              ),
          });

          const slackTestApi = HttpApi.make("RelayApi")
            .add(RelayApi.groups.slackServer)
            .add(RelayApi.groups.slackPublic)
            .add(RelayApi.groups.slackWebhooks);

          const httpEffect = yield* HttpApiBuilder.layer(slackTestApi).pipe(
            Layer.provide(
              Layer.mergeAll(
                SlackOAuth.layerPublicApi,
                SlackApiProxy.layerServerApi,
                SlackWebhookIngest.layerApi,
              ).pipe(Layer.provideMerge(layerEnvAuthStub), Layer.provide(layerServices)),
            ),
            Layer.provide([Etag.layerWeak, layerStubHttpPlatform]),
            HttpRouter.toHttpEffect,
            Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
          );

          const send = (request: Request) =>
            httpEffect.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(request),
              ),
              Effect.map((response) => HttpServerResponse.toWeb(response)),
            );

          // 1. Start OAuth via server endpoint.
          const startRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/oauth/start", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                userId: "user_ben",
                clientAttemptId: "attempt-http-1",
                returnSurface: "desktop",
              }),
            }),
          );
          expect(startRes.status).toBe(200);
          const startJson = (yield* Effect.promise(() => startRes.json())) as {
            readonly authorizeUrl: string;
          };

          // 2. Authorize sets __Host-b3_slack_oauth cookie and redirects 302 to Slack.
          const authRes = yield* send(new Request(startJson.authorizeUrl));
          expect(authRes.status).toBe(302);
          const setCookie = authRes.headers.get("set-cookie") ?? "";
          expect(setCookie).toContain(`${SlackOAuth.SLACK_OAUTH_CSRF_COOKIE}=`);
          expect(setCookie).toContain("HttpOnly");
          expect(setCookie).toContain("Secure");
          expect(setCookie).toContain("SameSite=Lax");
          const csrfCookiePair = setCookie.split(";")[0]!;
          const state =
            new URL(authRes.headers.get("location") ?? "").searchParams.get("state") ?? "";

          // 3. Callback without CSRF cookie fails 400.
          const noCookieRes = yield* send(
            new Request(
              `https://relay.b3hub.dev/v1/slack/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
            ),
          );
          expect(noCookieRes.status).toBe(400);

          // 4. Callback with matching cookie succeeds, escapes HTML, clears cookie, and sets sandboxed CSP.
          const cbRes = yield* send(
            new Request(
              `https://relay.b3hub.dev/v1/slack/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
              { headers: { cookie: csrfCookiePair } },
            ),
          );
          expect(cbRes.status).toBe(200);
          expect(cbRes.headers.get("set-cookie")).toContain("Max-Age=0");
          expect(cbRes.headers.get("content-security-policy")).toContain("default-src 'none'");
          const html = yield* Effect.promise(() => cbRes.text());
          expect(html).toContain("Pangram &lt;Labs&gt;");
          expect(html).toContain("projecthub://app/settings/project-hub");

          // 5. Proxy enforces 64 KiB body cap (413) and method allowlist (403).
          const oversizedProxyRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/api/chat.postMessage", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({ channel: "C1", text: "a".repeat(65 * 1024) }),
            }),
          );
          expect(oversizedProxyRes.status).toBe(413);

          const disallowedProxyRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/api/conversations.list", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: "{}",
            }),
          );
          expect(disallowedProxyRes.status).toBe(403);

          // 6. Webhook enforces 256 KiB body cap (413).
          const oversizedWebhookRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/slack/events", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "x".repeat(257 * 1024),
            }),
          );
          expect(oversizedWebhookRes.status).toBe(413);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
