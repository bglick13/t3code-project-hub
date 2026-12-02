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
  /** Set on detached results: "ambiguous" means several copies tied, so no fallback may pick one. */
  readonly detachedReason?: "ambiguous" | "no_match";
}

const ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS = 64;
const MAX_CANDIDATE_OCCURRENCES = 500;
const MIN_REPEATED_CONTEXT_SCORE = 0.2;
const MIN_REPEATED_CONTEXT_MARGIN = 0.05;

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
  options: { readonly onRecordedVersion: boolean },
): ResolvedArtifactCommentAnchor {
  const detached: ResolvedArtifactCommentAnchor = {
    status: "detached",
    matchKind: "detached",
    startOffset: null,
    endOffset: null,
    matchedText: null,
    score: 0,
    detachedReason: "no_match",
  };
  const ambiguous: ResolvedArtifactCommentAnchor = { ...detached, detachedReason: "ambiguous" };

  const quote = anchor.quote;
  if (quote.length === 0 || targetText.length === 0) {
    return detached;
  }

  const prefixContext = anchor.prefixContext;
  const suffixContext = anchor.suffixContext;
  const originalStart = Math.max(0, Math.trunc(anchor.startOffset));
  const originalEnd = Math.max(originalStart, Math.trunc(anchor.endOffset));

  // Tier 1: recorded offsets only identify the passage on the version they were recorded on.
  // On later versions an identical copy may now sit at the old offset, so Tier 2 must see
  // every verbatim copy and detach on a tie.
  const exactOffsetMatches =
    options.onRecordedVersion &&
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
  // Identical copies carry no discriminating evidence, so a tie detaches instead of
  // falling back to proximity.
  if (prefixContext.length > 0 || suffixContext.length > 0) {
    const composite = `${prefixContext}${quote}${suffixContext}`;
    const compositePositions = findAllOccurrences(targetText, composite, 2);
    if (compositePositions.length > 1) {
      return ambiguous;
    }
    if (compositePositions.length === 1) {
      const matchedStart = compositePositions[0]! + prefixContext.length;
      return {
        status: "anchored",
        matchKind: "exact_context",
        startOffset: matchedStart,
        endOffset: matchedStart + quote.length,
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
      return ambiguous;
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
      return ambiguous;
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
