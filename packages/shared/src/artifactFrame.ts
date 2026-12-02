/**
 * The static shell Artifact Studio frames load (`apps/web/public/artifact-frame.html`). Every path
 * that serves the web bundle sends these headers on it, so the browser, not artifact script,
 * blocks the frame's network egress.
 */
export const ARTIFACT_FRAME_PATH = "/artifact-frame.html";

// The shell's own inline script plus what artifacts may load. `sandbox` keeps the shell
// opaque-origin even when something opens it top-level or without the iframe attribute.
const ARTIFACT_FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

/**
 * `Connection-Allowlist: ()` (Chromium 152+) denies every connection, WebRTC ICE included, and
 * the policy carries into the shell's srcdoc, data: and blob: children. Engines that ignore it
 * fail the probe in the shell, so live data stays off there unless the user turns it on.
 */
export const ARTIFACT_FRAME_HEADERS = {
  "Content-Security-Policy": ARTIFACT_FRAME_CSP,
  "Connection-Allowlist": "()",
} as const;

export const ARTIFACT_FRAME_READY_MESSAGE_TYPE = "t3:artifact-frame-ready" as const;
export const ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE = "t3:artifact-frame-mount" as const;
export const ARTIFACT_FRAME_PROBE_MESSAGE_TYPE = "t3:artifact-frame-probe" as const;
export const ARTIFACT_FRAME_PROBE_RESULT_MESSAGE_TYPE = "t3:artifact-frame-probe-result" as const;
export const ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE = "t3:artifact-frame-escape" as const;
