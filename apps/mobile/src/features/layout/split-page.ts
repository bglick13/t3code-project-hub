import type { VerticalHinge } from "../../lib/layout";
import type { NativeLayoutMetrics } from "../../lib/reserved-regions";

/** Minimum usable container width to split a page without a vertical physical hinge. */
export const SPLIT_PAGE_MIN_WIDTH = 720;
/** Minimum width required for each side of a split page. */
export const SPLIT_PAGE_PANE_MIN_WIDTH = 280;

export type SplitPageMode = "single" | "split";

export interface SplitPageLayout {
  readonly mode: SplitPageMode;
  /** Usable container width provided by the shell for responsive pane content. */
  readonly contentWidth: number;
  /** Width of the leading (left) pane in split mode; null in single mode. */
  readonly leadingWidth: number | null;
  /** Width of the divider / hinge gap in split mode; 0 in single mode. */
  readonly gap: number;
  /** Width of the trailing (right) pane in split mode; null in single mode. */
  readonly trailingWidth: number | null;
  /** True when the split divider aligns to a vertical physical hinge or division. */
  readonly alignedToHinge: boolean;
  readonly horizontalSafeInsetLeft: number;
  readonly horizontalSafeInsetRight: number;
}

export interface DeriveSplitPageInput {
  readonly width: number;
  readonly height: number;
  readonly containerWidth?: number | null;
  readonly containerHeight?: number | null;
  readonly containerOffsetX?: number | null;
  readonly safeAreaLeft?: number;
  readonly safeAreaRight?: number;
  /** Vertical hinge in container coordinates (e.g. Android foldable book posture). */
  readonly verticalDivision?: VerticalHinge | null;
  readonly nativeMetrics?: NativeLayoutMetrics | null;
}

function finiteNonNegative(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

/**
 * Shell-owned split-page geometry: splits only when a vertical physical hinge/division leaves
 * both sides >= 280pt, OR when usable container width >= 720pt without a conflicting hinge.
 */
export function deriveSplitPage(input: DeriveSplitPageInput): SplitPageLayout {
  const windowWidth = finiteNonNegative(input.width) ?? 0;
  const windowHeight = finiteNonNegative(input.height) ?? 0;
  const measuredContainerWidth = finiteNonNegative(input.containerWidth);
  const measuredContainerHeight = finiteNonNegative(input.containerHeight);

  const hasContainerWidth = measuredContainerWidth !== null && measuredContainerWidth > 0;
  const effectiveWidth = hasContainerWidth ? measuredContainerWidth : windowWidth;
  const effectiveHeight =
    measuredContainerHeight !== null && measuredContainerHeight > 0
      ? measuredContainerHeight
      : windowHeight;

  const metrics = input.nativeMetrics ?? null;
  const referenceWindowWidth =
    metrics !== null && Number.isFinite(metrics.width) && metrics.width > 0
      ? metrics.width
      : windowWidth;

  const effectiveOffsetX = finiteNonNegative(input.containerOffsetX) ?? 0;
  const rawSafeLeft = Math.max(0, input.safeAreaLeft ?? metrics?.safeArea.left ?? 0);
  const rawSafeRight = Math.max(0, input.safeAreaRight ?? metrics?.safeArea.right ?? 0);
  const trailingWindowGap = hasContainerWidth
    ? Math.max(0, referenceWindowWidth - (effectiveOffsetX + effectiveWidth))
    : 0;
  const safeLeft = Math.max(0, rawSafeLeft - effectiveOffsetX);
  const safeRight = Math.max(0, rawSafeRight - trailingWindowGap);
  const usableWidth = Math.max(0, effectiveWidth - safeLeft - safeRight);

  const singleResult: SplitPageLayout = {
    mode: "single",
    contentWidth: usableWidth,
    leadingWidth: null,
    gap: 0,
    trailingWidth: null,
    alignedToHinge: false,
    horizontalSafeInsetLeft: safeLeft,
    horizontalSafeInsetRight: safeRight,
  };

  // Check for an explicit vertical hinge (Android book posture) or an iOS vertical division
  // spanning at least half the height. Horizontal hinges (e.g. Duo unfolded portrait) fail the
  // height check and never trigger a side-by-side split.
  const nativeDivision = metrics?.reservedRegions.find((region) => {
    if (region.kind !== "division" || region.height < effectiveHeight / 2) return false;
    const localX = region.x - effectiveOffsetX;
    const localRight = localX + region.width;
    return localRight > safeLeft && localX < effectiveWidth - safeRight;
  });

  const divisionInContainer: VerticalHinge | null =
    input.verticalDivision !== undefined && input.verticalDivision !== null
      ? input.verticalDivision
      : nativeDivision
        ? { x: nativeDivision.x - effectiveOffsetX, width: nativeDivision.width }
        : null;

  if (
    divisionInContainer !== null &&
    divisionInContainer.x + divisionInContainer.width > safeLeft &&
    divisionInContainer.x < effectiveWidth - safeRight
  ) {
    const hingeStart = Math.max(0, Math.floor(divisionInContainer.x - safeLeft));
    const hingeEnd = Math.min(
      usableWidth,
      Math.ceil(divisionInContainer.x + divisionInContainer.width - safeLeft),
    );
    const leadingWidth = hingeStart;
    const gap = Math.max(1, hingeEnd - hingeStart);
    const trailingWidth = usableWidth - hingeStart - gap;
    if (leadingWidth < SPLIT_PAGE_PANE_MIN_WIDTH || trailingWidth < SPLIT_PAGE_PANE_MIN_WIDTH) {
      return singleResult;
    }
    return {
      mode: "split",
      contentWidth: usableWidth,
      leadingWidth,
      gap,
      trailingWidth,
      alignedToHinge: true,
      horizontalSafeInsetLeft: safeLeft,
      horizontalSafeInsetRight: safeRight,
    };
  }

  if (usableWidth < Math.max(SPLIT_PAGE_MIN_WIDTH, SPLIT_PAGE_PANE_MIN_WIDTH * 2 + 1)) {
    return singleResult;
  }

  const gap = 1;
  const available = Math.max(SPLIT_PAGE_PANE_MIN_WIDTH * 2, usableWidth - gap);
  const leadingWidth = Math.round(available * 0.5);
  const trailingWidth = Math.max(SPLIT_PAGE_PANE_MIN_WIDTH, available - leadingWidth);

  return {
    mode: "split",
    contentWidth: usableWidth,
    leadingWidth,
    gap,
    trailingWidth,
    alignedToHinge: false,
    horizontalSafeInsetLeft: safeLeft,
    horizontalSafeInsetRight: safeRight,
  };
}
