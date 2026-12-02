import { createFileRoute } from "@tanstack/react-router";

import { ProjectHubPage } from "../components/projectHub/ProjectHubPage";
import { parseProjectHubTab, type ProjectHubTab } from "../components/projectHub/projectHubUtils";

export interface ProjectHubRouteSearch {
  tab?: ProjectHubTab | undefined;
}

export const Route = createFileRoute("/_chat/project-hub/$environmentId/$projectId")({
  validateSearch: (raw: Record<string, unknown>): ProjectHubRouteSearch => ({
    tab: parseProjectHubTab(raw.tab),
  }),
  component: ProjectHubPage,
});
