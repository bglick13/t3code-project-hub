import {
  RELAY_SLACK_ALLOWED_API_METHODS,
  RelayAdmissionUnavailableError,
  RelayApi,
  RelayAuthInvalidError,
  RelayEnvironmentPrincipal,
  RelayInternalError,
  RelayRateLimitedError,
  RelaySlackNotConfiguredError,
  RelaySlackNotFoundError,
  RelaySlackReauthRequiredError,
  RelaySlackValidationError,
  RelayUserNotAllowedError,
  type RelaySlackAllowedApiMethod,
} from "@t3tools/contracts/relay";
import { and, eq, gt, gte } from "drizzle-orm";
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
const GET_STYLE_METHODS: ReadonlySet<RelaySlackAllowedApiMethod> = new Set([
  "conversations.history",
  "conversations.replies",
  "users.info",
]);
const REVOCATION_SLACK_ERRORS: ReadonlySet<string> = new Set([
  "token_revoked",
  "invalid_auth",
  "account_inactive",
  "not_authed",
]);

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
          environmentId: relaySlackInstallations.environmentId,
          installationStatus: relaySlackInstallations.status,
          dmChannelId: relaySlackInstallations.dmChannelId,
          homeChannelsJson: relaySlackInstallations.homeChannelsJson,
          appId: relaySlackWorkspaces.appId,
          workspaceStatus: relaySlackWorkspaces.status,
          botTokenCiphertext: relaySlackWorkspaces.botTokenCiphertext,
          botTokenIv: relaySlackWorkspaces.botTokenIv,
        })
        .from(relaySlackInstallations)
        .innerJoin(
          relaySlackWorkspaces,
          eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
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
      const method = input.method;
      let targetChannel: string | null = null;
      if (method === "users.info") {
        const targetUser = readOptionalNonEmptyString(input.body.user);
        if (targetUser === null) {
          return {
            status: 400,
            body: { code: "slack_invalid", reason: "users.info requires a user ID." },
          };
        }
      } else {
        targetChannel = readOptionalNonEmptyString(input.body.channel);
        if (targetChannel === null) {
          return {
            status: 400,
            body: { code: "slack_invalid", reason: `${method} requires a channel ID.` },
          };
        }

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
        } else if (method === "conversations.history" || method === "conversations.replies") {
          const minInboundIso = DateTime.formatIso(
            DateTime.subtractDuration(now, SLACK_HISTORY_INBOUND_WINDOW),
          );
          const targetThreadTs =
            method === "conversations.replies" ? readOptionalNonEmptyString(input.body.ts) : null;
          const routes = yield* db
            .select({ threadTs: relaySlackThreadRoutes.threadTs })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.teamId, row.teamId),
                eq(relaySlackThreadRoutes.channelId, targetChannel),
                eq(relaySlackThreadRoutes.installationId, row.installationId),
                ...(targetThreadTs !== null
                  ? [eq(relaySlackThreadRoutes.threadTs, targetThreadTs)]
                  : []),
                gt(relaySlackThreadRoutes.expiresAt, nowIso),
                gte(relaySlackThreadRoutes.lastInboundAt, minInboundIso),
              ),
            )
            .limit(1)
            .pipe(Effect.orElseSucceed(() => []));
          if (routes.length === 0) {
            return {
              status: 403,
              body: {
                code: "slack_forbidden",
                reason:
                  "Channel history requires an inbound event in this thread within 5 minutes.",
              },
            };
          }
        } else if (method === "chat.postMessage") {
          const isHomeChannel = row.homeChannelsJson.includes(targetChannel);
          if (!isHomeChannel) {
            const threadTs = readOptionalNonEmptyString(input.body.thread_ts);
            if (threadTs === null) {
              return {
                status: 403,
                body: {
                  code: "slack_forbidden",
                  reason: "Top-level channel posts require a registered home channel.",
                },
              };
            }
            const routes = yield* db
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
              .pipe(Effect.orElseSucceed(() => []));
            if (routes.length === 0) {
              return {
                status: 403,
                body: {
                  code: "slack_forbidden",
                  reason: "Thread is not owned by this installation.",
                },
              };
            }
          }
        } else {
          // chat.update, reactions.add, reactions.remove
          const isHomeChannel = row.homeChannelsJson.includes(targetChannel);
          if (!isHomeChannel) {
            const routes = yield* db
              .select({ threadTs: relaySlackThreadRoutes.threadTs })
              .from(relaySlackThreadRoutes)
              .where(
                and(
                  eq(relaySlackThreadRoutes.teamId, row.teamId),
                  eq(relaySlackThreadRoutes.channelId, targetChannel),
                  eq(relaySlackThreadRoutes.installationId, row.installationId),
                  gt(relaySlackThreadRoutes.expiresAt, nowIso),
                ),
              )
              .limit(1)
              .pipe(Effect.orElseSucceed(() => []));
            if (routes.length === 0) {
              return {
                status: 403,
                body: {
                  code: "slack_forbidden",
                  reason: "Channel is not in home channels or active thread routes.",
                },
              };
            }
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
      if (GET_STYLE_METHODS.has(method)) {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(input.body)) {
          if (
            typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          ) {
            params.set(key, String(value));
          }
        }
        const query = params.toString();
        upstreamRequest = HttpClientRequest.get(
          query.length > 0 ? `${apiBaseUrl}/${method}?${query}` : `${apiBaseUrl}/${method}`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
        );
      } else {
        const built = yield* HttpClientRequest.post(`${apiBaseUrl}/${method}`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${botTokenResult.success}`),
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.bodyJson(input.body),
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
          yield* deliveryService.revokeWorkspace({
            teamId: row.teamId,
            reason: "tokens_revoked",
            enqueueNotifications: true,
          });
          return {
            status: 401,
            body: { code: "slack_reauth_required", reason: slackJson.error },
          };
        }
      }

      // Record outbound thread route on successful channel chat.postMessage so button clicks and
      // follow-up replies route back to the originating environment.
      if (
        method === "chat.postMessage" &&
        slackJson.ok === true &&
        targetChannel !== null &&
        !targetChannel.startsWith("D")
      ) {
        const routeThreadTs =
          readOptionalNonEmptyString(input.body.thread_ts) ??
          readOptionalNonEmptyString(slackJson.ts);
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
              lastInboundAt: null,
              lastOfflineNoticeAt: null,
              expiresAt,
            })
            .onConflictDoUpdate({
              target: [
                relaySlackThreadRoutes.teamId,
                relaySlackThreadRoutes.channelId,
                relaySlackThreadRoutes.threadTs,
              ],
              set: {
                installationId: row.installationId,
                environmentId: row.environmentId,
                expiresAt,
              },
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to upsert Slack outbound thread route", {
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
