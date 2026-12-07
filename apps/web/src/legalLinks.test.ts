import { describe, expect, it } from "vite-plus/test";

import { DESKTOP_DOWNLOAD_URL, MOBILE_APP_URL } from "./branding";
import { PRIVACY_POLICY_URL } from "./legalLinks";

describe("web branding and legal URLs", () => {
  it("points privacy, download, and mobile setup links at B3 Project Hub properties", () => {
    expect(PRIVACY_POLICY_URL).toBe("https://b3hub.dev/privacy-policy");
    expect(MOBILE_APP_URL).toBe("https://b3hub.dev/start");
    expect(DESKTOP_DOWNLOAD_URL).toBe("https://github.com/pangramlabs/t3code-project-hub/releases");

    for (const url of [PRIVACY_POLICY_URL, MOBILE_APP_URL, DESKTOP_DOWNLOAD_URL]) {
      expect(url).not.toContain("t3.codes");
      expect(url).not.toContain("pingdotgg");
    }
  });
});
