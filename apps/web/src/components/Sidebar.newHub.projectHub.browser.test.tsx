import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectHubSummary,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useProjectHubRouteKey } from "../hooks/useProjectHubRouteKey";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import {
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import type { Project } from "../types";
import { useUiStateStore } from "../uiStateStore";
import {
  closeNewProjectHubDialog,
  NewProjectHubDialogHost,
} from "./projectHub/NewProjectHubDialog";
import {
  projectHubEnablePermittedEnvironmentsAtom,
  projectHubSummariesAcrossAtom,
  projectHubSummariesLoadedAcrossAtom,
} from "./projectHub/projectHubUtils";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useProjectHubRouteKey", { spy: true });
vi.mock(import("./projectHub/projectHubUtils"), async (original) => ({
  ...(await original()),
  projectHubSummariesAcrossAtom: vi.fn(),
  projectHubSummariesLoadedAcrossAtom: vi.fn(),
  projectHubEnablePermittedEnvironmentsAtom: vi.fn(),
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const local = EnvironmentId.make("local");

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: local,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function setup(input: {
  projects?: readonly Project[];
  summaries?: ReadonlyArray<readonly [string, ProjectHubSummary]>;
  canEnableHub?: boolean;
}): Disposable {
  const stack = new DisposableStack();
  stack.defer(() => {
    closeNewProjectHubDialog();
    useUiStateStore.setState({ hubOrder: [] });
  });
  closeNewProjectHubDialog();
  useUiStateStore.setState({ hubOrder: [] });
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  localStorage.removeItem("t3code:sidebar:hubs-expanded");
  localStorage.setItem("t3code:sidebar:hub-setup-dismissed", "true");

  const config = {
    scratchWorkspaceRoot: null,
    shellThreadFamilies: false,
    environment: { platform: { os: "linux" }, capabilities: { projectHub: true } },
    settings: {},
  } as unknown as EnvironmentServerConfig;

  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(local);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([local]);
  vi.mocked(useEnvironments).mockReturnValue({
    environments: [
      {
        environmentId: local,
        label: "Local",
        displayUrl: null,
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: config,
      },
    ],
  } as unknown as ReturnType<typeof useEnvironments>);
  vi.mocked(useProjects).mockReturnValue([...(input.projects ?? [])]);
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useQuietThreadShell).mockReturnValue(null);
  vi.mocked(useServerConfigs).mockReturnValue(new Map([[local, config]]));
  vi.mocked(projectHubSummariesAcrossAtom).mockReturnValue(
    Atom.make(new Map(input.summaries ?? [])),
  );
  vi.mocked(projectHubSummariesLoadedAcrossAtom).mockReturnValue(Atom.make(true));
  vi.mocked(projectHubEnablePermittedEnvironmentsAtom).mockReturnValue(
    Atom.make<ReadonlySet<EnvironmentId>>(
      input.canEnableHub === false ? new Set<EnvironmentId>() : new Set<EnvironmentId>([local]),
    ),
  );
  vi.mocked(useProjectHubRouteKey).mockReturnValue(null);
  return stack;
}

describe("Sidebar inline New Project Hub trigger", () => {
  it("shows the + New Project Hub button even when 0 Hubs are enabled and opens NewProjectHubDialog", async () => {
    using _setup = setup({ projects: [project("alpha")], summaries: [], canEnableHub: true });
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          <NewProjectHubDialogHost />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    const plusButton = screen.getByTestId("sidebar-new-hub-button");
    await expect.element(plusButton).toBeVisible();
    await expect.element(plusButton).toHaveAttribute("aria-label", "New Project Hub");

    await userEvent.click(plusButton);
    await expect.element(page.getByTestId("new-project-hub-dialog")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "New Project Hub" })).toBeVisible();
  });

  it("hides the + button and empty Hubs section when Hub enable permission is denied", async () => {
    using _setup = setup({ projects: [project("alpha")], summaries: [], canEnableHub: false });
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector('[data-testid="sidebar-new-hub-button"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="sidebar-hubs-toggle"]')).toBeNull();
  });
});
