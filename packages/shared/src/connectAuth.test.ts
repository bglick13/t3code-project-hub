import { describe, expect, it } from "vite-plus/test";

import {
  buildConnectAuthorizeRequestUrl,
  connectLoopbackRedirectUri,
  DEFAULT_HOSTED_APP_URL,
  normalizeHostedAppOrigin,
  readConnectAuthorizeRequest,
} from "./connectAuth.ts";

describe("connectAuth", () => {
  it("defaults the hosted app URL to app.b3hub.dev", () => {
    expect(DEFAULT_HOSTED_APP_URL).toBe("https://app.b3hub.dev");
  });

  it("validates bare HTTPS hosted-app origins strictly and rejects credentials", () => {
    expect(normalizeHostedAppOrigin("https://app.b3hub.dev")).toBe("https://app.b3hub.dev");
    expect(normalizeHostedAppOrigin(" https://App.Example.Dev:443/ ")).toBe(
      "https://app.example.dev",
    );
    expect(normalizeHostedAppOrigin("https://app.example.dev:8443/")).toBe(
      "https://app.example.dev:8443",
    );
    for (const invalid of [
      undefined,
      "",
      "app.example.dev",
      "http://app.example.dev",
      "http://localhost:5733",
      "https://user:pass@app.example.dev",
      "https://user@app.example.dev",
      "https://:pass@app.example.dev",
      "https://@app.example.dev",
      "https://:@app.example.dev",
      "https://app.example.dev/nested",
      "https://app.example.dev/docs/../",
      "https://app.example.dev/.",
      "https://app.example.dev//",
      "https://app.example.dev?x=1",
      "https://app.example.dev?",
      "https://app.example.dev#frag",
      "https://app.example.dev#",
    ]) {
      expect(normalizeHostedAppOrigin(invalid), String(invalid)).toBeNull();
    }
    expect(normalizeHostedAppOrigin("http://localhost:5733/", { allowLoopbackHttp: true })).toBe(
      "http://localhost:5733",
    );
    expect(
      normalizeHostedAppOrigin("http://user:pass@localhost:5733", { allowLoopbackHttp: true }),
    ).toBeNull();
    expect(
      normalizeHostedAppOrigin("http://@127.0.0.1:5733", { allowLoopbackHttp: true }),
    ).toBeNull();
  });

  it("round-trips state, challenge, and loopback port through the authorize URL fragment", () => {
    const url = buildConnectAuthorizeRequestUrl({
      hostedAppUrl: DEFAULT_HOSTED_APP_URL,
      state: "q7mK9xV2pL4nR8sT6wYzAQ",
      challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      loopbackPort: 34338,
    });
    const parsed = new URL(url);

    expect(parsed.origin).toBe("https://app.b3hub.dev");
    expect(parsed.pathname).toBe("/connect");
    expect(parsed.search).toBe("");
    expect(readConnectAuthorizeRequest(parsed)).toEqual({
      state: "q7mK9xV2pL4nR8sT6wYzAQ",
      challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      loopbackPort: 34338,
    });
    expect(connectLoopbackRedirectUri(34338)).toBe("http://127.0.0.1:34338/callback");
  });

  it("rejects authorize requests missing state, challenge, or port", () => {
    expect(readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect"))).toBeNull();
    expect(
      readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect#state=abc&port=34338")),
    ).toBeNull();
    expect(
      readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect#challenge=abc&port=34338")),
    ).toBeNull();
    expect(
      readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect#state=abc&challenge=abc")),
    ).toBeNull();
  });

  it("rejects authorize requests whose loopback port is corrupted", () => {
    for (const port of ["", "abc", "-1", "0", "65536", "34338x", "34 38"]) {
      const url = new URL(
        `https://app.t3.codes/connect#state=state-1&challenge=challenge-1&port=${encodeURIComponent(port)}`,
      );
      expect(readConnectAuthorizeRequest(url), port).toBeNull();
    }
  });
});
