import {
  ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
  ARTIFACT_FRAME_PATH,
  ARTIFACT_FRAME_PROBE_MESSAGE_TYPE,
  ARTIFACT_FRAME_PROBE_RESULT_MESSAGE_TYPE,
  ARTIFACT_FRAME_READY_MESSAGE_TYPE,
} from "@t3tools/shared/artifactFrame";
import { describe, expect, it } from "vite-plus/test";

import { probeArtifactFrameEgressBlocked } from "./artifactFrameProbe";

function nextMessageFrom(frame: HTMLIFrameElement, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.data?.type !== type) return;
      window.removeEventListener("message", onMessage);
      resolve(event.data);
    };
    window.addEventListener("message", onMessage);
  });
}

async function mountFrame(init: { readonly src?: string; readonly srcdoc?: string }) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  if (init.src !== undefined) frame.src = init.src;
  if (init.srcdoc !== undefined) frame.srcdoc = init.srcdoc;
  document.body.append(frame);
  await loaded;
  return { frame, [Symbol.dispose]: () => frame.remove() };
}

async function probe(frame: HTMLIFrameElement): Promise<unknown> {
  const result = nextMessageFrom(frame, ARTIFACT_FRAME_PROBE_RESULT_MESSAGE_TYPE);
  frame.contentWindow!.postMessage({ type: ARTIFACT_FRAME_PROBE_MESSAGE_TYPE }, "*");
  return (await result).blocked;
}

describe("artifact frame shell", () => {
  it("says ready to its parent before it takes a message", async () => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    const ready = nextMessageFrom(frame, ARTIFACT_FRAME_READY_MESSAGE_TYPE);
    frame.src = ARTIFACT_FRAME_PATH;
    document.body.append(frame);
    try {
      expect(await ready).toEqual({ type: ARTIFACT_FRAME_READY_MESSAGE_TYPE });
    } finally {
      frame.remove();
    }
  });

  it("blocks WebRTC under its served headers, and the same shell without them does not", async () => {
    const response = await fetch(ARTIFACT_FRAME_PATH);
    expect(response.headers.get("connection-allowlist")).toBe("()");
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    const shellHtml = await response.text();

    expect(await probeArtifactFrameEgressBlocked()).toBe(true);
    expect(document.querySelector("iframe")).toBeNull();

    // srcdoc inherits this test page's policy, which has no Connection-Allowlist.
    using unprotected = await mountFrame({ srcdoc: shellHtml });
    expect(await probe(unprotected.frame)).toBe(false);
  });

  it("keeps the policy after mounting artifact HTML, and data: images still load", async () => {
    const shellHtml = await (await fetch(ARTIFACT_FRAME_PATH)).text();
    using served = await mountFrame({ src: ARTIFACT_FRAME_PATH });
    const window_ = served.frame.contentWindow!;

    const image = nextMessageFrom(served.frame, "test:image");
    window_.postMessage(
      {
        type: ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
        html: `<img src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=" onload="parent.postMessage({type:'test:image',width:this.naturalWidth},'*')">${shellHtml}`,
      },
      "*",
    );
    expect((await image).width).toBe(1);

    // The mounted document is the shell again, so it answers a probe from the replaced realm.
    expect(await probe(served.frame)).toBe(true);
  });

  it("allows inline data: and blob: video playback while blocking external network media under served headers", async () => {
    // 2x2 single-frame VP8 WebM video fixture (decodes in Chromium without proprietary codecs).
    const TINY_WEBM_BASE64 =
      "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHNTbuMU6uEElTDZ1OsggET7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpyrXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMBZUrmvBrgEAAAAAAAA414EBc8WITcqKK7P5+G+cgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4ImwgQK6gQKagQISVMNn2HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3OyY8CLY8WITcqKK7P5+G9nyKFFo4dFTkNPREVSRIeUTGF2YzYwLjMxLjEwMiBsaWJ2cHgfQ7Z1p+eBAKOigQAAgBACAJ0BKgIAAgALxwiFhYiFhIg/ggAMDWAA/ua1AA==";

    const response = await fetch(ARTIFACT_FRAME_PATH);
    expect(response.headers.get("content-security-policy")).toContain("media-src data: blob:");

    using served = await mountFrame({ src: ARTIFACT_FRAME_PATH });
    const window_ = served.frame.contentWindow!;
    const reportPromise = nextMessageFrom(served.frame, "test:media-csp-report");

    window_.postMessage(
      {
        type: ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
        html: `<!doctype html><html><body>
          <video id="data-vid" controls autoplay loop muted playsinline>
            <source src="data:video/webm;base64,${TINY_WEBM_BASE64}" type="video/webm">
          </video>
          <video id="blob-vid" muted playsinline></video>
          <script>
            (function () {
              var violations = [];
              window.addEventListener("securitypolicyviolation", function (e) {
                violations.push({
                  effectiveDirective: e.effectiveDirective,
                  blockedURI: e.blockedURI,
                });
              });
              function waitMeta(el) {
                return new Promise(function (resolve, reject) {
                  if (el.readyState >= 1) return resolve({ width: el.videoWidth, readyState: el.readyState });
                  el.addEventListener("loadedmetadata", function () {
                    resolve({ width: el.videoWidth, readyState: el.readyState });
                  }, { once: true });
                  el.addEventListener("error", function () {
                    reject(new Error("media-error"));
                  }, { once: true });
                });
              }
              var raw = atob(${JSON.stringify(TINY_WEBM_BASE64)});
              var bytes = new Uint8Array(raw.length);
              for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
              var blobUrl = URL.createObjectURL(new Blob([bytes], { type: "video/webm" }));
              var blobVid = document.getElementById("blob-vid");
              blobVid.src = blobUrl;

              Promise.all([
                waitMeta(document.getElementById("data-vid")),
                waitMeta(blobVid),
              ]).then(function (results) {
                var violationsBeforeExternal = violations.slice();
                var blockedPromise = new Promise(function (resolve) {
                  window.addEventListener("securitypolicyviolation", function onExt(e) {
                    if (e.effectiveDirective === "media-src") {
                      window.removeEventListener("securitypolicyviolation", onExt);
                      resolve({ effectiveDirective: e.effectiveDirective, blockedURI: e.blockedURI });
                    }
                  });
                });
                var ext = document.createElement("video");
                ext.src = "https://example.invalid/evil.mp4";
                document.body.appendChild(ext);
                return blockedPromise.then(function (externalViolation) {
                  parent.postMessage({
                    type: "test:media-csp-report",
                    dataVideo: results[0],
                    blobVideo: results[1],
                    violationsBeforeExternal: violationsBeforeExternal,
                    externalViolation: externalViolation,
                  }, "*");
                });
              });
            })();
          </script>
        </body></html>`,
      },
      "*",
    );

    const report = await reportPromise;
    expect(report.dataVideo).toMatchObject({ width: 2 });
    expect((report.dataVideo as { readyState: number }).readyState).toBeGreaterThanOrEqual(1);
    expect(report.blobVideo).toMatchObject({ width: 2 });
    expect((report.blobVideo as { readyState: number }).readyState).toBeGreaterThanOrEqual(1);
    expect(report.violationsBeforeExternal).toEqual([]);
    expect(report.externalViolation).toEqual({
      effectiveDirective: "media-src",
      blockedURI: "https://example.invalid/evil.mp4",
    });
  });
});
