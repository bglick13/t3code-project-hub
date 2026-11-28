import { createFileRoute } from "@tanstack/react-router";

import { ProjectHubPage } from "../components/projectHub/ProjectHubPage";

export const Route = createFileRoute("/_chat/project-hub/$environmentId/$projectId")({
  component: ProjectHubPage,
});
