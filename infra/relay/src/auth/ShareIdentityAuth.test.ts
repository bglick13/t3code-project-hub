import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RelayConfiguration from "../Config.ts";
import * as RelayShareIdentityAuth from "./ShareIdentityAuth.ts";

const baseConfig = {
  clerkSecretKey: Redacted.make("sk_test_clerk_secret"),
} as unknown as RelayConfiguration.RelayConfiguration["Service"];

const makeMockHttpClient = (
  handler: (url: string) => { readonly status: number; readonly body: unknown },
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const response = handler(request.url);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(response.body), {
            status: response.status,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  );

describe("RelayShareIdentityAuth", () => {
  it.effect("returns only verified email addresses and caches lookups", () => {
    let calls = 0;
    const layer = RelayShareIdentityAuth.layer.pipe(
      Layer.provide(RelayConfiguration.layer(baseConfig)),
      Layer.provide(
        makeMockHttpClient(() => {
          calls += 1;
          return {
            status: 200,
            body: {
              id: "user_123",
              banned: false,
              locked: false,
              first_name: "Alice",
              last_name: "Ng",
              email_addresses: [
                { email_address: "Alice@Acme.com", verification: { status: "verified" } },
                { email_address: "unverified@acme.com", verification: { status: "unverified" } },
                { email_address: "pending@other.org", verification: null },
              ],
            },
          };
        }),
      ),
    );

    return Effect.gen(function* () {
      const auth = yield* RelayShareIdentityAuth.RelayShareIdentityAuth;
      const first = yield* auth.lookupUser("user_123");
      const second = yield* auth.lookupUser("user_123");
      expect(calls).toBe(1);
      expect(first.status).toBe("active");
      expect(second).toEqual(first);
      if (first.status === "active") {
        expect(first.displayName).toBe("Alice Ng");
        expect([...first.verifiedEmails]).toEqual(["alice@acme.com"]);
        expect([...first.verifiedDomains]).toEqual(["acme.com"]);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "blocks banned, locked, or deprovisioned users and fails closed on Clerk errors",
    () => {
      const responses: Record<string, { readonly status: number; readonly body: unknown }> = {
        user_banned: {
          status: 200,
          body: { id: "user_banned", banned: true, locked: false, email_addresses: [] },
        },
        user_locked: {
          status: 200,
          body: { id: "user_locked", banned: false, locked: true, email_addresses: [] },
        },
        user_outage: {
          status: 500,
          body: { error: "boom" },
        },
      };
      const layer = RelayShareIdentityAuth.layer.pipe(
        Layer.provide(RelayConfiguration.layer(baseConfig)),
        Layer.provide(
          makeMockHttpClient((url) => {
            const userId = url.split("/").at(-1) ?? "";
            return responses[userId] ?? { status: 404, body: {} };
          }),
        ),
      );

      return Effect.gen(function* () {
        const auth = yield* RelayShareIdentityAuth.RelayShareIdentityAuth;
        expect(yield* auth.lookupUser("user_banned")).toEqual({ status: "blocked" });
        expect(yield* auth.lookupUser("user_locked")).toEqual({ status: "blocked" });
        expect(yield* auth.lookupUser("user_missing")).toEqual({ status: "blocked" });
        expect(yield* auth.lookupUser("user_outage")).toEqual({ status: "unavailable" });
        expect(yield* auth.lookupUser("not-a-clerk-id")).toEqual({ status: "blocked" });
      }).pipe(Effect.provide(layer));
    },
  );
});
