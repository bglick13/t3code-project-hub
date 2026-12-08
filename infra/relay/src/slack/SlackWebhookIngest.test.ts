import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as RelayDb from "../db.ts";
import { relaySlackInstallations, relaySlackWorkspaces } from "../persistence/schema.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";
import * as SlackWebhookIngest from "./SlackWebhookIngest.ts";
import {
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedSlackWorkspaceAndInstallation,
  signSlackWebhookBody,
  TEST_SLACK_APP_ID,
} from "./slackTestHelpers.ts";

const NOW_SECONDS = 1_800_000_000;

const makeSignedSlackRequest = Effect.fn("test.makeSignedSlackRequest")(function* (input: {
  readonly path: "/v1/slack/events" | "/v1/slack/interactions";
  readonly rawBody: string;
  readonly contentType?: string;
  readonly timestampSeconds?: number;
  readonly signatureOverride?: string;
}) {
  const ts = input.timestampSeconds ?? NOW_SECONDS;
  const sig =
    input.signatureOverride ??
    (yield* signSlackWebhookBody({ timestampSeconds: ts, rawBody: input.rawBody }));
  return HttpServerRequest.fromWeb(
    new Request(`https://relay.b3hub.dev${input.path}`, {
      method: "POST",
      headers: {
        "content-type": input.contentType ?? "application/json",
        "x-slack-request-timestamp": String(ts),
        "x-slack-signature": sig,
      },
      body: input.rawBody,
    }),
  );
});

describe("SlackWebhookIngest", () => {
  it.effect(
    "rejects invalid signature / replay before JSON parse and verifies url_verification",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );
          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          // Bad signature on malformed JSON still returns 401 (verified BEFORE JSON parsing).
          const badSigReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: "{not-json",
            signatureOverride: "v0=" + "0".repeat(64),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(badSigReq)).status).toBe(401);

          // Stale timestamp (> 5 min) returns 401.
          const staleReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({ type: "url_verification", challenge: "chal-1" }),
            timestampSeconds: NOW_SECONDS - 301,
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(staleReq)).status).toBe(401);

          // Valid url_verification succeeds.
          const validReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({ type: "url_verification", challenge: "chal-ok" }),
          }).pipe(Effect.provide(testLayer));
          const res = yield* ingest.handleEvents(validReq);
          expect(res.status).toBe(200);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops edge-filtered events with zero Postgres queries", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1_000);
      let dbQueries = 0;
      const spyDb = {
        select: () => {
          dbQueries += 1;
          throw new Error("DB should not be queried for edge fast-drop");
        },
        insert: () => {
          dbQueries += 1;
          throw new Error("DB should not be queried for edge fast-drop");
        },
        update: () => {
          dbQueries += 1;
          throw new Error("DB should not be queried for edge fast-drop");
        },
      } as unknown as RelayDb.RelayDb["Service"];
      const spyDbLayer = Layer.mergeAll(
        Layer.succeed(RelayDb.RelayDb, spyDb),
        Layer.succeed(RelayDb.RelayTransactions, {
          withTransaction: (eff) => eff,
        }),
      );
      const config = makeTestRelayConfig();
      const queued: Array<SlackDeliveryJob> = [];
      const testLayer = SlackWebhookIngest.layer.pipe(
        Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
        Layer.provideMerge(
          Layer.succeed(SlackDeliveryQueueSender, {
            send: (job) => Effect.sync(() => void queued.push(job)),
          }),
        ),
        Layer.provideMerge(SlackRateLimiter.layerAllowAll),
        Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
        Layer.provideMerge(makeSignerLayer(config)),
        Layer.provideMerge(spyDbLayer),
      );
      const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(Effect.provide(testLayer));

      const fastDropEnvelopes = [
        // External Slack Connect channel
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          is_ext_shared_channel: true,
          event: { type: "app_mention", user: "U1", channel: "C1", ts: "1.1" },
        },
        // Enterprise Grid install
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          is_enterprise_install: true,
          event: { type: "app_mention", user: "U1", channel: "C1", ts: "1.2" },
        },
        // Bot message
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          event: {
            type: "message",
            bot_id: "B1",
            user: "U1",
            channel: "D1",
            channel_type: "im",
            ts: "1.3",
          },
        },
        // Unsupported subtype
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          event: {
            type: "message",
            subtype: "message_changed",
            user: "U1",
            channel: "D1",
            channel_type: "im",
            ts: "1.4",
          },
        },
        // Top-level non-DM channel message without thread_ts
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          event: { type: "message", user: "U1", channel: "C1", channel_type: "channel", ts: "1.5" },
        },
      ];

      for (const envelope of fastDropEnvelopes) {
        const req = yield* makeSignedSlackRequest({
          path: "/v1/slack/events",
          rawBody: JSON.stringify(envelope),
        }).pipe(Effect.provide(testLayer));
        const res = yield* ingest.handleEvents(req);
        expect(res.status).toBe(200);
      }

      expect(dbQueries).toBe(0);
      expect(queued).toHaveLength(0);
    }),
  );

  it.effect(
    "isolates multi-user same-workspace traffic: DMs by user, bound threads by thread owner (zero fan-out)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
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
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          }).pipe(Effect.provide(testLayer));

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          // 1. Elyas DM routes only to env-elyas and captures dm_channel_id.
          const dmReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_ELYAS",
                channel: "D_ELYAS",
                channel_type: "im",
                ts: "1800000000.0001",
                text: "hello",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(dmReq)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.environmentId).toBe("env-elyas");
          const [elyasRow] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-elyas"));
          expect(elyasRow?.dmChannelId).toBe("D_ELYAS");

          // 2. Ben starts a channel thread via app_mention -> binds thread to env-ben.
          const mentionReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_BEN",
                channel: "C_ENG",
                channel_type: "channel",
                ts: "1800000000.0100",
                text: "<@U_BOT_1> status",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(mentionReq)).status).toBe(200);
          expect(queued).toHaveLength(2);
          expect(queued[1]?.environmentId).toBe("env-ben");

          // 3. Elyas replies & mentions bot inside Ben's bound thread -> thread ownership wins (routes ONLY to env-ben!).
          const elyasInBenThreadReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_ENG",
                channel_type: "channel",
                ts: "1800000000.0200",
                thread_ts: "1800000000.0100",
                text: "<@U_BOT_1> chiming in",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(elyasInBenThreadReq)).status).toBe(200);
          expect(queued).toHaveLength(3);
          expect(queued[2]?.environmentId).toBe("env-ben");

          // 4. Interaction button click in Ben's bound thread routes to env-ben.
          const interactionPayload = JSON.stringify({
            type: "block_actions",
            api_app_id: TEST_SLACK_APP_ID,
            team: { id: "T05PNC06ZAL" },
            user: { id: "U_BEN" },
            channel: { id: "C_ENG" },
            message: { ts: "1800000000.0150", thread_ts: "1800000000.0100" },
            response_url: "https://hooks.slack.com/actions/T05PNC06ZAL/123/abc",
            actions: [{ action_id: "b3_outbox_opt:0" }],
          });
          const interactionReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/interactions",
            contentType: "application/x-www-form-urlencoded",
            rawBody: new URLSearchParams({ payload: interactionPayload }).toString(),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleInteractions(interactionReq)).status).toBe(200);
          expect(queued).toHaveLength(4);
          expect(queued[3]?.environmentId).toBe("env-ben");
          expect(queued[3]?.envelope.kind).toBe("interactive");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("handles app_uninstalled and tokens_revoked lifecycle events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_SECONDS * 1_000);
        const { db, dbLayer } = yield* makeSlackTestDb;
        const config = makeTestRelayConfig();
        const queued: Array<SlackDeliveryJob> = [];

        const testLayer = SlackWebhookIngest.layer.pipe(
          Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
          Layer.provideMerge(
            Layer.succeed(SlackDeliveryQueueSender, {
              send: (job) => Effect.sync(() => void queued.push(job)),
            }),
          ),
          Layer.provideMerge(SlackRateLimiter.layerAllowAll),
          Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
          Layer.provideMerge(makeSignerLayer(config)),
          Layer.provideMerge(dbLayer),
        );

        yield* seedSlackWorkspaceAndInstallation(db, {
          teamId: "T_UNINST",
          botUserId: "U_BOT_UNINST",
          installationId: "inst-u1",
          slackUserId: "U_BEN",
          ownerUserId: "user_ben",
          environmentId: "env-u1",
          environmentPublicKey: "pub-u1",
        }).pipe(Effect.provide(testLayer));
        yield* seedSlackWorkspaceAndInstallation(db, {
          teamId: "T_REVOKE",
          botUserId: "U_BOT_REV",
          installationId: "inst-r1",
          slackUserId: "U_BEN",
          ownerUserId: "user_ben",
          environmentId: "env-r1",
          environmentPublicKey: "pub-r1",
        }).pipe(Effect.provide(testLayer));

        const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(Effect.provide(testLayer));

        const uninstReq = yield* makeSignedSlackRequest({
          path: "/v1/slack/events",
          rawBody: JSON.stringify({
            type: "event_callback",
            team_id: "T_UNINST",
            api_app_id: TEST_SLACK_APP_ID,
            event: { type: "app_uninstalled" },
          }),
        }).pipe(Effect.provide(testLayer));
        expect((yield* ingest.handleEvents(uninstReq)).status).toBe(200);

        const revokeReq = yield* makeSignedSlackRequest({
          path: "/v1/slack/events",
          rawBody: JSON.stringify({
            type: "event_callback",
            team_id: "T_REVOKE",
            api_app_id: TEST_SLACK_APP_ID,
            event: { type: "tokens_revoked", tokens: { bot: ["U_BOT_REV"] } },
          }),
        }).pipe(Effect.provide(testLayer));
        expect((yield* ingest.handleEvents(revokeReq)).status).toBe(200);

        const workspaces = yield* db.select().from(relaySlackWorkspaces);
        expect(
          workspaces.every((w) => w.status === "revoked" && w.botTokenCiphertext === null),
        ).toBe(true);
        const installations = yield* db.select().from(relaySlackInstallations);
        expect(installations.every((i) => i.status === "reauth_required")).toBe(true);
        expect(
          queued.map((j) => (j.envelope.kind === "revoked" ? j.envelope.reason : null)),
        ).toEqual(["app_uninstalled", "tokens_revoked"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
