import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_HUB_SPLIT_MIN_WIDTH,
  applyDeepLinkToBoardState,
  applyDeepLinkToViewState,
  createInitialProjectHubBoardState,
  createInitialProjectHubViewState,
  deriveProjectHubDuoLayout,
  openArtifactInHub,
  resolveActiveProjectHubThreadId,
  returnToCoordinatorThread,
  selectCompactPane,
  selectHubTab,
  selectHubThread,
} from "./projectHubLayout";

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
      postBody: "",
    });

    boardState = { ...boardState, postBody: "Draft update @coordinator" };
    const updatedBoard = applyDeepLinkToBoardState(boardState, {
      taskId: "task-7",
      postId: "post-104",
    });
    expect(updatedBoard).toMatchObject({
      selectedChannelId: "chan-release",
      focusedTaskId: "task-7",
      highlightedPostId: "post-104",
      postBody: "Draft update @coordinator",
    });

    const updatedView = applyDeepLinkToViewState(
      { ...viewState, activeTab: "memory", compactPane: "thread" },
      { taskId: "task-7" },
    );
    expect(updatedView.activeTab).toBe("board");
    expect(updatedView.compactPane).toBe("hub");

    // Navigating to a channelId deep link while a previous taskId filter is active clears the
    // stale task filter so the target channel is not hidden.
    const switchedChannel = applyDeepLinkToBoardState(updatedBoard, {
      channelId: "chan-decisions",
      postId: "post-201",
    });
    expect(switchedChannel).toMatchObject({
      selectedChannelId: "chan-decisions",
      focusedTaskId: null,
      highlightedPostId: "post-201",
      postBody: "Draft update @coordinator",
    });

    // Navigating to a postId-only deep link while a task filter is active clears both stale
    // task and channel filters so the target post can be resolved and highlighted.
    const postOnlyFromTask = applyDeepLinkToBoardState(updatedBoard, {
      postId: "post-305",
    });
    expect(postOnlyFromTask).toMatchObject({
      selectedChannelId: null,
      focusedTaskId: null,
      highlightedPostId: "post-305",
      postBody: "Draft update @coordinator",
    });
  });
});
