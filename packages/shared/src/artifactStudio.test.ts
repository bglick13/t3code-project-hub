import { describe, expect, it } from "vite-plus/test";

import {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_HOST_CSP,
  buildArtifactBrowserPreviewViewerHtml,
  buildStandaloneArtifactStudioSrcDoc,
  isArtifactStudioHtml,
  PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
  PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX,
  resolveArtifactBrowserPreviewUrl,
  STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
} from "./artifactStudio.ts";

describe("resolveArtifactBrowserPreviewUrl", () => {
  const baseUrl = "https://devbox.tailnet.ts.net:3773";

  it("resolves valid relative preview ticket paths on the environment origin", () => {
    const resolved = resolveArtifactBrowserPreviewUrl(
      baseUrl,
      `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/eyJ2IjoxfQ.abc123_-XYZ`,
    );
    expect(resolved).toBe(
      "https://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/eyJ2IjoxfQ.abc123_-XYZ",
    );
  });

  it("resolves against an http base URL with a subpath while preserving strict origin match", () => {
    const resolved = resolveArtifactBrowserPreviewUrl(
      "http://127.0.0.1:3773/app",
      `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/payload123.sig456`,
    );
    expect(resolved).toBe(
      "http://127.0.0.1:3773/api/project-hub/artifacts/preview/payload123.sig456",
    );
  });

  it.each([
    "https://evil.example/api/project-hub/artifacts/preview/a.b",
    "http://devbox.tailnet.ts.net:3773/api/project-hub/artifacts/preview/a.b",
    "//evil.example/api/project-hub/artifacts/preview/a.b",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "/api/project-hub/artifacts/preview/",
    "/api/project-hub/artifacts/preview/not-dotted",
    "/api/project-hub/artifacts/preview/a.b.c",
    "/api/project-hub/artifacts/preview/../secrets",
    "/api/project-hub/artifacts/preview/a.b/extra",
    "/api/project-hub/artifacts/preview/a.b?next=https://evil.example",
    "/api/project-hub/artifacts/preview/a.b#frag",
    "/api/assets/other",
    "",
  ])("rejects unsafe preview path %j", (unsafePath) => {
    expect(resolveArtifactBrowserPreviewUrl(baseUrl, unsafePath)).toBeNull();
  });

  it("rejects non-http(s) base URLs", () => {
    expect(
      resolveArtifactBrowserPreviewUrl(
        "javascript:alert(1)",
        `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/a.b`,
      ),
    ).toBeNull();
    expect(
      resolveArtifactBrowserPreviewUrl(
        "file:///tmp/t3",
        `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/a.b`,
      ),
    ).toBeNull();
  });
});

describe("isArtifactStudioHtml and buildStandaloneArtifactStudioSrcDoc", () => {
  it("distinguishes Studio HTML artifacts from plain HTML artifacts", () => {
    expect(
      isArtifactStudioHtml(
        "<!doctype html><html><head><title>Plain</title></head><body><h1>Hello</h1></body></html>",
      ),
    ).toBe(false);
    expect(
      isArtifactStudioHtml(
        '<!doctype html><html><head><meta name="t3-studio-sources" content="metrics-data"></head><body></body></html>',
      ),
    ).toBe(true);
    expect(
      isArtifactStudioHtml(
        "<!doctype html><html><body><script>window.__T3_ARTIFACT_STUDIO__.onData(console.log);</script></body></html>",
      ),
    ).toBe(true);
    expect(
      isArtifactStudioHtml(
        "<!doctype html><html><body><script>var d = window.__T3_ARTIFACT_DATA__;</script></body></html>",
      ),
    ).toBe(true);
  });

  it("embeds egress-blocking CSP and script-safe escaped JSON into standalone Studio srcdoc", () => {
    const srcdoc = buildStandaloneArtifactStudioSrcDoc({
      html: "<!doctype html><html><head><title>Dash</title></head><body><main></main></body></html>",
      payload: {
        schemaVersion: 1,
        revision: 3,
        updatedAt: "2026-12-02T12:00:00.000Z",
        project: {
          projectId: "proj-1",
          goal: "Ship </script><script>alert(1)</script>",
          coordinatorThreadId: null,
          revision: 3,
        },
        artifact: {
          id: "art-1",
          slug: "dash",
          title: "Dash",
          version: 1,
        },
        board: {
          summary: {
            total: 1,
            waiting: 0,
            ready: 1,
            claimed: 0,
            blocked: 0,
            completed: 0,
            failed: 0,
            canceled: 0,
          },
          tasks: [],
          truncated: false,
        },
        datasets: {
          metrics: { note: "line\u2028sep\u2029</script>&" },
        },
        sources: {
          declared: ["metrics"],
          bound: [],
          missing: [],
        },
      },
    });

    expect(srcdoc.startsWith("<!DOCTYPE html><html><head>")).toBe(true);
    expect(srcdoc).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
    );
    expect(srcdoc).toContain("__T3_ARTIFACT_STUDIO__");
    expect(srcdoc).toContain("__T3_ARTIFACT_DATA__");
    expect(srcdoc).not.toContain("</script><script>alert(1)</script>");
    expect(srcdoc).toContain("\\u003c/script\\u003e");
    expect(srcdoc).not.toContain("\u2028");
    expect(srcdoc).not.toContain("\u2029");
  });

  it("preserves __proto__ keys as ordinary own data properties in standalone Studio JSON snapshots", () => {
    const datasetWithProto = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<
      string,
      unknown
    >;
    const srcdoc = buildStandaloneArtifactStudioSrcDoc({
      html: "<!doctype html><html><head><title>Proto</title></head><body></body></html>",
      payload: {
        schemaVersion: 1,
        revision: 1,
        updatedAt: "2026-12-02T12:00:00.000Z",
        project: {
          projectId: "proj-1",
          goal: "Test proto",
          coordinatorThreadId: null,
          revision: 1,
        },
        artifact: {
          id: "art-1",
          slug: "proto-dash",
          title: "Proto",
          version: 1,
        },
        board: {
          summary: {
            total: 0,
            waiting: 0,
            ready: 0,
            claimed: 0,
            blocked: 0,
            completed: 0,
            failed: 0,
            canceled: 0,
          },
          tasks: [],
          truncated: false,
        },
        datasets: {
          metrics: datasetWithProto,
        },
        sources: {
          declared: ["metrics"],
          bound: [],
          missing: [],
        },
      },
    });

    const match = /var D=(JSON\.parse\(".*?"\));var L=\[\];/.exec(srcdoc);
    expect(match).not.toBeNull();
    const parsed = new Function(`return ${match![1]!};`)() as {
      readonly datasets: { readonly metrics: Record<string, unknown> };
    };
    const metrics = parsed.datasets.metrics;
    expect(Object.prototype.hasOwnProperty.call(metrics, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(metrics, "__proto__")?.value).toEqual({
      polluted: true,
    });
    expect(Object.getPrototypeOf(metrics)).toBe(Object.prototype);
    expect((metrics as { polluted?: unknown }).polluted).toBeUndefined();
    expect(metrics.ok).toBe(1);
  });

  it("builds plain HTML browser preview viewer with an opaque data: iframe (never server-origin Blob)", () => {
    const html = '<!doctype html><html><body><a href="#details">Details</a></body></html>';
    const viewer = buildArtifactBrowserPreviewViewerHtml({
      title: "Plain Doc",
      html,
      mode: "plain",
    });
    expect(PLAIN_ARTIFACT_PREVIEW_OUTER_CSP).toBe("frame-ancestors 'none'; object-src 'none'");
    expect(PLAIN_ARTIFACT_PREVIEW_OUTER_CSP).not.toContain("base-uri");
    expect(viewer).not.toContain("nonce=");
    expect(viewer).not.toContain("createObjectURL");
    expect(viewer).toContain(
      `<iframe id="t3-artifact-frame" sandbox="allow-scripts allow-forms allow-popups allow-downloads" referrerpolicy="no-referrer" title="Plain Doc" src="data:text/html;charset=utf-8,${encodeURIComponent(html)}"></iframe>`,
    );
  });

  it("allows strictly data: and blob: media in Studio CSP policies with zero network egress", () => {
    for (const csp of [
      ARTIFACT_STUDIO_CSP,
      ARTIFACT_STUDIO_HOST_CSP,
      STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
    ]) {
      const mediaDirective = csp
        .split(";")
        .map((segment) => segment.trim())
        .find((segment) => segment.startsWith("media-src "));
      expect(mediaDirective).toBe("media-src data: blob:");
      expect(csp).toContain("img-src data: blob:");
      expect(csp).toContain("font-src data:");
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).not.toMatch(/\bmedia-src[^;]*(https?:|\*)/i);
    }
    expect(ARTIFACT_STUDIO_CSP).toContain("webrtc 'block'");
    expect(STUDIO_ARTIFACT_PREVIEW_OUTER_CSP).toContain("webrtc 'block'");
  });
});
