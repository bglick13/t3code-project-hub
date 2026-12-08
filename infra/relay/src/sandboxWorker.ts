import {
  SHARED_ARTIFACT_SANDBOX_PATH,
  buildSharedArtifactSandboxFrameHtml,
  buildSharedArtifactSandboxHeaders,
} from "@t3tools/shared/artifactFrame";

export const DEFAULT_SANDBOX_ALLOWED_PARENT_ORIGINS = ["https://app.b3hub.dev"] as const;

export interface SandboxWorkerEnv {
  readonly SANDBOX_ALLOWED_PARENT_ORIGINS?: string | undefined;
}

const VALID_ORIGIN_PATTERN = /^https?:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/iu;

export function parseAllowedParentOrigins(raw: string | undefined): ReadonlyArray<string> {
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_SANDBOX_ALLOWED_PARENT_ORIGINS;
  }
  const origins: Array<string> = [];
  for (const part of raw.split(/[,\s]+/u)) {
    const trimmed = part.trim().replace(/\/+$/u, "");
    if (trimmed.length === 0 || !VALID_ORIGIN_PATTERN.test(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "https:" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1"
      ) {
        if (!origins.includes(parsed.origin)) {
          origins.push(parsed.origin);
        }
      }
    } catch {
      continue;
    }
  }
  return origins.length > 0 ? origins : DEFAULT_SANDBOX_ALLOWED_PARENT_ORIGINS;
}

export function buildSandboxFrameHtml(allowedParentOrigins: ReadonlyArray<string>): string {
  return buildSharedArtifactSandboxFrameHtml(allowedParentOrigins);
}

export function handleSandboxRequest(request: Request, env?: SandboxWorkerEnv): Response {
  const { pathname } = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: "GET, HEAD",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  if (pathname === "/health") {
    return new Response(
      request.method === "HEAD" ? null : JSON.stringify({ ok: true, service: "artifact-sandbox" }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  if (pathname !== SHARED_ARTIFACT_SANDBOX_PATH) {
    return new Response("Not Found", {
      status: 404,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  const allowedOrigins = parseAllowedParentOrigins(env?.SANDBOX_ALLOWED_PARENT_ORIGINS);
  const headers = buildSharedArtifactSandboxHeaders(allowedOrigins);
  const body = request.method === "HEAD" ? null : buildSandboxFrameHtml(allowedOrigins);
  return new Response(body, { status: 200, headers });
}

export default {
  async fetch(request: Request, env: SandboxWorkerEnv): Promise<Response> {
    return handleSandboxRequest(request, env);
  },
};
