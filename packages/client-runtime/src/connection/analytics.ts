import {
  type AnalyticsEnvironmentKind,
  type AnalyticsRelayLinkErrorCategory,
  type ClientAnalyticsEventInput,
  ClientConnectionMethod,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type { ConnectionTarget, PreparedConnection } from "./model.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";

const isClientConnectionMethod = Schema.is(ClientConnectionMethod);

const MAX_PENDING_CLIENT_EVENTS = 32;

const reportedSessionEnvironments = new Set<EnvironmentId>();
const pendingClientEvents: Array<ClientAnalyticsEventInput> = [];

interface ActiveAnalyticsSink {
  readonly isPrimary: boolean;
  readonly wake: () => void;
}

const activeSinks = new Set<ActiveAnalyticsSink>();

export function environmentKindFromTarget(target: ConnectionTarget): AnalyticsEnvironmentKind {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return "local";
    case "BearerConnectionTarget":
      return "direct";
    case "SshConnectionTarget":
      return "ssh";
    case "RelayConnectionTarget":
      return "relay";
  }
}

export function connectionMethodFromPrepared(
  prepared: Pick<PreparedConnection, "socketUrl" | "target">,
): ClientConnectionMethod {
  try {
    const param = new URL(prepared.socketUrl).searchParams.get("connectionMethod");
    if (isClientConnectionMethod(param)) {
      return param;
    }
  } catch {
    // Fall back to target-derived method if socketUrl is not a full URL.
  }
  switch (prepared.target._tag) {
    case "SshConnectionTarget":
      return "ssh";
    case "RelayConnectionTarget":
      return "relay";
    case "PrimaryConnectionTarget":
    case "BearerConnectionTarget":
      return "direct";
  }
}

export function classifyClientRelayLinkError(error: unknown): AnalyticsRelayLinkErrorCategory {
  for (
    let current: unknown = error, depth = 0;
    depth < 6 && current !== undefined && current !== null;
    depth += 1
  ) {
    if (typeof current !== "object") break;
    const record = current as {
      readonly _tag?: unknown;
      readonly status?: unknown;
      readonly code?: unknown;
      readonly reason?: unknown;
      readonly cause?: unknown;
    };
    if (record._tag === "ManagedRelayRequestFailedError") {
      if (
        record.code === "environment_link_limit_exceeded" ||
        record.status === 402 ||
        record.status === 409
      ) {
        return "tunnel_limit";
      }
      if (record.status === 401 || record.status === 403) {
        return "relay_unauthorized";
      }
      if (
        record.status === undefined ||
        (typeof record.status === "number" && record.status >= 500)
      ) {
        return "relay_unreachable";
      }
      return "relay_error";
    }
    if (record._tag === "ManagedRelayUnavailableError") {
      return "relay_unreachable";
    }
    if (
      record._tag === "EnvironmentHttpUnauthorizedError" ||
      record._tag === "EnvironmentHttpForbiddenError"
    ) {
      return "auth_missing";
    }
    if (record._tag === "EnvironmentCloudEndpointUnavailableError") {
      return "endpoint_unavailable";
    }
    if (record._tag === "EnvironmentHttpBadRequestError") {
      return "invalid_config";
    }
    if (record._tag === "TimeoutError" || record.reason === "timeout") {
      return "timeout";
    }
    current = record.cause;
  }
  return "unknown";
}

function wakePreferredSink(): void {
  let fallback: ActiveAnalyticsSink | undefined;
  for (const sink of activeSinks) {
    if (sink.isPrimary) {
      sink.wake();
      return;
    }
    fallback ??= sink;
  }
  fallback?.wake();
}

/**
 * Enqueues a closed-enum client analytics event to be delivered through the first
 * connected T3 server (preferring the local primary server when present).
 */
export function enqueueClientAnalyticsEvent(event: ClientAnalyticsEventInput): void {
  if (pendingClientEvents.length >= MAX_PENDING_CLIENT_EVENTS) {
    pendingClientEvents.shift();
  }
  pendingClientEvents.push(event);
  wakePreferredSink();
}

function drainPendingEventsForSink(isPrimary: boolean): ReadonlyArray<ClientAnalyticsEventInput> {
  if (pendingClientEvents.length === 0) return [];
  if (!isPrimary) {
    for (const sink of activeSinks) {
      if (sink.isPrimary) return [];
    }
  }
  return pendingClientEvents.splice(0, pendingClientEvents.length);
}

/**
 * Runs for the lifetime of a connected environment lease:
 * 1. Emits `client.session.started` at most once per environment per client process
 *    (so reconnects and hourly T3 Connect renewals do not double-count).
 * 2. Flushes queued client onboarding events through the server's `AnalyticsService`.
 */
export const runConnectedClientAnalytics = Effect.fn(
  "clientRuntime.connection.runConnectedClientAnalytics",
)(
  function* (input: {
    readonly prepared: Pick<PreparedConnection, "environmentId" | "socketUrl" | "target">;
    readonly client: WsRpcProtocolClient;
  }) {
    const rpc = input.client?.[WS_METHODS.serverRecordClientAnalytics];
    if (typeof rpc !== "function") return;

    const sendEvent = (event: ClientAnalyticsEventInput) =>
      rpc(event).pipe(Effect.ignoreCause, Effect.asVoid);

    if (!reportedSessionEnvironments.has(input.prepared.environmentId)) {
      reportedSessionEnvironments.add(input.prepared.environmentId);
      yield* sendEvent({
        event: "client.session.started",
        connectionMethod: connectionMethodFromPrepared(input.prepared),
        environmentKind: environmentKindFromTarget(input.prepared.target),
      });
    }

    const isPrimary = input.prepared.target._tag === "PrimaryConnectionTarget";
    const wakeQueue = yield* Queue.dropping<void>(1);
    const sink: ActiveAnalyticsSink = {
      isPrimary,
      wake: () => {
        Queue.offerUnsafe(wakeQueue, undefined);
      },
    };
    activeSinks.add(sink);
    const flushNow = Effect.gen(function* () {
      const batch = drainPendingEventsForSink(isPrimary);
      for (const event of batch) {
        yield* sendEvent(event);
      }
    });

    return yield* Effect.gen(function* () {
      yield* flushNow;
      while (true) {
        yield* Queue.take(wakeQueue);
        yield* flushNow;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          activeSinks.delete(sink);
        }),
      ),
    );
  },
  (effect) => effect.pipe(Effect.ignoreCause),
);

/** Test-only reset for in-memory session deduplication and queue state. */
export function resetClientAnalyticsStateForTest(): void {
  reportedSessionEnvironments.clear();
  pendingClientEvents.length = 0;
  activeSinks.clear();
}
