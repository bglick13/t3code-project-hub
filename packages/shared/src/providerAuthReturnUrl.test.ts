import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { providerAuthReturnUrl, resolveProviderAuthHostedOrigin } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it.each(["t3code", "t3code-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
    },
  );
  it("allows the default hosted app origin and loopback web origins, not app.t3.codes", () => {
    expect(resolveProviderAuthHostedOrigin()).toBe("https://app.b3hub.dev");
    expect(
      providerAuthReturnUrl("https://app.b3hub.dev/welcome?code=secret#agents:machine-id"),
    ).toBe("https://app.b3hub.dev/welcome#agents:machine-id");
    expect(
      providerAuthReturnUrl(
        "https://app.b3hub.dev/settings/providers?environmentId=remote-1&instanceId=work&code=secret",
      ),
    ).toBe("https://app.b3hub.dev/settings/providers?environmentId=remote-1&instanceId=work");
    expect(providerAuthReturnUrl("http://127.0.0.1:5733/welcome#agents:local")).toBe(
      "http://127.0.0.1:5733/welcome#agents:local",
    );
    expect(providerAuthReturnUrl("https://app.t3.codes/welcome#agents:machine-id")).toBeUndefined();
  });
  it("honors a valid custom hosted app origin override and ignores malformed ones", () => {
    expect(
      providerAuthReturnUrl(
        "https://app.custom.dev/welcome#agents:machine-id",
        "https://app.custom.dev/",
      ),
    ).toBe("https://app.custom.dev/welcome#agents:machine-id");
    expect(
      providerAuthReturnUrl(
        "https://app.b3hub.dev/welcome#agents:machine-id",
        "https://app.custom.dev",
      ),
    ).toBeUndefined();
    for (const invalid of [
      "http://app.custom.dev",
      "https://app.custom.dev/nested",
      "https://user:pass@app.custom.dev",
      "https://@app.custom.dev",
      "https://app.custom.dev?",
      "https://app.custom.dev#",
      "not-a-url",
    ]) {
      expect(resolveProviderAuthHostedOrigin(invalid), invalid).toBe("https://app.b3hub.dev");
    }
  });
  it("honors a build-time hosted origin such as T3-relay builds while keeping app.t3.codes disallowed otherwise", () => {
    vi.stubGlobal("__T3CODE_BUILD_HOSTED_APP_URL__", "https://app.t3.codes");
    expect(resolveProviderAuthHostedOrigin()).toBe("https://app.t3.codes");
    expect(providerAuthReturnUrl("https://app.t3.codes/welcome#agents:machine-id")).toBe(
      "https://app.t3.codes/welcome#agents:machine-id",
    );
    expect(
      providerAuthReturnUrl("https://app.b3hub.dev/welcome#agents:machine-id"),
    ).toBeUndefined();
  });
  it.each([
    "t3code://attacker/welcome",
    "t3code://app/welcome/../evil",
    "https://attacker.example/welcome",
    "https://app.t3.codes/settings/providers?instanceId=work",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
