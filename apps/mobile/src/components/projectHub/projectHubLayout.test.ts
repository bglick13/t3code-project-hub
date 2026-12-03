import { filterProjectHubBoard } from "@t3tools/client-runtime/project-hub-board-search";
import {
  ProjectId,
  ThreadId,
  type ProjectBoardPost,
  type ProjectBoardTask,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_HUB_SPLIT_MIN_WIDTH,
  applyDeepLinkToBoardState,
  applyDeepLinkToViewState,
  buildProjectHubDeepLinkSignature,
  clearBoardFilters,
  clearBoardHighlight,
  clearBoardLabelFilters,
  clearBoardTaskFocus,
  clearSubmittedBoardComposer,
  completeBoardPostResolution,
  createInitialProjectHubBoardState,
  createInitialProjectHubViewState,
  deriveProjectHubDuoLayout,
  dismissBoardPostNotice,
  getActiveBoardComposerDraft,
  getActiveBoardComposerDraftKey,
  insertBoardComposerCoordinatorMention,
  openArtifactInHub,
  openBoardTaskDetail,
  removeBoardLabelFilter,
  resolveActiveProjectHubThreadId,
  retryBoardPostResolution,
  returnToCoordinatorThread,
  selectBoardChannel,
  selectCompactPane,
  selectHubTab,
  selectHubThread,
  setBoardComposerBody,
  setBoardComposerKind,
  setBoardSearchQuery,
  setBoardTaskSort,
  setBoardView,
  toggleBoardLabelFilter,
  toggleBoardTaskFocus,
} from "./projectHubLayout";
import { resolveScopedBoardPosts } from "./projectHubRequestState";

function makeBoardPost(
  overrides: Partial<ProjectBoardPost> & { readonly id: string; readonly channelId: string },
): ProjectBoardPost {
  return {
    projectId: ProjectId.make("project-1"),
    taskId: null,
    authorKind: "user",
    authorThreadId: null,
    authorLabel: "User",
    kind: "note",
    body: "Archived deep-linked post",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-01-15T10:00:00.000Z",
    ...overrides,
  };
}

describe("deriveProjectHubDuoLayout", () => {
  it("uses compact single-pane mode on folded phones", () => {
    const foldedPhone = deriveProjectHubDuoLayout({ width: 390, height: 844 });
    expect(foldedPhone).toEqual({
      mode: "compact",
      isSplitPane: false,
      isDuoUnfolded: false,
      alignedToHinge: false,
      primaryPaneWidth: null,
      companionPaneWidth: null,
      dividerWidth: 0,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    const foldedDuo = deriveProjectHubDuoLayout({
      width: 390,
      height: 844,
      nativeMetrics: {
        width: 390,
        height: 844,
        hasHinge: true,
        horizontalSizeClass: "compact",
        verticalBarEdge: "none",
        safeArea: { top: 47, bottom: 34, left: 0, right: 0 },
        reservedRegions: [],
      },
    });
    expect(foldedDuo.mode).toBe("compact");
    expect(foldedDuo.isDuoUnfolded).toBe(false);
  });

  it("switches to split-pane mode at the wide breakpoint and subtracts horizontal safe areas", () => {
    expect(
      deriveProjectHubDuoLayout({ width: PROJECT_HUB_SPLIT_MIN_WIDTH - 1, height: 900 }).mode,
    ).toBe("compact");

    const wide = deriveProjectHubDuoLayout({ width: PROJECT_HUB_SPLIT_MIN_WIDTH, height: 900 });
    expect(wide.mode).toBe("split");
    expect(wide.isSplitPane).toBe(true);
    expect(wide.alignedToHinge).toBe(false);
    expect(wide.dividerWidth).toBe(1);
    expect(wide.primaryPaneWidth).toBe(340);
    expect(wide.companionPaneWidth).toBe(339);

    const safeAreaNarrowed = deriveProjectHubDuoLayout({
      width: 700,
      height: 900,
      safeAreaLeft: 20,
      safeAreaRight: 20,
    });
    expect(safeAreaNarrowed.mode).toBe("compact");
  });

  it("enables split-pane mode for unfolded iPhone Duo portrait and landscape inner displays", () => {
    const portraitDuo = deriveProjectHubDuoLayout({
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
    expect(portraitDuo.mode).toBe("split");
    expect(portraitDuo.isDuoUnfolded).toBe(true);
    expect(portraitDuo.primaryPaneWidth).toBe(334);
    expect(portraitDuo.companionPaneWidth).toBe(334);

    const landscapeDuo = deriveProjectHubDuoLayout({
      width: 951,
      height: 669,
      nativeMetrics: {
        width: 951,
        height: 669,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "left",
        safeArea: { top: 24, bottom: 20, left: 76, right: 0 },
        reservedRegions: [],
      },
    });
    expect(landscapeDuo.mode).toBe("split");
    expect(landscapeDuo.isDuoUnfolded).toBe(true);
    expect(landscapeDuo.horizontalSafeInsetLeft).toBe(76);
    expect(landscapeDuo.primaryPaneWidth).toBe(437);
    expect(landscapeDuo.companionPaneWidth).toBe(437);
  });

  it("sizes split vs compact from actual container width in an iPad workspace column", () => {
    // 820pt iPad with a 280pt sidebar leaves a 540pt Hub column: must fall back to compact
    // rather than computing 410pt + 129pt panes from the 820pt window width.
    const ipadWithSidebar = deriveProjectHubDuoLayout({
      width: 820,
      height: 1180,
      containerWidth: 540,
      containerHeight: 1100,
    });
    expect(ipadWithSidebar.mode).toBe("compact");
    expect(ipadWithSidebar.isSplitPane).toBe(false);
    expect(ipadWithSidebar.primaryPaneWidth).toBeNull();
    expect(ipadWithSidebar.companionPaneWidth).toBeNull();

    // 1180pt iPad with a 320pt sidebar leaves an 860pt Hub column: splits within 860pt.
    const wideIpadWithSidebar = deriveProjectHubDuoLayout({
      width: 1180,
      height: 820,
      containerWidth: 860,
      containerHeight: 760,
    });
    expect(wideIpadWithSidebar.mode).toBe("split");
    expect(wideIpadWithSidebar.isSplitPane).toBe(true);
    expect(wideIpadWithSidebar.primaryPaneWidth).toBe(430);
    expect(wideIpadWithSidebar.companionPaneWidth).toBe(429);
    expect(
      (wideIpadWithSidebar.primaryPaneWidth ?? 0) +
        wideIpadWithSidebar.dividerWidth +
        (wideIpadWithSidebar.companionPaneWidth ?? 0),
    ).toBe(860);
  });

  it("aligns the primary and companion panes around a vertical Duo hinge division and maps window coordinates into container space", () => {
    const hinged = deriveProjectHubDuoLayout({
      width: 960,
      height: 700,
      nativeMetrics: {
        width: 960,
        height: 700,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "none",
        safeArea: { top: 24, bottom: 20, left: 10, right: 10 },
        reservedRegions: [{ kind: "division", x: 470, y: 0, width: 20, height: 700 }],
      },
    });

    expect(hinged).toMatchObject({
      mode: "split",
      isSplitPane: true,
      isDuoUnfolded: true,
      alignedToHinge: true,
      primaryPaneWidth: 460,
      dividerWidth: 20,
      companionPaneWidth: 460,
      horizontalSafeInsetLeft: 10,
      horizontalSafeInsetRight: 10,
    });

    // Container starts at x=120 inside a 960pt window (width 720pt): hinge at x=470 maps to
    // local x=350, leaving 350pt left and 350pt right (both >= 280pt).
    const insetHinged = deriveProjectHubDuoLayout({
      width: 960,
      height: 700,
      containerWidth: 720,
      containerHeight: 700,
      containerOffsetX: 120,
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
    expect(insetHinged).toMatchObject({
      mode: "split",
      alignedToHinge: true,
      primaryPaneWidth: 350,
      dividerWidth: 20,
      companionPaneWidth: 350,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    // 80pt right inset with measured containerOffsetX=0: container spans window [0..880] inside a
    // 960pt window, so the 80pt right inset is already outside the container and must NOT be
    // double-counted; the split divider aligns pixel-accurately with the hinge at x=470..490.
    const rightInsetHinged = deriveProjectHubDuoLayout({
      width: 960,
      height: 700,
      containerWidth: 880,
      containerHeight: 700,
      containerOffsetX: 0,
      safeAreaRight: 80,
      nativeMetrics: {
        width: 960,
        height: 700,
        hasHinge: true,
        horizontalSizeClass: "regular",
        verticalBarEdge: "right",
        safeArea: { top: 24, bottom: 20, left: 0, right: 80 },
        reservedRegions: [{ kind: "division", x: 470, y: 0, width: 20, height: 700 }],
      },
    });
    expect(rightInsetHinged).toMatchObject({
      mode: "split",
      isSplitPane: true,
      isDuoUnfolded: true,
      alignedToHinge: true,
      primaryPaneWidth: 470,
      dividerWidth: 20,
      companionPaneWidth: 390,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });

    // Intersecting hinge leaving the left side < 280pt (container x=280..960, hinge at local x=190):
    // must fall back to compact mode instead of splitting across the physical hinge.
    const hingeTooCloseToLeft = deriveProjectHubDuoLayout({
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
    expect(hingeTooCloseToLeft).toMatchObject({
      mode: "compact",
      isSplitPane: false,
      isDuoUnfolded: false,
      alignedToHinge: false,
      primaryPaneWidth: null,
      companionPaneWidth: null,
      dividerWidth: 0,
    });

    // Intersecting hinge leaving the right side < 280pt (container x=0..680, hinge at local x=470..490,
    // right side = 190pt): must also fall back to compact mode.
    const hingeTooCloseToRight = deriveProjectHubDuoLayout({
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
    expect(hingeTooCloseToRight).toMatchObject({
      mode: "compact",
      isSplitPane: false,
      isDuoUnfolded: false,
      alignedToHinge: false,
      primaryPaneWidth: null,
      companionPaneWidth: null,
      dividerWidth: 0,
    });
  });

  it("snaps fractional Duo hinge bounds outward so the divider fully covers the physical hinge without drifting", () => {
    // Physical hinge spans [470.6, 490.2] (width 19.6pt) inside a 960pt container.
    // Snapping left with floor (470) and right with ceil (491) gives primary=470, divider=21,
    // companion=469 (sum=960) and divider [470..491] completely covers [470.6..490.2].
    const fractionalHinged = deriveProjectHubDuoLayout({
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
    expect(fractionalHinged).toMatchObject({
      mode: "split",
      isSplitPane: true,
      isDuoUnfolded: true,
      alignedToHinge: true,
      primaryPaneWidth: 470,
      dividerWidth: 21,
      companionPaneWidth: 469,
      horizontalSafeInsetLeft: 0,
      horizontalSafeInsetRight: 0,
    });
    const dividerStart = fractionalHinged.primaryPaneWidth!;
    const dividerEnd = dividerStart + fractionalHinged.dividerWidth;
    expect(dividerStart).toBeLessThanOrEqual(470.6);
    expect(dividerEnd).toBeGreaterThanOrEqual(490.2);
    expect(
      fractionalHinged.primaryPaneWidth! +
        fractionalHinged.dividerWidth +
        fractionalHinged.companionPaneWidth!,
    ).toBe(960);

    // Fractional hinge whose outward-snapped edge leaves right pane < 280pt falls back to compact.
    const fractionalTooNarrow = deriveProjectHubDuoLayout({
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
    expect(fractionalTooNarrow.mode).toBe("compact");
    expect(fractionalTooNarrow.isSplitPane).toBe(false);
  });
});

describe("ProjectHubViewState and deep-link transitions", () => {
  const coordinatorId = ThreadId.make("thread-coordinator");
  const workerId = ThreadId.make("thread-worker-1");

  it("preserves active tab and inspected worker thread across compact/split transitions", () => {
    let state = createInitialProjectHubViewState();
    expect(resolveActiveProjectHubThreadId(state, coordinatorId)).toBe(coordinatorId);

    state = selectHubTab(state, "board");
    expect(state.activeTab).toBe("board");
    expect(state.compactPane).toBe("hub");

    // Tapping a worker thread in unfolded split mode updates the primary pane without changing compactPane.
    state = selectHubThread(state, workerId, coordinatorId, "split");
    expect(state.inspectedThreadId).toBe(workerId);
    expect(resolveActiveProjectHubThreadId(state, coordinatorId)).toBe(workerId);
    expect(state.compactPane).toBe("hub");

    // Switching to compact mode and tapping a worker thread focuses the thread pane immediately.
    state = selectHubThread(state, workerId, coordinatorId, "compact");
    expect(state.compactPane).toBe("thread");
    expect(state.activeTab).toBe("board");

    // Returning to coordinator clears the worker override.
    state = returnToCoordinatorThread(state, "compact");
    expect(state.inspectedThreadId).toBeNull();
    expect(resolveActiveProjectHubThreadId(state, coordinatorId)).toBe(coordinatorId);
    expect(state.compactPane).toBe("thread");

    // Opening an artifact switches to the artifacts tab and focuses the hub pane.
    state = openArtifactInHub(state, "artifact-42");
    expect(state).toMatchObject({
      activeTab: "artifacts",
      requestedArtifactId: "artifact-42",
      compactPane: "hub",
    });

    state = selectCompactPane(state, "thread");
    expect(state.compactPane).toBe("thread");
    expect(state.activeTab).toBe("artifacts");
    expect(state.requestedArtifactId).toBe("artifact-42");
  });

  it("initializes and applies Board deep links while preserving unsent drafts", () => {
    const viewState = createInitialProjectHubViewState({
      deepLink: { channelId: "chan-release", postId: "post-99" },
    });
    expect(viewState.activeTab).toBe("board");
    expect(viewState.compactPane).toBe("hub");

    let boardState = createInitialProjectHubBoardState({
      channelId: "chan-release",
      postId: "post-99",
    });
    expect(boardState).toMatchObject({
      selectedChannelId: "chan-release",
      focusedTaskId: null,
      highlightedPostId: "post-99",
    });
    expect(getActiveBoardComposerDraft(boardState)).toEqual({ body: "", kind: "note" });

    boardState = setBoardComposerBody(boardState, "Draft update @coordinator");
    expect(getActiveBoardComposerDraftKey(boardState)).toBe("channel:chan-release");

    const updatedBoard = applyDeepLinkToBoardState(boardState, {
      taskId: "task-7",
      postId: "post-104",
    });
    expect(updatedBoard).toMatchObject({
      selectedChannelId: "chan-release",
      focusedTaskId: "task-7",
      highlightedPostId: "post-104",
    });
    // Destination-keyed drafts do not bleed from #release into task-7, while #release's draft stays stored.
    expect(getActiveBoardComposerDraftKey(updatedBoard)).toBe("task:task-7");
    expect(getActiveBoardComposerDraft(updatedBoard)).toEqual({ body: "", kind: "note" });
    expect(updatedBoard.composerDrafts["channel:chan-release"]?.body).toBe(
      "Draft update @coordinator",
    );

    const updatedView = applyDeepLinkToViewState(
      { ...viewState, activeTab: "memory", compactPane: "thread" },
      { taskId: "task-7" },
    );
    expect(updatedView.activeTab).toBe("board");
    expect(updatedView.compactPane).toBe("hub");

    // Navigating to a channelId deep link while a previous taskId filter is active clears the
    // stale task filter so the target channel is not hidden, and preserves stored drafts.
    const switchedChannel = applyDeepLinkToBoardState(updatedBoard, {
      channelId: "chan-decisions",
      postId: "post-201",
    });
    expect(switchedChannel).toMatchObject({
      selectedChannelId: "chan-decisions",
      focusedTaskId: null,
      highlightedPostId: "post-201",
    });
    expect(switchedChannel.composerDrafts["channel:chan-release"]?.body).toBe(
      "Draft update @coordinator",
    );

    // Navigating to a postId-only deep link while a task filter is active clears both stale
    // task and channel filters so the target post can be resolved and highlighted.
    const postOnlyFromTask = applyDeepLinkToBoardState(updatedBoard, {
      postId: "post-305",
    });
    expect(postOnlyFromTask).toMatchObject({
      selectedChannelId: null,
      focusedTaskId: null,
      highlightedPostId: "post-305",
      pendingPostResolutionId: "post-305",
    });
    expect(postOnlyFromTask.composerDrafts["channel:chan-release"]?.body).toBe(
      "Draft update @coordinator",
    );
  });

  it("clears highlight and pending deep-link resolution when switching to All, another channel, or task filters", () => {
    const resolvedPost = makeBoardPost({ id: "post-99", channelId: "chan-decisions" });
    const inflightPost = makeBoardPost({ id: "post-inflight", channelId: "chan-decisions" });

    // 1. postId-only deep link arms pendingPostResolutionId and auto-selects the resolved channel once.
    let boardState = createInitialProjectHubBoardState({ postId: "post-99" });
    expect(boardState).toMatchObject({
      selectedChannelId: null,
      focusedTaskId: null,
      highlightedPostId: "post-99",
      pendingPostResolutionId: "post-99",
      pinnedPost: null,
      postLookupNotice: null,
    });

    boardState = completeBoardPostResolution(boardState, "post-99", {
      status: "found",
      post: resolvedPost,
    });
    expect(boardState).toMatchObject({
      selectedChannelId: "chan-decisions",
      highlightedPostId: "post-99",
      pendingPostResolutionId: null,
      pinnedPost: resolvedPost,
      postLookupNotice: null,
    });

    // 2. Tapping "All" clears highlightedPostId, pendingPostResolutionId, pinnedPost, and notice
    // so the linked channel is never re-opened.
    const allChannelState = selectBoardChannel(boardState, null);
    expect(allChannelState).toMatchObject({
      selectedChannelId: null,
      focusedTaskId: null,
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });
    expect(
      completeBoardPostResolution(allChannelState, "post-99", {
        status: "found",
        post: resolvedPost,
      }),
    ).toEqual(allChannelState);

    // 3. Switching to another channel or toggling/clearing a task filter also clears highlight & pending target.
    const switchedChannelState = selectBoardChannel(boardState, "chan-reviews");
    expect(switchedChannelState).toMatchObject({
      selectedChannelId: "chan-reviews",
      focusedTaskId: null,
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });

    const focusedTaskState = toggleBoardTaskFocus(boardState, "task-7");
    expect(focusedTaskState).toMatchObject({
      focusedTaskId: "task-7",
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });

    const clearedTaskState = clearBoardTaskFocus({
      ...focusedTaskState,
      highlightedPostId: "post-104",
      pendingPostResolutionId: "post-104",
      pinnedPost: resolvedPost,
      postLookupNotice: "error",
    });
    expect(clearedTaskState).toMatchObject({
      focusedTaskId: null,
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });

    // 4. Tapping "All" while resolution is still in flight cancels it so a late completion is ignored.
    const pendingState = createInitialProjectHubBoardState({ postId: "post-inflight" });
    const navigatedAway = selectBoardChannel(pendingState, null);
    expect(navigatedAway.pendingPostResolutionId).toBeNull();
    expect(
      completeBoardPostResolution(navigatedAway, "post-inflight", {
        status: "found",
        post: inflightPost,
      }),
    ).toEqual(navigatedAway);

    // 5. Retry re-arms pending resolution and clears the error notice; clearBoardHighlight dismisses it.
    const erroredState = completeBoardPostResolution(pendingState, "post-inflight", {
      status: "error",
    });
    expect(erroredState).toMatchObject({
      highlightedPostId: "post-inflight",
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: "error",
    });
    const retriedState = retryBoardPostResolution(erroredState);
    expect(retriedState).toMatchObject({
      pendingPostResolutionId: "post-inflight",
      pinnedPost: null,
      postLookupNotice: null,
    });
    expect(clearBoardHighlight(retriedState)).toMatchObject({
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });
  });

  it("retains pinnedPost and postLookupNotice inside lifted boardState across Board -> Overview -> Board tab switches and clears them cleanly", () => {
    const ancientPost = makeBoardPost({
      id: "post-older-than-500",
      channelId: "chan-decisions",
    });

    // 1. Found historical post persists inside ProjectHubBoardState after Board -> Overview -> Board.
    let viewState = createInitialProjectHubViewState({
      deepLink: { postId: "post-older-than-500" },
    });
    let boardState = createInitialProjectHubBoardState({ postId: "post-older-than-500" });
    boardState = completeBoardPostResolution(boardState, "post-older-than-500", {
      status: "found",
      post: ancientPost,
    });

    viewState = selectHubTab(viewState, "overview");
    expect(viewState.activeTab).toBe("overview");
    viewState = selectHubTab(viewState, "board");
    expect(viewState.activeTab).toBe("board");

    expect(boardState).toMatchObject({
      selectedChannelId: "chan-decisions",
      highlightedPostId: "post-older-than-500",
      pendingPostResolutionId: null,
      pinnedPost: ancientPost,
      postLookupNotice: null,
    });

    // dismissBoardPostNotice is a no-op when there is no lookup notice (preserves found pinnedPost).
    expect(dismissBoardPostNotice(boardState)).toEqual(boardState);

    // Clearing pinnedPost on "All", channel switch, or a new deep link.
    expect(selectBoardChannel(boardState, null).pinnedPost).toBeNull();
    expect(selectBoardChannel(boardState, "chan-reviews").pinnedPost).toBeNull();
    const replacedByDeepLink = applyDeepLinkToBoardState(boardState, {
      postId: "post-next",
    });
    expect(replacedByDeepLink).toMatchObject({
      selectedChannelId: null,
      highlightedPostId: "post-next",
      pendingPostResolutionId: "post-next",
      pinnedPost: null,
      postLookupNotice: null,
    });

    // 2. Completed "not_found" notice survives Board -> Overview -> Board and clears on Dismiss,
    // "All", channel switch, or a new deep link.
    let notFoundState = createInitialProjectHubBoardState({ postId: "post-deleted" });
    notFoundState = completeBoardPostResolution(notFoundState, "post-deleted", {
      status: "not_found",
    });
    viewState = selectHubTab(viewState, "overview");
    viewState = selectHubTab(viewState, "board");

    expect(notFoundState).toMatchObject({
      highlightedPostId: "post-deleted",
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: "not_found",
    });
    expect(dismissBoardPostNotice(notFoundState)).toMatchObject({
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });
    expect(selectBoardChannel(notFoundState, null)).toMatchObject({
      selectedChannelId: null,
      highlightedPostId: null,
      postLookupNotice: null,
    });
    expect(selectBoardChannel(notFoundState, "chan-reviews")).toMatchObject({
      selectedChannelId: "chan-reviews",
      highlightedPostId: null,
      postLookupNotice: null,
    });
    expect(applyDeepLinkToBoardState(notFoundState, { channelId: "chan-general" })).toMatchObject({
      selectedChannelId: "chan-general",
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });

    // 3. Completed "error" notice survives Board -> Overview -> Board and clears on Retry or Dismiss.
    let errorState = createInitialProjectHubBoardState({ postId: "post-transient" });
    errorState = completeBoardPostResolution(errorState, "post-transient", { status: "error" });
    viewState = selectHubTab(viewState, "overview");
    viewState = selectHubTab(viewState, "board");

    expect(errorState).toMatchObject({
      highlightedPostId: "post-transient",
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: "error",
    });
    expect(retryBoardPostResolution(errorState)).toMatchObject({
      highlightedPostId: "post-transient",
      pendingPostResolutionId: "post-transient",
      pinnedPost: null,
      postLookupNotice: null,
    });
    expect(dismissBoardPostNotice(errorState)).toMatchObject({
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    });
  });

  it("treats reopening the identical Board post link after selecting All as a distinct navigation event while preserving unsent drafts", () => {
    const resolvedPost = makeBoardPost({ id: "post-99", channelId: "chan-decisions" });
    const firstLink = {
      tab: "board",
      channelId: "chan-decisions",
      postId: "post-99",
      linkEventId: 1,
    } as const;
    const reopenedIdenticalLink = {
      tab: "board",
      channelId: "chan-decisions",
      postId: "post-99",
      linkEventId: 2,
    } as const;

    // 1. First open applies tab/channel/highlight/pending lookup and stamps highlightNonce = 1.
    let syncedSig = buildProjectHubDeepLinkSignature(firstLink);
    let viewState = createInitialProjectHubViewState({ deepLink: firstLink });
    let boardState = createInitialProjectHubBoardState(firstLink);
    expect(viewState).toMatchObject({ activeTab: "board", compactPane: "hub" });
    expect(boardState).toMatchObject({
      selectedChannelId: "chan-decisions",
      highlightedPostId: "post-99",
      highlightNonce: 1,
      pendingPostResolutionId: "post-99",
    });

    boardState = completeBoardPostResolution(
      boardState,
      "post-99",
      { status: "found", post: resolvedPost },
      boardState.highlightNonce,
    );
    expect(boardState).toMatchObject({
      selectedChannelId: "chan-decisions",
      highlightedPostId: "post-99",
      highlightNonce: 1,
      pendingPostResolutionId: null,
      pinnedPost: resolvedPost,
    });

    // User types a draft in #decisions, switches to Overview, switches back to Board, and taps "All".
    boardState = setBoardComposerBody(boardState, "Keep my unsent draft @coordinator");
    viewState = selectHubTab(viewState, "overview");
    viewState = selectCompactPane(viewState, "thread");
    boardState = selectBoardChannel(boardState, null);
    expect(boardState).toMatchObject({
      selectedChannelId: null,
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
    });
    // All channels gets a clean composer; #decisions's draft stays preserved in composerDrafts.
    expect(getActiveBoardComposerDraft(boardState).body).toBe("");
    expect(boardState.composerDrafts["channel:chan-decisions"]?.body).toBe(
      "Keep my unsent draft @coordinator",
    );

    // Without a new linkEventId, the signature is unchanged so switching tabs / selecting All
    // never re-triggers the prior deep link.
    expect(buildProjectHubDeepLinkSignature(firstLink)).toBe(syncedSig);

    // 2. Reopening the exact same link arrives with linkEventId = 2 -> signature changes and
    // reapplies tab, compact pane, channel, highlight, lookup, and increments highlightNonce
    // while restoring #decisions's unsent draft.
    const nextSig = buildProjectHubDeepLinkSignature(reopenedIdenticalLink);
    expect(nextSig).not.toBe(syncedSig);
    syncedSig = nextSig;
    viewState = applyDeepLinkToViewState(viewState, reopenedIdenticalLink);
    boardState = applyDeepLinkToBoardState(boardState, reopenedIdenticalLink);

    expect(viewState).toMatchObject({ activeTab: "board", compactPane: "hub" });
    expect(boardState).toMatchObject({
      selectedChannelId: "chan-decisions",
      focusedTaskId: null,
      highlightedPostId: "post-99",
      highlightNonce: 2,
      pendingPostResolutionId: "post-99",
      pinnedPost: null,
      postLookupNotice: null,
    });
    expect(getActiveBoardComposerDraft(boardState).body).toBe("Keep my unsent draft @coordinator");

    // A stale completion from highlightNonce 1 is ignored; highlightNonce 2 completes cleanly.
    expect(
      completeBoardPostResolution(
        boardState,
        "post-99",
        { status: "found", post: resolvedPost },
        1,
      ),
    ).toBe(boardState);
    boardState = completeBoardPostResolution(
      boardState,
      "post-99",
      { status: "found", post: resolvedPost },
      2,
    );
    expect(boardState).toMatchObject({
      selectedChannelId: "chan-decisions",
      highlightedPostId: "post-99",
      highlightNonce: 2,
      pendingPostResolutionId: null,
      pinnedPost: resolvedPost,
    });
    expect(getActiveBoardComposerDraft(boardState).body).toBe("Keep my unsent draft @coordinator");

    // 3. A bare ProjectHub navigation (no tab/channel/task/post params) with a new linkEventId
    // leaves existing view/board state and draft untouched.
    const bareNav = { linkEventId: 3 } as const;
    expect(buildProjectHubDeepLinkSignature(bareNav)).not.toBe(syncedSig);
    expect(applyDeepLinkToViewState(viewState, bareNav)).toBe(viewState);
    expect(applyDeepLinkToBoardState(boardState, bareNav)).toBe(boardState);
  });

  it("manages board view switching, faceted multi-label filters, sorting, linked posts, and deep-link resets", () => {
    const workerThreadId = ThreadId.make("worker-mobile-1");
    const tasks: ReadonlyArray<ProjectBoardTask> = [
      {
        id: "task-23",
        projectId: ProjectId.make("project-1"),
        channelId: "chan-general",
        seq: 23,
        title: "Mobile Board Search",
        description: "Filter tasks and channel posts instantaneously.",
        status: "claimed",
        priority: 80,
        labels: ["area=mobile", "ux-polish"],
        dependsOn: [],
        claimedByThreadId: workerThreadId,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: "2026-01-15T10:00:00.000Z",
        updatedAt: "2026-01-15T12:00:00.000Z",
        completedAt: null,
      },
      {
        id: "task-24",
        projectId: ProjectId.make("project-1"),
        channelId: "chan-general",
        seq: 24,
        title: "Sync iOS Notifications",
        description: "Keep foreground suppression accurate.",
        status: "ready",
        priority: 40,
        labels: ["area=ios"],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: "2026-01-15T10:00:00.000Z",
        updatedAt: "2026-01-15T10:00:00.000Z",
        completedAt: null,
      },
      {
        id: "task-10",
        projectId: ProjectId.make("project-1"),
        channelId: "chan-general",
        seq: 10,
        title: "Shipped Priority 1 Baseline",
        description: "Already completed.",
        status: "completed",
        priority: 1,
        labels: ["area=mobile"],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdAt: "2026-01-15T08:00:00.000Z",
        updatedAt: "2026-01-15T14:00:00.000Z",
        completedAt: "2026-01-15T14:00:00.000Z",
      },
    ];
    const posts: ReadonlyArray<ProjectBoardPost> = [
      makeBoardPost({
        id: "post-23",
        channelId: "chan-general",
        taskId: "task-23",
        authorLabel: "Mobile Worker",
        kind: "handoff",
        body: "Implemented SearchField and chip filters.",
        createdAt: "2026-01-15T11:00:00.000Z",
      }),
      makeBoardPost({
        id: "post-23-mention",
        channelId: "chan-general",
        taskId: null,
        authorLabel: "Coordinator",
        kind: "status",
        body: "Follow-up referencing task:#23 for parity.",
        mentions: ["task:#23"],
        createdAt: "2026-01-15T12:00:00.000Z",
      }),
      makeBoardPost({
        id: "post-24",
        channelId: "chan-general",
        taskId: "task-24",
        authorLabel: "Coordinator",
        kind: "note",
        body: "Check APNs entitlement before release.",
        createdAt: "2026-01-15T10:00:00.000Z",
      }),
    ];

    let state = createInitialProjectHubBoardState();
    expect(state.boardView).toBe("tasks");
    expect(state.sortBy).toBe("priority");
    expect(state.searchQuery).toBe("");
    expect(state.selectedLabels).toEqual([]);
    expect(clearBoardFilters(state)).toBe(state);

    // Default sort is Priority (active P40 -> active P80 -> completed P1).
    const defaultFiltered = filterProjectHubBoard({
      tasks,
      posts,
      query: state.searchQuery,
      statusFilter: state.statusFilter,
      selectedLabels: state.selectedLabels,
      sortBy: state.sortBy,
    });
    expect(defaultFiltered.tasks.map((task) => task.id)).toEqual(["task-24", "task-23", "task-10"]);

    // Switching sort modes reorders deterministically.
    state = setBoardTaskSort(state, "updated");
    expect(
      filterProjectHubBoard({
        tasks,
        posts,
        query: "",
        statusFilter: "all",
        selectedLabels: [],
        sortBy: state.sortBy,
      }).tasks.map((task) => task.id),
    ).toEqual(["task-10", "task-23", "task-24"]);

    state = setBoardTaskSort(state, "seq_desc");
    expect(
      filterProjectHubBoard({
        tasks,
        posts,
        query: "",
        statusFilter: "all",
        selectedLabels: [],
        sortBy: state.sortBy,
      }).tasks.map((task) => task.id),
    ).toEqual(["task-24", "task-23", "task-10"]);

    state = setBoardTaskSort(state, "seq_asc");
    expect(
      filterProjectHubBoard({
        tasks,
        posts,
        query: "",
        statusFilter: "all",
        selectedLabels: [],
        sortBy: state.sortBy,
      }).tasks.map((task) => task.id),
    ).toEqual(["task-10", "task-23", "task-24"]);
    state = setBoardTaskSort(state, "priority");

    // Multi-label selection + search narrow tasks and posts live.
    state = setBoardSearchQuery(state, "mobile searchfield");
    state = toggleBoardLabelFilter(state, "area=mobile");
    state = toggleBoardLabelFilter(state, "ux-polish");
    expect(state.searchQuery).toBe("mobile searchfield");
    expect(state.selectedLabels).toEqual(["area=mobile", "ux-polish"]);

    const scopedPosts = resolveScopedBoardPosts({
      snapshotPosts: posts,
      scopedPosts: null,
      pinnedPost: null,
      channelId: state.selectedChannelId,
      taskId: state.focusedTaskId,
    });
    const workerTitles = new Map<string, string>([[workerThreadId, "Mobile Board Worker"]]);

    const filteredByPostBody = filterProjectHubBoard({
      tasks,
      posts: scopedPosts,
      query: state.searchQuery,
      statusFilter: state.statusFilter,
      selectedLabels: state.selectedLabels,
      sortBy: state.sortBy,
      workerThreadTitles: workerTitles,
    });
    expect(filteredByPostBody.hasActiveFilters).toBe(true);
    expect(filteredByPostBody.posts.map((post) => post.id)).toEqual(["post-23"]);
    expect(filteredByPostBody.tasks).toEqual([]);

    // Matching by worker title + multi-label keeps task #23 and updates status counts.
    state = setBoardSearchQuery(state, "board worker");
    const filteredByWorker = filterProjectHubBoard({
      tasks,
      posts: scopedPosts,
      query: state.searchQuery,
      statusFilter: state.statusFilter,
      selectedLabels: state.selectedLabels,
      sortBy: state.sortBy,
      workerThreadTitles: workerTitles,
    });
    expect(filteredByWorker.tasks.map((task) => task.id)).toEqual(["task-23"]);
    expect(filteredByWorker.statusCounts.claimed).toBe(1);
    expect(filteredByWorker.statusCounts.ready).toBe(0);

    // Removing / toggling individual labels and clearing all labels work case-insensitively.
    state = removeBoardLabelFilter(state, "AREA=MOBILE");
    expect(state.selectedLabels).toEqual(["ux-polish"]);
    state = clearBoardLabelFilters(state);
    expect(state.selectedLabels).toEqual([]);

    // Opening task detail resolves both direct taskId posts and task:#<seq> mention posts.
    state = openBoardTaskDetail(state, "task-23");
    expect(state.boardView).toBe("tasks");
    expect(state.focusedTaskId).toBe("task-23");
    const linkedTaskPosts = resolveScopedBoardPosts({
      snapshotPosts: posts,
      scopedPosts: null,
      pinnedPost: null,
      channelId: null,
      taskId: "task-23",
      taskSeq: 23,
    });
    expect(linkedTaskPosts.map((post) => post.id)).toEqual(["post-23-mention", "post-23"]);

    // Switching to Posts view clears focusedTaskId so the channel feed is shown cleanly.
    state = setBoardView(state, "posts");
    expect(state.boardView).toBe("posts");
    expect(state.focusedTaskId).toBeNull();

    // Clear filters in Posts view clears search + channel without wiping task status/labels.
    state = setBoardComposerBody(
      {
        ...state,
        selectedChannelId: "chan-general",
        statusFilter: "claimed",
        selectedLabels: ["ux-polish"],
        searchQuery: "#23",
      },
      "Keep unsent draft",
    );
    const clearedPosts = clearBoardFilters(state);
    expect(clearedPosts).toMatchObject({
      boardView: "posts",
      selectedChannelId: null,
      searchQuery: "",
      statusFilter: "claimed",
      selectedLabels: ["ux-polish"],
      sortBy: "priority",
    });
    expect(clearedPosts.composerDrafts["channel:chan-general"]?.body).toBe("Keep unsent draft");

    // Clear filters in Tasks view resets search, status, and labels while preserving sortBy and stored drafts.
    const tasksCleared = clearBoardFilters(setBoardView(state, "tasks"));
    expect(tasksCleared).toMatchObject({
      boardView: "tasks",
      searchQuery: "",
      statusFilter: "all",
      selectedLabels: [],
      sortBy: "priority",
    });
    expect(tasksCleared.composerDrafts["channel:chan-general"]?.body).toBe("Keep unsent draft");

    // Deep-linking to a post opens Posts view and clears stale search/status/label filters.
    const deepLinked = applyDeepLinkToBoardState(state, { postId: "post-24" });
    expect(deepLinked).toMatchObject({
      boardView: "posts",
      searchQuery: "",
      statusFilter: "all",
      selectedLabels: [],
      highlightedPostId: "post-24",
    });
    expect(deepLinked.composerDrafts["channel:chan-general"]?.body).toBe("Keep unsent draft");

    // Deep-linking to a task opens Tasks view with that task focused.
    const deepLinkedTask = applyDeepLinkToBoardState(deepLinked, { taskId: "task-23" });
    expect(deepLinkedTask).toMatchObject({
      boardView: "tasks",
      focusedTaskId: "task-23",
    });
    expect(deepLinkedTask.composerDrafts["channel:chan-general"]?.body).toBe("Keep unsent draft");
  });

  it("isolates mobile composer drafts per destination and safely clears only matching in-flight sends", () => {
    let state = createInitialProjectHubBoardState();
    state = openBoardTaskDetail(state, "task-a");
    state = setBoardComposerKind(state, "review");
    state = setBoardComposerBody(state, "Reply for task A");
    state = insertBoardComposerCoordinatorMention(state);
    expect(getActiveBoardComposerDraft(state)).toEqual({
      body: "@coordinator Reply for task A",
      kind: "review",
    });
    const submittedKey = getActiveBoardComposerDraftKey(state);
    const submittedDraft = getActiveBoardComposerDraft(state);

    // Switching to task B or Posts starts with a fresh composer; task A's draft never bleeds.
    state = openBoardTaskDetail(state, "task-b");
    expect(getActiveBoardComposerDraft(state)).toEqual({ body: "", kind: "note" });
    state = setBoardComposerBody(state, "Draft for task B");

    const postsState = setBoardView(state, "posts");
    expect(getActiveBoardComposerDraft(postsState)).toEqual({ body: "", kind: "note" });

    // Resolving task A's in-flight send clears ONLY task A's body and preserves task B's draft.
    const afterResolve = clearSubmittedBoardComposer(state, submittedKey, submittedDraft);
    expect(getActiveBoardComposerDraft(afterResolve)).toEqual({
      body: "Draft for task B",
      kind: "note",
    });
    expect(afterResolve.composerDrafts[submittedKey]).toEqual({ body: "", kind: "review" });

    // If task A was edited (body or kind) before the in-flight send resolved, its newer draft is preserved.
    let editedTaskA = openBoardTaskDetail(state, "task-a");
    editedTaskA = setBoardComposerBody(editedTaskA, "@coordinator Reply for task A + follow-up");
    const afterLateResolve = clearSubmittedBoardComposer(editedTaskA, submittedKey, submittedDraft);
    expect(getActiveBoardComposerDraft(afterLateResolve).body).toBe(
      "@coordinator Reply for task A + follow-up",
    );

    let kindChangedTaskA = openBoardTaskDetail(state, "task-a");
    kindChangedTaskA = setBoardComposerKind(kindChangedTaskA, "decision");
    const afterKindChange = clearSubmittedBoardComposer(
      kindChangedTaskA,
      submittedKey,
      submittedDraft,
    );
    expect(getActiveBoardComposerDraft(afterKindChange)).toEqual({
      body: "@coordinator Reply for task A",
      kind: "decision",
    });
  });
});
