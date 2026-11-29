import { describe, expect, it } from "vite-plus/test";

import {
  areHighlightOverlayRectsEqual,
  computeHighlightOverlayRects,
  resolveHighlightSegments,
} from "./artifactCommentDom";

describe("artifactCommentDom.resolveHighlightSegments", () => {
  it("returns empty array for empty input or zero text length", () => {
    expect(resolveHighlightSegments(0, [])).toEqual([]);
    expect(
      resolveHighlightSegments(0, [{ id: "a", startOffset: 0, endOffset: 5, kind: "open" }]),
    ).toEqual([]);
    expect(resolveHighlightSegments(20, [])).toEqual([]);
  });

  it("splits overlapping ranges deterministically by priority (active > draft > open > resolved)", () => {
    const intervals = resolveHighlightSegments(30, [
      { id: "resolved-1", startOffset: 0, endOffset: 20, kind: "resolved" },
      { id: "open-1", startOffset: 5, endOffset: 15, kind: "open" },
      { id: "active-1", startOffset: 8, endOffset: 12, kind: "active" },
    ]);

    expect(intervals).toEqual([
      {
        start: 0,
        end: 5,
        primaryId: "resolved-1",
        primaryKind: "resolved",
        ids: ["resolved-1"],
      },
      {
        start: 5,
        end: 8,
        primaryId: "open-1",
        primaryKind: "open",
        ids: ["open-1", "resolved-1"],
      },
      {
        start: 8,
        end: 12,
        primaryId: "active-1",
        primaryKind: "active",
        ids: ["active-1", "open-1", "resolved-1"],
      },
      {
        start: 12,
        end: 15,
        primaryId: "open-1",
        primaryKind: "open",
        ids: ["open-1", "resolved-1"],
      },
      {
        start: 15,
        end: 20,
        primaryId: "resolved-1",
        primaryKind: "resolved",
        ids: ["resolved-1"],
      },
    ]);
  });

  it("clamps out-of-bounds offsets and ignores invalid ranges", () => {
    const intervals = resolveHighlightSegments(10, [
      { id: "bad", startOffset: 6, endOffset: 4, kind: "open" },
      { id: "clamped", startOffset: -5, endOffset: 99, kind: "draft" },
    ]);

    expect(intervals).toEqual([
      {
        start: 0,
        end: 10,
        primaryId: "clamped",
        primaryKind: "draft",
        ids: ["clamped"],
      },
    ]);
  });
});

describe("artifactCommentDom.computeHighlightOverlayRects", () => {
  it("computes container-relative overlay rects via read-only Ranges without mutating text nodes", () => {
    const textNode = {
      nodeType: 3,
      nodeValue: "Hello SQLite WAL world",
      parentElement: {
        tagName: "P",
        hasAttribute: () => false,
        parentElement: null,
      },
    } as unknown as Text;

    let walked = false;
    const fakeRangeCalls: Array<{
      readonly startNode: Node;
      readonly startOffset: number;
      readonly endNode: Node;
      readonly endOffset: number;
    }> = [];
    const fakeDocument = {
      createTreeWalker: () => ({
        nextNode: () => {
          if (walked) return null;
          walked = true;
          return textNode;
        },
      }),
      createRange: () => {
        let startNode: Node = textNode;
        let startOffset = 0;
        let endNode: Node = textNode;
        let endOffset = 0;
        return {
          setStart: (node: Node, offset: number) => {
            startNode = node;
            startOffset = offset;
          },
          setEnd: (node: Node, offset: number) => {
            endNode = node;
            endOffset = offset;
            fakeRangeCalls.push({ startNode, startOffset, endNode, endOffset });
          },
          getClientRects: () => [
            {
              top: 120,
              left: 60,
              right: 160,
              bottom: 138,
              width: 100,
              height: 18,
            },
          ],
        };
      },
    };
    const contentRoot = {
      ownerDocument: fakeDocument,
    } as unknown as HTMLElement;
    const overlayContainer = {
      scrollTop: 10,
      scrollLeft: 5,
      getBoundingClientRect: () => ({
        top: 100,
        left: 40,
        right: 540,
        bottom: 400,
        width: 500,
        height: 300,
      }),
    } as unknown as HTMLElement;

    const intervals = resolveHighlightSegments(22, [
      { id: "c1", startOffset: 6, endOffset: 16, kind: "open" },
    ]);
    const rects = computeHighlightOverlayRects(contentRoot, overlayContainer, intervals);

    expect(fakeRangeCalls).toEqual([
      {
        startNode: textNode,
        startOffset: 6,
        endNode: textNode,
        endOffset: 16,
      },
    ]);
    expect(rects).toEqual([
      {
        key: "c1:6:16:0",
        top: 30,
        left: 25,
        width: 100,
        height: 18,
        primaryId: "c1",
        primaryKind: "open",
        ids: ["c1"],
        isPrimaryInteractive: true,
      },
    ]);
    expect(areHighlightOverlayRectsEqual(rects, [...rects])).toBe(true);
    expect(textNode.nodeValue).toBe("Hello SQLite WAL world");
  });
});
