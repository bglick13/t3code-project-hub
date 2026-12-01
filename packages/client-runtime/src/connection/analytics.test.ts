import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, WS_METHODS, type ClientAnalyticsEventInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { beforeEach } from "vite-plus/test";

import {
  classifyClientRelayLinkError,
  connectionMethodFromPrepared,
  enqueueClientAnalyticsEvent,
  environmentKindFromTarget,
  resetClientAnalyticsStateForTest,
  runConnectedClientAnalytics,
} from "./analytics.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";

const envPrimary = EnvironmentId.make("env:primary");
const envRemote = EnvironmentId.make("env:remote");

function makeClient(recorded: Array<ClientAnalyticsEventInput>): WsRpcProtocolClient {
  return {
    [WS_METHODS.serverRecordClientAnalytics]: (event: ClientAnalyticsEventInput) =>
      Effect.sync(() => {
        recorded.push(event);
        return { recorded: true };
      }),
  } as unknown as WsRpcProtocolClient;
}

describe("client connection analytics", () => {
  beforeEach(() => {
    resetClientAnalyticsStateForTest();
  });

  it("maps connection targets and prepared socket URLs to closed enums", () => {
    const primary = new PrimaryConnectionTarget({
      environmentId: envPrimary,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773/ws",
    });
    const direct = new BearerConnectionTarget({
      environmentId: envRemote,
      label: "Direct",
      connectionId: "bearer:1",
    });
    const ssh = new SshConnectionTarget({
      environmentId: envRemote,
      label: "SSH",
      connectionId: "ssh:1",
    });
    const relay = new RelayConnectionTarget({
      environmentId: envRemote,
      label: "Relay",
    });

    expect(environmentKindFromTarget(primary)).toBe("local");
    expect(environmentKindFromTarget(direct)).toBe("direct");
    expect(environmentKindFromTarget(ssh)).toBe("ssh");
    expect(environmentKindFromTarget(relay)).toBe("relay");

    expect(
      connectionMethodFromPrepared({
        socketUrl: "wss://relay.example/ws?connectionMethod=relay",
        target: relay,
      }),
    ).toBe("relay");
    expect(
      connectionMethodFromPrepared({
        socketUrl: "ws://127.0.0.1:1234/ws?connectionMethod=invalid-custom-value",
        target: ssh,
      }),
    ).toBe("ssh");
  });

  it.effect(
    "emits client.session.started once per environment across reconnects and flushes queued events",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const recorded: Array<ClientAnalyticsEventInput> = [];
          const client = makeClient(recorded);
          const target = new RelayConnectionTarget({ environmentId: envRemote, label: "Devbox" });
          const prepared = {
            environmentId: envRemote,
            socketUrl: "wss://relay.example/ws?connectionMethod=relay",
            target,
          };

          enqueueClientAnalyticsEvent({ event: "onboarding.signed_in", isAccountSwitch: false });

          const fiber1 = yield* runConnectedClientAnalytics({ prepared, client }).pipe(
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          enqueueClientAnalyticsEvent({ event: "onboarding.environment.added", kind: "ssh" });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber1);

          // Simulates an hourly T3 Connect reconnect for the same environment.
          const fiber2 = yield* runConnectedClientAnalytics({ prepared, client }).pipe(
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber2);

          expect(recorded).toEqual([
            {
              event: "client.session.started",
              connectionMethod: "relay",
              environmentKind: "relay",
            },
            {
              event: "onboarding.signed_in",
              isAccountSwitch: false,
            },
            {
              event: "onboarding.environment.added",
              kind: "ssh",
            },
          ]);
        }),
      ),
  );

  it("classifies client relay link errors into closed enum categories without leaking details", () => {
    expect(
      classifyClientRelayLinkError({
        _tag: "CloudEnvironmentLinkError",
        cause: { _tag: "ManagedRelayRequestFailedError", code: "environment_link_limit_exceeded" },
      }),
    ).toBe("tunnel_limit");
    expect(
      classifyClientRelayLinkError({
        _tag: "ManagedRelayRequestFailedError",
        status: 401,
      }),
    ).toBe("relay_unauthorized");
    expect(
      classifyClientRelayLinkError({
        _tag: "ManagedRelayUnavailableError",
      }),
    ).toBe("relay_unreachable");
    expect(classifyClientRelayLinkError(new Error("raw internal host 10.0.0.1"))).toBe("unknown");
  });
});
