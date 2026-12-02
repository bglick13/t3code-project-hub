import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  agentApprovalAppUrlConfig,
  buildTimeHostedAppOrigin,
  defaultAgentApprovalAppUrl,
  defaultHostedAppUrl,
  hostedAppUrlConfig,
  makeHostedAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeRelayUrlConfig,
  resolveDefaultAgentApprovalAppUrl,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ T3CODE_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("rejects malformed, credential-bearing, or insecure hosted app URLs", () =>
  Effect.gen(function* () {
    for (const value of [
      "app.t3.codes",
      "http://app.t3.codes",
      "https://app.t3.codes/nested",
      "https://app.t3.codes?alias=true",
      "https://app.t3.codes?",
      "https://app.t3.codes#",
      "https://user:pass@app.example.dev",
      "https://user@app.example.dev",
      "https://@app.example.dev",
      "http://user:pass@localhost:5733",
    ]) {
      const result = yield* hostedAppUrlConfig.pipe(
        provideEnv({ T3CODE_HOSTED_APP_URL: value }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
    assert.equal(
      yield* hostedAppUrlConfig.pipe(
        provideEnv({ T3CODE_HOSTED_APP_URL: "http://localhost:5733/" }),
      ),
      "http://localhost:5733",
    );
  }),
);

it.effect("defaults hosted and agent-approval app URLs to app.b3hub.dev on every channel", () =>
  Effect.gen(function* () {
    assert.equal(defaultHostedAppUrl, "https://app.b3hub.dev");
    assert.equal(defaultAgentApprovalAppUrl, "https://app.b3hub.dev");
    assert.equal(resolveDefaultAgentApprovalAppUrl(undefined, "latest"), "https://app.b3hub.dev");
    assert.equal(resolveDefaultAgentApprovalAppUrl(undefined, "nightly"), "https://app.b3hub.dev");
    assert.equal(
      resolveDefaultAgentApprovalAppUrl("https://app.example.dev/", "nightly"),
      "https://app.example.dev",
    );
    assert.equal(yield* hostedAppUrlConfig.pipe(provideEnv({})), "https://app.b3hub.dev");
    assert.equal(yield* agentApprovalAppUrlConfig.pipe(provideEnv({})), "https://app.b3hub.dev");
  }),
);

it.effect("defaults to the build's hosted app, which the runtime env still overrides", () =>
  Effect.gen(function* () {
    const config = makeHostedAppUrlConfig(buildTimeHostedAppOrigin(" https://app.example.dev/ "));
    assert.equal(yield* config.pipe(provideEnv({})), "https://app.example.dev");
    assert.equal(
      yield* config.pipe(provideEnv({ T3CODE_HOSTED_APP_URL: "https://runtime.example.dev" })),
      "https://runtime.example.dev",
    );
  }),
);

it("ignores a build-time hosted app URL that is not a bare https origin", () => {
  for (const value of [
    undefined,
    "",
    "http://app.example.dev",
    "http://localhost:5173",
    "https://user:pass@app.example.dev",
    "https://@app.example.dev",
    "https://app.example.dev/nested",
    "https://app.example.dev?",
    "https://app.example.dev#",
    "app.example.dev",
  ]) {
    assert.equal(buildTimeHostedAppOrigin(value), "", String(value));
  }
});

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("product opt-out disables relay tracing with either built-in or runtime credentials", () => {
  const fallback = {
    tracesUrl: "https://embedded.example.test/v1/traces",
    tracesDataset: "embedded-dataset",
    tracesToken: "embedded-token",
  };
  const env = {
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "false",
  };

  assert.equal(resolveRelayClientTracingConfig(env, fallback), null);
  assert.equal(
    resolveRelayClientTracingConfig(
      {
        ...env,
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://runtime.example.test/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "runtime-dataset",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "runtime-token",
      },
      fallback,
    ),
    null,
  );
});
