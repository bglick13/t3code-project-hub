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

function summaryFor(enabled: ReadonlySet<string>, unread: ReadonlySet<string> = new Set()) {
  return (ref: { environmentId: EnvironmentId; projectId: ProjectId }) => {
    const key = `${ref.environmentId}:${ref.projectId}`;
    return {
      enabled: enabled.has(key),
      unreadOutboxCount: unread.has(key) ? 3 : 0,
      urgentUnreadCount: unread.has(key) ? 1 : 0,
      coordinatorThreadId: null,
    } as unknown as ProjectHubSummary;
  };
}

describe("buildSidebarHubEntries", () => {
  it("follows the saved order, ignores unread and gone Hubs, and appends new Hubs by name", () => {
    const entries = buildSidebarHubEntries({
      groups: [
        group("alpha", [[laptop, "alpha"]]),
        group("zeta", [[laptop, "zeta"]]),
        group("site", [[laptop, "site"]]),
        group("site", [[vps, "site"]]),
        group("beta", [[vps, "beta"]]),
      ],
      order: ["vps:site", "laptop:gone", "laptop:zeta", "laptop:site"],
      getSummary: summaryFor(
        new Set(["laptop:alpha", "laptop:zeta", "laptop:site", "vps:site", "vps:beta"]),
        new Set(["vps:beta"]),
      ),
      resolveEnvironmentLabel: (environmentId) => (environmentId === laptop ? "Laptop" : "VPS"),
    });

    expect(entries.map((entry) => entry.key)).toEqual([
      "vps:site",
      "laptop:zeta",
      "laptop:site",
      "laptop:alpha",
      "vps:beta",
    ]);
  });

  it("names the environment only for Hubs that share a name", () => {
    const enabled = new Set(["laptop:site", "vps:site-vps", "vps:api"]);
    const entries = buildSidebarHubEntries({
      order: [],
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
