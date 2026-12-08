import { describe, expect, it } from "@effect/vitest";

import { scrubInlineSecrets } from "./projectHubUtils.ts";

describe("scrubInlineSecrets", () => {
  it("redacts both unlabeled PKCS#8 and algorithm-labeled PEM private keys", () => {
    const pkcs8 = [
      "before",
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC",
      "-----END PRIVATE KEY-----",
      "after",
    ].join("\n");
    const rsa = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAtest",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const ec = [
      "-----BEGIN EC PRIVATE KEY-----",
      "MHcCAQEEItest",
      "-----END EC PRIVATE KEY-----",
    ].join("\n");

    expect(scrubInlineSecrets(pkcs8)).toBe("before\n[redacted-private-key]\nafter");
    expect(scrubInlineSecrets(rsa)).toBe("[redacted-private-key]");
    expect(scrubInlineSecrets(ec)).toBe("[redacted-private-key]");
  });
});
