import { describe, expect, it } from "vite-plus/test";

import { firstEmoji, isValidProjectMonogram } from "./projectIcon";

describe("monogram & emoji validation parity with server and web", () => {
  it("counts Indic conjunct graphemes like Intl.Segmenter", () => {
    expect(isValidProjectMonogram("क्षA")).toBe(true);
    expect(isValidProjectMonogram("AB")).toBe(true);
    expect(isValidProjectMonogram("ABC")).toBe(false);
  });

  it("extracts a single leading emoji and rejects plain text", () => {
    expect(firstEmoji("plain text")).toBeNull();
    expect(firstEmoji("   ")).toBeNull();
    expect(firstEmoji("🚀🔥")).toBe("🚀");
    expect(firstEmoji("🇺🇸✨")).toBe("🇺🇸");
  });
});
