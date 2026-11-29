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
const SHORT_AMBIGUOUS_QUOTE_LEN = 12;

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
  return matched / expectedSuffix.length;
}

function tokenOverlapScore(actual: string, expected: string): number {
  const expectedTokens = expected
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (expectedTokens.length === 0) return 0;
  const actualSet = new Set(
    actual
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 0),
  );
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
    const windowLen = Math.max(prefixContext.length, ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS);
    const actualPrefix = text.slice(Math.max(0, startOffset - windowLen), startOffset).trimEnd();
    const lcs = longestCommonSuffixScore(actualPrefix, trimmedPrefix);
    const tok = tokenOverlapScore(actualPrefix, trimmedPrefix);
    total += lcs * 0.7 + tok * 0.3;
    weight += 1;
  }
  if (hasSuffix) {
    const windowLen = Math.max(suffixContext.length, ARTIFACT_COMMENT_DEFAULT_CONTEXT_CHARS);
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

function proximityScore(candidateOffset: number, originalOffset: number): number {
  const delta = Math.abs(candidateOffset - originalOffset);
  return 1 / (1 + delta / 500);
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
    if (compositePositions.length > 0) {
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

  // Tier 3 & 4: exact quote occurrences (unique match -> context-scored match).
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
    const hasContext = prefixContext.length > 0 || suffixContext.length > 0;
    let bestPos = exactQuotePositions[0]!;
    let bestContextScore = -1;
    let bestCombinedScore = -1;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const pos of exactQuotePositions) {
      const ctxScore = scoreContextMatch(
        targetText,
        pos,
        pos + quote.length,
        prefixContext,
        suffixContext,
      );
      const prox = proximityScore(pos, originalStart);
      const combined = hasContext ? ctxScore * 0.92 + prox * 0.08 : prox;
      const dist = Math.abs(pos - originalStart);

      if (combined > bestCombinedScore || (combined === bestCombinedScore && dist < bestDistance)) {
        bestPos = pos;
        bestContextScore = ctxScore;
        bestCombinedScore = combined;
        bestDistance = dist;
      }
    }

    // Refuse silent mis-anchoring when a short quote appears multiple times and none shares context.
    if (hasContext && bestContextScore === 0 && quote.length < SHORT_AMBIGUOUS_QUOTE_LEN) {
      return detached;
    }

    return {
      status: "anchored",
      matchKind: "context_scored",
      startOffset: bestPos,
      endOffset: bestPos + quote.length,
      matchedText: quote,
      score: Math.min(0.89, Math.max(0.55, Number((0.55 + bestCombinedScore * 0.34).toFixed(4)))),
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
  const hasNormContext = normPrefix.length > 0 || normSuffix.length > 0;

  let chosenNormPos = normPositions[0]!;
  if (normPositions.length > 1) {
    let bestContextScore = -1;
    let bestCombined = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const pos of normPositions) {
      const origStart = normalizedTarget.startMap[pos] ?? 0;
      const ctxScore = scoreContextMatch(
        normalizedTarget.text,
        pos,
        pos + normQuote.length,
        normPrefix,
        normSuffix,
      );
      const prox = proximityScore(origStart, originalStart);
      const combined = hasNormContext ? ctxScore * 0.92 + prox * 0.08 : prox;
      const dist = Math.abs(origStart - originalStart);
      if (combined > bestCombined || (combined === bestCombined && dist < bestDistance)) {
        chosenNormPos = pos;
        bestContextScore = ctxScore;
        bestCombined = combined;
        bestDistance = dist;
      }
    }
    if (hasNormContext && bestContextScore === 0 && normQuote.length < SHORT_AMBIGUOUS_QUOTE_LEN) {
      return detached;
    }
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
