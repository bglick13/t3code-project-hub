import { describe, expect, it } from "vite-plus/test";

import { resolveHighlightSegments } from "./artifactCommentDom";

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
