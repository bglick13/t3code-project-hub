import {
  ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
  ARTIFACT_FRAME_READY_MESSAGE_TYPE,
  SHARED_ARTIFACT_SANDBOX_PATH,
} from "@t3tools/shared/artifactFrame";
import { describe, expect, it } from "vite-plus/test";

import sandboxWorker, {
  DEFAULT_SANDBOX_ALLOWED_PARENT_ORIGINS,
  handleSandboxRequest,
  parseAllowedParentOrigins,
} from "./sandboxWorker.ts";

describe("Artifact Sandbox Worker", () => {
  it("serves /frame with strict zero-egress CSP, Connection-Allowlist, and origin-checked handshake", async () => {
    const response = await sandboxWorker.fetch(
      new Request(`https://sandbox.b3tunnels.dev${SHARED_ARTIFACT_SANDBOX_PATH}`),
      {},
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Connection-Allowlist")).toBe("()");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const csp = response.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src data: blob:");
    expect(csp).toContain("font-src data:");
    expect(csp).toContain("media-src data: blob:");
    expect(csp).not.toMatch(/\bmedia-src[^;]*(https?:|\*)/i);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("frame-ancestors https://app.b3hub.dev");

    const html = await response.text();
    expect(html).toContain(ARTIFACT_FRAME_READY_MESSAGE_TYPE);
    expect(html).toContain(ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE);
    expect(html).toContain("new MessageChannel()");
    expect(html).toContain("channel.port1.onmessage");
    expect(html).toContain("[channel.port2]");
    expect(html).toContain("#nonce=");
    expect(html).toContain('"https://app.b3hub.dev"');
  });

  it("supports configured dev parent origins while rejecting unsafe schemes", async () => {
    expect(
      parseAllowedParentOrigins(
        "https://app.b3hub.dev, http://localhost:5733, javascript:alert(1), http://evil.example",
      ),
    ).toEqual(["https://app.b3hub.dev", "http://localhost:5733"]);

    expect(parseAllowedParentOrigins(undefined)).toEqual(DEFAULT_SANDBOX_ALLOWED_PARENT_ORIGINS);

    const response = handleSandboxRequest(new Request("https://sandbox-dev.b3tunnels.dev/frame"), {
      SANDBOX_ALLOWED_PARENT_ORIGINS: "https://app.b3hub.dev,http://localhost:5733",
    });
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors https://app.b3hub.dev http://localhost:5733",
    );
    const html = await response.text();
    expect(html).toContain(', "*", [channel.port2]');
  });

  it("returns 200 on /health, 404 on unknown paths, and 405 on POST", async () => {
    const health = handleSandboxRequest(new Request("https://sandbox.b3tunnels.dev/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "artifact-sandbox" });

    const notFound = handleSandboxRequest(new Request("https://sandbox.b3tunnels.dev/other"));
    expect(notFound.status).toBe(404);

    const methodNotAllowed = handleSandboxRequest(
      new Request("https://sandbox.b3tunnels.dev/frame", { method: "POST" }),
    );
    expect(methodNotAllowed.status).toBe(405);
  });
});
