import { describe, expect, it } from "vite-plus/test";

import { SPLIT_PAGE_MIN_WIDTH, deriveSplitPage } from "./split-page";

describe("deriveSplitPage", () => {
  it("stays in single mode on folded phones and folded Duo cover displays", () => {
    expect(deriveSplitPage({ width: 390, height: 844 })).toEqual({
      mode: "single",
      contentWidth: 390,
      leadingWidth: null,
      gap: 0,
      trailingWidth: null,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    const coverDuo = deriveSplitPage({
      width: 466,
      height: 678,
      nativeMetrics: {
        width: 466,
        height: 678,
        hasHinge: true,
        horizontalSizeClass: "compact",
        verticalBarEdge: "none",
        safeArea: { top: 47, bottom: 34, left: 0, right: 0 },
        reservedRegions: [],
      },
    });
    expect(coverDuo.mode).toBe("single");
    expect(coverDuo.contentWidth).toBe(466);
    expect(coverDuo.alignedToHinge).toBe(false);
  });

  it("keeps unfolded iPhone Duo portrait (669pt, horizontal hinge) in single mode instead of over-splitting into 334+334pt", () => {
    const portraitNoDivision = deriveSplitPage({
      width: 669,
      height: 951,
      nativeMetrics: {
        width: 669,
        height: 951,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "none",
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [],
      },
    });
    expect(portraitNoDivision).toEqual({
      mode: "single",
      contentWidth: 669,
      leadingWidth: null,
      gap: 0,
      trailingWidth: null,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    const portraitHorizontalHinge = deriveSplitPage({
      width: 669,
      height: 951,
      nativeMetrics: {
        width: 669,
        height: 951,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "none",
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [{ kind: "division", x: 0, y: 475, width: 669, height: 1 }],
      },
    });
    expect(portraitHorizontalHinge.mode).toBe("single");
    expect(portraitHorizontalHinge.contentWidth).toBe(669);
    expect(portraitHorizontalHinge.alignedToHinge).toBe(false);
  });

  it("splits at the 720pt threshold and subtracts horizontal safe areas", () => {
    expect(deriveSplitPage({ width: SPLIT_PAGE_MIN_WIDTH - 1, height: 900 }).mode).toBe("single");

    const wide = deriveSplitPage({ width: SPLIT_PAGE_MIN_WIDTH, height: 900 });
    expect(wide).toEqual({
      mode: "split",
      contentWidth: 720,
      leadingWidth: 360,
      gap: 1,
      trailingWidth: 359,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    const safeAreaNarrowed = deriveSplitPage({
      width: 740,
      height: 900,
      safeAreaLeft: 20,
      safeAreaRight: 20,
    });
    expect(safeAreaNarrowed.mode).toBe("single");
    expect(safeAreaNarrowed.contentWidth).toBe(700);
  });

  it("splits unfolded iPhone Duo landscape aligned to division.x for both vertical bar edges", () => {
    // Left vertical bar (76pt), hinge at window x=475..476 -> leadingWidth = 399, trailing = 475.
    const leftBar = deriveSplitPage({
      width: 951,
      height: 669,
      nativeMetrics: {
        width: 951,
        height: 669,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "left",
        safeArea: { top: 24, bottom: 20, left: 76, right: 0 },
        reservedRegions: [{ kind: "division", x: 475, y: 0, width: 1, height: 669 }],
      },
    });
    expect(leftBar).toEqual({
      mode: "split",
      contentWidth: 875,
      leadingWidth: 399,
      gap: 1,
      trailingWidth: 475,
      alignedToHinge: true,
      horizontalSafeInsetLeft: 76,
      horizontalSafeInsetRight: 0,
    });

    // Right vertical bar (76pt), hinge at window x=475..476 -> leadingWidth = 475, trailing = 399.
    const rightBar = deriveSplitPage({
      width: 951,
      height: 669,
      containerWidth: 875,
      containerHeight: 669,
      containerOffsetX: 0,
      safeAreaRight: 76,
      nativeMetrics: {
        width: 951,
        height: 669,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "right",
        safeArea: { top: 24, bottom: 20, left: 0, right: 76 },
        reservedRegions: [{ kind: "division", x: 475, y: 0, width: 1, height: 669 }],
      },
    });
    expect(rightBar).toEqual({
      mode: "split",
      contentWidth: 875,
      leadingWidth: 475,
      gap: 1,
      trailingWidth: 399,
      alignedToHinge: true,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });
  });

  it("splits Android foldable book posture on a vertical hinge even below 720pt when both panes fit", () => {
    const androidBook = deriveSplitPage({
      width: 680,
      height: 820,
      verticalDivision: { x: 340, width: 0 },
    });
    expect(androidBook).toEqual({
      mode: "split",
      contentWidth: 680,
      leadingWidth: 340,
      gap: 1,
      trailingWidth: 339,
      alignedToHinge: true,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });
  });

  it("splits iPad 1024pt cleanly and falls back to single when a sidebar narrows the column below 720pt", () => {
    const ipad = deriveSplitPage({ width: 1024, height: 768 });
    expect(ipad).toEqual({
      mode: "split",
      contentWidth: 1024,
      leadingWidth: 512,
      gap: 1,
      trailingWidth: 511,
      alignedToHinge: false,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    const ipadWithSidebar = deriveSplitPage({
      width: 1024,
      height: 768,
      containerWidth: 704,
      containerHeight: 768,
    });
    expect(ipadWithSidebar.mode).toBe("single");
    expect(ipadWithSidebar.contentWidth).toBe(704);
  });

  it("falls back to single mode when an intersecting vertical hinge leaves either side below 280pt", () => {
    const hingeTooCloseToLeft = deriveSplitPage({
      width: 960,
      height: 700,
      containerWidth: 680,
      containerHeight: 700,
      containerOffsetX: 280,
      nativeMetrics: {
        width: 960,
        height: 700,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "left",
        safeArea: { top: 24, bottom: 20, left: 76, right: 0 },
        reservedRegions: [{ kind: "division", x: 470, y: 0, width: 20, height: 700 }],
      },
    });
    expect(hingeTooCloseToLeft.mode).toBe("single");
    expect(hingeTooCloseToLeft.alignedToHinge).toBe(false);

    const hingeTooCloseToRight = deriveSplitPage({
      width: 960,
      height: 700,
      containerWidth: 680,
      containerHeight: 700,
      containerOffsetX: 0,
      nativeMetrics: {
        width: 960,
        height: 700,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "right",
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [{ kind: "division", x: 470, y: 0, width: 20, height: 700 }],
      },
    });
    expect(hingeTooCloseToRight.mode).toBe("single");
    expect(hingeTooCloseToRight.alignedToHinge).toBe(false);
  });

  it("snaps fractional hinge bounds outward so the divider fully covers the crease without drifting", () => {
    const fractional = deriveSplitPage({
      width: 960,
      height: 700,
      containerWidth: 960,
      containerHeight: 700,
      containerOffsetX: 0,
      nativeMetrics: {
        width: 960,
        height: 700,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "none",
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [{ kind: "division", x: 470.6, y: 0, width: 19.6, height: 700 }],
      },
    });
    expect(fractional).toMatchObject({
      mode: "split",
      alignedToHinge: true,
      leadingWidth: 470,
      gap: 21,
      trailingWidth: 469,
    });
    expect(fractional.leadingWidth!).toBeLessThanOrEqual(470.6);
    expect(fractional.leadingWidth! + fractional.gap).toBeGreaterThanOrEqual(490.2);
    expect(fractional.leadingWidth! + fractional.gap + fractional.trailingWidth!).toBe(960);

    const fractionalTooNarrow = deriveSplitPage({
      width: 960,
      height: 700,
      containerWidth: 960,
      containerHeight: 700,
      containerOffsetX: 0,
      nativeMetrics: {
        width: 960,
        height: 700,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "none",
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [{ kind: "division", x: 660.4, y: 0, width: 19.8, height: 700 }],
      },
    });
    expect(fractionalTooNarrow.mode).toBe("single");
  });
});
