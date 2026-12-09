import {
  RelayAdmissionUnavailableError,
  RelayEnvironmentLinkLimitExceededError,
  RelayEnvironmentLinksLimitExceededError,
  RelayRateLimitedError,
  RelayUserNotAllowedError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { markedTextEnglish } from "../errors/translatable.ts";
import { relayProtectedErrorText } from "./errorPresentation.ts";

const relayProtectedErrorMessage = (error: Parameters<typeof relayProtectedErrorText>[0]) =>
  markedTextEnglish(relayProtectedErrorText(error));

describe("relayProtectedErrorMessage (Project Hub)", () => {
  it("explains restricted relay access neutrally without linking a waitlist", () => {
    const error = new RelayUserNotAllowedError({ code: "user_not_allowed", traceId: "trace-1" });
    const message = relayProtectedErrorMessage(error);

    expect(message).toContain("restricts access to approved accounts");
    expect(message).toContain("local network or Tailscale");
    expect(message).toContain("contact the relay's operator");
    expect(message).not.toContain("invite-only");
    expect(message).not.toContain("waitlist");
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
