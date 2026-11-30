import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { allowedUserIdsConfig, parseAllowedUserIds } from "./Config.ts";

const readAllowedUserIds = (env: Record<string, string>) =>
  allowedUserIdsConfig.parse(ConfigProvider.fromUnknown(env));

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

  it("treats Unicode-only whitespace and malformed ids as deny-all, not unset", () => {
    expect(parseAllowedUserIds("\u00a0")).toEqual(new Set());
    expect(parseAllowedUserIds("\u2003\u3000\ufeff")).toEqual(new Set());
    expect(parseAllowedUserIds("not-a-user-id")).toEqual(new Set());
    expect(parseAllowedUserIds("\u00a0user_a,user_b\u00a0 junk")).toEqual(
      new Set(["user_a", "user_b"]),
    );
  });
});
