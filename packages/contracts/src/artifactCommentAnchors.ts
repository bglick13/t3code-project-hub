export interface ArtifactCommentAnchorSelector {
  readonly quote: string;
  readonly prefixContext: string;
  readonly suffixContext: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export type ArtifactCommentAnchorMatchKind =
  | "exact_offset"
  | "exact_context"
  | "unique_quote"
  | "context_scored"
  | "normalized_quote"
  | "detached";

export interface ResolvedArtifactCommentAnchor {
  readonly status: "anchored" | "detached";
  readonly matchKind: ArtifactCommentAnchorMatchKind;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
  readonly matchedText: string | null;
  readonly score: number;
}

const ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS = 64;
const MAX_CANDIDATE_OCCURRENCES = 500;
const MIN_REPEATED_CONTEXT_SCORE = 0.2;
const MIN_REPEATED_CONTEXT_MARGIN = 0.05;
const MIN_EXACT_COMPOSITE_DUPLICATE_CONTEXT_CHARS = 16;

const NAMED_HTML_ENTITY_CODEPOINTS: Readonly<Record<string, number>> = {
  amp: 0x0026,
  lt: 0x003c,
  gt: 0x003e,
  quot: 0x0022,
  apos: 0x0027,
  nbsp: 0x00a0,
  mdash: 0x2014,
  ndash: 0x2013,
  hellip: 0x2026,
  copy: 0x00a9,
  reg: 0x00ae,
  trade: 0x2122,
  lsquo: 0x2018,
  rsquo: 0x2019,
  ldquo: 0x201c,
  rdquo: 0x201d,
  times: 0x00d7,
  rarr: 0x2192,
  larr: 0x2190,
};

export function decodeArtifactHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]+));/g,
    (full, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (
          Number.isFinite(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
        ) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        if (
          Number.isFinite(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
        ) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (named !== undefined) {
        const codePoint = NAMED_HTML_ENTITY_CODEPOINTS[named.toLowerCase()];
        if (codePoint !== undefined) {
          return String.fromCodePoint(codePoint);
        }
      }
      return full;
    },
  );
}

function stripNonCodeMarkdownSegment(segment: string): string {
  let out = segment
    .replace(/\r\n?/g, "\n")
    // Reference link definitions and horizontal rules produce no rendered text.
    .replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]+\S.*$/gm, "")
    .replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, "")
    // Table separator rows.
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, "")
    // ATX headings, blockquotes, task lists, unordered/ordered list markers.
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+[ \t]*)?$/gm, "$1")
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, "")
    // Images, inline links, reference links, autolinks.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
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
    .replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, "$1$2")
    // Table cell pipe delimiters.
    .replace(/^[ \t]*\|/gm, "")
    .replace(/\|[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, " ")
    // CommonMark backslash escapes of ASCII punctuation.
    .replace(/\\([\\`*_{}[\]()#+\-.!~|&<>])/g, "$1");

  out = decodeArtifactHtmlEntities(out);
  return out;
}

/**
 * Projects raw Markdown into rendered plain text matching what the web DOM
 * produces (stripping Markdown syntax and decoding HTML entities outside code
 * spans/fences while keeping literal code contents intact).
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

export function extractArtifactCommentAnchorSelector(
  text: string,
  startOffset: number,
  endOffset: number,
  contextWindow: number = ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS,
): ArtifactCommentAnchorSelector | null {
  const safeStart = Math.max(0, Math.min(text.length, Math.trunc(startOffset)));
  const safeEnd = Math.max(safeStart, Math.min(text.length, Math.trunc(endOffset)));
  if (safeEnd <= safeStart) {
    return null;
  }
  const windowSize = Math.max(0, Math.trunc(contextWindow));
  return {
    quote: text.slice(safeStart, safeEnd),
    prefixContext: text.slice(Math.max(0, safeStart - windowSize), safeStart),
    suffixContext: text.slice(safeEnd, Math.min(text.length, safeEnd + windowSize)),
    startOffset: safeStart,
    endOffset: safeEnd,
  };
}

function findAllOccurrences(
  haystack: string,
  needle: string,
  limit: number = MAX_CANDIDATE_OCCURRENCES,
): number[] {
  if (needle.length === 0 || haystack.length < needle.length) {
    return [];
  }
  const positions: number[] = [];
  let cursor = 0;
  while (positions.length < limit) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) break;
    positions.push(idx);
    cursor = idx + 1;
  }
  return positions;
}

function longestCommonSuffixScore(actualPrefix: string, expectedPrefix: string): number {
  if (expectedPrefix.length === 0) return 0;
  let matched = 0;
  let i = actualPrefix.length - 1;
  let j = expectedPrefix.length - 1;
  while (i >= 0 && j >= 0 && actualPrefix.charCodeAt(i) === expectedPrefix.charCodeAt(j)) {
    matched += 1;
    i -= 1;
    j -= 1;
  }
  if (expectedPrefix.length >= 2 && matched < 2) {
    return 0;
  }
  return matched / expectedPrefix.length;
}

function longestCommonPrefixScore(actualSuffix: string, expectedSuffix: string): number {
  if (expectedSuffix.length === 0) return 0;
  const maxLen = Math.min(actualSuffix.length, expectedSuffix.length);
  let matched = 0;
  while (
    matched < maxLen &&
    actualSuffix.charCodeAt(matched) === expectedSuffix.charCodeAt(matched)
  ) {
    matched += 1;
  }
  if (expectedSuffix.length >= 2 && matched < 2) {
    return 0;
  }
  return matched / expectedSuffix.length;
}

function extractContextTokens(text: string): ReadonlyArray<string> {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function tokenOverlapScore(actual: string, expected: string): number {
  const expectedTokens = extractContextTokens(expected);
  if (expectedTokens.length === 0) return 0;
  const actualSet = new Set(extractContextTokens(actual));
  if (actualSet.size === 0) return 0;
  let hits = 0;
  for (const token of expectedTokens) {
    if (actualSet.has(token)) {
      hits += 1;
    }
  }
  return hits / expectedTokens.length;
}

function scoreContextMatch(
  text: string,
  startOffset: number,
  endOffset: number,
  prefixContext: string,
  suffixContext: string,
): number {
  const trimmedPrefix = prefixContext.trimEnd();
  const trimmedSuffix = suffixContext.trimStart();
  const hasPrefix = trimmedPrefix.length > 0;
  const hasSuffix = trimmedSuffix.length > 0;
  if (!hasPrefix && !hasSuffix) {
    return 0;
  }

  let total = 0;
  let weight = 0;
  if (hasPrefix) {
    const windowLen = Math.min(
      Math.max(prefixContext.length + 12, 24),
      Math.max(prefixContext.length, ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS),
    );
    const actualPrefix = text.slice(Math.max(0, startOffset - windowLen), startOffset).trimEnd();
    const lcs = longestCommonSuffixScore(actualPrefix, trimmedPrefix);
    const tok = tokenOverlapScore(actualPrefix, trimmedPrefix);
    total += lcs * 0.7 + tok * 0.3;
    weight += 1;
  }
  if (hasSuffix) {
    const windowLen = Math.min(
      Math.max(suffixContext.length + 12, 24),
      Math.max(suffixContext.length, ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS),
    );
    const actualSuffix = text
      .slice(endOffset, Math.min(text.length, endOffset + windowLen))
      .trimStart();
    const lcp = longestCommonPrefixScore(actualSuffix, trimmedSuffix);
    const tok = tokenOverlapScore(actualSuffix, trimmedSuffix);
    total += lcp * 0.7 + tok * 0.3;
    weight += 1;
  }
  return weight > 0 ? total / weight : 0;
}

function pickDisambiguatedCandidate(
  text: string,
  positions: ReadonlyArray<number>,
  quoteLength: number,
  prefixContext: string,
  suffixContext: string,
): { readonly pos: number; readonly contextScore: number } | null {
  if (prefixContext.trim().length === 0 && suffixContext.trim().length === 0) {
    return null;
  }
  let bestPos = -1;
  let bestContextScore = -1;
  let runnerUpContextScore = -1;

  for (const pos of positions) {
    const ctxScore = scoreContextMatch(text, pos, pos + quoteLength, prefixContext, suffixContext);
    if (ctxScore > bestContextScore) {
      runnerUpContextScore = bestContextScore;
      bestContextScore = ctxScore;
      bestPos = pos;
    } else if (ctxScore > runnerUpContextScore) {
      runnerUpContextScore = ctxScore;
    }
  }

  if (
    bestPos < 0 ||
    bestContextScore < MIN_REPEATED_CONTEXT_SCORE ||
    bestContextScore - Math.max(0, runnerUpContextScore) < MIN_REPEATED_CONTEXT_MARGIN
  ) {
    return null;
  }

  return { pos: bestPos, contextScore: bestContextScore };
}

interface NormalizedTextIndex {
  readonly text: string;
  readonly startMap: number[];
  readonly endMap: number[];
}

function normalizeWhitespaceWithIndex(input: string): NormalizedTextIndex {
  const chars: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];

  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      const wsStart = i;
      while (i < input.length && /\s/.test(input[i]!)) {
        i += 1;
      }
      if (chars.length > 0 && i < input.length) {
        chars.push(" ");
        startMap.push(wsStart);
        endMap.push(i);
      }
      continue;
    }
    chars.push(ch);
    startMap.push(i);
    endMap.push(i + 1);
    i += 1;
  }

  return {
    text: chars.join(""),
    startMap,
    endMap,
  };
}

function normalizeWhitespaceSimple(input: string): string {
  return input.replace(/\s+/g, " ").trim();
}

function hasExactContextAt(
  text: string,
  startOffset: number,
  endOffset: number,
  prefixContext: string,
  suffixContext: string,
): boolean {
  if (prefixContext.length > 0) {
    if (startOffset < prefixContext.length) return false;
    if (text.slice(startOffset - prefixContext.length, startOffset) !== prefixContext) {
      return false;
    }
  }
  if (suffixContext.length > 0) {
    if (endOffset + suffixContext.length > text.length) return false;
    if (text.slice(endOffset, endOffset + suffixContext.length) !== suffixContext) {
      return false;
    }
  }
  return true;
}

export function reanchorArtifactComment(
  targetText: string,
  anchor: ArtifactCommentAnchorSelector,
): ResolvedArtifactCommentAnchor {
  const detached: ResolvedArtifactCommentAnchor = {
    status: "detached",
    matchKind: "detached",
    startOffset: null,
    endOffset: null,
    matchedText: null,
    score: 0,
  };

  const quote = anchor.quote;
  if (quote.length === 0 || targetText.length === 0) {
    return detached;
  }

  const prefixContext = anchor.prefixContext;
  const suffixContext = anchor.suffixContext;
  const originalStart = Math.max(0, Math.trunc(anchor.startOffset));
  const originalEnd = Math.max(originalStart, Math.trunc(anchor.endOffset));

  // Tier 1: exact offset match (prefer immediately when context agrees or no context was stored).
  const exactOffsetMatches =
    originalEnd > originalStart &&
    originalEnd <= targetText.length &&
    targetText.slice(originalStart, originalEnd) === quote;
  if (
    exactOffsetMatches &&
    ((prefixContext.length === 0 && suffixContext.length === 0) ||
      hasExactContextAt(targetText, originalStart, originalEnd, prefixContext, suffixContext))
  ) {
    return {
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: originalStart,
      endOffset: originalEnd,
      matchedText: quote,
      score: 1,
    };
  }

  // Tier 2: exact prefixContext + quote + suffixContext match anywhere in the document.
  if (prefixContext.length > 0 || suffixContext.length > 0) {
    const composite = `${prefixContext}${quote}${suffixContext}`;
    const compositePositions = findAllOccurrences(targetText, composite);
    if (
      compositePositions.length === 1 ||
      (compositePositions.length > 1 &&
        prefixContext.trim().length + suffixContext.trim().length >=
          MIN_EXACT_COMPOSITE_DUPLICATE_CONTEXT_CHARS)
    ) {
      let bestPos = compositePositions[0]!;
      let bestDist = Math.abs(bestPos + prefixContext.length - originalStart);
      for (let i = 1; i < compositePositions.length; i += 1) {
        const candidatePos = compositePositions[i]!;
        const dist = Math.abs(candidatePos + prefixContext.length - originalStart);
        if (dist < bestDist) {
          bestPos = candidatePos;
          bestDist = dist;
        }
      }
      const matchedStart = bestPos + prefixContext.length;
      const matchedEnd = matchedStart + quote.length;
      return {
        status: "anchored",
        matchKind: "exact_context",
        startOffset: matchedStart,
        endOffset: matchedEnd,
        matchedText: quote,
        score: 0.98,
      };
    }
  }

  // Tier 3 & 4: exact quote occurrences (unique match -> strictly disambiguated context match).
  const exactQuotePositions = findAllOccurrences(targetText, quote);
  if (exactQuotePositions.length === 1) {
    const pos = exactQuotePositions[0]!;
    return {
      status: "anchored",
      matchKind: pos === originalStart ? "exact_offset" : "unique_quote",
      startOffset: pos,
      endOffset: pos + quote.length,
      matchedText: quote,
      score: pos === originalStart ? 0.96 : 0.9,
    };
  }

  if (exactQuotePositions.length > 1) {
    const disambiguated = pickDisambiguatedCandidate(
      targetText,
      exactQuotePositions,
      quote.length,
      prefixContext,
      suffixContext,
    );
    if (disambiguated === null) {
      return detached;
    }

    return {
      status: "anchored",
      matchKind: "context_scored",
      startOffset: disambiguated.pos,
      endOffset: disambiguated.pos + quote.length,
      matchedText: quote,
      score: Math.min(
        0.89,
        Math.max(0.55, Number((0.55 + disambiguated.contextScore * 0.34).toFixed(4))),
      ),
    };
  }

  // Tier 5: whitespace-normalized quote fallback (survives line wraps / spacing edits).
  const normQuote = normalizeWhitespaceSimple(quote);
  if (normQuote.length === 0) {
    return detached;
  }
  const normalizedTarget = normalizeWhitespaceWithIndex(targetText);
  const normPositions = findAllOccurrences(normalizedTarget.text, normQuote);
  if (normPositions.length === 0) {
    return detached;
  }

  const normPrefix = normalizeWhitespaceSimple(prefixContext);
  const normSuffix = normalizeWhitespaceSimple(suffixContext);

  let chosenNormPos = normPositions[0]!;
  if (normPositions.length > 1) {
    const disambiguated = pickDisambiguatedCandidate(
      normalizedTarget.text,
      normPositions,
      normQuote.length,
      normPrefix,
      normSuffix,
    );
    if (disambiguated === null) {
      return detached;
    }
    chosenNormPos = disambiguated.pos;
  }

  const mappedStart = normalizedTarget.startMap[chosenNormPos];
  const mappedEnd = normalizedTarget.endMap[chosenNormPos + normQuote.length - 1];
  if (mappedStart === undefined || mappedEnd === undefined || mappedEnd <= mappedStart) {
    return detached;
  }

  return {
    status: "anchored",
    matchKind: "normalized_quote",
    startOffset: mappedStart,
    endOffset: mappedEnd,
    matchedText: targetText.slice(mappedStart, mappedEnd),
    score: 0.78,
  };
}
