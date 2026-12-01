import { describe, expect, it } from "vite-plus/test";

import {
  consumePendingRedirectSignIn,
  markPendingRedirectSignIn,
  resolveClerkSignInProps,
} from "./authRedirect";

function makeMemoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

describe("resolveClerkSignInProps", () => {
  it("removes a Clerk virtual pathname and callback params while preserving the desktop route", () => {
    expect(
      resolveClerkSignInProps(
        "t3code://app/CLERK-ROUTER/VIRTUAL/sign-up?__clerk_status=complete#/settings/connections",
        true,
      ),
    ).toEqual({
      forceRedirectUrl: "t3code://app/#/settings/connections",
      signUpForceRedirectUrl: "t3code://app/#/settings/connections",
    });
  });

  it("persists and consumes the pending redirect sign-in marker once within its TTL", () => {
    const storage = makeMemoryStorage();
    expect(consumePendingRedirectSignIn(storage, 1_000)).toBe(false);

    markPendingRedirectSignIn(storage, 1_000);
    expect(consumePendingRedirectSignIn(storage, 2_000)).toBe(true);
    expect(consumePendingRedirectSignIn(storage, 2_001)).toBe(false);

    markPendingRedirectSignIn(storage, 1_000);
    expect(consumePendingRedirectSignIn(storage, 1_000 + 16 * 60 * 1_000)).toBe(false);
  });
});
