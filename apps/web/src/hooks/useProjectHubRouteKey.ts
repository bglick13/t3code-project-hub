import { useParams } from "@tanstack/react-router";

/** `environmentId:projectId` while a Project Hub page is open; only that route has a projectId. */
export function useProjectHubRouteKey(): string | null {
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const projectId = useParams({ strict: false, select: (params) => params.projectId });
  return environmentId && projectId ? `${environmentId}:${projectId}` : null;
}
