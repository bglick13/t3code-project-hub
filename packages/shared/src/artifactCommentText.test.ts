import { describe, expect, it } from "vite-plus/test";

import { projectMarkdownToAnchorText } from "./artifactCommentText.ts";

describe("projectMarkdownToAnchorText", () => {
  it("projects Markdown to rendered anchor text while decoding character references outside code", () => {
    const md = [
      "# R&amp;D Roadmap",
      "",
      "1. Verify **R&amp;D** budgets &lt; $50k &mdash; it&#39;s ~~draft~~ ready.",
      "- [x] Keep inline code `R&amp;D` literal.",
      "",
      "```ts",
      "const label = 'R&amp;D';",
      "```",
    ].join("\n");
    const projected = projectMarkdownToAnchorText(md);
    expect(projected).toContain("R&D Roadmap");
    expect(projected).toContain("Verify R&D budgets < $50k — it's draft ready.");
    expect(projected).toContain("Keep inline code R&amp;D literal.");
    expect(projected).toContain("const label = 'R&amp;D';");
  });

  it("decodes every named, decimal, and hex reference the renderer decodes", () => {
    expect(
      projectMarkdownToAnchorText("Caf&eacute; &euro; &Ouml;l &#x1F600; &#233; &frac12;"),
    ).toBe("Café € Öl 😀 é ½");
    // Unknown names and unterminated references stay literal, like the renderer.
    expect(projectMarkdownToAnchorText("&notanentity; &eacute AT&T")).toBe(
      "&notanentity; &eacute AT&T",
    );
    // An escaped ampersand is not a reference.
    expect(projectMarkdownToAnchorText("\\&amp;")).toBe("&amp;");
  });

  it("keeps literal pipes outside tables and balanced parentheses in link destinations", () => {
    expect(projectMarkdownToAnchorText("Caf&eacute; | &euro;")).toBe("Café | €");
    expect(
      projectMarkdownToAnchorText("See [the spec](https://example.com/a_(b)) for details."),
    ).toBe("See the spec for details.");
  });
});
