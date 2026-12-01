import { describe, expect, it } from "vite-plus/test";

import { T3_CONNECT_ACCOUNT_PAGES } from "./T3ConnectAccountPages";

describe("T3_CONNECT_ACCOUNT_PAGES", () => {
  it("exposes mobile clients and connect environments without T3 Chat linking", () => {
    const urls = T3_CONNECT_ACCOUNT_PAGES.map((page) => page.url);
    expect(urls).toEqual(["mobile-clients", "t3-connect"]);
    expect(urls).not.toContain("t3-chat");
  });
});
