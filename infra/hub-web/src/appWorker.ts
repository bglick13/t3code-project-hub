import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_PATH } from "@t3tools/shared/artifactFrame";

// The policy the t3 server sends on the app's HTML (SPA_FRAME_HEADERS in apps/server/src/http.ts):
// the app approves agents and starts threads in one click, so no other site may frame it.
export const APP_FRAME_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
} as const;

export const SHARED_ARTIFACT_PAGE_HEADERS = {
  ...APP_FRAME_HEADERS,
  "X-Robots-Tag": "noindex, nofollow, noarchive",
} as const;

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

export const APP_ASSETS_CONFIG = {
  // "none" serves /artifact-frame.html at its own path; the default redirects it to /artifact-frame.
  htmlHandling: "none",
  notFoundHandling: "single-page-application",
  // _headers never applies to Worker responses, and SPA navigations otherwise skip the Worker.
  runWorkerFirst: true,
} as const;

interface Env {
  readonly ASSETS: { readonly fetch: (request: Request) => Promise<Response> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await env.ASSETS.fetch(request);
    const { pathname } = new URL(request.url);
    const isHtml = response.headers.get("content-type")?.toLowerCase().startsWith("text/html");
    // Vite content-hashes everything under /assets/, so a URL never changes meaning.
    const isHashedAsset = !isHtml && response.ok && pathname.startsWith("/assets/");
    if (!isHtml && !isHashedAsset) return response;

    const headers = new Headers(response.headers);
    if (isHashedAsset) {
      headers.set("Cache-Control", IMMUTABLE_CACHE_CONTROL);
    } else {
      const frameHeaders =
        pathname === ARTIFACT_FRAME_PATH
          ? ARTIFACT_FRAME_HEADERS
          : pathname.startsWith("/s/")
            ? SHARED_ARTIFACT_PAGE_HEADERS
            : APP_FRAME_HEADERS;
      for (const [name, value] of Object.entries(frameHeaders)) headers.set(name, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
