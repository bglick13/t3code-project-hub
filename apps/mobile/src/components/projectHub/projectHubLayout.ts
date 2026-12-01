import {
  clearSubmittedBoardComposerDraft,
  getBoardComposerDraft,
  getBoardComposerDraftKey,
  removeBoardSelectedLabel,
  toggleBoardSelectedLabel,
  updateBoardComposerDraft,
  type ProjectBoardComposerDraft,
  type ProjectBoardComposerDraftMap,
  type ProjectBoardTaskSort,
} from "@t3tools/client-runtime/project-hub-board-search";
import type {
  ProjectBoardPost,
  ProjectBoardPostKind,
  ProjectBoardTaskDisplayStatus,
  ThreadId,
} from "@t3tools/contracts";

import type { NativeLayoutMetrics } from "../../lib/reserved-regions";

export type ProjectHubMobileTab = "overview" | "board" | "memory" | "artifacts";
export type ProjectHubCompactPane = "thread" | "hub";
export type ProjectHubLayoutMode = "compact" | "split";
export type ProjectHubBoardView = "tasks" | "posts";
export type ProjectHubBoardStatusFilter = "all" | ProjectBoardTaskDisplayStatus;
export type ProjectHubBoardPostLookupNotice = "not_found" | "error";

export type BoardPostResolutionOutcome =
  | { readonly status: "found"; readonly post: ProjectBoardPost }
  | { readonly status: "not_found" }
  | { readonly status: "error" };

export interface ProjectHubDeepLinkParams {
  readonly tab?: string | undefined;
  readonly channelId?: string | undefined;
  readonly postId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly linkEventId?: number | string | undefined;
}

export interface ProjectHubBoardState {
  readonly boardView: ProjectHubBoardView;
  readonly selectedChannelId: string | null;
  readonly statusFilter: ProjectHubBoardStatusFilter;
  readonly searchQuery: string;
  readonly selectedLabels: ReadonlyArray<string>;
  readonly sortBy: ProjectBoardTaskSort;
  readonly focusedTaskId: string | null;
  readonly highlightedPostId: string | null;
  readonly highlightNonce: number;
  readonly pendingPostResolutionId: string | null;
  readonly pinnedPost: ProjectBoardPost | null;
  readonly postLookupNotice: ProjectHubBoardPostLookupNotice | null;
  readonly composerDrafts: ProjectBoardComposerDraftMap;
}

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

function finiteNonNegative(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

export function deriveProjectHubDuoLayout(input: {
  readonly width: number;
  readonly height: number;
  readonly containerWidth?: number | null;
  readonly containerHeight?: number | null;
  readonly containerOffsetX?: number | null;
  readonly safeAreaLeft?: number;
  readonly safeAreaRight?: number;
  readonly nativeMetrics?: NativeLayoutMetrics | null;
}): ProjectHubDuoLayout {
  const windowWidth = finiteNonNegative(input.width) ?? 0;
  const windowHeight = finiteNonNegative(input.height) ?? 0;
  const measuredContainerWidth =
    input.containerWidth !== null && input.containerWidth !== undefined
      ? finiteNonNegative(input.containerWidth)
      : null;
  const measuredContainerHeight =
    input.containerHeight !== null && input.containerHeight !== undefined
      ? finiteNonNegative(input.containerHeight)
      : null;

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

  const explicitOffsetX =
    input.containerOffsetX !== null && input.containerOffsetX !== undefined
      ? finiteNonNegative(input.containerOffsetX)
      : null;
  const effectiveOffsetX = explicitOffsetX ?? 0;

  const rawSafeLeft = Math.max(0, input.safeAreaLeft ?? metrics?.safeArea.left ?? 0);
  const rawSafeRight = Math.max(0, input.safeAreaRight ?? metrics?.safeArea.right ?? 0);
  const trailingWindowGap = hasContainerWidth
    ? Math.max(0, referenceWindowWidth - (effectiveOffsetX + effectiveWidth))
    : 0;
  const safeLeft = Math.max(0, rawSafeLeft - effectiveOffsetX);
  const safeRight = Math.max(0, rawSafeRight - trailingWindowGap);
  const usableWidth = Math.max(0, effectiveWidth - safeLeft - safeRight);

  const minSplitUsableWidth = PROJECT_HUB_PANE_MIN_WIDTH * 2 + 1;
  const isDuoUnfolded =
    metrics !== null &&
    metrics.hasHinge === true &&
    metrics.horizontalSizeClass === "regular" &&
    usableWidth >= Math.max(PROJECT_HUB_DUO_HINGE_MIN_WIDTH, minSplitUsableWidth);

  const isWideViewport = usableWidth >= Math.max(PROJECT_HUB_SPLIT_MIN_WIDTH, minSplitUsableWidth);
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

  const intersectingDivision = metrics?.reservedRegions.find((region) => {
    if (region.kind !== "division" || region.height < effectiveHeight / 2) return false;
    const localX = region.x - effectiveOffsetX;
    const localRight = localX + region.width;
    return localRight > safeLeft && localX < effectiveWidth - safeRight;
  });

  if (intersectingDivision) {
    const localHingeLeft = intersectingDivision.x - effectiveOffsetX;
    const localHingeRight = localHingeLeft + intersectingDivision.width;
    const hingeStart = Math.max(0, Math.floor(localHingeLeft - safeLeft));
    const hingeEnd = Math.min(usableWidth, Math.ceil(localHingeRight - safeLeft));
    const primaryPaneWidth = hingeStart;
    const dividerWidth = Math.max(1, hingeEnd - hingeStart);
    const companionPaneWidth = usableWidth - hingeStart - dividerWidth;
    if (
      primaryPaneWidth < PROJECT_HUB_PANE_MIN_WIDTH ||
      companionPaneWidth < PROJECT_HUB_PANE_MIN_WIDTH
    ) {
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

export function normalizeProjectHubMobileTab(
  value: string | undefined,
): ProjectHubMobileTab | null {
  switch (value) {
    case "overview":
    case "board":
    case "memory":
    case "artifacts":
      return value;
    default:
      return null;
  }
}

function nonEmptyParam(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function normalizeLinkEventId(value: number | string | undefined): string {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "";
}

export function buildProjectHubDeepLinkSignature(
  deepLink?: ProjectHubDeepLinkParams | null,
): string {
  return JSON.stringify([
    normalizeLinkEventId(deepLink?.linkEventId),
    deepLink?.tab ?? "",
    deepLink?.channelId ?? "",
    deepLink?.postId ?? "",
    deepLink?.taskId ?? "",
  ]);
}

export function createInitialProjectHubBoardState(
  deepLink?: ProjectHubDeepLinkParams | null,
): ProjectHubBoardState {
  const postId = nonEmptyParam(deepLink?.postId);
  const taskId = nonEmptyParam(deepLink?.taskId);
  return {
    boardView: postId !== null && taskId === null ? "posts" : "tasks",
    selectedChannelId: nonEmptyParam(deepLink?.channelId),
    statusFilter: "all",
    searchQuery: "",
    selectedLabels: [],
    sortBy: "priority",
    focusedTaskId: taskId,
    highlightedPostId: postId,
    highlightNonce: postId !== null ? 1 : 0,
    pendingPostResolutionId: postId,
    pinnedPost: null,
    postLookupNotice: null,
    composerDrafts: {},
  };
}

export function applyDeepLinkToBoardState(
  prev: ProjectHubBoardState,
  deepLink?: ProjectHubDeepLinkParams | null,
): ProjectHubBoardState {
  const channelId = nonEmptyParam(deepLink?.channelId);
  const taskId = nonEmptyParam(deepLink?.taskId);
  const postId = nonEmptyParam(deepLink?.postId);
  if (channelId === null && taskId === null && postId === null) {
    return prev;
  }
  const boardView: ProjectHubBoardView =
    taskId !== null ? "tasks" : postId !== null ? "posts" : prev.boardView;
  return {
    ...prev,
    boardView,
    selectedChannelId:
      channelId !== null ? channelId : taskId === null ? null : prev.selectedChannelId,
    statusFilter: "all",
    searchQuery: "",
    selectedLabels: [],
    focusedTaskId: taskId,
    highlightedPostId: postId,
    highlightNonce: postId !== null ? prev.highlightNonce + 1 : prev.highlightNonce,
    pendingPostResolutionId: postId,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function setBoardView(
  prev: ProjectHubBoardState,
  boardView: ProjectHubBoardView,
): ProjectHubBoardState {
  if (prev.boardView === boardView) {
    return prev;
  }
  return {
    ...prev,
    boardView,
    focusedTaskId: boardView === "posts" ? null : prev.focusedTaskId,
  };
}

export function setBoardTaskSort(
  prev: ProjectHubBoardState,
  sortBy: ProjectBoardTaskSort,
): ProjectHubBoardState {
  if (prev.sortBy === sortBy) {
    return prev;
  }
  return {
    ...prev,
    sortBy,
  };
}

export function setBoardSearchQuery(
  prev: ProjectHubBoardState,
  searchQuery: string,
): ProjectHubBoardState {
  if (prev.searchQuery === searchQuery) {
    return prev;
  }
  return {
    ...prev,
    searchQuery,
  };
}

export function toggleBoardLabelFilter(
  prev: ProjectHubBoardState,
  label: string,
): ProjectHubBoardState {
  const nextLabels = toggleBoardSelectedLabel(prev.selectedLabels, label);
  if (nextLabels === prev.selectedLabels) {
    return prev;
  }
  return {
    ...prev,
    selectedLabels: nextLabels,
  };
}

export function removeBoardLabelFilter(
  prev: ProjectHubBoardState,
  label: string,
): ProjectHubBoardState {
  const nextLabels = removeBoardSelectedLabel(prev.selectedLabels, label);
  if (nextLabels === prev.selectedLabels) {
    return prev;
  }
  return {
    ...prev,
    selectedLabels: nextLabels,
  };
}

export function clearBoardLabelFilters(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.selectedLabels.length === 0) {
    return prev;
  }
  return {
    ...prev,
    selectedLabels: [],
  };
}

export function getActiveBoardComposerDraftKey(state: ProjectHubBoardState): string {
  return getBoardComposerDraftKey({
    focusedTaskId: state.boardView === "tasks" ? state.focusedTaskId : null,
    selectedChannelId: state.selectedChannelId,
  });
}

export function getActiveBoardComposerDraft(
  state: ProjectHubBoardState,
): ProjectBoardComposerDraft {
  return getBoardComposerDraft(state.composerDrafts, getActiveBoardComposerDraftKey(state));
}

export function setBoardComposerBody(
  prev: ProjectHubBoardState,
  body: string,
  draftKey = getActiveBoardComposerDraftKey(prev),
): ProjectHubBoardState {
  const nextDrafts = updateBoardComposerDraft(prev.composerDrafts, draftKey, (current) => ({
    ...current,
    body,
  }));
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function setBoardComposerKind(
  prev: ProjectHubBoardState,
  kind: ProjectBoardPostKind,
  draftKey = getActiveBoardComposerDraftKey(prev),
): ProjectHubBoardState {
  const nextDrafts = updateBoardComposerDraft(prev.composerDrafts, draftKey, (current) => ({
    ...current,
    kind,
  }));
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function insertBoardComposerCoordinatorMention(
  prev: ProjectHubBoardState,
  draftKey = getActiveBoardComposerDraftKey(prev),
): ProjectHubBoardState {
  const nextDrafts = updateBoardComposerDraft(prev.composerDrafts, draftKey, (current) => {
    if (current.body.includes("@coordinator")) return current;
    const trimmed = current.body.trimStart();
    return {
      ...current,
      body: trimmed.length === 0 ? "@coordinator " : `@coordinator ${current.body}`,
    };
  });
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function clearSubmittedBoardComposer(
  prev: ProjectHubBoardState,
  draftKey: string,
  submittedDraft: ProjectBoardComposerDraft,
): ProjectHubBoardState {
  const nextDrafts = clearSubmittedBoardComposerDraft(
    prev.composerDrafts,
    draftKey,
    submittedDraft,
  );
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function clearBoardFilters(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.boardView === "posts") {
    if (prev.searchQuery === "" && prev.selectedChannelId === null) {
      return prev;
    }
    return {
      ...prev,
      searchQuery: "",
      selectedChannelId: null,
      focusedTaskId: null,
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    };
  }
  if (prev.searchQuery === "" && prev.statusFilter === "all" && prev.selectedLabels.length === 0) {
    return prev;
  }
  return {
    ...prev,
    searchQuery: "",
    statusFilter: "all",
    selectedLabels: [],
  };
}

export function selectBoardChannel(
  prev: ProjectHubBoardState,
  channelId: string | null,
): ProjectHubBoardState {
  return {
    ...prev,
    selectedChannelId: channelId,
    focusedTaskId: null,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function toggleBoardTaskFocus(
  prev: ProjectHubBoardState,
  taskId: string,
): ProjectHubBoardState {
  return {
    ...prev,
    boardView: "tasks",
    focusedTaskId: prev.focusedTaskId === taskId ? null : taskId,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function openBoardTaskDetail(
  prev: ProjectHubBoardState,
  taskId: string,
): ProjectHubBoardState {
  return {
    ...prev,
    boardView: "tasks",
    focusedTaskId: taskId,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function clearBoardTaskFocus(prev: ProjectHubBoardState): ProjectHubBoardState {
  return {
    ...prev,
    focusedTaskId: null,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function clearBoardHighlight(prev: ProjectHubBoardState): ProjectHubBoardState {
  return {
    ...prev,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function dismissBoardPostNotice(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.postLookupNotice === null) {
    return prev;
  }
  return {
    ...prev,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function retryBoardPostResolution(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.highlightedPostId === null) {
    return prev;
  }
  return {
    ...prev,
    highlightNonce: prev.highlightNonce + 1,
    pendingPostResolutionId: prev.highlightedPostId,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function completeBoardPostResolution(
  prev: ProjectHubBoardState,
  postId: string,
  outcome: BoardPostResolutionOutcome,
  expectedHighlightNonce?: number,
): ProjectHubBoardState {
  if (prev.pendingPostResolutionId !== postId) {
    return prev;
  }
  if (expectedHighlightNonce !== undefined && prev.highlightNonce !== expectedHighlightNonce) {
    return prev;
  }
  if (outcome.status === "found") {
    return {
      ...prev,
      selectedChannelId:
        prev.selectedChannelId === null && prev.focusedTaskId === null
          ? outcome.post.channelId
          : prev.selectedChannelId,
      pendingPostResolutionId: null,
      pinnedPost: outcome.post,
      postLookupNotice: null,
    };
  }
  return {
    ...prev,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: outcome.status,
  };
}

export function createInitialProjectHubViewState(input?: {
  readonly initialTab?: ProjectHubMobileTab;
  readonly initialCompactPane?: ProjectHubCompactPane;
  readonly deepLink?: ProjectHubDeepLinkParams | null;
}): ProjectHubViewState {
  const deepLinkTab = normalizeProjectHubMobileTab(input?.deepLink?.tab);
  const hasBoardDeepLink =
    nonEmptyParam(input?.deepLink?.channelId) !== null ||
    nonEmptyParam(input?.deepLink?.postId) !== null ||
    nonEmptyParam(input?.deepLink?.taskId) !== null;
  const activeTab = deepLinkTab ?? (hasBoardDeepLink ? "board" : (input?.initialTab ?? "overview"));

  return {
    activeTab,
    compactPane: input?.initialCompactPane ?? "hub",
    inspectedThreadId: null,
    requestedArtifactId: null,
  };
}

export function applyDeepLinkToViewState(
  prev: ProjectHubViewState,
  deepLink?: ProjectHubDeepLinkParams | null,
): ProjectHubViewState {
  const deepLinkTab = normalizeProjectHubMobileTab(deepLink?.tab);
  const hasBoardDeepLink =
    nonEmptyParam(deepLink?.channelId) !== null ||
    nonEmptyParam(deepLink?.postId) !== null ||
    nonEmptyParam(deepLink?.taskId) !== null;
  if (deepLinkTab === null && !hasBoardDeepLink) {
    return prev;
  }
  return {
    ...prev,
    activeTab: deepLinkTab ?? "board",
    compactPane: "hub",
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
