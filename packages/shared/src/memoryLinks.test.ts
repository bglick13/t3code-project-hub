import { describe, expect, it } from "vite-plus/test";

import { resolveMemoryLinkPath } from "./memoryLinks.ts";

describe("resolveMemoryLinkPath", () => {
  it("resolves links relative to the linking file's folder", () => {
    expect(resolveMemoryLinkPath("MEMORY.md", "decisions.md")).toBe("decisions.md");
    expect(resolveMemoryLinkPath("MEMORY.md", "topics/x.md")).toBe("topics/x.md");
    expect(resolveMemoryLinkPath("topics/a.md", "b.md")).toBe("topics/b.md");
    expect(resolveMemoryLinkPath("topics/a.md", "../MEMORY.md")).toBe("MEMORY.md");
    expect(resolveMemoryLinkPath("topics/a.md", "./deep/c.txt")).toBe("topics/deep/c.txt");
    expect(resolveMemoryLinkPath("topics/a.md", "/decisions.md")).toBe("decisions.md");
  });

  it("drops fragments and decodes the path", () => {
    expect(resolveMemoryLinkPath("MEMORY.md", "topics/my%20notes.md#setup")).toBe(
      "topics/my notes.md",
    );
  });

  it("leaves links that are not memory files alone", () => {
    expect(resolveMemoryLinkPath("MEMORY.md", "https://example.com/a.md")).toBeNull();
    expect(resolveMemoryLinkPath("MEMORY.md", "mailto:a@example.com")).toBeNull();
    expect(resolveMemoryLinkPath("MEMORY.md", "//example.com/a.md")).toBeNull();
    expect(resolveMemoryLinkPath("MEMORY.md", "#heading")).toBeNull();
    expect(resolveMemoryLinkPath("MEMORY.md", "../outside.md")).toBeNull();
    expect(resolveMemoryLinkPath("MEMORY.md", ".hidden/a.md")).toBeNull();
    expect(resolveMemoryLinkPath("MEMORY.md", "src/index.ts")).toBeNull();
  });
});
