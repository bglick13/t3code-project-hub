import {
  buildArtifactBrowserPreviewViewerHtml,
  PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
  PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX,
} from "@t3tools/shared/artifactStudio";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

interface PlainPreviewReport {
  readonly type: "t3:plain-preview-report";
  readonly origin: string;
  readonly href: string;
  readonly hash?: string;
  readonly scrollY?: number;
  readonly referrer: string;
  readonly parentLocationBlocked: boolean;
  readonly baseURI: string;
  readonly resolvedAnchorHref?: string;
  readonly resolvedRelativeHref?: string;
  readonly remainedOnArtifactDocument?: boolean;
}

function waitForPlainPreviewReport(outerFrame: HTMLIFrameElement): {
  readonly promise: Promise<PlainPreviewReport>;
  readonly dispose: () => void;
} {
  let cleanup = () => {};
  const promise = new Promise<PlainPreviewReport>((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== "t3:plain-preview-report") return;
      const innerFrame = outerFrame.contentDocument?.getElementById(
        "t3-artifact-frame",
      ) as HTMLIFrameElement | null;
      if (!innerFrame || event.source !== innerFrame.contentWindow) return;
      cleanup();
      resolve(event.data as PlainPreviewReport);
    };
    cleanup = () => window.removeEventListener("message", onMessage);
    window.addEventListener("message", onMessage);
  });
  return { promise, dispose: () => cleanup() };
}

function waitForWindowMessageType(type: string): {
  readonly promise: Promise<void>;
  readonly dispose: () => void;
} {
  let cleanup = () => {};
  const promise = new Promise<void>((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== type) return;
      cleanup();
      resolve();
    };
    cleanup = () => window.removeEventListener("message", onMessage);
    window.addEventListener("message", onMessage);
  });
  return { promise, dispose: () => cleanup() };
}

async function mountOuterViewerAtTicketPath(viewerHtml: string): Promise<{
  readonly outerFrame: HTMLIFrameElement;
  readonly reportPromise: Promise<PlainPreviewReport>;
  readonly outerPathname: string;
  readonly [Symbol.dispose]: () => void;
}> {
  const outerFrame = document.createElement("iframe");
  outerFrame.style.width = "640px";
  outerFrame.style.height = "480px";
  const initialLoad = new Promise<void>((resolve) =>
    outerFrame.addEventListener("load", () => resolve(), { once: true }),
  );
  // Load a same-origin path resembling a real ticket URL so history.replaceState runs cleanly.
  outerFrame.src = `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/secret-ticket-payload.sig123`;
  document.body.append(outerFrame);
  await initialLoad;

  const reportWaiter = waitForPlainPreviewReport(outerFrame);
  const outerDoc = outerFrame.contentDocument!;
  outerDoc.open();
  outerDoc.write(viewerHtml);
  outerDoc.close();

  return {
    outerFrame,
    reportPromise: reportWaiter.promise,
    outerPathname: outerFrame.contentWindow!.location.pathname,
    [Symbol.dispose]: () => {
      reportWaiter.dispose();
      outerFrame.remove();
    },
  };
}

describe("plain HTML standalone browser preview viewer", () => {
  it("resolves in-page #anchor links against the artifact document while isolating it in an opaque origin", async () => {
    const artifactHtml = [
      "<!doctype html>",
      '<html lang="en"><head><meta charset="utf-8"><title>Anchor Artifact</title></head>',
      "<body style='margin:0;padding:0'>",
      '<a id="jump" href="#details" style="position:fixed;top:10px;left:10px;display:block;width:160px;height:40px;">Jump to details</a>',
      '<section id="details" style="margin-top:900px;height:400px">Details</section>',
      "<script>",
      "  window.__artifactSentinel = true;",
      "  window.addEventListener('load', function () {",
      "    var jump = document.getElementById('jump');",
      "    var resolvedAnchorHref = jump.href;",
      "    var parentLocationBlocked = false;",
      "    try {",
      "      void window.parent.location.href;",
      "    } catch (err) {",
      "      parentLocationBlocked = true;",
      "    }",
      "    window.addEventListener('hashchange', function () {",
      "      requestAnimationFrame(function () {",
      "        window.parent.parent.postMessage({",
      "          type: 't3:plain-preview-report',",
      "          origin: window.origin,",
      "          href: window.location.href,",
      "          hash: window.location.hash,",
      "          scrollY: window.scrollY,",
      "          referrer: document.referrer,",
      "          parentLocationBlocked: parentLocationBlocked,",
      "          baseURI: document.baseURI,",
      "          resolvedAnchorHref: resolvedAnchorHref,",
      "          remainedOnArtifactDocument: window.__artifactSentinel === true",
      "        }, '*');",
      "      });",
      "    }, { once: true });",
      "    window.parent.parent.postMessage({ type: 't3:plain-preview-ready' }, '*');",
      "  }, { once: true });",
      "</script>",
      "</body></html>",
    ].join("\n");

    const viewerHtml = buildArtifactBrowserPreviewViewerHtml({
      title: "Anchor Artifact",
      html: artifactHtml,
      mode: "plain",
    });

    expect(PLAIN_ARTIFACT_PREVIEW_OUTER_CSP).toBe("frame-ancestors 'none'; object-src 'none'");
    expect(viewerHtml).not.toContain("nonce=");

    const readyWaiter = waitForWindowMessageType("t3:plain-preview-ready");
    try {
      using mounted = await mountOuterViewerAtTicketPath(viewerHtml);
      // Ticket is scrubbed immediately from the outer viewer URL.
      expect(mounted.outerPathname).toBe(PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX);

      await readyWaiter.promise;
      await userEvent.click(mounted.outerFrame, { position: { x: 40, y: 20 } });
      const report = await mounted.reportPromise;

      // (a) #details resolves against the opaque blob:null/ artifact document, updates
      //     window.location.hash to #details, scrolls to the target section, and stays on the document.
      expect(report.href).toMatch(/^data:text\/html;charset=utf-8,.*#details$/);
      expect(report.hash).toBe("#details");
      expect(report.scrollY).toBeGreaterThan(0);
      expect(report.href).not.toContain(window.location.origin);
      expect(report.resolvedAnchorHref).toBe(report.href);
      expect(report.resolvedAnchorHref).not.toContain(PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX);
      expect(report.remainedOnArtifactDocument).toBe(true);

      // (c) Runs in an opaque origin with no access to the outer viewer URL or ticket.
      expect(report.origin).toBe("null");
      expect(report.parentLocationBlocked).toBe(true);
      expect(report.referrer).toBe("");
      expect(report.href).not.toContain("secret-ticket-payload");
      expect(report.href).not.toContain(PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX);
    } finally {
      readyWaiter.dispose();
    }
  });

  it("allows authored <base> tags inside plain HTML without blocking base-uri while preserving opaque isolation", async () => {
    const artifactHtml = [
      "<!doctype html>",
      '<html lang="en"><head><meta charset="utf-8">',
      '<base href="https://docs.example.test/guide/">',
      "<title>Base Tag Artifact</title></head>",
      "<body>",
      '<a id="rel" href="api.html">API</a>',
      "<script>",
      "  var parentLocationBlocked = false;",
      "  try {",
      "    void window.parent.location.href;",
      "  } catch (err) {",
      "    parentLocationBlocked = true;",
      "  }",
      "  window.parent.parent.postMessage({",
      "    type: 't3:plain-preview-report',",
      "    origin: window.origin,",
      "    href: window.location.href,",
      "    referrer: document.referrer,",
      "    parentLocationBlocked: parentLocationBlocked,",
      "    baseURI: document.baseURI,",
      "    resolvedRelativeHref: document.getElementById('rel').href",
      "  }, '*');",
      "</script>",
      "</body></html>",
    ].join("\n");

    const viewerHtml = buildArtifactBrowserPreviewViewerHtml({
      title: "Base Tag Artifact",
      html: artifactHtml,
      mode: "plain",
    });

    using mounted = await mountOuterViewerAtTicketPath(viewerHtml);
    expect(mounted.outerPathname).toBe(PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX);
    const report = await mounted.reportPromise;

    // (b) Authored <base> is honored and not blocked by CSP.
    expect(report.baseURI).toBe("https://docs.example.test/guide/");
    expect(report.resolvedRelativeHref).toBe("https://docs.example.test/guide/api.html");

    // (c) Still runs in an opaque origin with an opaque blob:null/ URL (never server origin or ticket).
    expect(report.origin).toBe("null");
    expect(report.href).toMatch(/^data:text\/html;charset=utf-8,/);
    expect(report.href).not.toContain(window.location.origin);
    expect(report.parentLocationBlocked).toBe(true);
    expect(report.referrer).toBe("");
    expect(report.href).not.toContain("secret-ticket-payload");
    expect(report.href).not.toContain(PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX);
  });
});
