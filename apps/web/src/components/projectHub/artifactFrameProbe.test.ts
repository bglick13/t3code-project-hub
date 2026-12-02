import { describe, expect, it } from "vite-plus/test";

import { isolatesSandboxedFrames } from "./artifactFrameProbe";

describe("isolatesSandboxedFrames", () => {
  it("leaves auto live data to the probe only where sandboxed frames run out of process", () => {
    const desktopChrome =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
    const electron =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) t3code/1.0.0 Chrome/152.0.0.0 Electron/40.0.0 Safari/537.36";
    const androidChrome =
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Mobile Safari/537.36";
    const androidTablet =
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

    expect(isolatesSandboxedFrames({ userAgent: desktopChrome })).toBe(true);
    expect(isolatesSandboxedFrames({ userAgent: electron, userAgentData: { mobile: false } })).toBe(
      true,
    );
    expect(isolatesSandboxedFrames({ userAgent: androidChrome })).toBe(false);
    expect(isolatesSandboxedFrames({ userAgent: androidTablet })).toBe(false);
    // Chromium's client hints report a reduced UA that can omit the platform.
    expect(
      isolatesSandboxedFrames({ userAgent: desktopChrome, userAgentData: { mobile: true } }),
    ).toBe(false);
  });
});
