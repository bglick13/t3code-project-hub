import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import { RelayRequestError } from "../cloud/relayResponse.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

interface RecordedEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>> | undefined;
}

const makeRecordingAnalytics = (recorded: Array<RecordedEvent>) =>
  Layer.succeed(
    AnalyticsService.AnalyticsService,
    AnalyticsService.AnalyticsService.of({
      record: (event, properties) =>
        Effect.sync(() => {
          recorded.push({ event, properties });
          return true;
        }),
      flush: Effect.void,
      recordOwners: () => Effect.void,
    }),
  );

it("classifies CloudLink errors into closed-enum relay link categories", () => {
  expect(CloudLink.classifyRelayLinkError(new CloudLink.CloudLinkAccountMismatchError({}))).toBe(
    "account_mismatch",
  );
  expect(
    CloudLink.classifyRelayLinkError(new CloudLink.CloudLinkAuthorizationMissingError({})),
  ).toBe("auth_missing");
  expect(
    CloudLink.classifyRelayLinkError(
      new CloudLink.CloudLinkRelayConfigInvalidError({ field: "relayUrl" }),
    ),
  ).toBe("invalid_config");
  expect(
    CloudLink.classifyRelayLinkError(
      new CloudLink.CloudLinkOriginInvalidError({ origin: "local" }),
    ),
  ).toBe("invalid_origin");
  expect(
    CloudLink.classifyRelayLinkError(
      new CloudLink.CloudLinkEndpointUnavailableError({
        reason: "runtime-not-started",
        endpointRuntimeStatus: { status: "disabled" },
      }),
    ),
  ).toBe("endpoint_unavailable");
  expect(
    CloudLink.classifyRelayLinkError(
      new RelayRequestError({ rejection: "unauthorized", description: "bad token" }),
    ),
  ).toBe("relay_unauthorized");
  expect(
    CloudLink.classifyRelayLinkError(
      new RelayRequestError({ rejection: "unavailable", description: "down" }),
    ),
  ).toBe("relay_unreachable");
  expect(
    CloudLink.classifyRelayLinkError(
      new RelayRequestError({ rejection: "rejected", description: "rejected" }),
    ),
  ).toBe("relay_error");
  expect(CloudLink.classifyRelayLinkError(new Error("unstructured host.internal"))).toBe("unknown");
});

it.effect(
  "emits onboarding.mobile.paired for mobile pairing codes and omits desktop pairings",
  () => {
    const recorded: Array<RecordedEvent> = [];
    const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-onboarding-auth-",
    }).pipe(Layer.provide(NodeServices.layer));
    const authLayer = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(makeRecordingAnalytics(recorded)),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(configLayer),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const mobileGrant = yield* auth.issuePairingCredential({
        scopes: AuthStandardClientScopes,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(mobileGrant.credential, undefined, {
        label: "Ben's iPhone 16 Pro",
        deviceType: "mobile",
        os: "iOS",
      });

      const desktopGrant = yield* auth.issuePairingCredential({
        scopes: AuthStandardClientScopes,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(desktopGrant.credential, undefined, {
        label: "MacBook Pro",
        deviceType: "desktop",
        os: "macOS",
      });

      expect(recorded).toEqual([
        {
          event: "onboarding.mobile.paired",
          properties: {
            method: "pairing_code",
            clientOs: "iOS",
            clientDeviceType: "phone",
          },
        },
      ]);
      expect(JSON.stringify(recorded)).not.toContain("Ben's iPhone");
    }).pipe(Effect.provide(authLayer));
  },
);

it.effect(
  "respects telemetry opt-out (T3CODE_TELEMETRY_ENABLED=false) for onboarding events",
  () => {
    const requests: Array<string> = [];
    const client = HttpClient.make((request) => {
      requests.push(request.url);
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
      );
    });

    const analyticsLayer = AnalyticsService.layer.pipe(
      Layer.provideMerge(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-onboarding-optout-" }),
      ),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3CODE_TELEMETRY_ENABLED: false,
            T3CODE_TELEMETRY_KEY: "phc_test_key",
            T3CODE_TELEMETRY_HOST: "http://localhost",
          }),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
          Layer.succeed(HttpClient.HttpClient, client),
          ManagedPolicy.layerTest(),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      const queued = yield* analytics.record("client.session.started", {
        surface: "desktop",
        connectionMethod: "ssh",
        environmentKind: "ssh",
      });
      yield* analytics.flush;
      expect(queued).toBe(false);
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(analyticsLayer));
  },
);
