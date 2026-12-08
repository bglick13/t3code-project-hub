import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { resolveConnectionLayerForPathname } from "./connection/runtime";
import {
  isGuestPageRoute,
  isSharedArtifactRoute,
  isStandalonePublicRoute,
  redactShareTokensFromText,
} from "./guestPage";
import { formatRootErrorReport } from "./routes/__root";

describe("standalone public routes and share token redaction", () => {
  it("identifies /guest and /s/... routes case-insensitively as standalone public routes", () => {
    expect(isSharedArtifactRoute("/s")).toBe(true);
    expect(isSharedArtifactRoute("/s/tok_secret_123")).toBe(true);
    expect(isSharedArtifactRoute("//s//tok_secret_123")).toBe(true);
    expect(isSharedArtifactRoute("/S/secret-token")).toBe(true);
    expect(isSharedArtifactRoute("//S//secret-token")).toBe(true);
    expect(isSharedArtifactRoute("/settings")).toBe(false);
    expect(isSharedArtifactRoute("/Settings")).toBe(false);
    expect(isSharedArtifactRoute("/src/foo")).toBe(false);

    expect(isGuestPageRoute("/guest")).toBe(true);
    expect(isGuestPageRoute("/GUEST")).toBe(true);
    expect(isGuestPageRoute("/Guest/sub")).toBe(true);
    expect(isGuestPageRoute("/guests")).toBe(false);

    expect(isStandalonePublicRoute("/guest")).toBe(true);
    expect(isStandalonePublicRoute("/GUEST")).toBe(true);
    expect(isStandalonePublicRoute("/s/some-token")).toBe(true);
    expect(isStandalonePublicRoute("/S/secret-token")).toBe(true);
    expect(isStandalonePublicRoute("/s")).toBe(true);
    expect(isStandalonePublicRoute("/")).toBe(false);
    expect(isStandalonePublicRoute("/projects/proj-1")).toBe(false);
  });

  it.effect(
    "skips saved environment connections on /s/<token>, /S/<token>, and /guest routes",
    () =>
      Effect.gen(function* () {
        const sentinel = { connected: true };
        const sharedExit = yield* Effect.exit(
          resolveConnectionLayerForPathname("/s/some-token", sentinel),
        );
        expect(Exit.isFailure(sharedExit)).toBe(true);

        const upperSharedExit = yield* Effect.exit(
          resolveConnectionLayerForPathname("/S/secret-token", sentinel),
        );
        expect(Exit.isFailure(upperSharedExit)).toBe(true);

        const guestExit = yield* Effect.exit(resolveConnectionLayerForPathname("/guest", sentinel));
        expect(Exit.isFailure(guestExit)).toBe(true);

        const upperGuestExit = yield* Effect.exit(
          resolveConnectionLayerForPathname("/GUEST", sentinel),
        );
        expect(Exit.isFailure(upperGuestExit)).toBe(true);

        const mainExit = yield* Effect.exit(resolveConnectionLayerForPathname("/", sentinel));
        expect(Exit.isSuccess(mainExit)).toBe(true);
        if (Exit.isSuccess(mainExit)) {
          expect(mainExit.value).toBe(sentinel);
        }
      }),
  );

  it("redacts /s/<token> and /v1/shares/<token> case-insensitively in error reports and clipboard text", () => {
    expect(redactShareTokensFromText("/s/tok_secret_123")).toBe("/s/[redacted]");
    expect(redactShareTokensFromText("/S/secret-token")).toBe("/s/[redacted]");
    expect(redactShareTokensFromText("//s//tok_secret_123?tab=1")).toBe("/s/[redacted]?tab=1");
    expect(redactShareTokensFromText("//S//secret-token?tab=1")).toBe("/s/[redacted]?tab=1");
    expect(
      redactShareTokensFromText("Failed loading https://app.b3hub.dev/s/tok_secret_123/extra"),
    ).toBe("Failed loading https://app.b3hub.dev/s/[redacted]/extra");
    expect(
      redactShareTokensFromText("Failed loading https://app.b3hub.dev/S/secret-token/extra"),
    ).toBe("Failed loading https://app.b3hub.dev/s/[redacted]/extra");
    expect(
      redactShareTokensFromText("GET https://relay.b3hub.dev//v1//shares/tok_secret_123/blob"),
    ).toBe("GET https://relay.b3hub.dev/v1/shares/[redacted]/blob");
    expect(
      redactShareTokensFromText("GET https://relay.b3hub.dev/V1/SHARES/secret-token/blob"),
    ).toBe("GET https://relay.b3hub.dev/v1/shares/[redacted]/blob");
    expect(redactShareTokensFromText("/V1/Shares/secret-token")).toBe("/v1/shares/[redacted]");
    expect(redactShareTokensFromText("/settings/general")).toBe("/settings/general");
    expect(redactShareTokensFromText("/src/routes/s.$shareToken.tsx")).toBe(
      "/src/routes/s.$shareToken.tsx",
    );

    const report = formatRootErrorReport(
      new Error("Boom at https://app.b3hub.dev/S/tok_super_secret"),
      "/S/tok_super_secret",
    );
    expect(report).toContain("Path: /s/[redacted]");
    expect(report).toContain("https://app.b3hub.dev/s/[redacted]");
    expect(report).not.toContain("tok_super_secret");
  });
});
