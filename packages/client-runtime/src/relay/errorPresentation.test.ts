import {
  RelayAdmissionUnavailableError,
  RelayAuthInvalidError,
  RelayEnvironmentLinkLimitExceededError,
  RelayEnvironmentLinksLimitExceededError,
  RelayRateLimitedError,
  RelayUserNotAllowedError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import {
  DPOP_CLOCK_HINT,
  DPOP_RETRY_HINT,
  DPOP_UNKNOWN_HINT,
  relayProtectedErrorMessage,
} from "./errorPresentation.ts";

describe("relayProtectedErrorMessage", () => {
  it("tells a signed-in account the relay refused that it is invite-only and how to get in", () => {
    const error = new RelayUserNotAllowedError({ code: "user_not_allowed", traceId: "trace-1" });
    const generic = relayProtectedErrorMessage(error, undefined, "https://relay.example.test");
    const fork = relayProtectedErrorMessage(error, undefined, "https://relay.b3hub.dev");

    expect(generic).toContain("invite-only");
    expect(generic).toContain("request access from the relay's operator");
    expect(generic).not.toContain("accounts.b3hub.dev/waitlist");
    expect(fork).toContain("invite-only");
    expect(fork).toContain("https://accounts.b3hub.dev/waitlist");
  });

  it("presents clock skew as one possible cause when the relay omits the reason", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toBe(
      `Relay rejected the DPoP proof. ${DPOP_UNKNOWN_HINT}`,
    );
  });

  it("keeps the clock hint for a relay that confirms a time-window failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "time_window",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toContain(DPOP_CLOCK_HINT);
  });

  it("does not blame the clock when the relay identifies another proof failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "key_mismatch",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toBe(
      `Relay rejected the DPoP proof. ${DPOP_RETRY_HINT}`,
    );
  });

  it("uses neutral recovery copy when managed tunnel quota is exceeded", () => {
    const error = new RelayEnvironmentLinkLimitExceededError({
      code: "environment_link_limit_exceeded",
      maxTunnels: 3,
      traceId: "trace-2",
    });

    const message = relayProtectedErrorMessage(error);
    expect(message).toBe(
      "Relay refused the link: this account already has its maximum of 3 managed tunnels. Unlink an environment to free one up.",
    );
    expect(message).not.toContain("T3 Chat");
  });

  it("explains transient admission lookup failures as retryable", () => {
    const error = new RelayAdmissionUnavailableError({
      code: "admission_unavailable",
      traceId: "trace-3",
    });

    expect(relayProtectedErrorMessage(error)).toBe(
      "Relay could not verify account access right now. Try again in a moment.",
    );
  });

  it("explains environment link cap and rate-limit refusals clearly", () => {
    const linkCap = new RelayEnvironmentLinksLimitExceededError({
      code: "environment_links_limit_exceeded",
      maxEnvironments: 20,
      traceId: "trace-4",
    });
    expect(relayProtectedErrorMessage(linkCap)).toBe(
      "Relay refused the link: this account already has its maximum of 20 linked environments. Unlink an environment to free one up.",
    );

    const rateLimited = new RelayRateLimitedError({
      code: "rate_limited",
      traceId: "trace-5",
    });
    expect(relayProtectedErrorMessage(rateLimited)).toBe(
      "Relay rate limit exceeded. Try again in a moment.",
    );
  });
});
