import type { RelayPublicShareViewResponse } from "@t3tools/contracts/relay";
import { buildSharedArtifactSandboxFrameHtml } from "@t3tools/shared/artifactFrame";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { SharedArtifactPageContent, type SharedArtifactAuthController } from "./SharedArtifactPage";

const RELAY_URL = "https://relay.example.test";
const SANDBOX_ORIGIN = "https://sandbox.b3tunnels.dev";

function makeAuth(overrides?: Partial<SharedArtifactAuthController>): SharedArtifactAuthController {
  return {
    isLoaded: true,
    isSignedIn: false,
    getToken: vi.fn(async () => null),
    signIn: vi.fn(),
    signOut: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeShare(overrides: Partial<RelayPublicShareViewResponse>): RelayPublicShareViewResponse {
  return {
    shareId: "share-1",
    slug: "arch-spec",
    title: "Architecture Spec",
    kind: "markdown",
    mimeType: "text/markdown",
    summary: "System architecture overview",
    tags: ["design"],
    ownerDisplayName: "Ben",
    accessMode: "public",
    effectiveRole: "viewer",
    publishedVersion: 2,
    snapshotSeq: 2,
    contentByteSize: 120,
    content: "# Architecture\n\nCloud snapshots stay online when the devbox sleeps.",
    hasBlob: false,
    createdAt: "2026-12-08T01:00:00.000Z",
    updatedAt: "2026-12-08T01:30:00.000Z",
    ...overrides,
  };
}

it("renders markdown artifact with persistent UGC banner and submits abuse reports", async () => {
  const reportBodies: Array<unknown> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-md") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(makeShare({ effectiveRole: "commenter" })), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-md/report") && init?.method === "POST") {
      reportBodies.push(JSON.parse(String(init.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true, reportId: "rep-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-md"
      auth={makeAuth()}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );

  await expect.element(screen.getByText("Architecture Spec")).toBeVisible();
  await expect
    .element(screen.getByText("User-generated content. Not affiliated with B3 Project Hub."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Cloud snapshots stay online when the devbox sleeps."))
    .toBeVisible();
  await expect.element(screen.getByText("Commenter · Comments coming soon")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Report abuse" }));
  await expect
    .element(page.getByText(/Flag this shared artifact if it contains phishing/i))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Submit report" }));
  await expect
    .element(page.getByText("Thank you. Your abuse report has been recorded for review."))
    .toBeVisible();
  expect(reportBodies).toEqual([{ reason: "phishing", details: "" }]);
});

it("embeds HTML artifacts inside the strict cross-eTLD+1 sandbox iframe", async () => {
  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify(
          makeShare({
            kind: "html",
            mimeType: "text/html",
            title: "Interactive Chart",
            content: "<html><body><h1>Chart</h1></body></html>",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-html"
      auth={makeAuth()}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );

  await expect.element(screen.getByText("Interactive Chart")).toBeVisible();
  const iframe = document.querySelector("iframe");
  expect(iframe).not.toBeNull();
  expect(iframe?.getAttribute("src")).toMatch(
    /^https:\/\/sandbox\.b3tunnels\.dev\/frame#nonce=[0-9a-f]{32}$/u,
  );
  expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
});

it("completes the real opaque-origin MessagePort handshake and mounts HTML inside sandbox=allow-scripts", async () => {
  const sandboxHtml = buildSharedArtifactSandboxFrameHtml([window.location.origin]);
  const sandboxBlobUrl = URL.createObjectURL(new Blob([sandboxHtml], { type: "text/html" }));

  let mounted: {
    readonly text: string;
    readonly frameOrigin: string;
    readonly eventOrigin: string;
  } | null = null;
  const onMounted = (event: MessageEvent) => {
    const data = event.data as {
      readonly type?: unknown;
      readonly text?: unknown;
      readonly origin?: unknown;
    } | null;
    if (data?.type !== "test:artifact-mounted") return;
    mounted = {
      text: String(data.text ?? ""),
      frameOrigin: String(data.origin ?? ""),
      eventOrigin: event.origin,
    };
  };
  window.addEventListener("message", onMounted);

  const artifactHtml = `<!doctype html>
<html>
  <body>
    <h1 id="mounted-heading">Opaque Sandbox Mounted OK</h1>
    <script>
      window.parent.postMessage(
        {
          type: "test:artifact-mounted",
          text: document.getElementById("mounted-heading").textContent,
          origin: window.origin,
        },
        "*"
      );
    </script>
  </body>
</html>`;

  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify(
          makeShare({
            kind: "html",
            mimeType: "text/html",
            title: "Live Opaque Sandbox Demo",
            content: artifactHtml,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );

  try {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-html-live"
        auth={makeAuth()}
        relayUrl={RELAY_URL}
        sandboxFrameUrl={sandboxBlobUrl}
        fetchImpl={fetchImpl}
      />,
    );

    await expect.element(screen.getByText("Live Opaque Sandbox Demo")).toBeVisible();
    const iframe = document.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("src")).toMatch(/^blob:.*#nonce=[0-9a-f]{32}$/u);

    await vi.waitFor(() => {
      expect(mounted).toEqual({
        text: "Opaque Sandbox Mounted OK",
        frameOrigin: "null",
        eventOrigin: "null",
      });
    });
  } finally {
    window.removeEventListener("message", onMounted);
    URL.revokeObjectURL(sandboxBlobUrl);
  }
});

it("renders Clerk sign-in gate on 401 and access denied on 403", async () => {
  const signIn = vi.fn();
  const fetch401 = vi.fn(
    async () => new Response(JSON.stringify({ error: "sign_in_required" }), { status: 401 }),
  );

  {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-private"
        auth={makeAuth({ signIn })}
        relayUrl={RELAY_URL}
        sandboxOrigin={SANDBOX_ORIGIN}
        fetchImpl={fetch401}
      />,
    );

    await expect.element(screen.getByText("Sign in to view this artifact")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalledOnce();
  }

  const fetch403 = vi.fn(
    async () => new Response(JSON.stringify({ error: "access_denied" }), { status: 403 }),
  );
  {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-private"
        auth={makeAuth({ isSignedIn: true })}
        relayUrl={RELAY_URL}
        sandboxOrigin={SANDBOX_ORIGIN}
        fetchImpl={fetch403}
      />,
    );
    await expect.element(screen.getByText("Access denied")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Switch account" })).toBeVisible();
  }
});

it("renders pretty-printed JSON and authenticated image blobs", async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const authHeaders: Array<string | null> = [];
  const fetchImg = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    authHeaders.push(headers.get("authorization"));
    if (url.endsWith("/blob")) {
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response(
      JSON.stringify(
        makeShare({
          kind: "image",
          mimeType: "image/png",
          title: "Launch Screenshot",
          content: null,
          hasBlob: true,
          accessMode: "email_list",
        }),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-img"
      auth={makeAuth({ isSignedIn: true, getToken: async () => "clerk-jwt-xyz" })}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImg}
    />,
  );

  await expect.element(screen.getByAltText("Launch Screenshot")).toBeVisible();
  expect(authHeaders).toEqual(["Bearer clerk-jwt-xyz", "Bearer clerk-jwt-xyz"]);
});
