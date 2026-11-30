import { type CSSProperties, type ReactNode, useState } from "react";

import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

const KEYBOARD_STEP = 16;
/** A split whose divider could barely move is worse than stacking the panes. */
export const SPLIT_MIN_TRAVEL = 48;

/** Whether a flex row fits both panes at their minimums with room left to resize.
 * Splits key off the measured row, not the viewport, so an open sidebar or a narrow parent
 * pane stacks or swaps the panes instead of squeezing one below its minimum.
 */
export function useSplitFits(requiredWidth: number): {
  readonly fits: boolean;
  readonly observeRow: (row: HTMLElement | null) => (() => void) | undefined;
} {
  const [fits, setFits] = useState(true);
  return {
    fits,
    observeRow: (row) => {
      if (!row) return;
      const measure = () => setFits(row.clientWidth >= requiredWidth + SPLIT_MIN_TRAVEL);
      measure();
      return observeResize(row, measure);
    },
  };
}

export interface ResizablePaneProps {
  readonly resizable: boolean;
  readonly children: ReactNode;
  readonly storageKey: string;
  /** Which side of the pane the drag handle sits on. */
  readonly edge: "left" | "right";
  readonly defaultWidth: number;
  /** Caps the default at this fraction of the row until the viewer picks a width. */
  readonly defaultWidthFraction?: number | undefined;
  readonly minWidth: number;
  readonly maxWidth: number;
  /** Row width kept free for the sibling content. */
  readonly contentMinWidth: number;
  readonly resizeLabel: string;
  readonly as?: "aside" | "div" | "section";
  readonly className?: string;
  readonly "aria-label"?: string;
}

/** A persisted, resizable column of a flex row; fills the row when resizing is disabled.
 * A chosen width overrides the (optionally row-relative) default.
 */
export function ResizablePane({
  resizable,
  children,
  storageKey,
  edge,
  defaultWidth,
  defaultWidthFraction,
  minWidth,
  maxWidth: maxWidthCap,
  contentMinWidth,
  resizeLabel,
  as: Element = "div",
  className,
  "aria-label": ariaLabel,
}: ResizablePaneProps) {
  const [maxWidth, setMaxWidth] = useState(maxWidthCap);
  const [responsiveDefaultWidth, setResponsiveDefaultWidth] = useState(defaultWidth);
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey,
    defaultWidth: responsiveDefaultWidth,
    minWidth,
    maxWidth,
    edge,
  });
  const growKey = edge === "left" ? "ArrowLeft" : "ArrowRight";
  const shrinkKey = edge === "left" ? "ArrowRight" : "ArrowLeft";

  return (
    <Element
      ref={(host: HTMLElement | null) => {
        const row = host?.parentElement;
        if (!row || !resizable) return;
        const measure = () => {
          const initialWidth = Math.max(
            minWidth,
            Math.min(defaultWidth, row.clientWidth * (defaultWidthFraction ?? 1)),
          );
          // A responsive default must not shrink to make room for the content reserve.
          const availableWidth = Math.max(
            row.clientWidth - contentMinWidth,
            defaultWidthFraction === undefined ? minWidth : initialWidth,
          );
          setMaxWidth(Math.max(minWidth, Math.min(maxWidthCap, availableWidth)));
          setResponsiveDefaultWidth(initialWidth);
        };
        measure();
        return observeResize(row, measure);
      }}
      aria-label={ariaLabel}
      className={cn("relative min-h-0 min-w-0", resizable ? "shrink-0" : "flex-1", className)}
      style={
        resizable
          ? ({
              [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
              width: `var(${RESIZABLE_WIDTH_PROPERTY})`,
            } as CSSProperties)
          : undefined
      }
    >
      {resizable ? (
        <RightPanelResizeHandle
          handlers={handlers}
          edge={edge}
          label={resizeLabel}
          tabIndex={0}
          aria-valuenow={width}
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            let nextWidth: number;
            switch (event.key) {
              case growKey:
                nextWidth = width + KEYBOARD_STEP;
                break;
              case shrinkKey:
                nextWidth = width - KEYBOARD_STEP;
                break;
              case "Home":
                nextWidth = minWidth;
                break;
              case "End":
                nextWidth = maxWidth;
                break;
              default:
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            setWidth(nextWidth);
          }}
        />
      ) : null}
      {children}
    </Element>
  );
}
