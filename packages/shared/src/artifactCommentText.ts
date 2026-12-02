import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";

import { CHAT_MARKDOWN_REHYPE_PLUGINS, CHAT_MARKDOWN_REMARK_PLUGINS } from "./markdownPipeline.ts";

export interface AnchorTextSegment<TNode> {
  readonly node: TNode;
  readonly nodeStart: number;
  readonly nodeEnd: number;
  readonly start: number;
  readonly end: number;
}

export interface AnchorTextProjection<TNode> {
  readonly plainText: string;
  readonly segments: ReadonlyArray<AnchorTextSegment<TNode>>;
}

export interface AnchorTextTreeAdapter<TNode> {
  readonly getText: (node: TNode) => string | null;
  readonly getTagName: (node: TNode) => string | null;
  readonly isIgnoredElement: (node: TNode) => boolean;
  readonly getChildren: (node: TNode) => Iterable<TNode>;
}

export interface AnchorHastNode {
  readonly type: string;
  readonly value?: string | undefined;
  readonly tagName?: string | undefined;
  readonly properties?: Readonly<Record<string, unknown>> | undefined;
  readonly children?: ReadonlyArray<AnchorHastNode> | undefined;
}

const IGNORED_TAGS = new Set([
  "audio",
  "button",
  "canvas",
  "embed",
  "iframe",
  "img",
  "input",
  "noscript",
  "object",
  "picture",
  "script",
  "source",
  "style",
  "summary",
  "svg",
  "template",
  "textarea",
  "video",
]);

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "search",
  "section",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
  "ul",
]);

const TABLE_CELL_TAGS = new Set(["td", "th"]);

export function isAnchorIgnoredTagName(tagName: string): boolean {
  return IGNORED_TAGS.has(tagName.toLowerCase());
}

/**
 * Projects a rendered HAST or DOM tree into the canonical plain text used for
 * artifact comment anchors, recording exact UTF-16 offset segments per text node.
 */
export function projectTreeToAnchorText<TNode>(
  root: TNode,
  adapter: AnchorTextTreeAdapter<TNode>,
): AnchorTextProjection<TNode> {
  const chunks: Array<string> = [];
  const chunkSegmentIndex: Array<number | null> = [];
  const segments: Array<AnchorTextSegment<TNode>> = [];
  let outputLength = 0;
  let pendingSeparator: "" | " " | "\n" = "";
  let pendingLineBreak = false;
  let atBlockStart = true;
  let inlineRunStart = 0;

  const queueSeparator = (separator: " " | "\n") => {
    if (outputLength === 0) return;
    if (separator === "\n" || pendingSeparator === "") {
      pendingSeparator = separator;
    }
  };

  const pushSynthetic = (text: string) => {
    chunks.push(text);
    chunkSegmentIndex.push(null);
    outputLength += text.length;
  };

  const popLastChunk = () => {
    const removed = chunks.pop();
    const segIdx = chunkSegmentIndex.pop();
    if (removed !== undefined) {
      outputLength -= removed.length;
    }
    if (segIdx !== null && segIdx !== undefined) {
      segments.pop();
    }
  };

  const trimTrailingInlineWhitespace = () => {
    while (chunks.length > inlineRunStart) {
      const lastIndex = chunks.length - 1;
      const last = chunks[lastIndex]!;
      const trimmed = last.replace(/[ \t\r\n]+$/, "");
      if (trimmed.length === last.length) {
        break;
      }
      if (trimmed.length === 0) {
        popLastChunk();
        continue;
      }
      const delta = last.length - trimmed.length;
      chunks[lastIndex] = trimmed;
      outputLength -= delta;
      const segIdx = chunkSegmentIndex[lastIndex];
      if (segIdx !== null && segIdx !== undefined) {
        const seg = segments[segIdx]!;
        segments[segIdx] = {
          ...seg,
          nodeEnd: seg.nodeEnd - delta,
          end: seg.end - delta,
        };
      }
      break;
    }
  };

  const trimSingleTrailingPreNewline = (preChunkStart: number) => {
    if (chunks.length <= preChunkStart) return;
    const lastIndex = chunks.length - 1;
    const last = chunks[lastIndex]!;
    if (!last.endsWith("\n")) return;
    if (last.length === 1) {
      popLastChunk();
      if (chunks.length === preChunkStart + 1 && chunkSegmentIndex[preChunkStart] === null) {
        popLastChunk();
      }
      return;
    }
    chunks[lastIndex] = last.slice(0, -1);
    outputLength -= 1;
    const segIdx = chunkSegmentIndex[lastIndex];
    if (segIdx !== null && segIdx !== undefined) {
      const seg = segments[segIdx]!;
      segments[segIdx] = {
        ...seg,
        nodeEnd: seg.nodeEnd - 1,
        end: seg.end - 1,
      };
    }
  };

  const emitTextNode = (node: TNode, rawValue: string, inPre: boolean) => {
    if (rawValue.length === 0) return;

    let nodeStart = 0;
    const nodeEnd = rawValue.length;

    if (!inPre && atBlockStart) {
      const leading = /^[ \t\r\n]+/.exec(rawValue);
      if (leading !== null) {
        nodeStart = leading[0].length;
        if (nodeStart >= nodeEnd) {
          return;
        }
      }
    }

    if (pendingSeparator !== "") {
      pushSynthetic(pendingSeparator);
      pendingSeparator = "";
      inlineRunStart = chunks.length;
    } else if (pendingLineBreak) {
      const firstChar = rawValue[nodeStart];
      if (firstChar !== "\n" && firstChar !== "\r") {
        pushSynthetic("\n");
      }
      pendingLineBreak = false;
    }

    if (rawValue.indexOf("\r", nodeStart) === -1) {
      const slice = nodeStart === 0 ? rawValue : rawValue.slice(nodeStart);
      const start = outputLength;
      const end = start + slice.length;
      const segIndex = segments.length;
      segments.push({ node, nodeStart, nodeEnd, start, end });
      chunks.push(slice);
      chunkSegmentIndex.push(segIndex);
      outputLength = end;
      atBlockStart = false;
      return;
    }

    // Normalize decoded CR/CRLF inside text nodes while preserving exact source node slices.
    let cursor = nodeStart;
    while (cursor < nodeEnd) {
      const crIndex = rawValue.indexOf("\r", cursor);
      if (crIndex === -1) {
        const slice = rawValue.slice(cursor, nodeEnd);
        const start = outputLength;
        const end = start + slice.length;
        const segIndex = segments.length;
        segments.push({ node, nodeStart: cursor, nodeEnd, start, end });
        chunks.push(slice);
        chunkSegmentIndex.push(segIndex);
        outputLength = end;
        break;
      }
      if (crIndex > cursor) {
        const slice = rawValue.slice(cursor, crIndex);
        const start = outputLength;
        const end = start + slice.length;
        const segIndex = segments.length;
        segments.push({ node, nodeStart: cursor, nodeEnd: crIndex, start, end });
        chunks.push(slice);
        chunkSegmentIndex.push(segIndex);
        outputLength = end;
      }
      pushSynthetic("\n");
      cursor = rawValue[crIndex + 1] === "\n" ? crIndex + 2 : crIndex + 1;
    }
    atBlockStart = false;
  };

  const visit = (node: TNode, inPre: boolean, isRoot: boolean) => {
    const text = adapter.getText(node);
    if (text !== null) {
      emitTextNode(node, text, inPre);
      return;
    }

    const rawTag = isRoot ? null : adapter.getTagName(node);
    const tag = rawTag !== null ? rawTag.toLowerCase() : null;

    if (tag !== null && (IGNORED_TAGS.has(tag) || adapter.isIgnoredElement(node))) {
      return;
    }

    if (tag === "br") {
      if (inPre) {
        if (pendingSeparator !== "") {
          pushSynthetic(pendingSeparator);
          pendingSeparator = "";
          inlineRunStart = chunks.length;
        }
        pushSynthetic("\n");
        atBlockStart = false;
      } else if (!atBlockStart) {
        pendingLineBreak = true;
      }
      return;
    }

    if (tag === "hr") {
      if (!inPre) {
        trimTrailingInlineWhitespace();
      }
      pendingLineBreak = false;
      queueSeparator("\n");
      atBlockStart = true;
      inlineRunStart = chunks.length;
      return;
    }

    if (tag === "pre") {
      if (!inPre) {
        trimTrailingInlineWhitespace();
      }
      pendingLineBreak = false;
      queueSeparator("\n");
      atBlockStart = true;
      const preChunkStart = chunks.length;
      for (const child of adapter.getChildren(node)) {
        visit(child, true, false);
      }
      trimSingleTrailingPreNewline(preChunkStart);
      pendingLineBreak = false;
      queueSeparator("\n");
      atBlockStart = true;
      inlineRunStart = chunks.length;
      return;
    }

    const isTableCell = tag !== null && TABLE_CELL_TAGS.has(tag);
    const isBlock = tag !== null && BLOCK_TAGS.has(tag);

    if (isTableCell) {
      if (!inPre) {
        trimTrailingInlineWhitespace();
      }
      pendingLineBreak = false;
      queueSeparator(" ");
      atBlockStart = true;
      inlineRunStart = chunks.length;
      for (const child of adapter.getChildren(node)) {
        visit(child, inPre, false);
      }
      if (!inPre) {
        trimTrailingInlineWhitespace();
      }
      pendingLineBreak = false;
      queueSeparator(" ");
      atBlockStart = true;
      inlineRunStart = chunks.length;
      return;
    }

    if (isBlock) {
      if (!inPre) {
        trimTrailingInlineWhitespace();
      }
      pendingLineBreak = false;
      queueSeparator("\n");
      atBlockStart = true;
      inlineRunStart = chunks.length;
      for (const child of adapter.getChildren(node)) {
        visit(child, inPre, false);
      }
      if (!inPre) {
        trimTrailingInlineWhitespace();
      }
      pendingLineBreak = false;
      queueSeparator("\n");
      atBlockStart = true;
      inlineRunStart = chunks.length;
      return;
    }

    for (const child of adapter.getChildren(node)) {
      visit(child, inPre, false);
    }
    if (isRoot && !inPre) {
      trimTrailingInlineWhitespace();
    }
  };

  visit(root, false, true);

  return {
    plainText: chunks.join(""),
    segments,
  };
}

const EMPTY_HAST_CHILDREN: ReadonlyArray<AnchorHastNode> = [];

function hasMermaidLanguageClass(node: AnchorHastNode): boolean {
  const className = node.properties?.className;
  if (Array.isArray(className)) {
    return className.some((entry) => entry === "language-mermaid");
  }
  if (typeof className === "string") {
    return /(?:^|\s)language-mermaid(?:\s|$)/.test(className);
  }
  return false;
}

function isMermaidCodePreElement(node: AnchorHastNode): boolean {
  if (node.type !== "element" || node.tagName?.toLowerCase() !== "pre") {
    return false;
  }
  const children = node.children;
  if (children === undefined || children.length !== 1) {
    return false;
  }
  const onlyChild = children[0]!;
  return (
    onlyChild.type === "element" &&
    onlyChild.tagName?.toLowerCase() === "code" &&
    hasMermaidLanguageClass(onlyChild)
  );
}

const HAST_ANCHOR_TEXT_ADAPTER: AnchorTextTreeAdapter<AnchorHastNode> = {
  getText: (node) => (node.type === "text" && typeof node.value === "string" ? node.value : null),
  getTagName: (node) =>
    node.type === "element" && typeof node.tagName === "string" ? node.tagName : null,
  isIgnoredElement: (node) => {
    if (isMermaidCodePreElement(node)) return true;
    const props = node.properties;
    if (props === undefined) return false;
    return (
      props.dataArtifactCommentIgnore !== undefined ||
      props.dataThreadFindIgnore !== undefined ||
      props.role === "toolbar"
    );
  },
  getChildren: (node) => node.children ?? EMPTY_HAST_CHILDREN,
};

/**
 * Projects a sanitized HAST tree (e.g. from web's `wordsHast` or the shared
 * remark-rehype pipeline) to canonical artifact comment anchor text.
 */
export function projectHastToAnchorText(tree: AnchorHastNode): string {
  return projectTreeToAnchorText(tree, HAST_ANCHOR_TEXT_ADAPTER).plainText;
}

// Match GFM section 6.11 tag filtering performed by web's `@pierre/words` renderer.
const GFM_DISALLOWED_RAW_HTML_TAG =
  /<(\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)(?=[\t\n\f />]|$))/gi;

function rehypeGfmTagFilter() {
  return (tree: AnchorHastNode) => {
    const visit = (node: AnchorHastNode) => {
      if (node.type === "raw" && typeof node.value === "string") {
        (node as { value: string }).value = node.value.replace(
          GFM_DISALLOWED_RAW_HTML_TAG,
          "&lt;$1",
        );
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

const anchorMarkdownProcessor = unified()
  .use(remarkParse)
  .use(CHAT_MARKDOWN_REMARK_PLUGINS)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeGfmTagFilter)
  .use(CHAT_MARKDOWN_REHYPE_PLUGINS);

const MAX_CACHE_ENTRIES = 16;
const MAX_CACHE_TOTAL_CHARS = 256_000;
const MAX_CACHE_ENTRY_CHARS = 128_000;
const projectedTextCache = new Map<string, string>();
let projectedTextCacheChars = 0;
let lastLargeDocument: { readonly markdown: string; readonly projected: string } | null = null;

function rememberProjectedText(markdown: string, projected: string): void {
  const entryChars = markdown.length + projected.length;
  if (entryChars > MAX_CACHE_ENTRY_CHARS) {
    lastLargeDocument = { markdown, projected };
    return;
  }
  projectedTextCache.set(markdown, projected);
  projectedTextCacheChars += entryChars;
  for (const [key, value] of projectedTextCache) {
    if (
      projectedTextCache.size <= MAX_CACHE_ENTRIES &&
      projectedTextCacheChars <= MAX_CACHE_TOTAL_CHARS
    ) {
      break;
    }
    projectedTextCache.delete(key);
    projectedTextCacheChars -= key.length + value.length;
  }
}

/**
 * Projects raw Markdown into the canonical rendered plain text shared by web
 * (`wordsHast` + `collectAnnotatableTextNodes`) and mobile (`projectHubArtifactComments`).
 */
export function projectMarkdownToAnchorText(markdown: string): string {
  if (markdown.length === 0) return "";
  if (lastLargeDocument !== null && lastLargeDocument.markdown === markdown) {
    return lastLargeDocument.projected;
  }
  const cached = projectedTextCache.get(markdown);
  if (cached !== undefined) {
    projectedTextCache.delete(markdown);
    projectedTextCache.set(markdown, cached);
    return cached;
  }
  const normalized = markdown.includes("\r") ? markdown.replace(/\r\n?/g, "\n") : markdown;
  const projected = projectHastToAnchorText(
    anchorMarkdownProcessor.runSync(
      anchorMarkdownProcessor.parse(normalized),
      normalized,
    ) as AnchorHastNode,
  );
  rememberProjectedText(markdown, projected);
  return projected;
}
