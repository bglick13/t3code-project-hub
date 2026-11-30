import {
  ARTIFACT_FRAME_PATH,
  ARTIFACT_FRAME_PROBE_MESSAGE_TYPE,
  ARTIFACT_FRAME_PROBE_RESULT_MESSAGE_TYPE,
} from "@t3tools/shared/artifactFrame";

interface UserAgentSource {
  readonly userAgent: string;
  readonly userAgentData?: { readonly mobile: boolean };
}

/**
 * Whether this browser runs sandboxed iframes out of process. Chrome on Android, like other mobile
 * browsers, keeps them in the app's renderer, so a frame's policy does not hold an artifact apart
 * from the app there, whatever the probe says. Desktop Chromium, the desktop app included, isolates them.
 */
export function isolatesSandboxedFrames({ userAgent, userAgentData }: UserAgentSource): boolean {
  return userAgentData?.mobile !== true && !/Android|Mobile/i.test(userAgent);
}

/**
 * Whether the browser blocks network egress, WebRTC included, inside the Artifact Studio frame
 * shell. A probe frame that never receives artifact bytes runs the check, so no artifact can fake
 * the answer. A shell that never answers (missing headers, an old bundle) counts as not blocked.
 */
export function probeArtifactFrameEgressBlocked(): Promise<boolean> {
  return new Promise((resolve) => {
    const frame = document.createElement("iframe");
    const finish = (blocked: boolean) => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      frame.remove();
      resolve(blocked);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) return;
      if (!("type" in data) || data.type !== ARTIFACT_FRAME_PROBE_RESULT_MESSAGE_TYPE) return;
      finish("blocked" in data && data.blocked === true);
    };
    const timer = setTimeout(() => finish(false), 10_000);
    window.addEventListener("message", onMessage);
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.hidden = true;
    frame.addEventListener(
      "load",
      () => frame.contentWindow?.postMessage({ type: ARTIFACT_FRAME_PROBE_MESSAGE_TYPE }, "*"),
      { once: true },
    );
    frame.src = ARTIFACT_FRAME_PATH;
    document.body.append(frame);
  });
}
