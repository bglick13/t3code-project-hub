import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectHubSnapshot, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useState } from "react";
import { View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { useQuietThreadShell } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { EmptyState } from "../ui/EmptyState";
import { SegmentedControl } from "../ui/SegmentedControl";
import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";
import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import {
  createInitialProjectHubViewState,
  deriveProjectHubDuoLayout,
  openArtifactInHub,
  resolveActiveProjectHubThreadId,
  returnToCoordinatorThread,
  selectCompactPane,
  selectHubTab,
  selectHubThread,
  type ProjectHubCompactPane,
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
  const isWorkerThread =
    props.activeThreadId !== null &&
    props.coordinatorThreadId !== null &&
    props.activeThreadId !== props.coordinatorThreadId;
  const activeShell = useQuietThreadShell(
    props.activeThreadId ? scopeThreadRef(props.environmentId, props.activeThreadId) : null,
  );

  return (
    <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-card px-3 py-2">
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
          {isWorkerThread ? (activeShell?.title ?? gt("Worker thread")) : gt("Coordinator")}
        </Text>
      </View>

      <View className="flex-row items-center gap-1.5">
        {isWorkerThread ? (
          <Chip
            label={gt("Coordinator")}
            icon="robot"
            size="small"
            onPress={props.onReturnToCoordinator}
          />
        ) : null}
        {props.activeThreadId && props.onOpenFullscreenThread ? (
          <Chip
            label={gt("Expand")}
            icon="arrow.up.left.and.arrow.down.right"
            size="small"
            onPress={() => props.onOpenFullscreenThread?.(props.activeThreadId!)}
          />
        ) : null}
      </View>
    </View>
  );
}

export function ProjectHubWorkspace(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly activeWorkerCount: number;
  readonly renderThreadPane: (threadId: ThreadId) => ReactNode;
  readonly onOpenFullscreenThread?: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const nativeMetrics = useNativeLayoutMetrics();

  const duoLayout = deriveProjectHubDuoLayout({
    width,
    height,
    safeAreaLeft: nativeMetrics?.safeArea.left ?? insets.left,
    safeAreaRight: nativeMetrics?.safeArea.right ?? insets.right,
    nativeMetrics,
  });

  const [viewState, setViewState] = useState(() => createInitialProjectHubViewState());
  const [creatingCoordinator, setCreatingCoordinator] = useState(false);

  const canEnable = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(props.environmentId),
  );
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, {
    reportFailure: false,
  });

  const coordinatorThreadId = props.snapshot.config?.coordinatorThreadId ?? null;
  const activeThreadId = resolveActiveProjectHubThreadId(viewState, coordinatorThreadId);

  const unreadOutboxCount = props.snapshot.outbox.filter(
    (item) => item.status === "pending" || item.status === "delivered",
  ).length;
  const readyTaskCount = props.snapshot.tasks.filter((task) => task.status === "ready").length;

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
        gt("Failed to create coordinator thread"),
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
    return { value: tab.value, label: baseLabel };
  });

  const threadPaneContent = (
    <View className="flex-1 bg-screen">
      <ProjectHubThreadPaneHeader
        environmentId={props.environmentId}
        activeThreadId={activeThreadId}
        coordinatorThreadId={coordinatorThreadId}
        onReturnToCoordinator={handleJumpToCoordinator}
        onOpenFullscreenThread={props.onOpenFullscreenThread}
      />
      {activeThreadId ? (
        <View className="flex-1">{props.renderThreadPane(activeThreadId)}</View>
      ) : (
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={gt("No coordinator thread yet")}
            detail={gt(
              "Create a dedicated Coordinator thread to plan tasks, manage memory, and receive automatic worker updates.",
            )}
            action={
              canEnable ? (
                <Button
                  label={
                    creatingCoordinator
                      ? gt("Creating Coordinator…")
                      : gt("Create Coordinator Thread")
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
  );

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
          snapshot={props.snapshot}
          activeWorkerCount={props.activeWorkerCount}
          onJumpToCoordinator={handleJumpToCoordinator}
          onOpenThread={handleSelectThread}
          onOpenArtifact={handleOpenArtifact}
        />
      ) : viewState.activeTab === "board" ? (
        <ProjectHubBoardTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          onSelectThread={handleSelectThread}
          onOpenArtifact={handleOpenArtifact}
        />
      ) : viewState.activeTab === "memory" ? (
        <ProjectHubMemoryTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          onOpenThread={handleSelectThread}
        />
      ) : (
        <ProjectHubArtifactsTab
          key={viewState.requestedArtifactId ?? "artifacts"}
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          requestedArtifactId={viewState.requestedArtifactId}
          onOpenThread={handleSelectThread}
        />
      )}
    </View>
  );

  if (duoLayout.isSplitPane) {
    return (
      <View
        className="flex-1 flex-row bg-screen"
        style={{
          paddingLeft: duoLayout.horizontalSafeInsetLeft,
          paddingRight: duoLayout.horizontalSafeInsetRight,
        }}
      >
        <View style={{ width: duoLayout.primaryPaneWidth ?? undefined }} className="min-w-0">
          {threadPaneContent}
        </View>
        <View
          className="items-center justify-center bg-screen"
          style={{ width: duoLayout.dividerWidth }}
        >
          <View className="w-px flex-1 bg-border-subtle" />
        </View>
        <View className="min-w-0 flex-1">{hubPaneContent}</View>
      </View>
    );
  }

  const compactPaneOptions: ReadonlyArray<{
    readonly value: ProjectHubCompactPane;
    readonly label: string;
  }> = [
    { value: "hub", label: gt("Hub") },
    {
      value: "thread",
      label:
        viewState.inspectedThreadId !== null
          ? gt("Worker")
          : gt("Coordinator", { $context: "Project Hub compact pane" }),
    },
  ];

  return (
    <View className="flex-1 bg-screen">
      <View className="border-b border-border-subtle bg-screen px-4 py-2">
        <SegmentedControl<ProjectHubCompactPane>
          options={compactPaneOptions}
          selected={viewState.compactPane}
          onSelect={(pane) => setViewState((prev) => selectCompactPane(prev, pane))}
          size="compact"
          role="tab"
        />
      </View>
      {viewState.compactPane === "thread" ? threadPaneContent : hubPaneContent}
    </View>
  );
}

export function ProjectHubUnsupportedState() {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center bg-screen px-6">
      <EmptyState
        title={gt("Project Hub is not available on this environment")}
        detail={gt(
          "This server does not advertise Project Hub support. Upgrade it to a build with Project Hub enabled to use this workspace.",
        )}
      />
    </View>
  );
}
