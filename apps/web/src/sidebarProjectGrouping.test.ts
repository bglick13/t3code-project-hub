import { EnvironmentId, ProjectId, type ProjectHubSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarHubEntries, type SidebarProjectSnapshot } from "./sidebarProjectGrouping";

const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");

function group(name: string, members: ReadonlyArray<[EnvironmentId, string]>) {
  return {
    displayName: name,
    memberProjects: members.map(([environmentId, id]) => ({
      environmentId,
      id: ProjectId.make(id),
      environmentLabel: null,
    })),
  } as unknown as SidebarProjectSnapshot;
}

describe("buildSidebarHubEntries", () => {
  it("names the environment only for Hubs that share a name", () => {
    const enabled = new Set(["laptop:site", "vps:site-vps", "vps:api"]);
    const entries = buildSidebarHubEntries({
      groups: [
        group("site", [[laptop, "site"]]),
        group("site", [[vps, "site-vps"]]),
        group("api", [[vps, "api"]]),
      ],
      getSummary: (ref) =>
        ({
          enabled: enabled.has(`${ref.environmentId}:${ref.projectId}`),
          unreadOutboxCount: 0,
          urgentUnreadCount: 0,
          coordinatorThreadId: null,
        }) as unknown as ProjectHubSummary,
      resolveEnvironmentLabel: (environmentId) => (environmentId === laptop ? "Laptop" : "VPS"),
    });

    expect(entries.map((entry) => [entry.group.displayName, entry.environmentLabel])).toEqual([
      ["api", null],
      ["site", "Laptop"],
      ["site", "VPS"],
    ]);
  });
});
