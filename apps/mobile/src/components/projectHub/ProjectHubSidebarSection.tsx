import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, ProjectHubSummary, ProjectId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { projectHubSummariesAcrossAtom } from "./projectHubAtoms";
import {
  filterProjectHubSupportedEnvironmentIds,
  projectHubSummaryKey,
} from "./projectHubCapabilities";

const MAX_VISIBLE_HUBS = 4;

function HubSidebarRow(props: {
  readonly project: EnvironmentProject;
  readonly summary: ProjectHubSummary;
  readonly active: boolean;
  readonly separated: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { project, summary } = props;
  const coordinator = useQuietThreadShell(
    summary.coordinatorThreadId
      ? scopeThreadRef(project.environmentId, summary.coordinatorThreadId)
      : null,
  );
  const waitingOnUser =
    coordinator !== null &&
    (coordinator.hasPendingApprovals ||
      coordinator.hasPendingUserInput ||
      coordinator.hasActionableProposedPlan ||
      (coordinator.pendingGuestMessageCount ?? 0) > 0);
  const working =
    coordinator !== null &&
    !waitingOnUser &&
    (isThreadWorking(coordinator) || coordinator.pendingBackgroundTasks.length > 0);
  const statusDotClass = waitingOnUser
    ? "bg-warning"
    : working
      ? "bg-update"
      : coordinator !== null && summary.unreadOutboxCount === 0
        ? "bg-primary/50"
        : null;

  const summaryLine =
    summary.blockedTaskCount > 0
      ? gt`${{ inFlight: summary.claimedTaskCount }} in flight · ${{ ready: summary.readyTaskCount }} ready · ${{ blocked: summary.blockedTaskCount }} blocked`
      : gt`${{ inFlight: summary.claimedTaskCount }} in flight · ${{ ready: summary.readyTaskCount }} ready`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.active }}
      accessibilityLabel={gt`Open Project Hub for ${{ project: project.title }}`}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] flex-row items-center gap-2.5 px-3 py-2 active:opacity-70",
        props.separated && "border-t border-border-subtle",
        props.active && "bg-subtle",
      )}
    >
      <ProjectFavicon
        environmentId={project.environmentId}
        projectTitle={project.title}
        workspaceRoot={project.workspaceRoot}
        faviconPath={project.faviconPath}
        projectIcon={project.projectIcon}
        size={22}
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text
          textRole="footnote"
          numberOfLines={1}
          className={cn("text-foreground", props.active ? "font-t3-semibold" : "font-t3-medium")}
        >
          {project.title}
        </Text>
        <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
          {summaryLine}
        </Text>
      </View>
      {statusDotClass ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className={cn("size-2 shrink-0 rounded-full", statusDotClass)}
        />
      ) : null}
      {summary.unreadOutboxCount > 0 ? (
        <View
          className={cn(
            "min-w-[20px] shrink-0 items-center justify-center rounded-full px-1.5 py-0.5",
            summary.urgentUnreadCount > 0 ? "bg-danger" : "bg-warning",
          )}
        >
          <Text
            textRole="micro"
            className={cn(
              "font-t3-bold",
              summary.urgentUnreadCount > 0 ? "text-danger-foreground" : "text-warning-foreground",
            )}
          >
            {summary.unreadOutboxCount}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

/**
 * Collapsible desktop-style Project Hubs section rendered at the top of the mobile thread list
 * across Cover, Floating Portrait Sidebar, and Landscape Sidebar.
 */
export function ProjectHubSidebarSection(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly scopedProjects: ReadonlyArray<EnvironmentProject> | null;
  readonly activeHubKey?: string | null;
  readonly onOpenProjectHub: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const serverConfigs = useServerConfigs();
  const supportedEnvironmentIds = filterProjectHubSupportedEnvironmentIds(serverConfigs);
  const supportedSet = new Set(supportedEnvironmentIds);
  const summariesKey = JSON.stringify(supportedEnvironmentIds);
  const summaries = useAtomValue(projectHubSummariesAcrossAtom(summariesKey));

  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const expanded = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.sidebarHubsExpanded ?? true)
    : true;
  const [showAll, setShowAll] = useState(false);

  if (supportedEnvironmentIds.length === 0) {
    return null;
  }

  const enabledEntries = props.projects
    .filter((project) => supportedSet.has(project.environmentId))
    .flatMap((project) => {
      const key = projectHubSummaryKey(project.environmentId, project.id);
      const summary = summaries.get(key);
      if (summary?.enabled !== true) return [];
      return [{ key, project, summary }];
    })
    .sort((a, b) => a.project.title.localeCompare(b.project.title));

  const setupCandidate =
    props.scopedProjects !== null
      ? (props.scopedProjects.find((project) => {
          if (!supportedSet.has(project.environmentId)) return false;
          const summary = summaries.get(projectHubSummaryKey(project.environmentId, project.id));
          return summary?.enabled !== true;
        }) ?? null)
      : null;

  if (enabledEntries.length === 0 && setupCandidate === null) {
    return null;
  }

  let totalUnread = 0;
  let totalUrgent = 0;
  for (const entry of enabledEntries) {
    totalUnread += entry.summary.unreadOutboxCount;
    totalUrgent += entry.summary.urgentUnreadCount;
  }

  const hasOverflow = enabledEntries.length > MAX_VISIBLE_HUBS;
  const visibleEntries =
    hasOverflow && !showAll ? enabledEntries.slice(0, MAX_VISIBLE_HUBS) : enabledEntries;

  const handleToggleExpanded = () => {
    void savePreferences({ sidebarHubsExpanded: !expanded });
  };

  return (
    <View className="px-4 pb-3">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt({ context: "sidebar section listing Project Hubs" })`Hubs`}
        onPress={handleToggleExpanded}
        className="flex-row items-center justify-between gap-2 px-1 py-1.5 active:opacity-70"
      >
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
          <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
            {gt({ context: "sidebar section listing Project Hubs" })`Hubs`}
          </Text>
        </View>
        {!expanded && enabledEntries.length > 0 ? (
          <View className="flex-row items-center gap-1.5">
            <Text textRole="caption" className="text-foreground-muted">
              {enabledEntries.length}
            </Text>
            {totalUnread > 0 ? (
              <View
                className={cn(
                  "min-w-[20px] items-center justify-center rounded-full px-1.5 py-0.5",
                  totalUrgent > 0 ? "bg-danger" : "bg-warning",
                )}
              >
                <Text
                  textRole="micro"
                  className={cn(
                    "font-t3-bold",
                    totalUrgent > 0 ? "text-danger-foreground" : "text-warning-foreground",
                  )}
                >
                  {totalUnread}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </Pressable>

      {expanded ? (
        <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
          {visibleEntries.map((entry, index) => (
            <HubSidebarRow
              key={entry.key}
              project={entry.project}
              summary={entry.summary}
              active={entry.key === props.activeHubKey}
              separated={index > 0}
              onPress={() => props.onOpenProjectHub(entry.project.environmentId, entry.project.id)}
            />
          ))}

          {hasOverflow ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                showAll ? gt`Show fewer hubs` : gt`Show all ${{ count: enabledEntries.length }}`
              }
              onPress={() => setShowAll((prev) => !prev)}
              className="min-h-[40px] flex-row items-center justify-center border-t border-border-subtle px-3 py-2 active:opacity-70"
            >
              <Text textRole="caption" className="font-t3-medium text-accent">
                {showAll ? gt`Show less` : gt`Show all ${{ count: enabledEntries.length }}`}
              </Text>
            </Pressable>
          ) : null}

          {setupCandidate !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Set up a Hub for ${{ project: setupCandidate.title }}`}
              onPress={() =>
                props.onOpenProjectHub(setupCandidate.environmentId, setupCandidate.id)
              }
              className={cn(
                "min-h-[44px] flex-row items-center gap-2.5 px-3 py-2 active:opacity-70",
                visibleEntries.length > 0 && "border-t border-border-subtle",
              )}
            >
              <View className="size-[22px] items-center justify-center rounded-md bg-subtle">
                <SymbolView name="plus" size={12} tintColorClassName="accent-foreground-muted" />
              </View>
              <View className="min-w-0 flex-1">
                <Text textRole="footnote" numberOfLines={1} className="font-t3-medium text-accent">
                  {gt`Set up a Hub`}
                </Text>
                <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                  {setupCandidate.title}
                </Text>
              </View>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
