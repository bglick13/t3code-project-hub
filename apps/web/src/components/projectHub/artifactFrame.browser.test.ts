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
});
