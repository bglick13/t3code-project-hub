import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectHubSnapshot, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  markProjectHubCatchUpBriefAutoFocused,
  subscribeProjectHubCatchUp,
} from "@t3tools/client-runtime/project-hub-catch-up";
import { resolveProjectHubOutboxCounts } from "@t3tools/client-runtime/project-hub-outbox-questions";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Keyboard,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type ViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  clearVisibleProjectHubPane,
  setVisibleProjectHubPane,
} from "../../features/agent-awareness/notificationScreenState";
import { useWorkspaceSettledContentWidth } from "../../features/layout/workspace-content-width";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useQuietThreadShell } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCoordinatorThreadViewMode } from "../../state/useCoordinatorThreadViewMode";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { EmptyState } from "../ui/EmptyState";
import { SegmentedControl } from "../ui/SegmentedControl";
import { CoordinatorOutboxQuestions } from "./OutboxQuestion";
import { CoordinatorThreadViewToggle } from "./CoordinatorThreadViewToggle";
import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";
import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import {
  applyDeepLinkToBoardState,
  applyDeepLinkToViewState,
  buildProjectHubDeepLinkSignature,
  createInitialProjectHubBoardState,
  createInitialProjectHubViewState,
  deriveProjectHubDuoLayout,
  openArtifactInHub,
  resolveActiveProjectHubThreadId,
  returnToCoordinatorThread,
  selectCompactPane,
  selectHubTab,
  selectHubThread,
  type ProjectHubBoardState,
  type ProjectHubCompactPane,
  type ProjectHubDeepLinkParams,
  type ProjectHubMobileTab,
} from "./projectHubLayout";
import { PROJECT_HUB_MOBILE_TABS } from "./projectHubUtils";

function ProjectHubThreadPaneHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly coordinatorThreadId: ThreadId | null;
  readonly onReturnToCoordinator: () => void;
  readonly onOpenFullscreenThread?: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [coordinatorViewMode, setCoordinatorViewMode] = useCoordinatorThreadViewMode();
  const isCoordinatorThread =
    props.activeThreadId !== null &&
    props.coordinatorThreadId !== null &&
    props.activeThreadId === props.coordinatorThreadId;
  const isWorkerThread =
    props.activeThreadId !== null &&
    props.coordinatorThreadId !== null &&
    props.activeThreadId !== props.coordinatorThreadId;
  const activeShell = useQuietThreadShell(
    props.activeThreadId ? scopeThreadRef(props.environmentId, props.activeThreadId) : null,
  );

  return (
    <View className="border-b border-border-subtle bg-card">
      <View className="flex-row items-center justify-between gap-2 px-3 py-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <SymbolView
            name={isWorkerThread ? "bubble.left" : "robot"}
            size={15}
            tintColorClassName="accent-foreground-muted"
          />
          <Text
            textRole="label"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-semibold text-foreground"
          >
            {isWorkerThread ? (activeShell?.title ?? gt`Worker thread`) : gt`Coordinator`}
          </Text>
        </View>

        <View className="flex-row items-center gap-1.5">
          {isWorkerThread ? (
            <Chip
              label={gt`Coordinator`}
              icon="robot"
              size="small"
              onPress={props.onReturnToCoordinator}
            />
          ) : null}
          {props.activeThreadId && props.onOpenFullscreenThread ? (
            <Chip
              label={gt`Expand`}
              icon="arrow.up.left.and.arrow.down.right"
              size="small"
              onPress={() => props.onOpenFullscreenThread?.(props.activeThreadId!)}
            />
          ) : null}
        </View>
      </View>
      {isCoordinatorThread ? (
        <View className="px-3 pb-2">
          <CoordinatorThreadViewToggle
            mode={coordinatorViewMode}
            onChange={setCoordinatorViewMode}
          />
        </View>
      ) : null}
    </View>
  );
}

export function ProjectHubWorkspace(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: EnvironmentProject | null;
  readonly snapshot: ProjectHubSnapshot;
  readonly activeWorkerCount: number;
  readonly deepLink?: ProjectHubDeepLinkParams | null;
  readonly renderThreadPane: (threadId: ThreadId, isVisible: boolean) => ReactNode;
  readonly onOpenFullscreenThread?: (threadId: ThreadId) => void;
  readonly onOpenProjectSettings?: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const nativeMetrics = useNativeLayoutMetrics();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const settledContentWidth = useWorkspaceSettledContentWidth();

  const workspaceRef = useRef<ViewInstance>(null);
  const lastMeasurementKeyRef = useRef<string | null>(null);
  const [measuredBounds, setMeasuredBounds] = useState<{
    readonly width: number;
    readonly height: number;
    readonly offsetX: number | null;
  } | null>(null);

  const handleContainerLayout = (event: LayoutChangeEvent) => {
    const { width: nextWidth, height: nextHeight } = event.nativeEvent.layout;
    if (nextWidth <= 0 || nextHeight <= 0) return;
    const node = workspaceRef.current;
    if (!node || typeof node.measureInWindow !== "function") {
      setMeasuredBounds((prev) =>
        prev !== null &&
        Math.abs(prev.width - nextWidth) < 0.5 &&
        Math.abs(prev.height - nextHeight) < 0.5 &&
        prev.offsetX === null
          ? prev
          : { width: nextWidth, height: nextHeight, offsetX: null },
      );
      return;
    }
    node.measureInWindow((x, _y, measuredWidth, measuredHeight) => {
      const finalWidth = measuredWidth > 0 ? measuredWidth : nextWidth;
      const finalHeight = measuredHeight > 0 ? measuredHeight : nextHeight;
      if (finalWidth <= 0 || finalHeight <= 0) return;
      const nextOffsetX = Number.isFinite(x) ? Math.max(0, x) : null;
      setMeasuredBounds((prev) =>
        prev !== null &&
        Math.abs(prev.width - finalWidth) < 0.5 &&
        Math.abs(prev.height - finalHeight) < 0.5 &&
        ((prev.offsetX === null && nextOffsetX === null) ||
          (prev.offsetX !== null &&
            nextOffsetX !== null &&
            Math.abs(prev.offsetX - nextOffsetX) < 0.5))
          ? prev
          : { width: finalWidth, height: finalHeight, offsetX: nextOffsetX },
      );
    });
  };

  const measurementKey = [
    width,
    height,
    insets.left,
    insets.right,
    nativeMetrics?.width ?? "",
    nativeMetrics?.height ?? "",
    nativeMetrics?.safeArea.left ?? "",
    nativeMetrics?.safeArea.right ?? "",
    columnMetrics?.width ?? "",
    columnMetrics?.height ?? "",
  ].join("|");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Re-measures the root view's window-space origin on dimension/inset changes so Duo hinge alignment stays exact.
  useEffect(() => {
    if (lastMeasurementKeyRef.current === measurementKey) return;
    lastMeasurementKeyRef.current = measurementKey;
    let cancelled = false;
    const node = workspaceRef.current;
    if (!node || typeof node.measureInWindow !== "function") return;
    node.measureInWindow((x, _y, measuredWidth, measuredHeight) => {
      if (cancelled || measuredWidth <= 0 || measuredHeight <= 0) return;
      const nextOffsetX = Number.isFinite(x) ? Math.max(0, x) : null;
      setMeasuredBounds((prev) =>
        prev !== null &&
        Math.abs(prev.width - measuredWidth) < 0.5 &&
        Math.abs(prev.height - measuredHeight) < 0.5 &&
        ((prev.offsetX === null && nextOffsetX === null) ||
          (prev.offsetX !== null &&
            nextOffsetX !== null &&
            Math.abs(prev.offsetX - nextOffsetX) < 0.5))
          ? prev
          : { width: measuredWidth, height: measuredHeight, offsetX: nextOffsetX },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [measurementKey]);

  const containerWidth = measuredBounds?.width ?? columnMetrics?.width ?? settledContentWidth;
  const containerHeight = measuredBounds?.height ?? columnMetrics?.height ?? null;

  const duoLayout = deriveProjectHubDuoLayout({
    width,
    height,
    containerWidth,
    containerHeight,
    containerOffsetX: measuredBounds?.offsetX ?? null,
    safeAreaLeft: nativeMetrics?.safeArea.left ?? insets.left,
    safeAreaRight: nativeMetrics?.safeArea.right ?? insets.right,
    nativeMetrics,
  });

  const currentDeepLinkSig = buildProjectHubDeepLinkSignature(props.deepLink);
  const [syncedDeepLinkSig, setSyncedDeepLinkSig] = useState(currentDeepLinkSig);
  const [viewState, setViewState] = useState(() =>
    createInitialProjectHubViewState({ deepLink: props.deepLink }),
  );
  const [boardState, setBoardState] = useState<ProjectHubBoardState>(() =>
    createInitialProjectHubBoardState(props.deepLink),
  );
  const [creatingCoordinator, setCreatingCoordinator] = useState(false);

  if (syncedDeepLinkSig !== currentDeepLinkSig) {
    setSyncedDeepLinkSig(currentDeepLinkSig);
    setViewState((prev) => applyDeepLinkToViewState(prev, props.deepLink));
    setBoardState((prev) => applyDeepLinkToBoardState(prev, props.deepLink));
  }

  const canEnable = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(props.environmentId),
  );
  const canAcknowledgeVisit = useAtomValue(
    serverEnvironment.projectHubAcknowledgeVisit.permissionAtom(props.environmentId),
  );
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, {
    reportFailure: false,
  });
  const acknowledgeVisit = useAtomCommand(serverEnvironment.projectHubAcknowledgeVisit, {
    reportFailure: false,
  });
  const visitKey = `${props.environmentId}:${props.projectId}`;
  const catchUpState = useSyncExternalStore(
    (listener) => subscribeProjectHubCatchUp(visitKey, listener),
    () => getProjectHubCatchUpState(visitKey),
    () => getProjectHubCatchUpState(visitKey),
  );
  const catchUpBrief = catchUpState.brief;
  const acknowledgedVisitKeyRef = useRef<string | null>(null);

  const [autoFocusedBriefAt, setAutoFocusedBriefAt] = useState<string | null>(
    () => catchUpState.autoFocusedGeneratedAt,
  );
  if (catchUpBrief !== null && autoFocusedBriefAt !== catchUpBrief.generatedAt) {
    setAutoFocusedBriefAt(catchUpBrief.generatedAt);
    if (props.deepLink?.tab === undefined) {
      setViewState((prev) => selectHubTab(prev, "overview"));
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges Project Hub visit once per project session into shared store so Strict Mode / deep-link changes never drop the brief
  useEffect(() => {
    if (!canAcknowledgeVisit || props.snapshot.config?.enabled !== true) return;
    if (acknowledgedVisitKeyRef.current === visitKey) return;
    acknowledgedVisitKeyRef.current = visitKey;
    void acknowledgeProjectHubVisit(visitKey, async () => {
      const result = await acknowledgeVisit({
        environmentId: props.environmentId,
        input: { projectId: props.projectId },
      });
      if (result._tag !== "Success") {
        if (acknowledgedVisitKeyRef.current === visitKey) {
          acknowledgedVisitKeyRef.current = null;
        }
        return { ok: false };
      }
      return { ok: true, brief: result.value.brief };
    });
  }, [
    acknowledgeVisit,
    canAcknowledgeVisit,
    props.environmentId,
    props.projectId,
    props.snapshot.config?.enabled,
    visitKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the Catch-Up Brief as auto-focused in the shared client store so remounts do not hijack tab navigation
  useEffect(() => {
    if (catchUpBrief === null) return;
    if (catchUpState.autoFocusedGeneratedAt === catchUpBrief.generatedAt) return;
    markProjectHubCatchUpBriefAutoFocused(visitKey, catchUpBrief.generatedAt);
  }, [catchUpBrief, catchUpState.autoFocusedGeneratedAt, visitKey]);

  const handleDismissCatchUpBrief = () => {
    void dismissProjectHubCatchUpBrief(
      visitKey,
      canAcknowledgeVisit
        ? async () => {
            const result = await acknowledgeVisit({
              environmentId: props.environmentId,
              input: { projectId: props.projectId, dismissBrief: true },
            });
            return { ok: result._tag === "Success" };
          }
        : undefined,
    );
  };

  const coordinatorThreadId = props.snapshot.config?.coordinatorThreadId ?? null;
  const activeThreadId = resolveActiveProjectHubThreadId(viewState, coordinatorThreadId);

  const outboxCounts = resolveProjectHubOutboxCounts(props.snapshot);
  const unreadOutboxCount = outboxCounts.unread;
  const readyTaskCount = props.snapshot.tasks.filter((task) => task.status === "ready").length;
  const staleHabitCount = (props.snapshot.provisionalHabits ?? []).filter(
    (habit) => habit.status === "stale",
  ).length;

  const handleSelectThread = (threadId: ThreadId) => {
    setViewState((prev) => selectHubThread(prev, threadId, coordinatorThreadId, duoLayout.mode));
  };

  const handleJumpToCoordinator = () => {
    setViewState((prev) => returnToCoordinatorThread(prev, duoLayout.mode));
  };

  const handleOpenArtifact = (artifactId: string) => {
    setViewState((prev) => openArtifactInHub(prev, artifactId));
  };

  const handleCreateCoordinator = async () => {
    if (!canEnable || creatingCoordinator) return;
    setCreatingCoordinator(true);
    const result = await enableHub({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        createCoordinatorThread: true,
      },
    });
    setCreatingCoordinator(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to create coordinator thread`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const tabOptions = PROJECT_HUB_MOBILE_TABS.map((tab) => {
    const baseLabel = resolveMessage(tab.label);
    if (tab.value === "overview" && unreadOutboxCount > 0) {
      return { value: tab.value, label: `${baseLabel} (${unreadOutboxCount})` };
    }
    if (tab.value === "board" && readyTaskCount > 0) {
      return { value: tab.value, label: `${baseLabel} (${readyTaskCount})` };
    }
    if (tab.value === "memory" && staleHabitCount > 0) {
      return { value: tab.value, label: `${baseLabel} (${staleHabitCount})` };
    }
    return { value: tab.value, label: baseLabel };
  });

  const compactPaneOptions: ReadonlyArray<{
    readonly value: ProjectHubCompactPane;
    readonly label: string;
  }> = [
    { value: "hub", label: gt`Hub` },
    {
      value: "thread",
      label:
        viewState.inspectedThreadId !== null
          ? gt`Worker`
          : gt({ context: "Project Hub compact pane" })`Coordinator`,
    },
  ];

  const showThreadPane = duoLayout.isSplitPane || viewState.compactPane === "thread";
  const showHubPane = duoLayout.isSplitPane || viewState.compactPane === "hub";
  const [hasShownThreadPane, setHasShownThreadPane] = useState(showThreadPane);
  if (showThreadPane && !hasShownThreadPane) {
    setHasShownThreadPane(true);
  }
  const [visiblePaneOwner] = useState(() => Symbol("ProjectHubWorkspace"));
  const previousPaneVisibilityRef = useRef({ hub: showHubPane, thread: showThreadPane });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses native keyboard focus whenever a mounted pane hides off-layer so an invisible input cannot retain first responder
  useEffect(() => {
    const previous = previousPaneVisibilityRef.current;
    previousPaneVisibilityRef.current = { hub: showHubPane, thread: showThreadPane };
    if ((previous.hub && !showHubPane) || (previous.thread && !showThreadPane)) {
      Keyboard.dismiss();
    }
  }, [showHubPane, showThreadPane]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs the active visible Project Hub tab and pane to the external notification handler for foreground suppression.
  useEffect(() => {
    setVisibleProjectHubPane(visiblePaneOwner, {
      environmentId: String(props.environmentId),
      projectId: String(props.projectId),
      tab: viewState.activeTab,
      hubVisible: showHubPane,
    });
  }, [visiblePaneOwner, props.environmentId, props.projectId, viewState.activeTab, showHubPane]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clears visible Project Hub pane state from the external notification handler on workspace unmount.
  useEffect(() => {
    return () => {
      clearVisibleProjectHubPane(visiblePaneOwner);
    };
  }, [visiblePaneOwner]);

  const threadPaneContent = hasShownThreadPane ? (
    <View className="flex-1 bg-screen">
      <ProjectHubThreadPaneHeader
        environmentId={props.environmentId}
        activeThreadId={activeThreadId}
        coordinatorThreadId={coordinatorThreadId}
        onReturnToCoordinator={handleJumpToCoordinator}
        onOpenFullscreenThread={props.onOpenFullscreenThread}
      />
      {activeThreadId !== null && activeThreadId === coordinatorThreadId ? (
        <CoordinatorOutboxQuestions
          environmentId={props.environmentId}
          outbox={props.snapshot.outbox}
          supportsCustomAnswer={props.snapshot.supportsOutboxCustomAnswer === true}
        />
      ) : null}
      {activeThreadId ? (
        <View className="min-h-0 flex-1 overflow-hidden">
          {props.renderThreadPane(activeThreadId, showThreadPane)}
        </View>
      ) : (
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={gt`No coordinator thread yet`}
            detail={gt`Create a dedicated Coordinator thread to plan tasks, manage memory, and receive automatic worker updates.`}
            action={
              canEnable ? (
                <Button
                  label={
                    creatingCoordinator ? gt`Creating Coordinator…` : gt`Create Coordinator Thread`
                  }
                  icon="robot"
                  tone="primary"
                  size="compact"
                  loading={creatingCoordinator}
                  disabled={creatingCoordinator}
                  onPress={() => void handleCreateCoordinator()}
                />
              ) : undefined
            }
          />
        </View>
      )}
    </View>
  ) : null;

  const hubPaneContent = (
    <View className="flex-1 bg-screen">
      <View className="border-b border-border-subtle bg-screen px-3 py-2">
        <SegmentedControl<ProjectHubMobileTab>
          options={tabOptions}
          selected={viewState.activeTab}
          onSelect={(tab) => setViewState((prev) => selectHubTab(prev, tab))}
          size="compact"
          role="tab"
        />
      </View>
      {viewState.activeTab === "overview" ? (
        <ProjectHubOverviewTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          project={props.project}
          snapshot={props.snapshot}
          activeWorkerCount={props.activeWorkerCount}
          catchUpBrief={catchUpBrief}
          scrollsToTop={showHubPane}
          onDismissCatchUpBrief={handleDismissCatchUpBrief}
          onOpenProjectSettings={props.onOpenProjectSettings}
          onJumpToCoordinator={handleJumpToCoordinator}
          onOpenThread={handleSelectThread}
          onOpenArtifact={handleOpenArtifact}
        />
      ) : viewState.activeTab === "board" ? (
        <ProjectHubBoardTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          boardState={boardState}
          scrollsToTop={showHubPane}
          onBoardStateChange={setBoardState}
          onSelectThread={handleSelectThread}
          onOpenArtifact={handleOpenArtifact}
        />
      ) : viewState.activeTab === "memory" ? (
        <ProjectHubMemoryTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          scrollsToTop={showHubPane}
          onOpenThread={handleSelectThread}
        />
      ) : (
        <ProjectHubArtifactsTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          requestedArtifactId={viewState.requestedArtifactId}
          scrollsToTop={showHubPane}
          onOpenThread={handleSelectThread}
        />
      )}
    </View>
  );

  // Keep both pane host slots in a single stable parent tree so fold/unfold resizes and compact
  // pane switches preserve mounted state. Defer the compact thread pane's first mount until shown
  // and hide inactive compact panes off-layer at full bounds instead of 0x0 so LegendList never
  // bootstraps or collapses rows to height 0 (which re-arms end-following and snaps to bottom).
  const hiddenCompactPaneStyle = {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: 0,
    zIndex: 0,
    overflow: "hidden",
  } as const;

  return (
    <View ref={workspaceRef} className="flex-1 bg-screen" onLayout={handleContainerLayout}>
      {!duoLayout.isSplitPane ? (
        <View className="border-b border-border-subtle bg-screen px-4 py-2">
          <SegmentedControl<ProjectHubCompactPane>
            options={compactPaneOptions}
            selected={viewState.compactPane}
            onSelect={(pane) => setViewState((prev) => selectCompactPane(prev, pane))}
            size="compact"
            role="tab"
          />
        </View>
      ) : null}

      <View
        className="flex-1 bg-screen"
        style={{
          position: "relative",
          flexDirection: duoLayout.isSplitPane ? "row" : "column",
          paddingLeft: duoLayout.isSplitPane ? duoLayout.horizontalSafeInsetLeft : 0,
          paddingRight: duoLayout.isSplitPane ? duoLayout.horizontalSafeInsetRight : 0,
        }}
      >
        <View
          pointerEvents={showThreadPane ? "auto" : "none"}
          accessibilityElementsHidden={!showThreadPane}
          importantForAccessibility={showThreadPane ? "auto" : "no-hide-descendants"}
          style={
            duoLayout.isSplitPane
              ? { width: duoLayout.primaryPaneWidth ?? undefined, minWidth: 0 }
              : showThreadPane
                ? { flex: 1, minWidth: 0, zIndex: 1 }
                : hiddenCompactPaneStyle
          }
        >
          {threadPaneContent}
        </View>

        <View
          pointerEvents="none"
          className="items-center justify-center bg-screen"
          style={
            duoLayout.isSplitPane
              ? { width: duoLayout.dividerWidth }
              : { display: "none", width: 0, height: 0, overflow: "hidden" }
          }
        >
          <View className="w-px flex-1 bg-border-subtle" />
        </View>

        <View
          pointerEvents={showHubPane ? "auto" : "none"}
          accessibilityElementsHidden={!showHubPane}
          importantForAccessibility={showHubPane ? "auto" : "no-hide-descendants"}
          style={
            duoLayout.isSplitPane
              ? { flex: 1, minWidth: 0 }
              : showHubPane
                ? { flex: 1, minWidth: 0, zIndex: 1 }
                : hiddenCompactPaneStyle
          }
        >
          {hubPaneContent}
        </View>
      </View>
    </View>
  );
}

export function ProjectHubUnsupportedState() {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center bg-screen px-6">
      <EmptyState
        title={gt`Project Hub is not available on this environment`}
        detail={gt`This server does not advertise Project Hub support. Upgrade it to a build with Project Hub enabled to use this workspace.`}
      />
    </View>
  );
}
