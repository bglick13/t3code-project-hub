import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_HUB_SPLIT_MIN_WIDTH,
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

  it("aligns the primary and companion panes around a vertical Duo hinge division", () => {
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
  });
});

describe("ProjectHubViewState transitions across fold/unfold", () => {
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
});
