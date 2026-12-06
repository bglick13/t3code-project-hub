import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  allowedEmailDomainsConfig,
  allowedUserIdsConfig,
  clerkApprovalEnabledConfig,
  legacyManagedEndpointBaseDomainsConfig,
  parseAllowedEmailDomains,
  parseAllowedUserIds,
  parseLegacyTunnelZoneNames,
} from "./Config.ts";

const readAllowedUserIds = (env: Record<string, string>) =>
  allowedUserIdsConfig.parse(ConfigProvider.fromUnknown(env));

const readClerkApprovalEnabled = (env: Record<string, string>) =>
  clerkApprovalEnabledConfig.parse(ConfigProvider.fromUnknown(env));

const readAllowedEmailDomains = (env: Record<string, string>) =>
  allowedEmailDomainsConfig.parse(ConfigProvider.fromUnknown(env));

describe("RELAY_ALLOWED_USER_IDS", () => {
  it.effect("admits every user when unset or blank", () =>
    Effect.gen(function* () {
      expect(yield* readAllowedUserIds({})).toBeUndefined();
      expect(yield* readAllowedUserIds({ RELAY_ALLOWED_USER_IDS: "  \n " })).toBeUndefined();
    }),
  );

  it.effect("splits ids on commas and whitespace", () =>
    Effect.gen(function* () {
      const ids = yield* readAllowedUserIds({
        RELAY_ALLOWED_USER_IDS: " user_a, user_b ,,\n user_c user_d,",
      });
      expect(ids && [...ids]).toEqual(["user_a", "user_b", "user_c", "user_d"]);
    }),
  );

  it("fails closed when a set value names no ids", () => {
    expect(parseAllowedUserIds(",")).toEqual(new Set());
    expect(parseAllowedUserIds(" , ,\t")).toEqual(new Set());
  });

  it("fails closed on Unicode separators, NBSP, malformed ids, and mixed lists", () => {
    expect(parseAllowedUserIds("\u00a0")).toEqual(new Set());
    expect(parseAllowedUserIds("\u2003\u3000\ufeff")).toEqual(new Set());
    expect(parseAllowedUserIds("not-a-user-id")).toEqual(new Set());
    expect(parseAllowedUserIds("\u00a0user_a,user_b")).toEqual(new Set());
    expect(parseAllowedUserIds("user_a\u00a0user_b")).toEqual(new Set());
    expect(parseAllowedUserIds("user_a, junk")).toEqual(new Set());
  });
});

describe("RELAY_CLERK_APPROVAL_ENABLED", () => {
  it.effect("defaults to false when unset or ASCII blank", () =>
    Effect.gen(function* () {
      expect(yield* readClerkApprovalEnabled({})).toBe(false);
      expect(yield* readClerkApprovalEnabled({ RELAY_CLERK_APPROVAL_ENABLED: " \t\r\n " })).toBe(
        false,
      );
    }),
  );

  it.effect("parses true and false case-insensitively after ASCII trimming", () =>
    Effect.gen(function* () {
      expect(yield* readClerkApprovalEnabled({ RELAY_CLERK_APPROVAL_ENABLED: "true" })).toBe(true);
      expect(yield* readClerkApprovalEnabled({ RELAY_CLERK_APPROVAL_ENABLED: " TRUE\n" })).toBe(
        true,
      );
      expect(yield* readClerkApprovalEnabled({ RELAY_CLERK_APPROVAL_ENABLED: "false" })).toBe(
        false,
      );
      expect(yield* readClerkApprovalEnabled({ RELAY_CLERK_APPROVAL_ENABLED: " FALSE " })).toBe(
        false,
      );
    }),
  );

  it.effect("fails closed with ConfigError on invalid or NBSP-only values", () =>
    Effect.gen(function* () {
      for (const value of ["yes", "1", "0", "tru e", "\u00a0", "enabled"]) {
        const result = yield* readClerkApprovalEnabled({
          RELAY_CLERK_APPROVAL_ENABLED: value,
        }).pipe(Effect.result);
        expect(result._tag).toBe("Failure");
      }
    }),
  );
});

describe("RELAY_ALLOWED_EMAIL_DOMAINS", () => {
  it.effect("is unset when omitted or ASCII blank", () =>
    Effect.gen(function* () {
      expect(yield* readAllowedEmailDomains({})).toBeUndefined();
      expect(
        yield* readAllowedEmailDomains({ RELAY_ALLOWED_EMAIL_DOMAINS: "  \t\n " }),
      ).toBeUndefined();
    }),
  );

  it.effect("normalizes valid domains to lowercase ASCII hostnames", () =>
    Effect.gen(function* () {
      const domains = yield* readAllowedEmailDomains({
        RELAY_ALLOWED_EMAIL_DOMAINS: " PANGRAM.COM, sub.Example.co.uk ,,\n example.xn--p1ai ",
      });
      expect(domains && [...domains]).toEqual([
        "pangram.com",
        "sub.example.co.uk",
        "example.xn--p1ai",
      ]);
    }),
  );

  it("fails closed to an empty set on malformed, wildcard, leading-dot, Unicode case-folding, or NBSP values", () => {
    expect(parseAllowedEmailDomains(",")).toEqual(new Set());
    expect(parseAllowedEmailDomains("\u00a0")).toEqual(new Set());
    expect(parseAllowedEmailDomains("*.pangram.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains(".pangram.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains("pangram.com.")).toEqual(new Set());
    expect(parseAllowedEmailDomains("@pangram.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains("alice@pangram.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains("localhost")).toEqual(new Set());
    expect(parseAllowedEmailDomains("127.0.0.1")).toEqual(new Set());
    expect(parseAllowedEmailDomains("a..b.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains("-bad.com bad-.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains(`${"a".repeat(64)}.com`)).toEqual(new Set());
    expect(parseAllowedEmailDomains(`example.xn--${"a".repeat(59)}`)).toEqual(
      new Set([`example.xn--${"a".repeat(59)}`]),
    );
    expect(parseAllowedEmailDomains(`example.xn--${"a".repeat(60)}`)).toEqual(new Set());
    expect(parseAllowedEmailDomains(`${"a.".repeat(126)}com`)).toEqual(new Set());
    // Reject non-ASCII chars before lowercasing (Kelvin sign \u212a -> 'k', Turkish \u0130 -> 'i\u0307').
    expect(parseAllowedEmailDomains("\u212a.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains("pa\u0130ngram.com")).toEqual(new Set());
    expect(parseAllowedEmailDomains("\u017f.com")).toEqual(new Set());
  });

  it("fails closed when valid domains are mixed with NBSP separators or malformed tokens", () => {
    expect(parseAllowedEmailDomains("\u00a0Pangram.com, ok.example.org")).toEqual(new Set());
    expect(parseAllowedEmailDomains("Pangram.com\u00a0ok.example.org")).toEqual(new Set());
    expect(parseAllowedEmailDomains("Pangram.com, *.evil.com, ok.example.org")).toEqual(new Set());
  });
});

describe("RELAY_LEGACY_TUNNEL_ZONE_NAMES", () => {
  it.effect("returns undefined when unset or blank and normalizes valid ASCII zones", () =>
    Effect.gen(function* () {
      const read = (env: Record<string, string>) =>
        legacyManagedEndpointBaseDomainsConfig.parse(ConfigProvider.fromUnknown(env));
      expect(yield* read({})).toBeUndefined();
      expect(yield* read({ RELAY_LEGACY_TUNNEL_ZONE_NAMES: "  \n " })).toBeUndefined();
      expect(
        yield* read({ RELAY_LEGACY_TUNNEL_ZONE_NAMES: " B3HUB.DEV, legacy.Example.net " }),
      ).toEqual(["b3hub.dev", "legacy.example.net"]);
      expect(parseLegacyTunnelZoneNames("*.b3hub.dev")).toEqual([]);
    }),
  );
});
