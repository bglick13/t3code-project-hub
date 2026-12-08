import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import {
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  seedSlackWorkspaceAndInstallation,
} from "./slackTestHelpers.ts";

describe("SlackDeliveryQueueConsumer", () => {
  it.effect(
    "posts a friendly offline notice on tunnel 530, rate-limited to max 1 per 5 min per thread",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const postedNotices: Array<{ readonly url: string; readonly body: string }> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            label: "Ben Devbox",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/api/project-hub/slack/relay-event")) {
              return new Response("Tunnel Offline", { status: 530 });
            }
            if (req.url.endsWith("/chat.postMessage")) {
              postedNotices.push({ url: req.url, body: req.bodyText });
              return new Response(JSON.stringify({ ok: true, channel: "C_ENG", ts: "1.1" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("unexpected", { status: 500 });
          });

          const testLayer = SlackDeliveryQueueConsumer.layerWithCache(
            SlackDeliveryQueueConsumer.makeOfflineNoticeCache(),
          ).pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(testLayer));

          const service = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(testLayer),
          );

          const job: SlackDeliveryJob = {
            deliveryId: "del-1",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            envelope: {
              kind: "events_api",
              deliveryId: "del-1",
              teamId: "T05PNC06ZAL",
              installationId: "inst-ben",
              envelope: { type: "event_callback" },
            },
            offlineReply: {
              kind: "events_api_notice",
              teamId: "T05PNC06ZAL",
              installationId: "inst-ben",
              channelId: "C_ENG",
              threadTs: "1700000000.0100",
              isDm: false,
            },
          };

          // First 530 posts notice and acks.
          expect(yield* service.processJob(job, { isFinalAttempt: false })).toBe("ack");
          expect(postedNotices).toHaveLength(1);
          expect(postedNotices[0]?.body).toContain("Ben Devbox");
          expect(postedNotices[0]?.body).toContain("currently offline");

          // Second 530 within 5 minutes is rate-limited (no duplicate spam).
          yield* TestClock.adjust(Duration.minutes(2));
          expect(
            yield* service.processJob({ ...job, deliveryId: "del-2" }, { isFinalAttempt: false }),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(1);

          // After 5 minutes total, a new offline notice is allowed.
          yield* TestClock.adjust(Duration.minutes(4));
          expect(
            yield* service.processJob({ ...job, deliveryId: "del-3" }, { isFinalAttempt: false }),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(2);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "posts ephemeral notice to valid Slack response_url on interactive 530 and drops non-Slack response_url",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const callbacks: Array<string> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            label: "Ben Devbox",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/api/project-hub/slack/relay-event")) {
              return new Response("Tunnel Offline", { status: 530 });
            }
            callbacks.push(req.url);
            return new Response("ok", { status: 200 });
          });

          const testLayer = SlackDeliveryQueueConsumer.layerWithCache(
            SlackDeliveryQueueConsumer.makeOfflineNoticeCache(),
          ).pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const service = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(testLayer),
          );

          // Evil non-Slack response_url is blocked by SSRF guard.
          yield* service.processJob(
            {
              deliveryId: "del-ssrf",
              ownerUserId: "user_ben",
              environmentId: "env-ben",
              environmentPublicKey: "pub-ben",
              envelope: {
                kind: "interactive",
                deliveryId: "del-ssrf",
                teamId: "T1",
                installationId: "inst-ben",
                payload: {},
              },
              offlineReply: {
                kind: "interactive_ephemeral",
                teamId: "T1",
                installationId: "inst-ben",
                channelId: "C_ENG",
                threadTs: "1.1",
                isDm: false,
                responseUrl: "https://evil.example.com/hook",
              },
            },
            { isFinalAttempt: false },
          );
          expect(callbacks).toHaveLength(0);

          // Valid hooks.slack.com response_url receives ephemeral offline notice.
          yield* service.processJob(
            {
              deliveryId: "del-ok",
              ownerUserId: "user_ben",
              environmentId: "env-ben",
              environmentPublicKey: "pub-ben",
              envelope: {
                kind: "interactive",
                deliveryId: "del-ok",
                teamId: "T1",
                installationId: "inst-ben",
                payload: {},
              },
              offlineReply: {
                kind: "interactive_ephemeral",
                teamId: "T1",
                installationId: "inst-ben",
                channelId: "C_ENG",
                threadTs: "1.2",
                isDm: false,
                responseUrl: "https://hooks.slack.com/actions/T1/123/abc",
              },
            },
            { isFinalAttempt: false },
          );
          expect(callbacks).toEqual(["https://hooks.slack.com/actions/T1/123/abc"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
