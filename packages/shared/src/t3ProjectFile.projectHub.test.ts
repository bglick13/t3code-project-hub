import { describe, expect, it } from "vite-plus/test";

import { buildT3ProjectFileJsonSchema, parseT3ProjectFile } from "./t3ProjectFile.ts";

describe("parseT3ProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseT3ProjectFile(`{
        /* See https://b3hub.dev/schema/t3.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});

describe("buildT3ProjectFileJsonSchema", () => {
  it("uses b3hub.dev for the schema identifier and documentation link", () => {
    const schema = buildT3ProjectFileJsonSchema();
    expect(schema.$id).toBe("https://b3hub.dev/schema/t3.json");
    expect(String(schema.description)).toContain("https://b3hub.dev");
    expect(String(schema.description)).not.toContain("t3.codes");
  });
});
