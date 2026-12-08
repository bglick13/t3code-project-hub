import { RelayApi } from "@t3tools/contracts/relay";
import { and, eq, gt } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import {
  relaySlackInstallations,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { verifySlackWebhookSignature } from "./SlackCrypto.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import { appendAuthorizedMessageTsSql } from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";

export const SLACK_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES = 110 * 1024;
const SLACK_THREAD_ROUTE_TTL = Duration.days(30);

export function isSlackWebhookPath(url: string): boolean {
  const queryIndex = url.search(/[?#]/);
  const withoutQuery = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const schemeIndex = withoutQuery.indexOf("://");
  let pathname = withoutQuery;
  if (schemeIndex !== -1) {
    const pathStart = withoutQuery.indexOf("/", schemeIndex + 3);
    pathname = pathStart === -1 ? "/" : withoutQuery.slice(pathStart);
  }
  const normalized = pathname.replace(/\/+/g, "/");
  return normalized === "/v1/slack/events" || normalized === "/v1/slack/interactions";
}

class SlackWebhookBodyTooLarge extends Schema.TaggedError<SlackWebhookBodyTooLarge>()(
  "SlackWebhookBodyTooLarge",
  {},
) {}

class SlackWebhookBodyReadError extends Schema.TaggedError<SlackWebhookBodyReadError>()(
  "SlackWebhookBodyReadError",
  { cause: Schema.Defect() },
) {}

const isSlackWebhookBodyTooLarge = Schema.is(SlackWebhookBodyTooLarge);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const hasNoBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.source instanceof Request && request.source.body === null;

const readCappedWebhookBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, SlackWebhookBodyTooLarge | SlackWebhookBodyReadError> =>
  Effect.suspend(() => {
    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > SLACK_WEBHOOK_MAX_BODY_BYTES) {
      return Effect.fail(new SlackWebhookBodyTooLarge({}));
    }
    if (hasNoBody(request)) {
      return Effect.succeed(new Uint8Array(0));
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > SLACK_WEBHOOK_MAX_BODY_BYTES) {
          return Effect.fail(new SlackWebhookBodyTooLarge({}));
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((error) =>
        isSlackWebhookBodyTooLarge(error) ? error : new SlackWebhookBodyReadError({ cause: error }),
      ),
      Effect.map(() => {
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.length;
        }
        return body;
      }),
    );
  });

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isEnterpriseInstallEnvelope(record: Readonly<Record<string, unknown>>): boolean {
  if (record.is_enterprise_install === true) return true;
  if (Array.isArray(record.authorizations)) {
    for (const auth of record.authorizations) {
      if (asRecord(auth)?.is_enterprise_install === true) return true;
    }
  }
  return false;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Ensures queued delivery jobs fit well inside Cloudflare Queues' 128 KiB limit. */
function fitDeliveryJobToQueueLimit(job: SlackDeliveryJob): SlackDeliveryJob | null {
  if (utf8ByteLength(JSON.stringify(job)) <= SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES) {
    return job;
  }
  let trimmed: SlackDeliveryJob = job;
  if (job.envelope.kind === "events_api") {
    const envRec = asRecord(job.envelope.envelope);
    const eventRec = asRecord(envRec?.event);
    if (envRec !== null && eventRec !== null) {
      const { blocks: _b, attachments: _a, files: _f, ...compactEvent } = eventRec;
      const { authorizations: _auth, ...compactEnvelope } = envRec;
      trimmed = {
        ...job,
        envelope: {
          ...job.envelope,
          envelope: { ...compactEnvelope, event: compactEvent },
        },
      };
    }
  } else if (job.envelope.kind === "interactive") {
    const payloadRec = asRecord(job.envelope.payload);
    if (payloadRec !== null) {
      const messageRec = asRecord(payloadRec.message);
      const compactMessage =
        messageRec !== null
          ? (() => {
              const { blocks: _b, attachments: _a, ...rest } = messageRec;
              return rest;
            })()
          : payloadRec.message;
      const { view: _v, state: _s, container: _c, ...compactPayload } = payloadRec;
      trimmed = {
        ...job,
        envelope: {
          ...job.envelope,
          payload: {
            ...compactPayload,
            ...(compactMessage !== undefined ? { message: compactMessage } : {}),
          },
        },
      };
    }
  }
  return utf8ByteLength(JSON.stringify(trimmed)) <= SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES
    ? trimmed
    : null;
}

interface ActiveInstallationTarget {
  readonly installationId: string;
  readonly ownerUserId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly dmChannelId: string | null;
  readonly botUserId: string;
}

export class SlackWebhookIngest extends Context.Service<
  SlackWebhookIngest,
  {
    readonly handleEvents: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly handleInteractions: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("t3code-relay/slack/SlackWebhookIngest") {}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const rateLimiter = yield* SlackRateLimiter.SlackRateLimiter;
  const queueSender = yield* SlackDeliveryQueueSender;
  const deliveryService = yield* SlackDeliveryQueueConsumer.SlackDeliveryService;

  const verifyIncomingWebhook = Effect.fn("relay.slack.webhooks.verify")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const slackConfig = config.slack;
    if (slackConfig === undefined) {
      return { ok: false as const, response: HttpServerResponse.empty({ status: 404 }) };
    }
    const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
    if (!(yield* rateLimiter.allowWebhookIp(`slack-webhook-ip:${clientIp}`))) {
      return {
        ok: false as const,
        response: HttpServerResponse.jsonUnsafe(
          { error: "rate_limited" },
          {
            status: 429,
            headers: {
              "retry-after": String(SlackRateLimiter.SLACK_WEBHOOK_IP_RATE_LIMIT.periodSeconds),
            },
          },
        ),
      };
    }

    const rawBytes = yield* readCappedWebhookBody(request).pipe(Effect.result);
    if (Result.isFailure(rawBytes)) {
      return {
        ok: false as const,
        response: HttpServerResponse.empty({
          status: isSlackWebhookBodyTooLarge(rawBytes.failure) ? 413 : 400,
        }),
      };
    }

    const valid = yield* verifySlackWebhookSignature({
      signingSecret: slackConfig.signingSecret,
      timestampHeader: request.headers["x-slack-request-timestamp"],
      signatureHeader: request.headers["x-slack-signature"],
      rawBody: rawBytes.success,
    }).pipe(Effect.provideService(Mac.Mac, mac));

    if (!valid) {
      yield* Effect.annotateCurrentSpan({ "relay.slack_webhook.rejected": true });
      return { ok: false as const, response: HttpServerResponse.empty({ status: 401 }) };
    }

    const rawBody = new TextDecoder().decode(rawBytes.success);
    return { ok: true as const, slackConfig, rawBody };
  });

  const lookupActiveByTeamAndUser = (teamId: string, slackUserId: string) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
      })
      .from(relaySlackInstallations)
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackInstallations.teamId, teamId),
          eq(relaySlackInstallations.slackUserId, slackUserId),
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveInstallationTarget | null => rows[0] ?? null));

  const lookupActiveByThreadRoute = (
    teamId: string,
    channelId: string,
    threadTs: string,
    nowIso: string,
  ) =>
    db
      .select({
        installationId: relaySlackInstallations.installationId,
        ownerUserId: relaySlackInstallations.ownerUserId,
        environmentId: relaySlackInstallations.environmentId,
        environmentPublicKey: relaySlackInstallations.environmentPublicKey,
        dmChannelId: relaySlackInstallations.dmChannelId,
        botUserId: relaySlackWorkspaces.botUserId,
      })
      .from(relaySlackThreadRoutes)
      .innerJoin(
        relaySlackInstallations,
        eq(relaySlackThreadRoutes.installationId, relaySlackInstallations.installationId),
      )
      .innerJoin(
        relaySlackWorkspaces,
        eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
      )
      .where(
        and(
          eq(relaySlackThreadRoutes.teamId, teamId),
          eq(relaySlackThreadRoutes.channelId, channelId),
          eq(relaySlackThreadRoutes.threadTs, threadTs),
          gt(relaySlackThreadRoutes.expiresAt, nowIso),
          eq(relaySlackInstallations.status, "active"),
          eq(relaySlackWorkspaces.status, "active"),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows): ActiveInstallationTarget | null => rows[0] ?? null));

  const claimThreadRoute = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly installationId: string;
    readonly environmentId: string;
    readonly nowIso: string;
    readonly expiresAt: string;
  }) =>
    db
      .insert(relaySlackThreadRoutes)
      .values({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        installationId: input.installationId,
        environmentId: input.environmentId,
        authorizedMessageTsJson: [input.messageTs],
        lastInboundAt: input.nowIso,
        lastOfflineNoticeAt: null,
        expiresAt: input.expiresAt,
      })
      .onConflictDoNothing({
        target: [
          relaySlackThreadRoutes.teamId,
          relaySlackThreadRoutes.channelId,
          relaySlackThreadRoutes.threadTs,
        ],
      })
      .returning({ installationId: relaySlackThreadRoutes.installationId });

  const touchThreadRoute = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly threadTs: string;
    readonly messageTs: string;
    readonly installationId: string;
    readonly environmentId: string;
    readonly nowIso: string;
    readonly expiresAt: string;
  }) =>
    db
      .insert(relaySlackThreadRoutes)
      .values({
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        installationId: input.installationId,
        environmentId: input.environmentId,
        authorizedMessageTsJson: [input.messageTs],
        lastInboundAt: input.nowIso,
        lastOfflineNoticeAt: null,
        expiresAt: input.expiresAt,
      })
      .onConflictDoUpdate({
        target: [
          relaySlackThreadRoutes.teamId,
          relaySlackThreadRoutes.channelId,
          relaySlackThreadRoutes.threadTs,
        ],
        set: {
          lastInboundAt: input.nowIso,
          expiresAt: input.expiresAt,
          authorizedMessageTsJson: appendAuthorizedMessageTsSql(input.messageTs),
        },
        where: eq(relaySlackThreadRoutes.installationId, input.installationId),
      });

  const handleEvents: SlackWebhookIngest["Service"]["handleEvents"] = Effect.fn(
    "relay.slack.webhooks.events",
  )(function* (request) {
    const verified = yield* verifyIncomingWebhook(request);
    if (!verified.ok) return verified.response;
    const { slackConfig, rawBody } = verified;

    const parsed = yield* decodeUnknownJson(rawBody).pipe(Effect.result);
    if (Result.isFailure(parsed)) {
      return HttpServerResponse.empty({ status: 400 });
    }
    const envelope = asRecord(parsed.success);
    if (envelope === null) {
      return HttpServerResponse.empty({ status: 400 });
    }

    // URL verification handshake (strictly after signature check above).
    if (envelope.type === "url_verification") {
      const challenge = readNonEmptyString(envelope.challenge);
      if (challenge === null) {
        return HttpServerResponse.empty({ status: 400 });
      }
      return HttpServerResponse.jsonUnsafe({ challenge }, { status: 200 });
    }

    if (envelope.type !== "event_callback") {
      return HttpServerResponse.empty({ status: 200 });
    }

    const apiAppId = readNonEmptyString(envelope.api_app_id);
    if (apiAppId !== null && apiAppId !== slackConfig.appId) {
      return HttpServerResponse.empty({ status: 200 });
    }

    // Reject Enterprise Grid installs before any DB access (including lifecycle events).
    if (isEnterpriseInstallEnvelope(envelope)) {
      return HttpServerResponse.empty({ status: 200 });
    }

    const teamId = readNonEmptyString(envelope.team_id);
    if (teamId === null) {
      return HttpServerResponse.empty({ status: 200 });
    }

    if (!(yield* rateLimiter.allowWebhookTeam(`slack-team:${teamId}`))) {
      return HttpServerResponse.jsonUnsafe(
        { error: "rate_limited" },
        {
          status: 429,
          headers: {
            "retry-after": String(SlackRateLimiter.SLACK_WEBHOOK_RATE_LIMIT.periodSeconds),
          },
        },
      );
    }

    const event = asRecord(envelope.event);
    if (event === null) {
      return HttpServerResponse.empty({ status: 200 });
    }
    const eventType = readNonEmptyString(event.type);
    if (eventType === null) {
      return HttpServerResponse.empty({ status: 200 });
    }

    return yield* Effect.gen(function* () {
      // Workspace lifecycle events: app_uninstalled and tokens_revoked.
      if (eventType === "app_uninstalled") {
        yield* deliveryService.revokeWorkspace({
          teamId,
          reason: "app_uninstalled",
          enqueueNotifications: true,
        });
        return HttpServerResponse.empty({ status: 200 });
      }
      if (eventType === "tokens_revoked") {
        const tokens = asRecord(event.tokens);
        const revokedBots = Array.isArray(tokens?.bot)
          ? tokens.bot.filter((entry): entry is string => typeof entry === "string")
          : [];
        if (revokedBots.length > 0) {
          const workspaces = yield* db
            .select({ botUserId: relaySlackWorkspaces.botUserId })
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, teamId))
            .limit(1);
          const workspace = workspaces[0];
          if (workspace && revokedBots.includes(workspace.botUserId)) {
            yield* deliveryService.revokeWorkspace({
              teamId,
              reason: "tokens_revoked",
              enqueueNotifications: true,
            });
          }
        }
        return HttpServerResponse.empty({ status: 200 });
      }

      // Edge fast-drop (zero Postgres queries).
      if (envelope.is_ext_shared_channel === true || event.is_ext_shared_channel === true) {
        return HttpServerResponse.empty({ status: 200 });
      }
      if (eventType !== "app_mention" && eventType !== "message") {
        return HttpServerResponse.empty({ status: 200 });
      }
      const subtype = readNonEmptyString(event.subtype);
      if (subtype !== null) {
        return HttpServerResponse.empty({ status: 200 });
      }
      if (readNonEmptyString(event.bot_id) !== null || event.bot_profile !== undefined) {
        return HttpServerResponse.empty({ status: 200 });
      }
      const userId = readNonEmptyString(event.user);
      const channelId = readNonEmptyString(event.channel);
      const ts = readNonEmptyString(event.ts);
      if (userId === null || channelId === null || ts === null) {
        return HttpServerResponse.empty({ status: 200 });
      }
      const eventTeam = readNonEmptyString(event.team);
      const userTeam = readNonEmptyString(event.user_team);
      const sourceTeam = readNonEmptyString(event.source_team);
      if (
        (eventTeam !== null && eventTeam !== teamId) ||
        (userTeam !== null && userTeam !== teamId) ||
        (sourceTeam !== null && sourceTeam !== teamId)
      ) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const channelType =
        readNonEmptyString(event.channel_type) ?? (channelId.startsWith("D") ? "im" : "channel");
      const isDm = channelType === "im" || channelId.startsWith("D");
      const explicitThreadTs = readNonEmptyString(event.thread_ts);

      // Top-level non-mention channel messages are never routed in B3 — drop before Postgres.
      if (eventType === "message" && !isDm && explicitThreadTs === null) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
      const threadTs = explicitThreadTs ?? ts;

      let target: ActiveInstallationTarget | null = null;
      if (isDm) {
        target = yield* lookupActiveByTeamAndUser(teamId, userId);
        if (target !== null && target.botUserId === userId) {
          return HttpServerResponse.empty({ status: 200 });
        }
        if (target !== null && target.dmChannelId !== channelId) {
          yield* db
            .update(relaySlackInstallations)
            .set({ dmChannelId: channelId, updatedAt: nowIso })
            .where(eq(relaySlackInstallations.installationId, target.installationId));
        }
      } else if (eventType === "app_mention") {
        // Bound thread ownership wins over sender identity.
        const bound = yield* lookupActiveByThreadRoute(teamId, channelId, threadTs, nowIso);
        if (bound !== null) {
          target = bound;
          yield* touchThreadRoute({
            teamId,
            channelId,
            threadTs,
            messageTs: ts,
            installationId: bound.installationId,
            environmentId: bound.environmentId,
            nowIso,
            expiresAt,
          });
        } else {
          const owner = yield* lookupActiveByTeamAndUser(teamId, userId);
          if (owner !== null && owner.botUserId !== userId) {
            const claimed = yield* claimThreadRoute({
              teamId,
              channelId,
              threadTs,
              messageTs: ts,
              installationId: owner.installationId,
              environmentId: owner.environmentId,
              nowIso,
              expiresAt,
            });
            if (claimed.length === 1) {
              target = owner;
            } else {
              const winner = yield* lookupActiveByThreadRoute(teamId, channelId, threadTs, nowIso);
              if (winner !== null && winner.botUserId !== userId) {
                target = winner;
                yield* touchThreadRoute({
                  teamId,
                  channelId,
                  threadTs,
                  messageTs: ts,
                  installationId: winner.installationId,
                  environmentId: winner.environmentId,
                  nowIso,
                  expiresAt,
                });
              }
            }
          }
        }
      } else {
        // Channel message inside a thread: route ONLY if thread is already bound.
        const bound = yield* lookupActiveByThreadRoute(teamId, channelId, threadTs, nowIso);
        if (bound !== null && bound.botUserId !== userId) {
          target = bound;
          yield* touchThreadRoute({
            teamId,
            channelId,
            threadTs,
            messageTs: ts,
            installationId: bound.installationId,
            environmentId: bound.environmentId,
            nowIso,
            expiresAt,
          });
        }
      }

      if (target === null) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const deliveryId = yield* random.uuidV4();
      const shouldNotifyOffline = isDm || eventType === "app_mention";
      const boundedJob = fitDeliveryJobToQueueLimit({
        deliveryId,
        ownerUserId: target.ownerUserId,
        environmentId: target.environmentId,
        environmentPublicKey: target.environmentPublicKey,
        envelope: {
          kind: "events_api",
          deliveryId,
          teamId,
          installationId: target.installationId,
          envelope,
        },
        ...(shouldNotifyOffline
          ? {
              offlineReply: {
                kind: "events_api_notice" as const,
                teamId,
                installationId: target.installationId,
                channelId,
                threadTs,
                isDm,
              },
            }
          : {}),
      });
      if (boundedJob === null) {
        return HttpServerResponse.empty({ status: 413 });
      }

      yield* queueSender.send(boundedJob);
      return HttpServerResponse.empty({ status: 200 });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Failed to process Slack events_api webhook", {
          teamId,
          eventType,
          cause,
        }).pipe(Effect.as(HttpServerResponse.empty({ status: 500 }))),
      ),
    );
  });

  const handleInteractions: SlackWebhookIngest["Service"]["handleInteractions"] = Effect.fn(
    "relay.slack.webhooks.interactions",
  )(function* (request) {
    const verified = yield* verifyIncomingWebhook(request);
    if (!verified.ok) return verified.response;
    const { slackConfig, rawBody } = verified;

    const formParams = new URLSearchParams(rawBody);
    const rawPayload = formParams.get("payload");
    if (!rawPayload) {
      return HttpServerResponse.empty({ status: 400 });
    }
    const parsed = yield* decodeUnknownJson(rawPayload).pipe(Effect.result);
    if (Result.isFailure(parsed)) {
      return HttpServerResponse.empty({ status: 400 });
    }
    const payload = asRecord(parsed.success);
    if (payload === null) {
      return HttpServerResponse.empty({ status: 400 });
    }

    const apiAppId = readNonEmptyString(payload.api_app_id);
    if (apiAppId !== null && apiAppId !== slackConfig.appId) {
      return HttpServerResponse.empty({ status: 200 });
    }

    // Edge fast-drop (zero Postgres queries).
    if (
      isEnterpriseInstallEnvelope(payload) ||
      payload.is_ext_shared_channel === true ||
      payload.type !== "block_actions"
    ) {
      return HttpServerResponse.empty({ status: 200 });
    }

    const team = asRecord(payload.team);
    const channel = asRecord(payload.channel);
    const user = asRecord(payload.user);
    const message = asRecord(payload.message);
    if (channel?.is_ext_shared === true) {
      return HttpServerResponse.empty({ status: 200 });
    }

    const teamId = readNonEmptyString(team?.id);
    const channelId = readNonEmptyString(channel?.id);
    const userId = readNonEmptyString(user?.id);
    const messageTs = readNonEmptyString(message?.ts);
    if (teamId === null || channelId === null || userId === null || messageTs === null) {
      return HttpServerResponse.empty({ status: 200 });
    }

    if (!(yield* rateLimiter.allowWebhookTeam(`slack-team:${teamId}`))) {
      return HttpServerResponse.jsonUnsafe(
        { error: "rate_limited" },
        {
          status: 429,
          headers: {
            "retry-after": String(SlackRateLimiter.SLACK_WEBHOOK_RATE_LIMIT.periodSeconds),
          },
        },
      );
    }

    return yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
      const explicitThreadTs = readNonEmptyString(message?.thread_ts);
      const primaryThreadTs = explicitThreadTs ?? messageTs;
      const isDm = channelId.startsWith("D");

      let target = yield* lookupActiveByThreadRoute(teamId, channelId, primaryThreadTs, nowIso);
      let matchedThreadTs = primaryThreadTs;
      if (target === null && explicitThreadTs !== null && explicitThreadTs !== messageTs) {
        target = yield* lookupActiveByThreadRoute(teamId, channelId, messageTs, nowIso);
        if (target !== null) {
          matchedThreadTs = messageTs;
        }
      }
      if (target !== null) {
        yield* touchThreadRoute({
          teamId,
          channelId,
          threadTs: matchedThreadTs,
          messageTs,
          installationId: target.installationId,
          environmentId: target.environmentId,
          nowIso,
          expiresAt,
        });
      } else if (isDm) {
        const dmTarget = yield* lookupActiveByTeamAndUser(teamId, userId);
        if (dmTarget !== null && dmTarget.dmChannelId === channelId) {
          target = dmTarget;
        }
      }

      if (target === null) {
        return HttpServerResponse.empty({ status: 200 });
      }

      const rawResponseUrl = readNonEmptyString(payload.response_url);
      const safeResponseUrl =
        rawResponseUrl !== null &&
        SlackDeliveryQueueConsumer.isAllowedSlackResponseUrl(rawResponseUrl)
          ? rawResponseUrl
          : undefined;

      // Never forward bearer response_url to the B3 environment; keep it strictly relay-side.
      const { response_url: _strippedResponseUrl, ...forwardedPayload } = payload;

      const deliveryId = yield* random.uuidV4();
      const boundedJob = fitDeliveryJobToQueueLimit({
        deliveryId,
        ownerUserId: target.ownerUserId,
        environmentId: target.environmentId,
        environmentPublicKey: target.environmentPublicKey,
        envelope: {
          kind: "interactive",
          deliveryId,
          teamId,
          installationId: target.installationId,
          payload: forwardedPayload,
        },
        offlineReply: {
          kind: "interactive_ephemeral",
          teamId,
          installationId: target.installationId,
          channelId,
          threadTs: matchedThreadTs,
          isDm,
          ...(safeResponseUrl !== undefined ? { responseUrl: safeResponseUrl } : {}),
        },
      });
      if (boundedJob === null) {
        return HttpServerResponse.empty({ status: 413 });
      }

      yield* queueSender.send(boundedJob);
      return HttpServerResponse.empty({ status: 200 });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Failed to process Slack interactive webhook", {
          teamId,
          cause,
        }).pipe(Effect.as(HttpServerResponse.empty({ status: 500 }))),
      ),
    );
  });

  return SlackWebhookIngest.of({ handleEvents, handleInteractions });
});

export const layer = Layer.effect(SlackWebhookIngest, make);

export const layerApi = HttpApiBuilder.group(
  RelayApi,
  "slackWebhooks",
  Effect.fnUntraced(function* (handlers) {
    const ingest = yield* SlackWebhookIngest;
    return handlers
      .handleRaw("events", ({ request }) => ingest.handleEvents(request))
      .handleRaw("interactions", ({ request }) => ingest.handleInteractions(request));
  }),
);
