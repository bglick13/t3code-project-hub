import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { ResizablePane } from "~/components/ResizablePane";
import { cn } from "~/lib/utils";

const MIN_WIDTH = 160;
const MAX_WIDTH = 560;
const FILE_CONTENT_MIN_WIDTH = 256;

/** A persisted, resizable file-tree column; fills the row when resizing is disabled.
 * Callers can retain a responsive initial width via defaultWidthFraction (a fraction of the row),
 * and use a separate saved width, minimum and resize label. A chosen width overrides the default.
 */
export function FileExplorerPane({
  resizable,
  children,
  storageKey = "t3code.fileExplorerWidth",
  defaultWidth = 256,
  defaultWidthFraction,
  minWidth = MIN_WIDTH,
  resizeLabel,
}: {
  resizable: boolean;
  children: ReactNode;
  storageKey?: string;
  defaultWidth?: number;
  defaultWidthFraction?: number;
  minWidth?: number;
  resizeLabel?: string;
}) {
  const gt = useGT();
  return (
    <ResizablePane
      as="aside"
      aria-label={gt("File explorer")}
      resizable={resizable}
      storageKey={storageKey}
      edge="left"
      defaultWidth={defaultWidth}
      defaultWidthFraction={defaultWidthFraction}
      minWidth={minWidth}
      maxWidth={MAX_WIDTH}
      contentMinWidth={FILE_CONTENT_MIN_WIDTH}
      resizeLabel={resizeLabel ?? gt("Resize file explorer")}
      className={cn("flex bg-background", resizable && "border-l border-border/60")}
    >
      {children}
    </ResizablePane>
  );
}
