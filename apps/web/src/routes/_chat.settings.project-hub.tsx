import { createFileRoute } from "@tanstack/react-router";

import { ProjectHubSlackSettings } from "../components/settings/ProjectHubSlackSettings";

function SettingsProjectHubRoute() {
  return <ProjectHubSlackSettings />;
}

export const Route = createFileRoute("/_chat/settings/project-hub")({
  component: SettingsProjectHubRoute,
});
