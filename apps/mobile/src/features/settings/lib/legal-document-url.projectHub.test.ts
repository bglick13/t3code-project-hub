import { describe, expect, it } from "vite-plus/test";

import { isLegalDocumentUrl, LEGAL_URL } from "./legal-document-url";

describe("isLegalDocumentUrl", () => {
  it("defaults legal documents to b3hub.dev", () => {
    expect(LEGAL_URL).toBe("https://b3hub.dev/legal");
    expect(isLegalDocumentUrl("https://b3hub.dev/legal")).toBe(true);
    expect(isLegalDocumentUrl("https://b3hub.dev/privacy-policy")).toBe(true);
  });

  it.each([
    "https://example.com/legal",
    "https://t3.codes/legal",
    "https://t3.codes/privacy-policy",
    "javascript:alert(1)",
  ])("rejects a URL outside the legal-document allowlist: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(false);
  });
});
