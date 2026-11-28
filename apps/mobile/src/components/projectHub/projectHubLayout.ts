import type { ThreadId } from "@t3tools/contracts";

import type { NativeLayoutMetrics } from "../../lib/reserved-regions";

export type ProjectHubMobileTab = "overview" | "board" | "memory" | "artifacts";
export type ProjectHubCompactPane = "thread" | "hub";
export type ProjectHubLayoutMode = "compact" | "split";

/**
 * Generic wide-screen threshold for unfolded foldables (iPhone Duo / Android foldables) and iPads.
 * Native iPhone Duo portrait inner displays (669pt with `hasHinge: true`) also qualify via hinge metrics.
 */
export const PROJECT_HUB_SPLIT_MIN_WIDTH = 680;
export const PROJECT_HUB_DUO_HINGE_MIN_WIDTH = 600;
export const PROJECT_HUB_PANE_MIN_WIDTH = 280;

export interface ProjectHubDuoLayout {
  readonly mode: ProjectHubLayoutMode;
  readonly isSplitPane: boolean;
  readonly isDuoUnfolded: boolean;
  readonly alignedToHinge: boolean;
  readonly primaryPaneWidth: number | null;
  readonly companionPaneWidth: number | null;
  readonly dividerWidth: number;
  readonly horizontalSafeInsetLeft: number;
  readonly horizontalSafeInsetRight: number;
}

export function deriveProjectHubDuoLayout(input: {
  readonly width: number;
  readonly height: number;
  readonly safeAreaLeft?: number;
  readonly safeAreaRight?: number;
  readonly nativeMetrics?: NativeLayoutMetrics | null;
}): ProjectHubDuoLayout {
  const width = Number.isFinite(input.width) ? Math.max(0, input.width) : 0;
  const height = Number.isFinite(input.height) ? Math.max(0, input.height) : 0;
  const metrics = input.nativeMetrics ?? null;
  const safeLeft = Math.max(0, input.safeAreaLeft ?? metrics?.safeArea.left ?? 0);
  const safeRight = Math.max(0, input.safeAreaRight ?? metrics?.safeArea.right ?? 0);
  const usableWidth = Math.max(0, width - safeLeft - safeRight);

  const isDuoUnfolded =
    metrics !== null &&
    metrics.hasHinge === true &&
    metrics.horizontalSizeClass === "regular" &&
    usableWidth >= PROJECT_HUB_DUO_HINGE_MIN_WIDTH;

  const isWideViewport = usableWidth >= PROJECT_HUB_SPLIT_MIN_WIDTH;
  const isSplitPane = isDuoUnfolded || isWideViewport;

  if (!isSplitPane) {
    return {
      mode: "compact",
      isSplitPane: false,
      isDuoUnfolded: false,
      alignedToHinge: false,
      primaryPaneWidth: null,
      companionPaneWidth: null,
      dividerWidth: 0,
      horizontalSafeInsetLeft: safeLeft,
      horizontalSafeInsetRight: safeRight,
    };
  }

  const division = metrics?.reservedRegions.find(
    (region) =>
      region.kind === "division" &&
      region.height >= height / 2 &&
      region.x - safeLeft >= PROJECT_HUB_PANE_MIN_WIDTH &&
      width - region.x - region.width - safeRight >= PROJECT_HUB_PANE_MIN_WIDTH,
  );

  if (division) {
    const primaryPaneWidth = Math.round(division.x - safeLeft);
    const dividerWidth = Math.max(1, Math.round(division.width));
    const companionPaneWidth = Math.max(
      PROJECT_HUB_PANE_MIN_WIDTH,
      Math.round(width - division.x - division.width - safeRight),
    );
    return {
      mode: "split",
      isSplitPane: true,
      isDuoUnfolded,
      alignedToHinge: true,
      primaryPaneWidth,
      companionPaneWidth,
      dividerWidth,
      horizontalSafeInsetLeft: safeLeft,
      horizontalSafeInsetRight: safeRight,
    };
  }

  const dividerWidth = 1;
  const available = Math.max(PROJECT_HUB_PANE_MIN_WIDTH * 2, usableWidth - dividerWidth);
  const primaryPaneWidth = Math.round(available * 0.5);
  const companionPaneWidth = Math.max(PROJECT_HUB_PANE_MIN_WIDTH, available - primaryPaneWidth);

  return {
    mode: "split",
    isSplitPane: true,
    isDuoUnfolded,
    alignedToHinge: false,
    primaryPaneWidth,
    companionPaneWidth,
    dividerWidth,
    horizontalSafeInsetLeft: safeLeft,
    horizontalSafeInsetRight: safeRight,
  };
}

export interface ProjectHubViewState {
  readonly activeTab: ProjectHubMobileTab;
  readonly compactPane: ProjectHubCompactPane;
  readonly inspectedThreadId: ThreadId | null;
  readonly requestedArtifactId: string | null;
}

export function createInitialProjectHubViewState(input?: {
  readonly initialTab?: ProjectHubMobileTab;
  readonly initialCompactPane?: ProjectHubCompactPane;
}): ProjectHubViewState {
  return {
    activeTab: input?.initialTab ?? "overview",
    compactPane: input?.initialCompactPane ?? "hub",
    inspectedThreadId: null,
    requestedArtifactId: null,
  };
}

export function resolveActiveProjectHubThreadId(
  state: ProjectHubViewState,
  coordinatorThreadId: ThreadId | null,
): ThreadId | null {
  return state.inspectedThreadId ?? coordinatorThreadId;
}

export function selectHubTab(
  state: ProjectHubViewState,
  tab: ProjectHubMobileTab,
): ProjectHubViewState {
  return {
    ...state,
    activeTab: tab,
    compactPane: "hub",
  };
}

export function selectCompactPane(
  state: ProjectHubViewState,
  pane: ProjectHubCompactPane,
): ProjectHubViewState {
  return {
    ...state,
    compactPane: pane,
  };
}

/**
 * Selects a worker (or coordinator) thread from a Board card or link.
 * In unfolded split mode both panes remain visible and the primary thread pane updates in place;
 * in compact mode this also focuses the thread pane so the tap gives immediate feedback.
 */
export function selectHubThread(
  state: ProjectHubViewState,
  threadId: ThreadId,
  coordinatorThreadId: ThreadId | null,
  layoutMode: ProjectHubLayoutMode,
): ProjectHubViewState {
  const isCoordinator = coordinatorThreadId !== null && threadId === coordinatorThreadId;
  return {
    ...state,
    inspectedThreadId: isCoordinator ? null : threadId,
    compactPane: layoutMode === "compact" ? "thread" : state.compactPane,
  };
}

export function returnToCoordinatorThread(
  state: ProjectHubViewState,
  layoutMode: ProjectHubLayoutMode,
): ProjectHubViewState {
  return {
    ...state,
    inspectedThreadId: null,
    compactPane: layoutMode === "compact" ? "thread" : state.compactPane,
  };
}

export function openArtifactInHub(
  state: ProjectHubViewState,
  artifactId: string,
): ProjectHubViewState {
  return {
    ...state,
    activeTab: "artifacts",
    requestedArtifactId: artifactId,
    compactPane: "hub",
  };
}
