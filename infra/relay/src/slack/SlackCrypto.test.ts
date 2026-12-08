import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { decryptBotToken, encryptBotToken, verifySlackWebhookSignature } from "./SlackCrypto.ts";
import { isAllowedSlackResponseUrl } from "./SlackDeliveryQueueConsumer.ts";
import { isSlackOAuthPath, redactRelaySlackOAuthUrl } from "./SlackOAuth.ts";
import { isSlackWebhookPath } from "./SlackWebhookIngest.ts";
import {
  layerTestCrypto,
  signSlackWebhookBody,
  TEST_SLACK_APP_ID,
  TEST_SLACK_ENCRYPTION_KEY,
  TEST_SLACK_SIGNING_SECRET,
} from "./slackTestHelpers.ts";

describe("SlackCrypto & URL hygiene", () => {
  it.effect("round-trips AES-256-GCM bot token encryption and rejects AAD tampering", () =>
    Effect.gen(function* () {
      const key = Redacted.make(TEST_SLACK_ENCRYPTION_KEY);
      const encrypted = yield* encryptBotToken({
        key,
        plaintext: "xoxb-secret-workspace-token",
        teamId: "T05PNC06ZAL",
        appId: TEST_SLACK_APP_ID,
      });

      expect(encrypted.ciphertextBase64).not.toContain("xoxb-");
      expect(encrypted.keyVersion).toBe(1);

      const decrypted = yield* decryptBotToken({
        key,
        ciphertextBase64: encrypted.ciphertextBase64,
        ivBase64: encrypted.ivBase64,
        teamId: "T05PNC06ZAL",
        appId: TEST_SLACK_APP_ID,
      });
      expect(decrypted).toBe("xoxb-secret-workspace-token");

      const tampered = yield* Effect.flip(
        decryptBotToken({
          key,
          ciphertextBase64: encrypted.ciphertextBase64,
          ivBase64: encrypted.ivBase64,
          teamId: "T_OTHER_TEAM",
          appId: TEST_SLACK_APP_ID,
        }),
      );
      expect(tampered._tag).toBe("SlackCryptoError");
      expect(tampered.operation).toBe("decrypt");
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it.effect("verifies Slack HMAC-SHA256 signatures and rejects stale timestamps (>5 min)", () =>
    Effect.gen(function* () {
      const nowSeconds = 1_800_000_000;
      yield* TestClock.setTime(nowSeconds * 1_000);
      const rawBody = JSON.stringify({ type: "url_verification", challenge: "abc" });
      const validSig = yield* signSlackWebhookBody({ timestampSeconds: nowSeconds, rawBody });

      expect(
        yield* verifySlackWebhookSignature({
          signingSecret: Redacted.make(TEST_SLACK_SIGNING_SECRET),
          timestampHeader: String(nowSeconds),
          signatureHeader: validSig,
          rawBody,
        }),
      ).toBe(true);

      // Tampered body fails.
      expect(
        yield* verifySlackWebhookSignature({
          signingSecret: Redacted.make(TEST_SLACK_SIGNING_SECRET),
          timestampHeader: String(nowSeconds),
          signatureHeader: validSig,
          rawBody: `${rawBody} `,
        }),
      ).toBe(false);

      // Replay timestamp > 300s old fails even with matching HMAC.
      const staleTs = nowSeconds - 301;
      const staleSig = yield* signSlackWebhookBody({ timestampSeconds: staleTs, rawBody });
      expect(
        yield* verifySlackWebhookSignature({
          signingSecret: Redacted.make(TEST_SLACK_SIGNING_SECRET),
          timestampHeader: String(staleTs),
          signatureHeader: staleSig,
          rawBody,
        }),
      ).toBe(false);

      // Raw Uint8Array with leading UTF-8 BOM verifies over exact wire bytes (not stripped text).
      const bomBody = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(rawBody)]);
      const bomSig = yield* signSlackWebhookBody({
        timestampSeconds: nowSeconds,
        rawBody: bomBody,
      });
      expect(
        yield* verifySlackWebhookSignature({
          signingSecret: Redacted.make(TEST_SLACK_SIGNING_SECRET),
          timestampHeader: String(nowSeconds),
          signatureHeader: bomSig,
          rawBody: bomBody,
        }),
      ).toBe(true);
      expect(
        yield* verifySlackWebhookSignature({
          signingSecret: Redacted.make(TEST_SLACK_SIGNING_SECRET),
          timestampHeader: String(nowSeconds),
          signatureHeader: bomSig,
          rawBody: new TextDecoder().decode(bomBody),
        }),
      ).toBe(false);
    }).pipe(Effect.provide(layerTestCrypto)),
  );

  it("redacts OAuth query strings and enforces Slack webhook/response_url allowlists", () => {
    expect(
      isSlackOAuthPath("https://relay.b3hub.dev/v1/slack/oauth/callback?code=123&state=456"),
    ).toBe(true);
    expect(
      redactRelaySlackOAuthUrl(
        "https://relay.b3hub.dev/v1/slack/oauth/callback?code=SECRET_CODE&state=SECRET_STATE",
      ),
    ).toBe("https://relay.b3hub.dev/v1/slack/oauth/callback");
    expect(redactRelaySlackOAuthUrl("/v1/slack/oauth/authorize?t=SECRET_LAUNCH_TICKET")).toBe(
      "/v1/slack/oauth/authorize",
    );

    expect(isSlackWebhookPath("/v1/slack/events")).toBe(true);
    expect(isSlackWebhookPath("/v1/slack/interactions")).toBe(true);
    expect(isSlackWebhookPath("/v1/slack/oauth/callback")).toBe(false);

    expect(isAllowedSlackResponseUrl("https://hooks.slack.com/actions/T1/123/abc")).toBe(true);
    expect(isAllowedSlackResponseUrl("http://hooks.slack.com/actions/T1/123/abc")).toBe(false);
    expect(isAllowedSlackResponseUrl("https://evil.example.com/actions/T1/123/abc")).toBe(false);
    expect(isAllowedSlackResponseUrl("https://hooks.slack.com:8443/actions/T1/123/abc")).toBe(
      false,
    );
    expect(isAllowedSlackResponseUrl("https://user@hooks.slack.com/actions/T1/123/abc")).toBe(
      false,
    );
  });
});
