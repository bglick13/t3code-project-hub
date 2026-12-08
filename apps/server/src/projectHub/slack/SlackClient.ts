import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { encodeJson } from "../projectHubUtils.ts";
import type { SlackEventsApiEnvelope } from "./SlackRouting.ts";

const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_AFTER_SECONDS = 2;
const MAX_RETRY_AFTER_SECONDS = 60;
const DEFAULT_LIVENESS_WATCHDOG_MS = 45_000;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;

export class SlackClientError extends Schema.TaggedError<SlackClientError>()("SlackClientError", {
  operation: Schema.String,
  slackError: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.slackError !== undefined) {
      return `Slack ${this.operation} failed: ${this.slackError}.`;
    }
    if (this.status !== undefined) {
      return `Slack ${this.operation} failed with HTTP ${this.status}.`;
    }
    return `Slack ${this.operation} failed.`;
  }
}

export interface SlackAuthTestResult {
  readonly teamId: string;
  readonly teamName: string;
  readonly botUserId: string;
  readonly botId: string | null;
}

export interface SlackOpenConnectionResult {
  readonly url: string;
}

export interface SlackPostMessageResult {
  readonly channel: string;
  readonly ts: string;
}

export interface SlackSocketHelloInfo {
  readonly numConnections: number;
  readonly appId: string | null;
  readonly approximateConnectionTimeSeconds: number | null;
}

export interface SlackSocketSessionHandlers {
  readonly onHello?: (info: SlackSocketHelloInfo) => Effect.Effect<void>;
  readonly onDisconnect?: (reason: string) => Effect.Effect<void>;
  readonly onEventsApi: (envelope: SlackEventsApiEnvelope) => Effect.Effect<void>;
}

export interface SlackSocketSessionOutcome {
  readonly reason: string;
}

export class SlackClient extends Context.Service<
  SlackClient,
  {
    readonly authTest: (botToken: string) => Effect.Effect<SlackAuthTestResult, SlackClientError>;
    readonly openSocketConnection: (
      appToken: string,
    ) => Effect.Effect<SlackOpenConnectionResult, SlackClientError>;
    readonly chatPostMessage: (input: {
      readonly botToken: string;
      readonly channel: string;
      readonly threadTs?: string | undefined;
      readonly text: string;
      readonly unfurlLinks?: boolean | undefined;
      readonly unfurlMedia?: boolean | undefined;
    }) => Effect.Effect<SlackPostMessageResult, SlackClientError>;
    readonly addReaction: (input: {
      readonly botToken: string;
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    }) => Effect.Effect<void, SlackClientError>;
    readonly removeReaction: (input: {
      readonly botToken: string;
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    }) => Effect.Effect<void, SlackClientError>;
    readonly runSocketSession: (input: {
      readonly socketUrl: string;
      readonly handlers: SlackSocketSessionHandlers;
      readonly livenessTimeoutMs?: number | undefined;
    }) => Effect.Effect<SlackSocketSessionOutcome, SlackClientError>;
  }
>()("t3/projectHub/slack/SlackClient") {}

// Effect drops its listeners before closing a socket that is still connecting, and `ws` then
// emits an `error` nobody handles, which exits the server.
const slackWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

const parseRetryAfterSeconds = (rawHeader: string | undefined): number => {
  if (rawHeader === undefined) return DEFAULT_RETRY_AFTER_SECONDS;
  const parsed = Number.parseFloat(rawHeader.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.max(1, Math.min(Math.ceil(parsed), MAX_RETRY_AFTER_SECONDS));
};

const isAllowedSlackSocketUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "wss:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "slack.com" || host.endsWith(".slack.com");
  } catch {
    return false;
  }
};

const decodeSocketFrame = (chunk: Uint8Array | string): Record<string, unknown> | null => {
  const raw = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export interface SlackClientOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly allowCustomSocketHost?: boolean | undefined;
}

export const makeSlackClient = Effect.fn("SlackClient.make")(function* (
  options?: SlackClientOptions,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const apiBaseUrl = (options?.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/, "");
  const allowCustomSocketHost = options?.allowCustomSocketHost === true;

  const callSlackApi = <T extends Record<string, unknown>>(
    method: string,
    token: string,
    body?: Readonly<Record<string, unknown>>,
    callOptions?: { readonly disableTracing?: boolean | undefined },
  ): Effect.Effect<T, SlackClientError> => {
    const requestOnce = Effect.gen(function* () {
      const url = `${apiBaseUrl}/${method}`;
      let request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        HttpClientRequest.setHeader("accept", "application/json"),
      );
      if (body !== undefined) {
        request = yield* HttpClientRequest.bodyJson(request, body).pipe(
          Effect.mapError((cause) => new SlackClientError({ operation: method, cause })),
        );
      }
      const response = yield* httpClient
        .execute(request)
        .pipe(Effect.mapError((cause) => new SlackClientError({ operation: method, cause })));
      if (response.status === 429) {
        const retryAfter = parseRetryAfterSeconds(response.headers["retry-after"]);
        return { rateLimited: true as const, retryAfter };
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new SlackClientError({ operation: method, status: response.status });
      }
      const json = yield* response.json.pipe(
        Effect.mapError((cause) => new SlackClientError({ operation: method, cause })),
      );
      if (json === null || typeof json !== "object" || Array.isArray(json)) {
        return yield* new SlackClientError({ operation: method, slackError: "invalid_json" });
      }
      const record = json as Record<string, unknown>;
      if (record.ok !== true) {
        const slackError =
          typeof record.error === "string" && record.error.length > 0
            ? record.error
            : "unknown_error";
        return yield* new SlackClientError({ operation: method, slackError });
      }
      return { rateLimited: false as const, data: record as T };
    });

    const runWithRetry = Effect.gen(function* () {
      for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
        const outcome = yield* requestOnce;
        if (!outcome.rateLimited) {
          return outcome.data;
        }
        if (attempt === MAX_RATE_LIMIT_RETRIES) {
          return yield* new SlackClientError({
            operation: method,
            status: 429,
            slackError: "ratelimited",
          });
        }
        yield* Effect.sleep(Duration.seconds(outcome.retryAfter));
      }
      return yield* new SlackClientError({ operation: method, slackError: "ratelimited" });
    });

    return callOptions?.disableTracing === true
      ? runWithRetry.pipe(Effect.withTracerEnabled(false))
      : runWithRetry;
  };

  const authTest: SlackClient["Service"]["authTest"] = Effect.fn("SlackClient.authTest")(
    function* (botToken) {
      const res = yield* callSlackApi<{
        readonly team_id?: unknown;
        readonly team?: unknown;
        readonly user_id?: unknown;
        readonly bot_id?: unknown;
      }>("auth.test", botToken);
      if (typeof res.team_id !== "string" || typeof res.user_id !== "string") {
        return yield* new SlackClientError({
          operation: "auth.test",
          slackError: "missing_identity",
        });
      }
      return {
        teamId: res.team_id,
        teamName: typeof res.team === "string" ? res.team : "",
        botUserId: res.user_id,
        botId: typeof res.bot_id === "string" ? res.bot_id : null,
      };
    },
  );

  // Tracing is disabled around apps.connections.open so the WSS ticket URL never leaks into spans.
  const openSocketConnection: SlackClient["Service"]["openSocketConnection"] = Effect.fnUntraced(
    function* (appToken: string) {
      const res = yield* callSlackApi<{ readonly url?: unknown }>(
        "apps.connections.open",
        appToken,
        undefined,
        { disableTracing: true },
      );
      if (typeof res.url !== "string" || res.url.length === 0) {
        return yield* new SlackClientError({
          operation: "apps.connections.open",
          slackError: "missing_socket_url",
        });
      }
      if (!allowCustomSocketHost && !isAllowedSlackSocketUrl(res.url)) {
        return yield* new SlackClientError({
          operation: "apps.connections.open",
          slackError: "disallowed_socket_url",
        });
      }
      return { url: res.url };
    },
    Effect.withTracerEnabled(false),
  );

  const chatPostMessage: SlackClient["Service"]["chatPostMessage"] = Effect.fn(
    "SlackClient.chatPostMessage",
  )(function* (input) {
    const res = yield* callSlackApi<{ readonly channel?: unknown; readonly ts?: unknown }>(
      "chat.postMessage",
      input.botToken,
      {
        channel: input.channel,
        text: input.text,
        ...(input.threadTs !== undefined ? { thread_ts: input.threadTs } : {}),
        unfurl_links: input.unfurlLinks ?? false,
        unfurl_media: input.unfurlMedia ?? false,
      },
    );
    if (typeof res.channel !== "string" || typeof res.ts !== "string") {
      return yield* new SlackClientError({
        operation: "chat.postMessage",
        slackError: "missing_message_receipt",
      });
    }
    return { channel: res.channel, ts: res.ts };
  });

  const addReaction: SlackClient["Service"]["addReaction"] = Effect.fn("SlackClient.addReaction")(
    function* (input) {
      yield* callSlackApi("reactions.add", input.botToken, {
        channel: input.channel,
        timestamp: input.timestamp,
        name: input.name,
      }).pipe(
        Effect.catchIf(
          (error) => error.slackError === "already_reacted",
          () => Effect.void,
        ),
      );
    },
  );

  const removeReaction: SlackClient["Service"]["removeReaction"] = Effect.fn(
    "SlackClient.removeReaction",
  )(function* (input) {
    yield* callSlackApi("reactions.remove", input.botToken, {
      channel: input.channel,
      timestamp: input.timestamp,
      name: input.name,
    }).pipe(
      Effect.catchIf(
        (error) => error.slackError === "no_reaction",
        () => Effect.void,
      ),
    );
  });

  const runSocketSession: SlackClient["Service"]["runSocketSession"] = (input) =>
    // Ticket URLs live in socketUrl; keep tracing off so the ticket never reaches span attributes.
    Effect.scoped(
      Effect.gen(function* () {
        if (!allowCustomSocketHost && !isAllowedSlackSocketUrl(input.socketUrl)) {
          return yield* new SlackClientError({
            operation: "socket.open",
            slackError: "disallowed_socket_url",
          });
        }
        const livenessTimeoutMs = input.livenessTimeoutMs ?? DEFAULT_LIVENESS_WATCHDOG_MS;
        const socket = yield* Socket.makeWebSocket(input.socketUrl, {
          openTimeout: Duration.millis(SOCKET_OPEN_TIMEOUT_MS),
        }).pipe(
          Effect.provide(slackWebSocketConstructor),
          Effect.mapError((cause) => new SlackClientError({ operation: "socket.open", cause })),
        );
        const writer = yield* socket.writer;
        const reader = yield* socket.reader.pipe(
          Effect.mapError((cause) => new SlackClientError({ operation: "socket.open", cause })),
        );
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const lastActivityRef = yield* Ref.make(nowMs);
        const disconnectReasonRef = yield* Ref.make<string | null>(null);
        const activeHandlers = yield* Ref.make(new Set<Fiber.Fiber<void, never>>());

        const trackHandler =
          // Per-frame handler fork shares the socket loop lifecycle without per-frame span noise.
          Effect.fnUntraced(function* (effect: Effect.Effect<void>) {
            const fiber = yield* Effect.forkScoped(
              effect.pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Slack Socket Mode event handler failed", {
                    cause: String(cause),
                  }),
                ),
              ),
            );
            yield* Ref.update(activeHandlers, (set) => {
              const next = new Set(set);
              next.add(fiber);
              return next;
            });
          });

        const watchdog = Effect.gen(function* () {
          const checkIntervalMs = Math.max(50, Math.min(5_000, Math.floor(livenessTimeoutMs / 3)));
          while (true) {
            yield* Effect.sleep(Duration.millis(checkIntervalMs));
            const last = yield* Ref.get(lastActivityRef);
            const current = DateTime.toEpochMillis(yield* DateTime.now);
            if (current - last >= livenessTimeoutMs) {
              yield* Ref.set(disconnectReasonRef, "liveness_timeout");
              yield* writer
                .write(new Socket.CloseEvent(1000, "liveness_timeout"))
                .pipe(Effect.ignore);
              return;
            }
          }
        });

        const pump = Effect.gen(function* () {
          while (true) {
            const chunks = yield* reader.pull;
            for (const chunk of chunks) {
              const current = DateTime.toEpochMillis(yield* DateTime.now);
              yield* Ref.set(lastActivityRef, current);

              const frame = decodeSocketFrame(chunk);
              if (frame === null) continue;

              const envelopeId =
                typeof frame.envelope_id === "string" && frame.envelope_id.length > 0
                  ? frame.envelope_id
                  : null;
              if (envelopeId !== null) {
                // ACK immediately before running async handler work so Slack always sees <50ms ACK.
                yield* writer.write(encodeJson({ envelope_id: envelopeId })).pipe(Effect.ignore);
              }

              const frameType = typeof frame.type === "string" ? frame.type : "";
              if (frameType === "hello") {
                const numConnections =
                  typeof frame.num_connections === "number" &&
                  Number.isFinite(frame.num_connections)
                    ? Math.max(0, Math.trunc(frame.num_connections))
                    : 1;
                const connInfo =
                  frame.connection_info !== null &&
                  typeof frame.connection_info === "object" &&
                  !Array.isArray(frame.connection_info)
                    ? (frame.connection_info as Record<string, unknown>)
                    : null;
                const debugInfo =
                  frame.debug_info !== null &&
                  typeof frame.debug_info === "object" &&
                  !Array.isArray(frame.debug_info)
                    ? (frame.debug_info as Record<string, unknown>)
                    : null;
                const appId =
                  typeof connInfo?.app_id === "string" && connInfo.app_id.length > 0
                    ? connInfo.app_id
                    : null;
                const approxSeconds =
                  typeof debugInfo?.approximate_connection_time === "number" &&
                  Number.isFinite(debugInfo.approximate_connection_time)
                    ? debugInfo.approximate_connection_time
                    : null;
                if (input.handlers.onHello !== undefined) {
                  yield* trackHandler(
                    input.handlers.onHello({
                      numConnections,
                      appId,
                      approximateConnectionTimeSeconds: approxSeconds,
                    }),
                  );
                }
                continue;
              }

              if (frameType === "disconnect") {
                const reason =
                  typeof frame.reason === "string" && frame.reason.length > 0
                    ? frame.reason
                    : "disconnect";
                yield* Ref.set(disconnectReasonRef, reason);
                if (input.handlers.onDisconnect !== undefined) {
                  yield* trackHandler(input.handlers.onDisconnect(reason));
                }
                yield* writer.write(new Socket.CloseEvent(1000, reason)).pipe(Effect.ignore);
                return;
              }

              if (
                frameType === "events_api" &&
                frame.payload !== null &&
                typeof frame.payload === "object" &&
                !Array.isArray(frame.payload)
              ) {
                yield* trackHandler(
                  input.handlers.onEventsApi(frame.payload as SlackEventsApiEnvelope),
                );
              }
            }
          }
        }).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "SocketCloseError" && error.reason.code === 1000,
            () => Effect.void,
          ),
          Effect.mapError((cause) => new SlackClientError({ operation: "socket.run", cause })),
        );

        yield* Effect.raceFirst(pump, watchdog).pipe(
          Effect.catchTags({
            SlackClientError: (error) =>
              Ref.get(disconnectReasonRef).pipe(
                Effect.flatMap((reason) => (reason !== null ? Effect.void : Effect.fail(error))),
              ),
          }),
        );

        const pending = yield* Ref.get(activeHandlers);
        for (const fiber of pending) {
          yield* Fiber.await(fiber).pipe(Effect.ignore);
        }
        const reason = (yield* Ref.get(disconnectReasonRef)) ?? "closed";
        return { reason };
      }),
    ).pipe(Effect.withTracerEnabled(false));

  return SlackClient.of({
    authTest,
    openSocketConnection,
    chatPostMessage,
    addReaction,
    removeReaction,
    runSocketSession,
  });
});

export const layer = Layer.effect(SlackClient, makeSlackClient());
