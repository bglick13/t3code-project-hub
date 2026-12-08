import { RelaySlackEventProofPayload } from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_SLACK_EVENT_HEADER,
  RELAY_SLACK_EVENT_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { eq } from "drizzle-orm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AccountDeletion from "../accounts/AccountDeletion.ts";
import * as AccountEmails from "../accounts/AccountEmails.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import {
  relaySlackInstallations,
  relaySlackOAuthStates,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { sha256Hex } from "./SlackCrypto.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import {
  layerAllowAllUsers,
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  seedSlackWorkspaceAndInstallation,
  TEST_RELAY_ISSUER,
  TEST_SLACK_APP_ID,
} from "./slackTestHelpers.ts";

describe("SlackOAuth", () => {
  it.effect(
    "completes server-initiated OAuth v2 with CSRF binding, 7 minimal scopes, encrypted xoxb-, and signed tunnel delivery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const deliveredTunnels: Array<{
            readonly url: string;
            readonly proof: string | undefined;
            readonly bodyText: string;
          }> = [];
          const queued: Array<SlackDeliveryJob> = [];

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
                  access_token: "xoxb-fresh-secret-token",
                  scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                  bot_user_id: "U_BOT_1",
                  is_enterprise_install: false,
                  team: { id: "T05PNC06ZAL", name: "Pangram Labs" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.includes("/users.info?")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  user: { id: "U_BEN", profile: { display_name: "ben" } },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.endsWith("/api/project-hub/slack/relay-event")) {
              deliveredTunnels.push({
                url: req.url,
                proof: req.headers[RELAY_SLACK_EVENT_HEADER],
                bodyText: req.bodyText,
              });
              return new Response(null, { status: 202 });
            }
            return new Response("unexpected", { status: 500 });
          });

          const queueLayer = Layer.succeed(SlackDeliveryQueueSender, {
            send: (job) => Effect.sync(() => void queued.push(job)),
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(queueLayer),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));

          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            userId: "user_ben",
            clientAttemptId: "attempt-123",
            returnSurface: "desktop",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          expect(launchToken.length).toBeGreaterThan(20);

          const auth = yield* oauth.authorize({ launchToken });
          const slackUrl = new URL(auth.redirectUrl);
          expect(slackUrl.searchParams.get("scope")).toBe(
            SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
          );
          expect(slackUrl.searchParams.get("scope")).not.toContain("usergroups:write");
          expect(slackUrl.searchParams.get("user_scope")).toBeNull();

          // Single-use launch ticket cannot be redeemed twice.
          const replayLaunch = yield* Effect.flip(oauth.authorize({ launchToken }));
          expect(replayLaunch._tag).toBe("SlackOAuthValidationError");

          const state = slackUrl.searchParams.get("state") ?? "";

          // Mismatched CSRF cookie is rejected without consuming valid state.
          const badCsrf = yield* Effect.flip(
            oauth.callback({
              code: "code-1",
              state,
              csrfNonce: "wrong-csrf-cookie",
              error: undefined,
            }),
          );
          expect(badCsrf._tag).toBe("SlackOAuthValidationError");

          // Valid callback succeeds, encrypts xoxb-, and delivers signed oauth_completed.
          const result = yield* oauth.callback({
            code: "code-1",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });
          expect(result).toEqual({
            outcome: "connected",
            teamId: "T05PNC06ZAL",
            teamName: "Pangram Labs",
            returnSurface: "desktop",
          });

          // Token is stored encrypted, never plaintext.
          const [workspace] = yield* db
            .select()
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, "T05PNC06ZAL"));
          expect(workspace?.botTokenCiphertext).toBeTruthy();
          expect(workspace?.botTokenCiphertext).not.toContain("xoxb-");
          expect(workspace?.status).toBe("active");

          // Signed oauth_completed was delivered over tunnel with matching bodySha256.
          expect(deliveredTunnels).toHaveLength(1);
          const delivery = deliveredTunnels[0]!;
          expect(delivery.proof).toBeTruthy();
          const claims = yield* verifyRelayJwt(RelaySlackEventProofPayload, {
            publicKey: config.cloudMintPublicKey,
            token: delivery.proof!,
            typ: RELAY_SLACK_EVENT_TYP,
            issuer: normalizeRelayIssuer(TEST_RELAY_ISSUER),
            audience: "t3-env:env-ben",
          }).pipe(Effect.provide(testLayer));
          expect(claims.kind).toBe("oauth_completed");
          const expectedSha = yield* sha256Hex(delivery.bodyText).pipe(Effect.provide(testLayer));
          expect(claims.bodySha256).toBe(expectedSha);
          expect(queued).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supersedes a prior environment for the same (team_id, slack_user_id) and enqueues superseded",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-old",
            environmentPublicKey: "pub-old",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-new",
            environmentPublicKey: "pub-new",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-old",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-old",
            environmentPublicKey: "pub-old",
          }).pipe(Effect.provide(makeSignerLayer(config)));

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-token-2",
                  bot_user_id: "U_BOT_1",
                  team: { id: "T05PNC06ZAL", name: "Pangram Labs" },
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

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-new", environmentPublicKey: "pub-new" },
            userId: "user_ben",
            clientAttemptId: "attempt-new",
            returnSurface: "web",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";
          yield* oauth.callback({
            code: "code-new",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });

          const installations = yield* db.select().from(relaySlackInstallations);
          expect(installations).toHaveLength(1);
          expect(installations[0]?.environmentId).toBe("env-new");
          expect(
            queued.some(
              (job) => job.envelope.kind === "superseded" && job.environmentId === "env-old",
            ),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces home-channel caps (max 50, rejects D...) and prunes expired states/routes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(layerAllowAllUsers),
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
          }).pipe(Effect.provide(testLayer));

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Rejects DM IDs.
          const dmRejected = yield* Effect.flip(
            oauth.syncHomeChannels({ caller, channelIds: ["D01234567"] }),
          );
          expect(dmRejected._tag).toBe("SlackOAuthValidationError");

          // Rejects > 50 channels.
          const tooMany = yield* Effect.flip(
            oauth.syncHomeChannels({
              caller,
              channelIds: Array.from({ length: 51 }, (_, i) => `C${String(i).padStart(8, "0")}`),
            }),
          );
          expect(tooMany._tag).toBe("SlackOAuthValidationError");

          // Accepts deduplicated C.../G... IDs.
          const synced = yield* oauth.syncHomeChannels({
            caller,
            channelIds: ["C01234567", "G01234567", "C01234567"],
          });
          expect(synced.channelIds).toEqual(["C01234567", "G01234567"]);

          // Seed an expired OAuth state and an expired thread route, then prune.
          yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "attempt-exp",
            returnSurface: "web",
          });
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T05PNC06ZAL",
            channelId: "C01234567",
            threadTs: "1700000000.000100",
            installationId: "inst-ben",
            environmentId: "env-ben",
            lastInboundAt: "2026-12-08T19:00:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2026-12-08T20:01:00.000Z",
          });

          yield* TestClock.adjust(Duration.minutes(5));
          const pruned = yield* oauth.pruneExpired;
          expect(pruned.deletedStates).toBe(1);
          expect(pruned.deletedThreadRoutes).toBe(1);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "AccountDeletion cleans up Slack OAuth states, installations (cascading thread routes), and orphan workspaces",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const cryptoLayer = makeSignerLayer(config);

          // Workspace 1: solo user_ben (should become orphan and be deleted).
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SOLO",
            installationId: "inst-solo",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-solo",
            environmentPublicKey: "pub-solo",
          }).pipe(Effect.provide(cryptoLayer));
          // Workspace 2: shared between user_ben and user_elyas (workspace must stay for Elyas).
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SHARED",
            installationId: "inst-ben-shared",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben-shared",
            environmentPublicKey: "pub-ben-shared",
          }).pipe(Effect.provide(cryptoLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SHARED",
            installationId: "inst-elyas-shared",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas-shared",
            environmentPublicKey: "pub-elyas-shared",
          }).pipe(Effect.provide(cryptoLayer));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_SOLO",
            channelId: "C01234567",
            threadTs: "1700000000.000200",
            installationId: "inst-solo",
            environmentId: "env-solo",
            lastInboundAt: "2026-12-08T20:00:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-08T20:00:00.000Z",
          });
          yield* db.insert(relaySlackOAuthStates).values({
            stateId: "state-ben",
            launchTokenHash: "hash-ben",
            stateHash: null,
            csrfNonceHash: null,
            ownerUserId: "user_ben",
            environmentId: "env-solo",
            environmentPublicKey: "pub-solo",
            clientAttemptId: "attempt-1",
            returnSurface: "web",
            launchConsumedAt: null,
            expiresAt: "2026-12-08T20:05:00.000Z",
            consumedAt: null,
            createdAt: "2026-12-08T20:00:00.000Z",
          });

          const deletionLayer = AccountDeletion.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                dbLayer,
                cryptoLayer,
                EnvironmentLinks.layer.pipe(Layer.provide(dbLayer)),
                EnvironmentCredentials.layer.pipe(
                  Layer.provide(dbLayer),
                  Layer.provide(cryptoLayer),
                ),
                ManagedEndpointAllocations.layer.pipe(Layer.provide(dbLayer)),
                Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, {
                  provision: () => Effect.die("unused"),
                  reconcileOrigin: () => Effect.die("unused"),
                  release: () => Effect.succeed(true),
                  prepareDeprovision: () => Effect.succeed(null),
                  deprovision: () => Effect.succeed(true),
                }),
                Layer.succeed(HookInbox.HookInbox, {
                  hold: () => Effect.die("unused"),
                  wake: () => Effect.die("unused"),
                  clear: () => Effect.void,
                }),
                Layer.succeed(AccountEmails.AccountEmails, {
                  sendDeletionNotice: () => Effect.void,
                }),
                Layer.succeed(T3ChatAccounts.T3ChatAccounts, {
                  available: false,
                  createLinkUrl: () => Effect.die("unused"),
                  getLink: () => Effect.succeed(null),
                  unlink: () => Effect.void,
                }),
              ),
            ),
          );

          const accounts = yield* AccountDeletion.AccountDeletion.pipe(
            Effect.provide(deletionLayer),
          );
          yield* accounts.deleteAccount({ userId: "user_ben" });

          expect(yield* db.select().from(relaySlackOAuthStates)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackThreadRoutes)).toHaveLength(0);
          const remainingInstallations = yield* db.select().from(relaySlackInstallations);
          expect(remainingInstallations.map((r) => r.installationId)).toEqual([
            "inst-elyas-shared",
          ]);
          const remainingWorkspaces = yield* db.select().from(relaySlackWorkspaces);
          expect(remainingWorkspaces.map((w) => w.teamId)).toEqual(["T_SHARED"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
