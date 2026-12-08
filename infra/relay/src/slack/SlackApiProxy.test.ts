import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { eq } from "drizzle-orm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  relaySlackInstallations,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import * as SlackApiProxy from "./SlackApiProxy.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import {
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedSlackWorkspaceAndInstallation,
} from "./slackTestHelpers.ts";

describe("SlackApiProxy", () => {
  it.effect("strictly rejects non-allowlisted Slack API methods with 403 method_not_allowed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { dbLayer } = yield* makeSlackTestDb;
        const config = makeTestRelayConfig();
        const testLayer = SlackApiProxy.layer.pipe(
          Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
          Layer.provideMerge(Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void })),
          Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
          Layer.provideMerge(makeSignerLayer(config)),
          Layer.provideMerge(dbLayer),
        );
        const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));

        for (const forbiddenMethod of [
          "conversations.list",
          "users.list",
          "usergroups.users.update",
          "auth.revoke",
        ]) {
          const res = yield* proxy.proxy({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            method: forbiddenMethod,
            body: {},
          });
          expect(res.status).toBe(403);
          expect(res.body).toEqual({ code: "method_not_allowed", method: forbiddenMethod });
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces DM ownership, 5-min history window, and outbound home-channel route tracking",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const slackCalls: Array<{ readonly method: string; readonly url: string }> = [];

          const httpLayer = makeMockHttpClientLayer((req) => {
            slackCalls.push({ method: req.method, url: req.url });
            if (req.url.endsWith("/chat.postMessage")) {
              return new Response(
                JSON.stringify({ ok: true, channel: "C_HOME", ts: "1700000000.9999" }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response(JSON.stringify({ ok: true, messages: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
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
            dmChannelId: "D_BEN",
            homeChannelIds: ["C_HOME"],
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T05PNC06ZAL",
            channelId: "C_ENG",
            threadTs: "1700000000.0100",
            installationId: "inst-ben",
            environmentId: "env-ben",
            lastInboundAt: "2026-12-08T19:58:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-08T20:00:00.000Z",
          });

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Cross-user DM is blocked.
          const otherDm = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "D_ELYAS", text: "nope" },
          });
          expect(otherDm.status).toBe(403);

          // Own DM is allowed.
          const ownDm = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "D_BEN", text: "hello" },
          });
          expect(ownDm.status).toBe(200);

          // conversations.replies within 5 minutes of last_inbound_at is allowed (sent via GET).
          const repliesOk = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1700000000.0100", limit: 10 },
          });
          expect(repliesOk.status).toBe(200);
          expect(slackCalls.at(-1)?.method).toBe("GET");
          expect(slackCalls.at(-1)?.url).toContain("/conversations.replies?");

          // After 5 minutes have elapsed since last_inbound_at, history/replies are blocked.
          yield* TestClock.adjust(Duration.minutes(4));
          const repliesExpired = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1700000000.0100", limit: 10 },
          });
          expect(repliesExpired.status).toBe(403);

          // Outbound proactive home-channel post succeeds and records a thread route with null lastInboundAt.
          const homePost = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "C_HOME", text: "Outbox alert" },
          });
          expect(homePost.status).toBe(200);
          const routes = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1700000000.9999"));
          expect(routes).toHaveLength(1);
          expect(routes[0]?.lastInboundAt).toBeNull();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("maps Slack token_revoked to 401 slack_reauth_required and revokes workspace", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
        const { db, dbLayer } = yield* makeSlackTestDb;
        const config = makeTestRelayConfig();
        const queued: Array<SlackDeliveryJob> = [];

        const httpLayer = makeMockHttpClientLayer(
          () =>
            new Response(JSON.stringify({ ok: false, error: "token_revoked" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );

        const testLayer = SlackApiProxy.layer.pipe(
          Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
          Layer.provideMerge(
            Layer.succeed(SlackDeliveryQueueSender, {
              send: (job) => Effect.sync(() => void queued.push(job)),
            }),
          ),
          Layer.provideMerge(httpLayer),
          Layer.provideMerge(makeSignerLayer(config)),
          Layer.provideMerge(dbLayer),
        );

        yield* seedSlackWorkspaceAndInstallation(db, {
          teamId: "T_REV",
          installationId: "inst-rev",
          slackUserId: "U_BEN",
          ownerUserId: "user_ben",
          environmentId: "env-rev",
          environmentPublicKey: "pub-rev",
        }).pipe(Effect.provide(testLayer));

        const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
        const res = yield* proxy.proxy({
          caller: { environmentId: "env-rev", environmentPublicKey: "pub-rev" },
          method: "users.info",
          body: { user: "U_BEN" },
        });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ code: "slack_reauth_required", reason: "token_revoked" });

        const [workspace] = yield* db
          .select()
          .from(relaySlackWorkspaces)
          .where(eq(relaySlackWorkspaces.teamId, "T_REV"));
        expect(workspace?.status).toBe("revoked");
        expect(workspace?.botTokenCiphertext).toBeNull();
        const [installation] = yield* db
          .select()
          .from(relaySlackInstallations)
          .where(eq(relaySlackInstallations.installationId, "inst-rev"));
        expect(installation?.status).toBe("reauth_required");
        expect(queued.some((j) => j.envelope.kind === "revoked")).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
