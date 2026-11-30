import { describe, expect, it } from "vite-plus/test";

import { isSecureRelayUrl, isT3RelayUrl, normalizeSecureRelayUrl } from "./relayUrl.ts";

describe("normalizeSecureRelayUrl", () => {
  it("normalizes secure relay origins", () => {
    expect(normalizeSecureRelayUrl(" https://relay.example.test/// ")).toBe(
      "https://relay.example.test",
    );
    expect(normalizeSecureRelayUrl("https://relay.example.test:8443/")).toBe(
      "https://relay.example.test:8443",
    );
  });

  it.each([
    "http://relay.example.test",
    "https://user:password@relay.example.test",
    "https://relay.example.test/path",
  ])("rejects unsafe relay URL %s", (value) => {
    expect(normalizeSecureRelayUrl(value)).toBeNull();
    expect(isSecureRelayUrl(value)).toBe(false);
  });
});

describe("isT3RelayUrl", () => {
  it.each(["https://relay.t3.codes", "https://Relay.T3.Codes.:443/path", "https://t3.codes"])(
    "accepts T3's host %s",
    (value) => {
      expect(isT3RelayUrl(value)).toBe(true);
    },
  );

  it.each(["https://relay.b3hub.dev", "https://nott3.codes", "https://t3.codes.example", "nope"])(
    "rejects %s",
    (value) => {
      expect(isT3RelayUrl(value)).toBe(false);
    },
  );

  it("accepts extra T3 hosts", () => {
    expect(isT3RelayUrl("https://relay.example.test", ["https://RELAY.example.test/"])).toBe(true);
  });
});
