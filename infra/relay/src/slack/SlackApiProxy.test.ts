import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { and, eq } from "drizzle-orm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  relayEnvironmentLinks,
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
  seedEnvironmentLink,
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
    "enforces DM ownership, strict typed schemas, thread/message ACLs, non-hijacking route tracking, and owner-link revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const slackCalls: Array<{
            readonly method: string;
            readonly url: string;
            readonly bodyText: string;
          }> = [];

          const httpLayer = makeMockHttpClientLayer((req) => {
            slackCalls.push({ method: req.method, url: req.url, bodyText: req.bodyText });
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

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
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
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            dmChannelId: "D_ELYAS",
            homeChannelIds: ["C_HOME"],
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadRoutes).values([
            {
              teamId: "T05PNC06ZAL",
              channelId: "C_ENG",
              threadTs: "1700000000.0100",
              installationId: "inst-ben",
              environmentId: "env-ben",
              authorizedMessageTsJson: ["1700000000.0100", "1700000000.0150"],
              lastInboundAt: "2026-12-08T19:58:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:00:00.000Z",
            },
            {
              teamId: "T05PNC06ZAL",
              channelId: "C_HOME",
              threadTs: "1700000000.0500",
              installationId: "inst-elyas",
              environmentId: "env-elyas",
              authorizedMessageTsJson: ["1700000000.0500"],
              lastInboundAt: "2026-12-08T19:59:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:00:00.000Z",
            },
          ]);

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Cross-user DM is blocked.
          const otherDm = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "D_ELYAS", text: "nope" },
          });
          expect(otherDm.status).toBe(403);

          // Own DM is allowed, and unknown fields are stripped before forwarding.
          const ownDm = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "D_BEN", text: "hello", username: "spoofed", icon_url: "https://x" },
          });
          expect(ownDm.status).toBe(200);
          const forwardedDmBody = JSON.parse(slackCalls.at(-1)?.bodyText ?? "{}") as Record<
            string,
            unknown
          >;
          expect(forwardedDmBody).toEqual({ channel: "D_BEN", text: "hello" });

          // P1-3: Non-string ts (numeric) on conversations.replies is rejected 400 slack_invalid.
          const numericTs = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: 1700000000.01 as unknown as string, limit: 10 },
          });
          expect(numericTs.status).toBe(400);

          // conversations.replies within 5 minutes of last_inbound_at is allowed (sent via GET).
          const repliesOk = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: {
              channel: "C_ENG",
              ts: "1700000000.0100",
              limit: 10,
              unknown_extra: "dropped",
            },
          });
          expect(repliesOk.status).toBe(200);
          expect(slackCalls.at(-1)?.method).toBe("GET");
          expect(slackCalls.at(-1)?.url).toContain("/conversations.replies?");
          expect(slackCalls.at(-1)?.url).not.toContain("unknown_extra");

          // After 5 minutes have elapsed since last_inbound_at, history/replies are blocked.
          yield* TestClock.adjust(Duration.minutes(4));
          const repliesExpired = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1700000000.0100", limit: 10 },
          });
          expect(repliesExpired.status).toBe(403);

          // P1-2: Threaded post in a shared home channel MUST NOT hijack another tenant's thread!
          const hijackHomeThread = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "C_HOME", thread_ts: "1700000000.0500", text: "hijack" },
          });
          expect(hijackHomeThread.status).toBe(403);
          const [elyasRoute] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1700000000.0500"));
          expect(elyasRoute?.installationId).toBe("inst-elyas");
          expect(elyasRoute?.lastInboundAt).toBe("2026-12-08T19:59:00.000Z");

          // Outbound proactive home-channel post succeeds, records route with null lastInboundAt and authorized_message_ts_json.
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
          expect(routes[0]?.authorizedMessageTsJson).toEqual(["1700000000.9999"]);

          // P1-2: chat.update & reactions.* require target ts in owned thread route (blocked for Elyas's message in C_HOME).
          const updateForeign = yield* proxy.proxy({
            caller,
            method: "chat.update",
            body: { channel: "C_HOME", ts: "1700000000.0500", text: "tampered" },
          });
          expect(updateForeign.status).toBe(403);

          const reactForeign = yield* proxy.proxy({
            caller,
            method: "reactions.add",
            body: { channel: "C_HOME", timestamp: "1700000000.0500", name: "eyes" },
          });
          expect(reactForeign.status).toBe(403);

          // Allowed on own posted message & authorized inbound thread message.
          const updateOwn = yield* proxy.proxy({
            caller,
            method: "chat.update",
            body: { channel: "C_HOME", ts: "1700000000.9999", text: "Updated alert" },
          });
          expect(updateOwn.status).toBe(200);

          const reactInbound = yield* proxy.proxy({
            caller,
            method: "reactions.add",
            body: { channel: "C_ENG", timestamp: "1700000000.0150", name: "white_check_mark" },
          });
          expect(reactInbound.status).toBe(200);

          // P1-4: Unlinking owner's environment_links row immediately cuts off proxy access (even if another user links the env).
          yield* seedEnvironmentLink(db, {
            userId: "user_other",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* db
            .update(relayEnvironmentLinks)
            .set({ revokedAt: "2026-12-08T20:05:00.000Z" })
            .where(
              and(
                eq(relayEnvironmentLinks.userId, "user_ben"),
                eq(relayEnvironmentLinks.environmentId, "env-ben"),
              ),
            );
          const afterUnlink = yield* proxy.proxy({
            caller,
            method: "users.info",
            body: { user: "U_BEN" },
          });
          expect(afterUnlink.status).toBe(401);
          expect(afterUnlink.body).toEqual({
            code: "slack_reauth_required",
            reason: "relay_unlinked",
          });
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

        yield* seedEnvironmentLink(db, {
          userId: "user_ben",
          environmentId: "env-rev",
          environmentPublicKey: "pub-rev",
        });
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
