import { describe, expect, it } from "vite-plus/test";

import { relayNoticeText } from "./forkNotice.ts";

const T3_NOTICE =
  "Uses the T3 Connect relay run by T3 Tools, Inc. B3 Project Hub is not affiliated with T3 Tools.";

describe("relayNoticeText", () => {
  it.each(["https://relay.t3.codes", "https://RELAY.t3.codes.:8443", "https://t3.codes"])(
    "names T3 Connect for T3's relay %s",
    (relayUrl) => {
      expect(relayNoticeText(relayUrl)).toBe(T3_NOTICE);
    },
  );

  it("names the host of a self-hosted relay and keeps the disclaimer", () => {
    expect(relayNoticeText("https://relay.b3hub.dev")).toBe(
      "Uses a self-hosted relay (relay.b3hub.dev). B3 Project Hub is not affiliated with T3 Tools.",
    );
    expect(relayNoticeText("https://relay.example.test:8443")).toBe(
      "Uses a self-hosted relay (relay.example.test:8443). B3 Project Hub is not affiliated with T3 Tools.",
    );
  });

  it("does not treat a lookalike domain as T3's", () => {
    expect(relayNoticeText("https://relay.t3.codes.example.test")).toContain("self-hosted relay");
    expect(relayNoticeText("https://nott3.codes")).toContain("self-hosted relay");
  });

  it.each([null, undefined, "", "not a url"])("says nothing without a relay (%s)", (relayUrl) => {
    expect(relayNoticeText(relayUrl)).toBeNull();
  });
});
