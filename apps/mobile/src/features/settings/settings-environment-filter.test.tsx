import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [],
}));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "repository" }),
}));

import {
  SettingsEnvironmentFilterProvider,
  useSettingsEnvironmentFilter,
} from "./settings-environment-filter";

it("keeps getSelectedProjectKey synchronized across close resets and route-opened projects", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let latest: ReturnType<typeof useSettingsEnvironmentFilter> | null = null;

  function Probe() {
    const filter = useSettingsEnvironmentFilter();
    useEffect(() => {
      latest = filter;
    });
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <SettingsEnvironmentFilterProvider open routeProjectKey={null}>
          <Probe />
        </SettingsEnvironmentFilterProvider>,
      );
    });

    act(() => {
      latest!.selectProject("project-a");
    });
    expect(latest!.selectedProjectKey).toBe("project-a");
    expect(latest!.getSelectedProjectKey()).toBe("project-a");

    // Closing Settings clears both state and the imperative ref.
    await act(async () => {
      root.render(
        <SettingsEnvironmentFilterProvider open={false} routeProjectKey={null}>
          <Probe />
        </SettingsEnvironmentFilterProvider>,
      );
    });
    expect(latest!.selectedProjectKey).toBeNull();
    expect(latest!.getSelectedProjectKey()).toBeNull();

    // Reopening Settings directly on Project B via route params syncs the imperative ref too.
    await act(async () => {
      root.render(
        <SettingsEnvironmentFilterProvider open routeProjectKey="project-b">
          <Probe />
        </SettingsEnvironmentFilterProvider>,
      );
    });
    expect(latest!.selectedProjectKey).toBe("project-b");
    expect(latest!.getSelectedProjectKey()).toBe("project-b");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
