import { describe, expect, it } from "vite-plus/test";

import { ARTIFACT_FRAME_HEADERS, buildSharedArtifactSandboxHeaders } from "./artifactFrame.ts";

function parseCspDirectives(csp: string): ReadonlyMap<string, ReadonlyArray<string>> {
  const directives = new Map<string, Array<string>>();
  for (const segment of csp.split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    if (name) directives.set(name.toLowerCase(), values);
  }
  return directives;
}

describe("artifactFrame CSP headers", () => {
  it("allows strictly data: and blob: media in ARTIFACT_FRAME_HEADERS while blocking all network egress", () => {
    const csp = ARTIFACT_FRAME_HEADERS["Content-Security-Policy"];
    const directives = parseCspDirectives(csp);

    expect(ARTIFACT_FRAME_HEADERS["Connection-Allowlist"]).toBe("()");
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("img-src")).toEqual(["data:", "blob:"]);
    expect(directives.get("font-src")).toEqual(["data:"]);
    expect(directives.get("media-src")).toEqual(["data:", "blob:"]);
    expect(directives.get("connect-src")).toEqual(["'none'"]);
    expect(directives.get("frame-src")).toEqual(["'none'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
    expect(directives.get("frame-ancestors")).toEqual(["'self'"]);
    expect(directives.get("sandbox")).toEqual(["allow-scripts"]);
  });

  it("allows strictly data: and blob: media in buildSharedArtifactSandboxHeaders with zero egress", () => {
    const headers = buildSharedArtifactSandboxHeaders(["https://app.b3hub.dev"]);
    const directives = parseCspDirectives(headers["Content-Security-Policy"] ?? "");

    expect(headers["Connection-Allowlist"]).toBe("()");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("img-src")).toEqual(["data:", "blob:"]);
    expect(directives.get("font-src")).toEqual(["data:"]);
    expect(directives.get("media-src")).toEqual(["data:", "blob:"]);
    expect(directives.get("connect-src")).toEqual(["'none'"]);
    expect(directives.get("frame-src")).toEqual(["'none'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
    expect(directives.get("sandbox")).toEqual(["allow-scripts"]);
    expect(directives.get("frame-ancestors")).toEqual(["https://app.b3hub.dev"]);

    const emptyAncestors = parseCspDirectives(
      buildSharedArtifactSandboxHeaders([])["Content-Security-Policy"] ?? "",
    );
    expect(emptyAncestors.get("frame-ancestors")).toEqual(["'none'"]);
    expect(emptyAncestors.get("media-src")).toEqual(["data:", "blob:"]);
  });
});
