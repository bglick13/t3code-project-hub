export const SHARE_SHORT_LINK_PREFIX = "/s/";
export const SHARE_SHORT_LINK_APP_ORIGIN = "https://app.b3hub.dev";

export const SHARE_REDIRECT_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
} as const;

// Matches 128-bit+ URL-safe base64url share tokens while rejecting dots, slashes, encodings, and whitespace.
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

interface Env {
  readonly ASSETS: { readonly fetch: (request: Request) => Promise<Response> };
}

export function extractValidShareShortLinkToken(requestUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  const afterOrigin = requestUrl.slice(parsed.origin.length);
  const rawPathname = afterOrigin.split(/[?#]/u, 1)[0] ?? "";
  if (rawPathname !== parsed.pathname) {
    return null;
  }
  if (!rawPathname.startsWith(SHARE_SHORT_LINK_PREFIX)) {
    return null;
  }
  const token = rawPathname.slice(SHARE_SHORT_LINK_PREFIX.length);
  if (!SHARE_TOKEN_PATTERN.test(token)) {
    return null;
  }
  return token;
}

function isShareShortLinkRoute(requestUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return false;
  }
  const afterOrigin = requestUrl.slice(parsed.origin.length);
  const rawPathname = afterOrigin.split(/[?#]/u, 1)[0] ?? "";
  return (
    rawPathname === "/s" ||
    rawPathname.startsWith(SHARE_SHORT_LINK_PREFIX) ||
    parsed.pathname === "/s" ||
    parsed.pathname.startsWith(SHARE_SHORT_LINK_PREFIX)
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!isShareShortLinkRoute(request.url)) {
      return env.ASSETS.fetch(request);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: {
          ...SHARE_REDIRECT_HEADERS,
          Allow: "GET, HEAD",
        },
      });
    }

    const token = extractValidShareShortLinkToken(request.url);
    if (token === null) {
      return new Response("Not Found", {
        status: 404,
        headers: SHARE_REDIRECT_HEADERS,
      });
    }

    return new Response(null, {
      status: 302,
      headers: {
        ...SHARE_REDIRECT_HEADERS,
        Location: `${SHARE_SHORT_LINK_APP_ORIGIN}${SHARE_SHORT_LINK_PREFIX}${token}`,
      },
    });
  },
};
