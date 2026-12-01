import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { useServerConfigs } from "../../state/entities";
import { ProjectFavicon } from "../ProjectFavicon";
import { Chip } from "../ui/Chip";
import { projectHubSummariesAcrossAtom } from "./projectHubAtoms";
import {
  filterProjectHubSupportedEnvironmentIds,
  projectHubSummaryKey,
} from "./projectHubCapabilities";

export function ProjectHubHomeStrip(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly scopedProjects: ReadonlyArray<EnvironmentProject> | null;
  readonly onOpenProjectHub: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const serverConfigs = useServerConfigs();
  const supportedEnvironmentIds = filterProjectHubSupportedEnvironmentIds(serverConfigs);
  const supportedSet = new Set(supportedEnvironmentIds);
  const summariesKey = JSON.stringify(supportedEnvironmentIds);
  const summaries = useAtomValue(projectHubSummariesAcrossAtom(summariesKey));

  if (supportedEnvironmentIds.length === 0) {
    return null;
  }

  const candidateProjects = (props.scopedProjects ?? props.projects).filter((project) =>
    supportedSet.has(project.environmentId),
  );
  if (candidateProjects.length === 0) {
    return null;
  }

  // When unfiltered, highlight projects that have Project Hub enabled; when filtered to a specific
  // project scope, also offer a quick-launch entry to enable or open its Hub.
  const visibleProjects =
    props.scopedProjects !== null
      ? candidateProjects.slice(0, 2)
      : candidateProjects.filter(
          (project) =>
            summaries.get(projectHubSummaryKey(project.environmentId, project.id))?.enabled ===
            true,
        );

  if (visibleProjects.length === 0) {
    return null;
  }

  return (
    <View className="pb-2">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2 px-5"
      >
        {visibleProjects.map((project) => {
          const summary = summaries.get(projectHubSummaryKey(project.environmentId, project.id));
          const unread = summary?.unreadOutboxCount ?? 0;
          const ready = summary?.readyTaskCount ?? 0;
          const suffix =
            unread > 0
              ? gt(" · {count} unread", { count: unread })
              : ready > 0
                ? gt(" · {count} ready", { count: ready })
                : "";
          const label =
            props.scopedProjects !== null
              ? gt("Project Hub{suffix}", { suffix })
              : `${project.title}${suffix}`;
          return (
            <Chip
              key={`${project.environmentId}:${project.id}`}
              label={label}
              leading={
                <ProjectFavicon
                  environmentId={project.environmentId}
                  projectTitle={project.title}
                  workspaceRoot={project.workspaceRoot}
                  faviconPath={project.faviconPath}
                  projectIcon={project.projectIcon}
                  size={16}
                />
              }
              size="small"
              selected={unread > 0}
              accessibilityLabel={gt("Open Project Hub for {project}", { project: project.title })}
              onPress={() => props.onOpenProjectHub(project.environmentId, project.id)}
            />
          );
        })}
      </ScrollView>
    </View>
  );
}
