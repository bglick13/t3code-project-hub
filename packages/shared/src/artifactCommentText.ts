import { decodeString } from "micromark-util-decode-string";

const TABLE_SEPARATOR_ROW =
  /^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm;
// Link destinations may contain one level of balanced parentheses, as CommonMark allows.
const LINK_DESTINATION = String.raw`\((?:[^()]|\([^()]*\))*\)`;
const IMAGE = new RegExp(String.raw`!\[([^\]]*)\]` + LINK_DESTINATION, "g");
const INLINE_LINK = new RegExp(String.raw`\[([^\]]+)\]` + LINK_DESTINATION, "g");

function stripTablePipes(segment: string): string {
  // Pipes are literal text outside GFM tables.
  if (segment.search(TABLE_SEPARATOR_ROW) === -1) return segment;
  return segment
    .replace(TABLE_SEPARATOR_ROW, "")
    .replace(/^[ \t]*\|/gm, "")
    .replace(/\|[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, " ");
}

function stripNonCodeMarkdownSegment(segment: string): string {
  const stripped = stripTablePipes(segment.replace(/\r\n?/g, "\n"))
    // Reference link definitions and horizontal rules produce no rendered text.
    .replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]+\S.*$/gm, "")
    .replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, "")
    // ATX headings, blockquotes, task lists, unordered/ordered list markers.
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+[ \t]*)?$/gm, "$1")
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, "")
    // Images, inline links, reference links, autolinks.
    .replace(IMAGE, "$1")
    .replace(INLINE_LINK, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/<((?:https?:\/\/|mailto:)[^>]+)>/g, "$1")
    // HTML comments and inline HTML tags.
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g, "")
    // Strikethrough and emphasis (preserve underscores inside snake_case words).
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*\*\*([\s\S]+?)\*\*\*/g, "$1")
    .replace(/(^|[^\w])___([\s\S]+?)___(?=$|[^\w])/g, "$1$2")
    .replace(/\*\*([\s\S]+?)\*\*/g, "$1")
    .replace(/(^|[^\w])__([\s\S]+?)__(?=$|[^\w])/g, "$1$2")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, "$1$2");

  // The web renderer decodes escapes and character references with micromark; using the same
  // decoder keeps every named entity (`&eacute;`, `&euro;`, ...) aligned with the rendered DOM.
  return decodeString(stripped);
}

function projectInlineMarkdownChunk(chunk: string): string {
  if (!chunk.includes("`")) {
    return stripNonCodeMarkdownSegment(chunk);
  }
  const out: Array<string> = [];
  let cursor = 0;
  // CommonMark inline code spans: matching backtick runs preserve inner text verbatim.
  const codeSpanRegex = /(`+)([\s\S]*?)\1/g;
  for (const match of chunk.matchAll(codeSpanRegex)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      out.push(stripNonCodeMarkdownSegment(chunk.slice(cursor, start)));
    }
    let code = match[2] ?? "";
    if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
      code = code.slice(1, -1);
    }
    out.push(code);
    cursor = start + match[0].length;
  }
  if (cursor < chunk.length) {
    out.push(stripNonCodeMarkdownSegment(chunk.slice(cursor)));
  }
  return out.join("");
}

/**
 * Projects raw Markdown into the rendered plain text web anchors are recorded against, for
 * clients that do not render through the web DOM (mobile).
 */
export function projectMarkdownToAnchorText(markdown: string): string {
  if (markdown.length === 0) return "";
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const out: Array<string> = [];
  let cursor = 0;

  // Split out fenced code blocks first so their contents stay verbatim.
  const fenceRegex =
    /(?:^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:\n[ \t]{0,3}\1[ \t]*(?=\n|$)|$)/g;
  for (const match of normalized.matchAll(fenceRegex)) {
    const matchIndex = match.index ?? 0;
    const prefixNewline = normalized[matchIndex] === "\n" ? 1 : 0;
    const blockStart = matchIndex + prefixNewline;
    if (blockStart > cursor) {
      out.push(projectInlineMarkdownChunk(normalized.slice(cursor, blockStart)));
    }
    if (prefixNewline === 1) {
      out.push("\n");
    }
    out.push(match[2] ?? "");
    cursor = matchIndex + match[0].length;
  }

  if (cursor < normalized.length) {
    out.push(projectInlineMarkdownChunk(normalized.slice(cursor)));
  }

  return out.join("");
}
