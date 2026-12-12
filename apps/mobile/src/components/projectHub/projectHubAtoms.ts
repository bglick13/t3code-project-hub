import type { EnvironmentId, ProjectHubSummary } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";
import { projectHubSummaryKey } from "./projectHubCapabilities";

const EMPTY_SUMMARIES_MAP: ReadonlyMap<string, ProjectHubSummary> = new Map();
const EMPTY_PROJECT_HUB_SUMMARIES_ATOM = Atom.make(EMPTY_SUMMARIES_MAP).pipe(
  Atom.withLabel("mobile-project-hub:summaries-empty"),
);

/**
 * Only subscribes to environments whose server config explicitly advertises
 * `capabilities.projectHub === true`, ensuring zero Hub RPCs on Nightly servers.
 */
export const projectHubSummariesAcrossAtom = Atom.family((environmentIdsKey: string) => {
  const environmentIds = JSON.parse(environmentIdsKey) as EnvironmentId[];
  if (environmentIds.length === 0) {
    return EMPTY_PROJECT_HUB_SUMMARIES_ATOM;
  }
  const sources = environmentIds.map((environmentId) => ({
    environmentId,
    atom: serverEnvironment.projectHubSummariesLive({ environmentId, input: {} }),
  }));
  return Atom.make((get): ReadonlyMap<string, ProjectHubSummary> => {
    const map = new Map<string, ProjectHubSummary>();
    for (const { environmentId, atom } of sources) {
      const value = AsyncResult.getOrElse(get(atom), () => null);
      if (value === null) continue;
      for (const summary of value.summaries) {
        map.set(projectHubSummaryKey(environmentId, summary.projectId), summary);
      }
    }
    return map;
  }).pipe(Atom.withLabel(`mobile-project-hub:summaries-across:${environmentIdsKey}`));
});

const EMPTY_ENV_ID_SET: ReadonlySet<EnvironmentId> = new Set();
const EMPTY_PROJECT_HUB_ENABLE_PERMITTED_ATOM = Atom.make(EMPTY_ENV_ID_SET).pipe(
  Atom.withLabel("mobile-project-hub:enable-permitted-empty"),
);

export const projectHubEnablePermittedEnvironmentsAtom = Atom.family(
  (environmentIdsKey: string) => {
    const environmentIds = JSON.parse(environmentIdsKey) as EnvironmentId[];
    if (environmentIds.length === 0) {
      return EMPTY_PROJECT_HUB_ENABLE_PERMITTED_ATOM;
    }
    const sources = environmentIds.map((environmentId) => ({
      environmentId,
      atom: serverEnvironment.projectHubEnable.permissionAtom(environmentId),
    }));
    return Atom.make((get): ReadonlySet<EnvironmentId> => {
      const permitted = new Set<EnvironmentId>();
      for (const { environmentId, atom } of sources) {
        if (get(atom)) {
          permitted.add(environmentId);
        }
      }
      return permitted;
    }).pipe(Atom.withLabel(`mobile-project-hub:enable-permitted:${environmentIdsKey}`));
  },
);
