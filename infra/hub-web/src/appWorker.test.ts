import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_PATH } from "@t3tools/shared/artifactFrame";
import { describe, expect, it } from "vite-plus/test";

import appWorker, {
  APP_ASSETS_CONFIG,
  APP_FRAME_HEADERS,
  SHARED_ARTIFACT_PAGE_HEADERS,
} from "./appWorker.ts";

const serve = (path: string, contentType: string, status = 200) =>
  appWorker.fetch(new Request(`https://app.b3hub.dev${path}`), {
    ASSETS: {
      fetch: async () => new Response("body", { status, headers: { "content-type": contentType } }),
    },
  });

describe("hosted app Worker", () => {
  it("sends the shared Artifact Studio frame headers on the frame shell", async () => {
    const response = await serve(ARTIFACT_FRAME_PATH, "text/html; charset=utf-8");

    for (const [name, value] of Object.entries(ARTIFACT_FRAME_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
    // The app frames the shell, so a DENY here would break every artifact.
    expect(response.headers.get("X-Frame-Options")).toBeNull();
  });

  it("keeps every other page from being framed, including SPA fallbacks", async () => {
    for (const path of ["/", "/threads/abc", "/connect"]) {
      const response = await serve(path, "text/html");
      for (const [name, value] of Object.entries(APP_FRAME_HEADERS)) {
        expect(response.headers.get(name)).toBe(value);
      }
    }
  });

  it("blocks framing and search indexing on /s/* shared artifact routes", async () => {
    const response = await serve("/s/abc123token", "text/html; charset=utf-8");
    for (const [name, value] of Object.entries(SHARED_ARTIFACT_PAGE_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
  });

  it("caches hashed bundle files forever and leaves other files alone", async () => {
    const chunk = await serve("/assets/index-abc123.js", "text/javascript");
    expect(chunk.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(chunk.headers.get("X-Frame-Options")).toBeNull();

    const missing = await serve("/assets/gone.js", "text/plain", 404);
    expect(missing.headers.get("Cache-Control")).toBeNull();

    const manifest = await serve("/manifest.webmanifest", "application/manifest+json");
    expect(manifest.headers.get("Cache-Control")).toBeNull();
  });

  it("routes every request, navigations included, through the Worker", () => {
    expect(APP_ASSETS_CONFIG).toMatchObject({
      htmlHandling: "none",
      notFoundHandling: "single-page-application",
      runWorkerFirst: true,
    });
  });
});
