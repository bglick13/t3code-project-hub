import { useAtomValue } from "@effect/atom-react";
import { HeaderHeightContext } from "@react-navigation/elements";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

import { LoadingScreen } from "../../components/LoadingScreen";
import { ProjectHubOnboarding } from "../../components/projectHub/ProjectHubOnboarding";
import {
  ProjectHubUnsupportedState,
  ProjectHubWorkspace,
} from "../../components/projectHub/ProjectHubWorkspace";
import type { ProjectHubMobileTab } from "../../components/projectHub/projectHubLayout";
import { isProjectHubSupportedByConfig } from "../../components/projectHub/projectHubCapabilities";
import { AppBar } from "../../components/ui/AppBar";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useEnvironmentServerConfig, useProject, useThreadShells } from "../../state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { InspectorContentScope } from "../threads/thread-inspector-preview";
import { ThreadPreviewRoute } from "../threads/thread-preview-route";

type ProjectHubRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly projectId: string;
  readonly tab?: ProjectHubMobileTab;
  readonly channelId?: string;
  readonly postId?: string;
  readonly taskId?: string;
  readonly linkEventId?: number | string;
}>;

export function ProjectHubRouteScreen(props: ProjectHubRouteProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  useAndroidWorkspaceBack();
  const barOverlap = useBarOverlap();
  const insets = useSafeAreaInsets();

  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const projectId = ProjectId.make(props.route.params.projectId);
  const project = useProject({ environmentId, projectId });
  const projectName = project?.title ?? projectId;
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const serverConfigUnsupported =
    serverConfig !== null && !isProjectHubSupportedByConfig(serverConfig);

  const live = useEnvironmentQuery(
    serverConfigUnsupported
      ? null
      : serverEnvironment.projectHubLive({
          environmentId,
          input: { projectId },
        }),
  );

  const canWake = useAtomValue(serverEnvironment.projectHubWake.permissionAtom(environmentId));
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake, {
    reportFailure: false,
  });
  const [waking, setWaking] = useState(false);

  const allThreads = useThreadShells();
  const projectHubUnsupported = serverConfigUnsupported || live.data?.status === "unsupported";
  const snapshot = live.data?.status === "supported" ? live.data.snapshot : null;
  const isEnabled = snapshot?.config !== null && snapshot?.config.enabled === true;
  const coordinatorThreadId = snapshot?.config?.coordinatorThreadId ?? null;

  const activeWorkerCount = allThreads.filter((thread) => {
    if (thread.environmentId !== environmentId || thread.projectId !== projectId) return false;
    if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
    if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) return false;
    if (thread.settledOverride === "settled") return false;
    if (thread.settledOverride !== "active" && thread.settledAt !== null) return false;
    return true;
  }).length;

  const handleWake = async () => {
    if (!canWake || waking) return;
    setWaking(true);
    const result = await wakeCoordinator({
      environmentId,
      input: {
        projectId,
        reason: "Manual wake from mobile Project Hub header",
      },
    });
    setWaking(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Failed to wake coordinator"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleOpenFullscreenThread = (threadId: ThreadId) => {
    navigation.navigate("ThreadInspectorFullscreen", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  };

  const renderEmbeddedThread = (threadId: ThreadId) => (
    <HeaderHeightContext value={0}>
      <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
        <InspectorContentScope>
          <View className="flex-1 bg-screen">
            <ThreadPreviewRoute environmentId={String(environmentId)} threadId={String(threadId)}>
              {(route) => (
                <ThreadRouteScreen route={route} embeddedInSplitPane disableAndroidBackHandler />
              )}
            </ThreadPreviewRoute>
          </View>
        </InspectorContentScope>
      </SafeAreaInsetsContext>
    </HeaderHeightContext>
  );

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={projectName}
        subtitle={gt("Project Hub")}
        onBackToList={goBack}
        actions={
          isEnabled && canWake
            ? [
                {
                  accessibilityLabel: gt("Wake Coordinator"),
                  icon: "bolt.circle",
                  loading: waking,
                  disabled: waking,
                  onPress: () => void handleWake(),
                },
              ]
            : undefined
        }
        hideBottomBorder
      />

      <View className="flex-1" style={{ paddingTop: barOverlap }}>
        {projectHubUnsupported ? (
          <ProjectHubUnsupportedState />
        ) : live.error ? (
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt("Could not load Project Hub")}
              detail={live.error}
              actionLabel={gt("Retry")}
              onAction={live.refresh}
            />
          </View>
        ) : !snapshot ? (
          <LoadingScreen
            message={gt("Loading Project Hub…")}
            messagePlacement="above-spinner"
            embedded
          />
        ) : isEnabled ? (
          <ProjectHubWorkspace
            key={`${environmentId}:${projectId}`}
            environmentId={environmentId}
            projectId={projectId}
            snapshot={snapshot}
            activeWorkerCount={activeWorkerCount}
            deepLink={{
              tab: props.route.params.tab,
              channelId: props.route.params.channelId,
              postId: props.route.params.postId,
              taskId: props.route.params.taskId,
              linkEventId: props.route.params.linkEventId,
            }}
            renderThreadPane={renderEmbeddedThread}
            onOpenFullscreenThread={handleOpenFullscreenThread}
          />
        ) : (
          <ProjectHubOnboarding
            environmentId={environmentId}
            projectId={projectId}
            projectName={projectName}
            initialGoal={snapshot.config?.goal ?? ""}
            hasExistingHub={snapshot.config !== null}
            handoffTombstone={snapshot.config?.handoffTombstone ?? null}
          />
        )}
      </View>
    </View>
  );
}
