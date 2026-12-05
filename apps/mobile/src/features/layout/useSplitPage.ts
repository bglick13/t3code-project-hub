import { createContext, use } from "react";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { WindowHingeContext } from "../../native/window-hinge-context";
import { deriveSplitPage, type SplitPageLayout } from "./split-page";

export {
  SPLIT_PAGE_MIN_WIDTH,
  SPLIT_PAGE_PANE_MIN_WIDTH,
  deriveSplitPage,
  type DeriveSplitPageInput,
  type SplitPageLayout,
  type SplitPageMode,
} from "./split-page";

/** Shell-provided split-page geometry for JS-column layouts and first-frame fallbacks. */
export const SplitPageContext = createContext<SplitPageLayout | null>(null);

export interface UseSplitPageResult extends SplitPageLayout {
  readonly fontScale?: number;
}

/**
 * Returns the shell-owned single/split layout for a two-pane page (`pageRoute({ panes: "split" })`).
 * Feature screens consume this hook instead of reading window or native hinge metrics directly.
 */
export function useSplitPage(): UseSplitPageResult {
  const columnMetrics = useNativeColumnLayoutMetrics();
  const shellSplitPage = use(SplitPageContext);
  const nativeMetrics = useNativeLayoutMetrics();
  const windowDimensions = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const windowHinge = use(WindowHingeContext);

  // Inside an iOS 26 native column, columnMetrics is already measured in the column's own
  // coordinate space (post-SafeAreaView horizontal insets, with divisions already translated).
  if (columnMetrics !== null) {
    return {
      ...deriveSplitPage({
        width: columnMetrics.width,
        height: columnMetrics.height,
        nativeMetrics: columnMetrics,
      }),
      fontScale: windowDimensions.fontScale,
    };
  }

  if (shellSplitPage !== null) {
    return {
      ...shellSplitPage,
      fontScale: windowDimensions.fontScale,
    };
  }

  return {
    ...deriveSplitPage({
      width: nativeMetrics?.width ?? windowDimensions.width,
      height: nativeMetrics?.height ?? windowDimensions.height,
      safeAreaLeft: nativeMetrics?.safeArea.left ?? safeAreaInsets.left,
      safeAreaRight: nativeMetrics?.safeArea.right ?? safeAreaInsets.right,
      verticalDivision: windowHinge,
      nativeMetrics,
    }),
    fontScale: windowDimensions.fontScale,
  };
}
