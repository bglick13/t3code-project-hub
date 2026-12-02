import { describe, expect, it } from "vite-plus/test";

import {
  projectHastToAnchorText,
  projectMarkdownToAnchorText,
  projectTreeToAnchorText,
  type AnchorHastNode,
  type AnchorTextTreeAdapter,
} from "./artifactCommentText.ts";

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
    expect(projected).toBe(
      [
        "R&D Roadmap",
        "Verify R&D budgets < $50k — it's draft ready.",
        "Keep inline code R&amp;D literal.",
        "const label = 'R&amp;D';",
      ].join("\n"),
    );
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

  it("keeps literal pipes outside tables even when a GFM table appears in the same document", () => {
    const md = [
      "| Col A | Col B |",
      "| --- | --- |",
      "| `x \\| y` | **2** |",
      "",
      "Caf&eacute; | &euro;",
      "",
      "See [the spec](https://example.com/a_(b)) for details.",
    ].join("\n");
    expect(projectMarkdownToAnchorText(md)).toBe(
      ["Col A Col B", "x | y 2", "Café | €", "See the spec for details."].join("\n"),
    );
  });

  it("handles links, reference links, autolinks, images, escapes, and emphasis", () => {
    const md = [
      "Escaped \\*stars\\*, \\_under\\_, \\[raw\\], and \\\\slash.",
      "",
      "[ref link][r] and [missing][m] and <https://example.com/x>.",
      "",
      "Before ![alt text](https://example.com/img.png) after.",
      "",
      "**bold** *italic* ~~struck~~ and **已返回总部工作。**据美联社报道",
      "",
      "[r]: https://example.com/r",
    ].join("\n");
    expect(projectMarkdownToAnchorText(md)).toBe(
      [
        "Escaped *stars*, _under_, [raw], and \\slash.",
        "ref link and [missing][m] and https://example.com/x.",
        "Before  after.",
        "bold italic struck and 已返回总部工作。据美联社报道",
      ].join("\n"),
    );
  });

  it("handles blockquotes, GitHub alerts, nested lists, headings, and breaks", () => {
    const md = [
      "## Heading ##",
      "",
      "> [!NOTE]",
      "> Alert line",
      "",
      "> Outer quote",
      ">",
      "> Second paragraph",
      "",
      "- Parent",
      "  - Child",
      "- [ ] Open task",
      "",
      "Soft",
      "break and hard  ",
      "break\\",
      "end<br>html",
    ].join("\n");
    expect(projectMarkdownToAnchorText(md)).toBe(
      [
        "Heading",
        "Alert line",
        "Outer quote",
        "Second paragraph",
        "Parent",
        "Child",
        "Open task",
        "Soft\nbreak and hard\nbreak\nend\nhtml",
      ].join("\n"),
    );
  });

  it("preserves indented and fenced code blocks without leaking empty fences", () => {
    const md = [
      "Intro",
      "",
      "```",
      "```",
      "",
      "```",
      "",
      "```",
      "",
      "    const a = 1;",
      "    const b = 2;",
      "",
      "Outro",
    ].join("\n");
    expect(projectMarkdownToAnchorText(md)).toBe(
      ["Intro", "const a = 1;\nconst b = 2;", "Outro"].join("\n"),
    );
  });

  it("returns empty string for empty or non-text Markdown", () => {
    expect(projectMarkdownToAnchorText("")).toBe("");
    expect(projectMarkdownToAnchorText("   \n\n  ")).toBe("");
    expect(projectMarkdownToAnchorText("---")).toBe("");
    expect(projectMarkdownToAnchorText("<!-- comment only -->")).toBe("");
    expect(projectMarkdownToAnchorText("![only](https://example.com/a.png)")).toBe("");
  });

  it("normalizes internal CRLF and CR line endings in prose and fenced code blocks", () => {
    const crlf =
      "first\r\nsecond\r\n\r\n```ts\r\nconst a = 1;\r\nconst b = 2;\r\n```\r\n\r\nAfter quote.";
    const lf = crlf.replace(/\r\n/g, "\n");
    expect(projectMarkdownToAnchorText(crlf)).toBe(projectMarkdownToAnchorText(lf));
    expect(projectMarkdownToAnchorText(crlf)).toBe(
      "first\nsecond\nconst a = 1;\nconst b = 2;\nAfter quote.",
    );
    expect(projectMarkdownToAnchorText("lone\rcr\rline")).toBe("lone\ncr\nline");
  });

  it("ignores <details> blocks and preserves literal math syntax for web/mobile parity", () => {
    const md = [
      "before $x^2$ after",
      "",
      "<details><summary>Summary</summary>Body</details>",
      "",
      "After details.",
    ].join("\n");
    expect(projectMarkdownToAnchorText(md)).toBe("before $x^2$ after\nAfter details.");
  });

  it("caches large documents (>256K chars) in the single-slot large cache and caps multi-MiB parses", () => {
    const largeChunk = "The **worker pool** handles `SQLite WAL` cleanly.\n\n";
    const largeMarkdown = largeChunk.repeat(6_000);
    expect(largeMarkdown.length).toBeGreaterThan(256_000);

    const first = projectMarkdownToAnchorText(largeMarkdown);
    expect(first.startsWith("The worker pool handles SQLite WAL cleanly.")).toBe(true);

    // Small documents populate the LRU cache without evicting the active large-document slot.
    expect(projectMarkdownToAnchorText("small **doc**")).toBe("small doc");

    // Repeated renders of the same large open artifact hit the single-slot cache instead of re-parsing.
    for (let i = 0; i < 25; i += 1) {
      expect(projectMarkdownToAnchorText(largeMarkdown)).toBe(first);
    }

    // Multi-MiB documents take the linear fast path instead of stalling synchronous remark/rehype parsing.
    const hugeMarkdown = `prefix **bold**\r\n${"a".repeat(1_050_000)}\r\nsuffix`;
    const hugeProjected = projectMarkdownToAnchorText(hugeMarkdown);
    expect(hugeProjected.startsWith("prefix **bold**\n")).toBe(true);
    expect(hugeProjected.endsWith("\nsuffix")).toBe(true);
    expect(hugeProjected.includes("\r")).toBe(false);
    expect(projectMarkdownToAnchorText(hugeMarkdown)).toBe(hugeProjected);
  });
});

describe("projectTreeToAnchorText and projectHastToAnchorText", () => {
  it("tracks exact UTF-16 slice offsets across trimmed nodes and synthetic separators", () => {
    const tree: AnchorHastNode = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "ul",
          children: [
            {
              type: "element",
              tagName: "li",
              children: [
                { type: "element", tagName: "input", properties: { type: "checkbox" } },
                { type: "text", value: " done item\n" },
                {
                  type: "element",
                  tagName: "ul",
                  children: [
                    {
                      type: "element",
                      tagName: "li",
                      children: [{ type: "text", value: "nested" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "element",
          tagName: "div",
          properties: { dataThreadFindIgnore: "" },
          children: [{ type: "text", value: "ignored chrome" }],
        },
      ],
    };

    const adapter: AnchorTextTreeAdapter<AnchorHastNode> = {
      getText: (node) =>
        node.type === "text" && typeof node.value === "string" ? node.value : null,
      getTagName: (node) =>
        node.type === "element" && typeof node.tagName === "string" ? node.tagName : null,
      isIgnoredElement: (node) => node.properties?.dataThreadFindIgnore !== undefined,
      getChildren: (node) => node.children ?? [],
    };

    const result = projectTreeToAnchorText(tree, adapter);
    expect(result.plainText).toBe("done item\nnested");
    expect(projectHastToAnchorText(tree)).toBe("done item\nnested");
    expect(result.segments).toHaveLength(2);
    for (const seg of result.segments) {
      expect(result.plainText.slice(seg.start, seg.end)).toBe(
        (seg.node.value ?? "").slice(seg.nodeStart, seg.nodeEnd),
      );
    }
    expect(result.segments[0]).toMatchObject({
      nodeStart: 1,
      nodeEnd: 10,
      start: 0,
      end: 9,
    });
    expect(result.segments[1]).toMatchObject({
      nodeStart: 0,
      nodeEnd: 6,
      start: 10,
      end: 16,
    });
  });
});
