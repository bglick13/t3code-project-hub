import {
  type ArtifactCommentAnchorSelector,
  extractArtifactCommentAnchorSelector,
} from "@t3tools/contracts";

export interface AnnotatableTextSegment {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

export interface AnnotatableTextMap {
  readonly plainText: string;
  readonly segments: ReadonlyArray<AnnotatableTextSegment>;
}

export type ArtifactHighlightKind = "active" | "draft" | "open" | "resolved";

export interface ArtifactHighlightInput {
  readonly id: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly kind: ArtifactHighlightKind;
}

export interface ResolvedHighlightInterval {
  readonly start: number;
  readonly end: number;
  readonly primaryId: string;
  readonly primaryKind: ArtifactHighlightKind;
  readonly ids: ReadonlyArray<string>;
}

const HIGHLIGHT_KIND_PRIORITY: Record<ArtifactHighlightKind, number> = {
  active: 4,
  draft: 3,
  open: 2,
  resolved: 1,
};

const HIGHLIGHT_ATTR = "data-artifact-comment-highlight";

function isIgnoredElement(element: Element | null): boolean {
  let cursor: Element | null = element;
  while (cursor !== null) {
    const tag = cursor.tagName;
    if (
      tag === "BUTTON" ||
      tag === "SCRIPT" ||
      tag === "STYLE" ||
      tag === "TEXTAREA" ||
      tag === "INPUT" ||
      cursor.hasAttribute("data-artifact-comment-ignore")
    ) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

export function collectAnnotatableTextNodes(root: HTMLElement): AnnotatableTextMap {
  const segments: Array<AnnotatableTextSegment> = [];
  const chunks: Array<string> = [];
  let offset = 0;

  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? "";
    if (value.length > 0 && !isIgnoredElement(textNode.parentElement)) {
      const start = offset;
      const end = start + value.length;
      segments.push({ node: textNode, start, end });
      chunks.push(value);
      offset = end;
    }
    current = walker.nextNode();
  }

  return {
    plainText: chunks.join(""),
    segments,
  };
}

function resolveDomPointToOffset(
  root: HTMLElement,
  segments: ReadonlyArray<AnnotatableTextSegment>,
  container: Node,
  nodeOffset: number,
): number | null {
  if (!root.contains(container)) {
    return null;
  }
  if (container.nodeType === Node.TEXT_NODE) {
    const seg = segments.find((entry) => entry.node === container);
    if (seg === undefined) {
      return null;
    }
    return seg.start + Math.max(0, Math.min(seg.end - seg.start, nodeOffset));
  }

  // Element node: map boundary (container, nodeOffset) to the first text segment at or after it.
  const childCount = container.childNodes.length;
  const clampedOffset = Math.max(0, Math.min(childCount, nodeOffset));
  const referenceNode = clampedOffset < childCount ? container.childNodes[clampedOffset]! : null;
  const doc = root.ownerDocument;
  const boundaryRange = doc.createRange();
  boundaryRange.setStart(root, 0);
  if (referenceNode !== null) {
    boundaryRange.setEndBefore(referenceNode);
  } else {
    boundaryRange.setEnd(container, childCount);
  }

  for (const seg of segments) {
    const cmp = boundaryRange.comparePoint(seg.node, 0);
    if (cmp >= 0) {
      return seg.start;
    }
  }
  const last = segments[segments.length - 1];
  return last !== undefined ? last.end : 0;
}

export function selectionRangeToAnchorSelector(
  root: HTMLElement,
  range: Range,
): ArtifactCommentAnchorSelector | null {
  if (range.collapsed) {
    return null;
  }
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const startParent =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const endParent =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as Element)
      : range.endContainer.parentElement;
  if (isIgnoredElement(startParent) || isIgnoredElement(endParent)) {
    return null;
  }

  const { plainText, segments } = collectAnnotatableTextNodes(root);
  if (plainText.length === 0) {
    return null;
  }
  const rawStart = resolveDomPointToOffset(root, segments, range.startContainer, range.startOffset);
  const rawEnd = resolveDomPointToOffset(root, segments, range.endContainer, range.endOffset);
  if (rawStart === null || rawEnd === null || rawEnd <= rawStart) {
    return null;
  }

  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/.test(plainText[start]!)) {
    start += 1;
  }
  while (end > start && /\s/.test(plainText[end - 1]!)) {
    end -= 1;
  }
  if (end <= start) {
    return null;
  }
  return extractArtifactCommentAnchorSelector(plainText, start, end);
}

export function resolveHighlightSegments(
  textLength: number,
  highlights: ReadonlyArray<ArtifactHighlightInput>,
): ReadonlyArray<ResolvedHighlightInterval> {
  if (textLength <= 0 || highlights.length === 0) {
    return [];
  }

  const clamped = highlights
    .map((item) => ({
      ...item,
      startOffset: Math.max(0, Math.min(textLength, Math.trunc(item.startOffset))),
      endOffset: Math.max(0, Math.min(textLength, Math.trunc(item.endOffset))),
    }))
    .filter((item) => item.endOffset > item.startOffset);

  if (clamped.length === 0) {
    return [];
  }

  const boundarySet = new Set<number>();
  for (const item of clamped) {
    boundarySet.add(item.startOffset);
    boundarySet.add(item.endOffset);
  }
  const boundaries = Array.from(boundarySet).sort((a, b) => a - b);

  const intervals: Array<ResolvedHighlightInterval> = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i]!;
    const end = boundaries[i + 1]!;
    if (end <= start) continue;

    const covering = clamped.filter((item) => item.startOffset <= start && item.endOffset >= end);
    if (covering.length === 0) continue;

    covering.sort((a, b) => {
      const priorityDiff = HIGHLIGHT_KIND_PRIORITY[b.kind] - HIGHLIGHT_KIND_PRIORITY[a.kind];
      if (priorityDiff !== 0) return priorityDiff;
      if (a.startOffset !== b.startOffset) return a.startOffset - b.startOffset;
      return a.id.localeCompare(b.id);
    });

    const primary = covering[0]!;
    const ids = Array.from(new Set(covering.map((item) => item.id)));
    const prev = intervals[intervals.length - 1];
    if (
      prev !== undefined &&
      prev.end === start &&
      prev.primaryId === primary.id &&
      prev.primaryKind === primary.kind &&
      prev.ids.length === ids.length &&
      prev.ids.every((id, idx) => id === ids[idx])
    ) {
      intervals[intervals.length - 1] = {
        ...prev,
        end,
      };
    } else {
      intervals.push({
        start,
        end,
        primaryId: primary.id,
        primaryKind: primary.kind,
        ids,
      });
    }
  }
  return intervals;
}

function highlightClassForKind(kind: ArtifactHighlightKind): string {
  switch (kind) {
    case "active":
      return "cursor-pointer rounded-[2px] bg-warning/35 text-inherit ring-1 ring-warning/60";
    case "draft":
      return "rounded-[2px] bg-primary/20 text-inherit ring-1 ring-primary/35";
    case "resolved":
      return "cursor-pointer rounded-[2px] bg-muted/75 text-inherit transition-colors hover:bg-muted";
    case "open":
      return "cursor-pointer rounded-[2px] bg-warning/20 text-inherit transition-colors hover:bg-warning/30";
  }
}

export function clearDomHighlights(root: HTMLElement): void {
  const marks = root.querySelectorAll(`mark[${HIGHLIGHT_ATTR}="true"]`);
  if (marks.length === 0) return;

  const touchedParents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (parent === null) continue;
    touchedParents.add(parent);
    while (mark.firstChild !== null) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }
  for (const parent of touchedParents) {
    parent.normalize();
  }
}

export function applyDomHighlights(
  root: HTMLElement,
  intervals: ReadonlyArray<ResolvedHighlightInterval>,
  options?: {
    readonly ariaLabelForId?: (id: string) => string | undefined;
  },
): void {
  clearDomHighlights(root);
  if (intervals.length === 0) {
    return;
  }

  const { segments } = collectAnnotatableTextNodes(root);
  if (segments.length === 0) {
    return;
  }

  const doc = root.ownerDocument;
  const firstInteractiveMarked = new Set<string>();

  for (const segment of segments) {
    const overlapping = intervals.filter(
      (interval) => interval.start < segment.end && interval.end > segment.start,
    );
    if (overlapping.length === 0) continue;

    const parent = segment.node.parentNode;
    if (parent === null) continue;

    const text = segment.node.nodeValue ?? "";
    const fragment = doc.createDocumentFragment();
    let localCursor = 0;

    for (const interval of overlapping) {
      const sliceStart = Math.max(0, interval.start - segment.start);
      const sliceEnd = Math.min(text.length, interval.end - segment.start);
      if (sliceEnd <= sliceStart) continue;

      if (sliceStart > localCursor) {
        fragment.appendChild(doc.createTextNode(text.slice(localCursor, sliceStart)));
      }

      const mark = doc.createElement("mark");
      mark.setAttribute(HIGHLIGHT_ATTR, "true");
      mark.setAttribute("data-artifact-comment-id", interval.primaryId);
      mark.setAttribute("data-artifact-comment-ids", interval.ids.join(","));
      mark.setAttribute("data-artifact-comment-kind", interval.primaryKind);
      mark.className = highlightClassForKind(interval.primaryKind);

      if (interval.primaryKind !== "draft" && !firstInteractiveMarked.has(interval.primaryId)) {
        firstInteractiveMarked.add(interval.primaryId);
        mark.setAttribute("role", "button");
        mark.setAttribute("tabindex", "0");
        const label = options?.ariaLabelForId?.(interval.primaryId);
        if (label) {
          mark.setAttribute("aria-label", label);
        }
      }

      mark.textContent = text.slice(sliceStart, sliceEnd);
      fragment.appendChild(mark);
      localCursor = sliceEnd;
    }

    if (localCursor < text.length) {
      fragment.appendChild(doc.createTextNode(text.slice(localCursor)));
    }
    parent.replaceChild(fragment, segment.node);
  }
}
