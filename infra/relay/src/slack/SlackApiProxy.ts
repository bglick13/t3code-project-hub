import { TrimmedNonEmptyString } from "@t3tools/contracts";
import {
  RELAY_SLACK_ALLOWED_API_METHODS,
  RelayAdmissionUnavailableError,
  RelayApi,
  RelayAuthInvalidError,
  RelayEnvironmentPrincipal,
  RelayInternalError,
  RelayRateLimitedError,
  RelaySlackForbiddenError,
  RelaySlackNotConfiguredError,
  RelaySlackNotFoundError,
  RelaySlackReauthRequiredError,
  RelaySlackValidationError,
  RelayUserNotAllowedError,
  type RelaySlackAllowedApiMethod,
} from "@t3tools/contracts/relay";
import { and, eq, gt, gte, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as RelayDb from "../db.ts";
import { withoutRedirects } from "../environments/EnvironmentConnector.ts";
import {
  relayEnvironmentLinks,
  relaySlackInstallations,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { decryptBotToken } from "./SlackCrypto.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";

export const SLACK_API_PROXY_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const SLACK_PROXY_TIMEOUT = Duration.seconds(8);
const SLACK_HISTORY_INBOUND_WINDOW = Duration.minutes(5);
const SLACK_THREAD_ROUTE_TTL = Duration.days(30);

const ALLOWED_METHODS: ReadonlySet<string> = new Set(RELAY_SLACK_ALLOWED_API_METHODS);
const REVOCATION_SLACK_ERRORS: ReadonlySet<string> = new Set([
  "token_revoked",
  "invalid_auth",
  "account_inactive",
  "not_authed",
]);

const SlackLimitValue = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  Schema.String.check(Schema.isPattern(/^[1-9]\d{0,3}$/)),
]);

const SlackInclusiveValue = Schema.Union([Schema.Boolean, Schema.Literals(["true", "false"])]);

const ChatPostMessagePayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  text: Schema.optional(Schema.String),
  blocks: Schema.optional(Schema.Array(Schema.Unknown)),
  thread_ts: Schema.optional(TrimmedNonEmptyString),
  reply_broadcast: Schema.optional(Schema.Boolean),
  unfurl_links: Schema.optional(Schema.Boolean),
  unfurl_media: Schema.optional(Schema.Boolean),
  mrkdwn: Schema.optional(Schema.Boolean),
});

const ChatUpdatePayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  ts: TrimmedNonEmptyString,
  text: Schema.optional(Schema.String),
  blocks: Schema.optional(Schema.Array(Schema.Unknown)),
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});

const ReactionPayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  timestamp: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});

const ConversationsHistoryPayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  latest: Schema.optional(TrimmedNonEmptyString),
  oldest: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(SlackLimitValue),
  inclusive: Schema.optional(SlackInclusiveValue),
  cursor: Schema.optional(TrimmedNonEmptyString),
});

const ConversationsRepliesPayload = Schema.Struct({
  channel: TrimmedNonEmptyString,
  ts: TrimmedNonEmptyString,
  latest: Schema.optional(TrimmedNonEmptyString),
  oldest: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(SlackLimitValue),
  inclusive: Schema.optional(SlackInclusiveValue),
  cursor: Schema.optional(TrimmedNonEmptyString),
});

const UsersInfoPayload = Schema.Struct({
  user: TrimmedNonEmptyString,
});

const decodeChatPostMessage = Schema.decodeUnknownEffect(ChatPostMessagePayload);
const decodeChatUpdate = Schema.decodeUnknownEffect(ChatUpdatePayload);
const decodeReaction = Schema.decodeUnknownEffect(ReactionPayload);
const decodeConversationsHistory = Schema.decodeUnknownEffect(ConversationsHistoryPayload);
const decodeConversationsReplies = Schema.decodeUnknownEffect(ConversationsRepliesPayload);
const decodeUsersInfo = Schema.decodeUnknownEffect(UsersInfoPayload);

type ValidatedSlackProxyCall =
  | { readonly method: "chat.postMessage"; readonly payload: typeof ChatPostMessagePayload.Type }
  | { readonly method: "chat.update"; readonly payload: typeof ChatUpdatePayload.Type }
  | { readonly method: "reactions.add"; readonly payload: typeof ReactionPayload.Type }
  | { readonly method: "reactions.remove"; readonly payload: typeof ReactionPayload.Type }
  | {
      readonly method: "conversations.history";
      readonly payload: typeof ConversationsHistoryPayload.Type;
    }
  | {
      readonly method: "conversations.replies";
      readonly payload: typeof ConversationsRepliesPayload.Type;
    }
  | { readonly method: "users.info"; readonly payload: typeof UsersInfoPayload.Type };

const decodeValidatedSlackProxyCall = (
  method: RelaySlackAllowedApiMethod,
  body: Readonly<Record<string, unknown>>,
): Effect.Effect<ValidatedSlackProxyCall, Schema.SchemaError> => {
  switch (method) {
    case "chat.postMessage":
      return decodeChatPostMessage(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "chat.update":
      return decodeChatUpdate(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "reactions.add":
      return decodeReaction(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "reactions.remove":
      return decodeReaction(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
    case "conversations.history":
      return decodeConversationsHistory(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "conversations.replies":
      return decodeConversationsReplies(body).pipe(
        Effect.map((payload) => ({ method, payload }) as const),
      );
    case "users.info":
      return decodeUsersInfo(body).pipe(Effect.map((payload) => ({ method, payload }) as const));
  }
};

function buildValidatedQueryParams(
  entries: ReadonlyArray<readonly [string, string | number | boolean | undefined]>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined) {
      params.set(key, String(value));
    }
  }
  return params.toString();
}

class ProxyBodyTooLarge extends Schema.TaggedError<ProxyBodyTooLarge>()("ProxyBodyTooLarge", {}) {}

class ProxyBodyReadError extends Schema.TaggedError<ProxyBodyReadError>()("ProxyBodyReadError", {
  cause: Schema.Defect(),
}) {}

const isProxyBodyTooLarge = Schema.is(ProxyBodyTooLarge);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const hasNoBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.source instanceof Request && request.source.body === null;

const readCappedProxyBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, ProxyBodyTooLarge | ProxyBodyReadError> =>
  Effect.suspend(() => {
    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > SLACK_API_PROXY_MAX_BODY_BYTES) {
      return Effect.fail(new ProxyBodyTooLarge({}));
    }
    if (hasNoBody(request)) {
      return Effect.succeed(new Uint8Array(0));
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > SLACK_API_PROXY_MAX_BODY_BYTES) {
          return Effect.fail(new ProxyBodyTooLarge({}));
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((error) =>
        isProxyBodyTooLarge(error) ? error : new ProxyBodyReadError({ cause: error }),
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

function isAllowedSlackApiMethod(method: string): method is RelaySlackAllowedApiMethod {
  return ALLOWED_METHODS.has(method);
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface SlackApiProxyResponse {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter?: string | undefined;
}

export class SlackApiProxy extends Context.Service<
  SlackApiProxy,
  {
    readonly proxy: (input: {
      readonly caller: SlackOAuth.SlackEnvironmentCaller;
      readonly method: string;
      readonly body: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<SlackApiProxyResponse>;
  }
>()("t3code-relay/slack/SlackApiProxy") {}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const webCrypto = yield* WebCrypto.WebCrypto;
  const httpClient = yield* HttpClient.HttpClient;
  const deliveryService = yield* SlackDeliveryQueueConsumer.SlackDeliveryService;

  const proxy: SlackApiProxy["Service"]["proxy"] = Effect.fn("relay.slack.proxy.call")(
    function* (input): Effect.fn.Return<SlackApiProxyResponse> {
      if (!isAllowedSlackApiMethod(input.method)) {
        return {
          status: 403,
          body: { code: "method_not_allowed", method: input.method },
        };
      }

      const validatedResult = yield* decodeValidatedSlackProxyCall(input.method, input.body).pipe(
        Effect.result,
      );
      if (Result.isFailure(validatedResult)) {
        return {
          status: 400,
          body: { code: "slack_invalid", reason: `Invalid payload for ${input.method}.` },
        };
      }
      const validated = validatedResult.success;

      const slackConfig = config.slack;
      if (slackConfig === undefined) {
        return {
          status: 503,
          body: { code: "slack_not_configured" },
        };
      }

      const rows = yield* db
        .select({
          installationId: relaySlackInstallations.installationId,
          teamId: relaySlackInstallations.teamId,
          ownerUserId: relaySlackInstallations.ownerUserId,
          environmentId: relaySlackInstallations.environmentId,
          installationStatus: relaySlackInstallations.status,
          dmChannelId: relaySlackInstallations.dmChannelId,
          homeChannelsJson: relaySlackInstallations.homeChannelsJson,
          appId: relaySlackWorkspaces.appId,
          workspaceStatus: relaySlackWorkspaces.status,
          botTokenCiphertext: relaySlackWorkspaces.botTokenCiphertext,
          botTokenIv: relaySlackWorkspaces.botTokenIv,
          activeLinkEnvironmentId: relayEnvironmentLinks.environmentId,
        })
        .from(relaySlackInstallations)
        .innerJoin(
          relaySlackWorkspaces,
          eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
        )
        .leftJoin(
          relayEnvironmentLinks,
          and(
            eq(relayEnvironmentLinks.userId, relaySlackInstallations.ownerUserId),
            eq(relayEnvironmentLinks.environmentId, relaySlackInstallations.environmentId),
            eq(
              relayEnvironmentLinks.environmentPublicKey,
              relaySlackInstallations.environmentPublicKey,
            ),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .where(
          and(
            eq(relaySlackInstallations.environmentId, input.caller.environmentId),
            eq(relaySlackInstallations.environmentPublicKey, input.caller.environmentPublicKey),
          ),
        )
        .limit(1)
        .pipe(Effect.orElseSucceed(() => null));

      if (rows === null) {
        return { status: 500, body: { code: "internal_error", reason: "persistence_failed" } };
      }
      const row = rows[0];
      if (!row) {
        return { status: 404, body: { code: "slack_not_found" } };
      }
      if (row.activeLinkEnvironmentId === null) {
        return {
          status: 401,
          body: { code: "slack_reauth_required", reason: "relay_unlinked" },
        };
      }
      if (
        row.installationStatus !== "active" ||
        row.workspaceStatus !== "active" ||
        !row.botTokenCiphertext ||
        !row.botTokenIv
      ) {
        return {
          status: 401,
          body: { code: "slack_reauth_required", reason: "installation_inactive" },
        };
      }

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);

      // Enforce per-method ACL before decrypting the workspace bot token.
      if (validated.method !== "users.info") {
        const targetChannel = validated.payload.channel;
        if (targetChannel.startsWith("D")) {
          if (row.dmChannelId !== targetChannel) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason: "DM channel is not owned by this installation.",
              },
            };
          }
        } else if (
          validated.method === "conversations.history" ||
          validated.method === "conversations.replies"
        ) {
          const minInboundIso = DateTime.formatIso(
            DateTime.subtractDuration(now, SLACK_HISTORY_INBOUND_WINDOW),
          );
          const routesResult = yield* db
            .select({ threadTs: relaySlackThreadRoutes.threadTs })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.teamId, row.teamId),
                eq(relaySlackThreadRoutes.channelId, targetChannel),
                eq(relaySlackThreadRoutes.installationId, row.installationId),
                ...(validated.method === "conversations.replies"
                  ? [eq(relaySlackThreadRoutes.threadTs, validated.payload.ts)]
                  : []),
                gt(relaySlackThreadRoutes.expiresAt, nowIso),
                gte(relaySlackThreadRoutes.lastInboundAt, minInboundIso),
              ),
            )
            .limit(1)
            .pipe(Effect.result);
          if (Result.isFailure(routesResult)) {
            return { status: 500, body: { code: "internal_error", reason: "persistence_failed" } };
          }
          if (routesResult.success.length === 0) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason:
                  "Channel history requires an inbound event in this thread within 5 minutes.",
              },
            };
          }
        } else if (validated.method === "chat.postMessage") {
          const threadTs = validated.payload.thread_ts;
          if (threadTs !== undefined) {
            // Threaded replies ALWAYS require an active owned route, even inside a home channel.
            const routesResult = yield* db
              .select({ threadTs: relaySlackThreadRoutes.threadTs })
              .from(relaySlackThreadRoutes)
              .where(
                and(
                  eq(relaySlackThreadRoutes.teamId, row.teamId),
                  eq(relaySlackThreadRoutes.channelId, targetChannel),
                  eq(relaySlackThreadRoutes.threadTs, threadTs),
                  eq(relaySlackThreadRoutes.installationId, row.installationId),
                  gt(relaySlackThreadRoutes.expiresAt, nowIso),
                ),
              )
              .limit(1)
              .pipe(Effect.result);
            if (Result.isFailure(routesResult)) {
              return {
                status: 500,
                body: { code: "internal_error", reason: "persistence_failed" },
              };
            }
            if (routesResult.success.length === 0) {
              return {
                status: 403,
                body: {
                  code: "slack_forbidden",
                  reason: "Thread is not owned by this installation.",
                },
              };
            }
          } else if (!row.homeChannelsJson.includes(targetChannel)) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason: "Top-level channel posts require a registered home channel.",
              },
            };
          }
        } else {
          // chat.update, reactions.add, reactions.remove: target message must belong to an owned live thread route.
          const targetMessageTs =
            validated.method === "chat.update" ? validated.payload.ts : validated.payload.timestamp;
          const routesResult = yield* db
            .select({ threadTs: relaySlackThreadRoutes.threadTs })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.teamId, row.teamId),
                eq(relaySlackThreadRoutes.channelId, targetChannel),
                eq(relaySlackThreadRoutes.installationId, row.installationId),
                gt(relaySlackThreadRoutes.expiresAt, nowIso),
                or(
                  eq(relaySlackThreadRoutes.threadTs, targetMessageTs),
                  sql`${relaySlackThreadRoutes.authorizedMessageTsJson} @> jsonb_build_array(${targetMessageTs}::text)`,
                ),
              ),
            )
            .limit(1)
            .pipe(Effect.result);
          if (Result.isFailure(routesResult)) {
            return { status: 500, body: { code: "internal_error", reason: "persistence_failed" } };
          }
          if (routesResult.success.length === 0) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason: "Message is not authorized for this installation.",
              },
            };
          }
        }
      }

      const botTokenResult = yield* decryptBotToken({
        key: slackConfig.tokenEncryptionKey,
        ciphertextBase64: row.botTokenCiphertext,
        ivBase64: row.botTokenIv,
        teamId: row.teamId,
        appId: row.appId,
      }).pipe(Effect.provideService(WebCrypto.WebCrypto, webCrypto), Effect.result);
      if (Result.isFailure(botTokenResult)) {
        return {
          status: 500,
          body: { code: "internal_error", reason: "token_decryption_failed" },
        };
      }

      const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(
        /\/+$/u,
        "",
      );
      let upstreamRequest: HttpClientRequest.HttpClientRequest;
      if (validated.method === "users.info") {
        const query = buildValidatedQueryParams([["user", validated.payload.user]]);
        upstreamRequest = HttpClientRequest.get(`${apiBaseUrl}/users.info?${query}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else if (validated.method === "conversations.history") {
        const query = buildValidatedQueryParams([
          ["channel", validated.payload.channel],
          ["latest", validated.payload.latest],
          ["oldest", validated.payload.oldest],
          ["limit", validated.payload.limit],
          ["inclusive", validated.payload.inclusive],
          ["cursor", validated.payload.cursor],
        ]);
        upstreamRequest = HttpClientRequest.get(
          `${apiBaseUrl}/conversations.history?${query}`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else if (validated.method === "conversations.replies") {
        const query = buildValidatedQueryParams([
          ["channel", validated.payload.channel],
          ["ts", validated.payload.ts],
          ["latest", validated.payload.latest],
          ["oldest", validated.payload.oldest],
          ["limit", validated.payload.limit],
          ["inclusive", validated.payload.inclusive],
          ["cursor", validated.payload.cursor],
        ]);
        upstreamRequest = HttpClientRequest.get(
          `${apiBaseUrl}/conversations.replies?${query}`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else {
        let forwardedBody: Readonly<Record<string, unknown>>;
        if (validated.method === "chat.postMessage") {
          const p = validated.payload;
          forwardedBody = {
            channel: p.channel,
            ...(p.text !== undefined ? { text: p.text } : {}),
            ...(p.blocks !== undefined ? { blocks: p.blocks } : {}),
            ...(p.thread_ts !== undefined ? { thread_ts: p.thread_ts } : {}),
            ...(p.reply_broadcast !== undefined ? { reply_broadcast: p.reply_broadcast } : {}),
            ...(p.unfurl_links !== undefined ? { unfurl_links: p.unfurl_links } : {}),
            ...(p.unfurl_media !== undefined ? { unfurl_media: p.unfurl_media } : {}),
            ...(p.mrkdwn !== undefined ? { mrkdwn: p.mrkdwn } : {}),
          };
        } else if (validated.method === "chat.update") {
          const p = validated.payload;
          forwardedBody = {
            channel: p.channel,
            ts: p.ts,
            ...(p.text !== undefined ? { text: p.text } : {}),
            ...(p.blocks !== undefined ? { blocks: p.blocks } : {}),
            ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
          };
        } else {
          const p = validated.payload;
          forwardedBody = {
            channel: p.channel,
            timestamp: p.timestamp,
            name: p.name,
          };
        }

        const built = yield* HttpClientRequest.post(`${apiBaseUrl}/${validated.method}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.bodyJson(forwardedBody),
          Effect.result,
        );
        if (Result.isFailure(built)) {
          return {
            status: 400,
            body: { code: "slack_invalid", reason: "Unable to serialize proxy payload." },
          };
        }
        upstreamRequest = built.success;
      }

      const upstreamResponseResult = yield* withoutRedirects(
        httpClient.execute(upstreamRequest),
      ).pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(SLACK_PROXY_TIMEOUT),
        Effect.result,
      );
      if (Result.isFailure(upstreamResponseResult)) {
        return {
          status: 502,
          body: { code: "slack_upstream_error", reason: "slack_request_failed" },
        };
      }
      const upstreamResponse = upstreamResponseResult.success;

      if (upstreamResponse.status === 429) {
        const retryAfter = upstreamResponse.headers["retry-after"];
        return {
          status: 429,
          body: { ok: false, error: "ratelimited" },
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        };
      }

      if (upstreamResponse.status < 200 || upstreamResponse.status >= 300) {
        return {
          status: 502,
          body: {
            code: "slack_upstream_error",
            reason: `slack_http_${upstreamResponse.status}`,
          },
        };
      }

      const jsonResult = yield* upstreamResponse.json.pipe(Effect.result);
      if (
        Result.isFailure(jsonResult) ||
        jsonResult.success === null ||
        typeof jsonResult.success !== "object" ||
        Array.isArray(jsonResult.success)
      ) {
        return {
          status: 502,
          body: { code: "slack_upstream_error", reason: "invalid_slack_json" },
        };
      }

      const slackJson = jsonResult.success as Record<string, unknown>;
      if (slackJson.ok === false && typeof slackJson.error === "string") {
        if (REVOCATION_SLACK_ERRORS.has(slackJson.error)) {
          yield* deliveryService
            .revokeWorkspace({
              teamId: row.teamId,
              reason: "tokens_revoked",
              enqueueNotifications: true,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to persist Slack workspace revocation from proxy", {
                  teamId: row.teamId,
                  cause,
                }),
              ),
            );
          return {
            status: 401,
            body: { code: "slack_reauth_required", reason: slackJson.error },
          };
        }
      }

      // Record outbound thread route & authorized message ts on successful channel chat.postMessage
      // without ever overwriting another tenant's route or touching last_inbound_at.
      if (
        validated.method === "chat.postMessage" &&
        slackJson.ok === true &&
        !validated.payload.channel.startsWith("D")
      ) {
        const targetChannel = validated.payload.channel;
        const postedTs = readOptionalNonEmptyString(slackJson.ts);
        const routeThreadTs = validated.payload.thread_ts ?? postedTs;
        if (routeThreadTs !== null) {
          const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_THREAD_ROUTE_TTL));
          yield* db
            .insert(relaySlackThreadRoutes)
            .values({
              teamId: row.teamId,
              channelId: targetChannel,
              threadTs: routeThreadTs,
              installationId: row.installationId,
              environmentId: row.environmentId,
              authorizedMessageTsJson: postedTs !== null ? [postedTs] : [],
              lastInboundAt: null,
              lastOfflineNoticeAt: null,
              expiresAt,
            })
            .onConflictDoNothing({
              target: [
                relaySlackThreadRoutes.teamId,
                relaySlackThreadRoutes.channelId,
                relaySlackThreadRoutes.threadTs,
              ],
            })
            .pipe(
              Effect.andThen(
                postedTs !== null
                  ? db
                      .update(relaySlackThreadRoutes)
                      .set({
                        expiresAt,
                        authorizedMessageTsJson: SlackOAuth.appendAuthorizedMessageTsSql(postedTs),
                      })
                      .where(
                        and(
                          eq(relaySlackThreadRoutes.teamId, row.teamId),
                          eq(relaySlackThreadRoutes.channelId, targetChannel),
                          eq(relaySlackThreadRoutes.threadTs, routeThreadTs),
                          eq(relaySlackThreadRoutes.installationId, row.installationId),
                        ),
                      )
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to record Slack outbound thread route", {
                  teamId: row.teamId,
                  channelId: targetChannel,
                  cause,
                }),
              ),
            );
        }
      }

      return {
        status: 200,
        body: slackJson,
      };
    },
  );

  return SlackApiProxy.of({ proxy });
});

export const layer = Layer.effect(SlackApiProxy, make);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const appendNoStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, {
      "cache-control": "no-store",
      pragma: "no-cache",
    }),
  ),
);

const appendRetryAfterSeconds = (seconds: number) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "retry-after", String(seconds))),
  );

export const layerServerApi = HttpApiBuilder.group(
  RelayApi,
  "slackServer",
  Effect.fnUntraced(function* (handlers) {
    const slackOAuth = yield* SlackOAuth.SlackOAuth;
    const slackApiProxy = yield* SlackApiProxy;
    const rateLimiter = yield* SlackRateLimiter.SlackRateLimiter;

    return handlers
      .handle(
        "startSlackOAuth",
        Effect.fn("relay.api.server.slack.startOAuth")(function* ({ payload }) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          const principal = yield* RelayEnvironmentPrincipal;
          const [allowedIp, allowedUser] = yield* Effect.all([
            rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`),
            rateLimiter.allowOAuth(`slack-oauth-user:${payload.userId}`),
          ]);
          if (!allowedIp || !allowedUser) {
            yield* appendRetryAfterSeconds(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds);
            const traceId = yield* currentTraceId;
            return yield* new RelayRateLimitedError({ code: "rate_limited", traceId });
          }
          yield* appendNoStore;
          return yield* slackOAuth
            .startOAuth({
              caller: principal,
              userId: payload.userId,
              clientAttemptId: payload.clientAttemptId,
              returnSurface: payload.returnSurface ?? "web",
            })
            .pipe(
              Effect.catchTags({
                SlackOAuthNotConfiguredError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackNotConfiguredError({
                          code: "slack_not_configured",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthUnauthorizedError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayAuthInvalidError({
                          code: "auth_invalid",
                          reason: "not_authorized",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthUserNotAllowedError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayUserNotAllowedError({
                          code: "user_not_allowed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthAdmissionUnavailableError: () =>
                  appendRetryAfterSeconds(UserAdmission.UNAVAILABLE_CACHE_TTL_SECONDS).pipe(
                    Effect.andThen(currentTraceId),
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayAdmissionUnavailableError({
                          code: "admission_unavailable",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthPersistenceError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayInternalError({
                          code: "internal_error",
                          reason: "persistence_failed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
              }),
            );
        }),
      )
      .handle(
        "getSlackStatus",
        Effect.fn("relay.api.server.slack.getStatus")(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          yield* appendNoStore;
          return yield* slackOAuth.getStatus({ caller: principal }).pipe(
            Effect.catchTags({
              SlackOAuthPersistenceError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayInternalError({
                        code: "internal_error",
                        reason: "persistence_failed",
                        traceId,
                      }),
                    ),
                  ),
                ),
            }),
          );
        }),
      )
      .handle(
        "disconnectSlackInstallation",
        Effect.fn("relay.api.server.slack.disconnect")(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          return yield* slackOAuth.disconnect({ caller: principal }).pipe(
            Effect.catchTags({
              SlackOAuthUnauthorizedError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayAuthInvalidError({
                        code: "auth_invalid",
                        reason: "not_authorized",
                        traceId,
                      }),
                    ),
                  ),
                ),
              SlackOAuthPersistenceError: () =>
                currentTraceId.pipe(
                  Effect.flatMap((traceId) =>
                    Effect.fail(
                      new RelayInternalError({
                        code: "internal_error",
                        reason: "persistence_failed",
                        traceId,
                      }),
                    ),
                  ),
                ),
            }),
          );
        }),
      )
      .handle(
        "syncSlackHomeChannels",
        Effect.fn("relay.api.server.slack.syncChannels")(function* ({ payload }) {
          const principal = yield* RelayEnvironmentPrincipal;
          return yield* slackOAuth
            .syncHomeChannels({
              caller: principal,
              channelIds: payload.channelIds,
            })
            .pipe(
              Effect.catchTags({
                SlackOAuthValidationError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackValidationError({
                          code: "slack_invalid",
                          reason: error.reason,
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthForbiddenError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackForbiddenError({
                          code: "slack_forbidden",
                          reason: error.reason,
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthNotFoundError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackNotFoundError({
                          code: "slack_not_found",
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthReauthRequiredError: (error) =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelaySlackReauthRequiredError({
                          code: "slack_reauth_required",
                          ...(error.reason !== undefined ? { reason: error.reason } : {}),
                          traceId,
                        }),
                      ),
                    ),
                  ),
                SlackOAuthPersistenceError: () =>
                  currentTraceId.pipe(
                    Effect.flatMap((traceId) =>
                      Effect.fail(
                        new RelayInternalError({
                          code: "internal_error",
                          reason: "persistence_failed",
                          traceId,
                        }),
                      ),
                    ),
                  ),
              }),
            );
        }),
      )
      .handleRaw(
        "proxySlackApi",
        Effect.fn("relay.api.server.slack.proxyApi")(function* ({ params, request }) {
          const principal = yield* RelayEnvironmentPrincipal;
          if (!(yield* rateLimiter.allowApiProxy(`slack-proxy:${principal.environmentId}`))) {
            return HttpServerResponse.jsonUnsafe(
              { code: "rate_limited" },
              {
                status: 429,
                headers: {
                  "retry-after": String(SlackRateLimiter.SLACK_API_PROXY_RATE_LIMIT.periodSeconds),
                  "cache-control": "no-store",
                },
              },
            );
          }

          // Enforce strict 7-method allowlist before reading body or querying Postgres.
          if (!isAllowedSlackApiMethod(params.method)) {
            return HttpServerResponse.jsonUnsafe(
              { code: "method_not_allowed", method: params.method },
              { status: 403, headers: { "cache-control": "no-store" } },
            );
          }

          const rawBytes = yield* readCappedProxyBody(request).pipe(Effect.result);
          if (Result.isFailure(rawBytes)) {
            return HttpServerResponse.jsonUnsafe(
              {
                code: "slack_invalid",
                reason: isProxyBodyTooLarge(rawBytes.failure)
                  ? "Request body exceeds 64 KiB limit."
                  : "Unable to read request body.",
              },
              {
                status: isProxyBodyTooLarge(rawBytes.failure) ? 413 : 400,
                headers: { "cache-control": "no-store" },
              },
            );
          }

          let parsedBody: Record<string, unknown> = {};
          const bodyText = new TextDecoder().decode(rawBytes.success).trim();
          if (bodyText.length > 0) {
            const parsed = yield* decodeUnknownJson(bodyText).pipe(Effect.result);
            if (Result.isFailure(parsed)) {
              return HttpServerResponse.jsonUnsafe(
                { code: "slack_invalid", reason: "Malformed JSON body." },
                { status: 400, headers: { "cache-control": "no-store" } },
              );
            }
            if (
              parsed.success === null ||
              typeof parsed.success !== "object" ||
              Array.isArray(parsed.success)
            ) {
              return HttpServerResponse.jsonUnsafe(
                { code: "slack_invalid", reason: "Proxy body must be a JSON object." },
                { status: 400, headers: { "cache-control": "no-store" } },
              );
            }
            parsedBody = parsed.success as Record<string, unknown>;
          }

          const result = yield* slackApiProxy.proxy({
            caller: principal,
            method: params.method,
            body: parsedBody,
          });
          return HttpServerResponse.jsonUnsafe(result.body, {
            status: result.status,
            headers: {
              "cache-control": "no-store",
              ...(result.retryAfter !== undefined ? { "retry-after": result.retryAfter } : {}),
            },
          });
        }),
      );
  }),
);
