import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
  handleNewThread: vi.fn(async () => undefined),
  projectHubCapability: false,
  projectHubEnvironmentIds: null as ReadonlyArray<EnvironmentId> | null,
  connectedEnvironmentIds: null as ReadonlyArray<EnvironmentId> | null,
  enabledHubKeys: new Set<string>(),
  canListShares: true,
  canReadShare: true,
  canManageShare: true,
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(jumpBindings),
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubArtifactShareList: {
        ...actual.serverEnvironment.projectHubArtifactShareList,
        permissionAtom: (() => Atom.make(entities.canListShares)) as never,
      },
      projectHubArtifactShareGet: {
        ...actual.serverEnvironment.projectHubArtifactShareGet,
        permissionAtom: (() => Atom.make(entities.canReadShare)) as never,
      },
      projectHubArtifactSharePublish: {
        ...actual.serverEnvironment.projectHubArtifactSharePublish,
        permissionAtom: (() => Atom.make(entities.canManageShare)) as never,
      },
    },
  };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("./projectHub/projectHubUtils", async (original) => {
  const actual = await original<typeof import("./projectHub/projectHubUtils")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    projectHubSummariesAcrossAtom: ((key: string) => {
      const envIds = new Set(JSON.parse(key) as string[]);
      const map = new Map<string, { readonly enabled: boolean }>();
      for (const hubKey of entities.enabledHubKeys) {
        const [envId] = hubKey.split(":");
        if (envId && envIds.has(envId)) {
          map.set(hubKey, { enabled: true });
        }
      }
      return Atom.make(map);
    }) as never,
  };
});
vi.mock("../state/environments", async (original) => {
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    useConnectedEnvironmentIds: (() =>
      entities.connectedEnvironmentIds ??
      (entities.projectHubCapability
        ? (entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")])
        : actual.useConnectedEnvironmentIds())) as never,
    useEnvironments: (() => {
      if (!entities.projectHubCapability) return actual.useEnvironments();
      const envIds = entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")];
      const connected = new Set(entities.connectedEnvironmentIds ?? envIds);
      return {
        environments: envIds.map((environmentId, index) => ({
          environmentId,
          label: index === 0 ? "Local" : String(environmentId),
          entry: {
            target: {
              _tag: index === 0 ? "PrimaryConnectionTarget" : "RemoteConnectionTarget",
            },
          },
          connection: { phase: connected.has(environmentId) ? "connected" : "disconnected" },
          serverConfig: {
            environment: {
              platform: { machine: "server" },
              capabilities: { projectHub: true },
            },
          },
        })),
      };
    }) as never,
  };
});
vi.mock("../state/entities", async (original) => {
  const actual = await original<typeof import("../state/entities")>();
  return {
    ...actual,
    useProjects: () => entities.projects,
    useVisibleThreadShells: () => entities.threads,
    useDelegatedUnderParent: () => entities.delegatedUnderParent,
    useServerConfigs: (() => {
      if (!entities.projectHubCapability) return actual.useServerConfigs();
      const envIds = entities.projectHubEnvironmentIds ?? [EnvironmentId.make("local")];
      return new Map(
        envIds.map((environmentId) => [
          environmentId,
          { environment: { capabilities: { projectHub: true } } },
        ]),
      );
    }) as never,
  };
});

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
  entities.projectHubCapability = state.projectHubCapability ?? false;
  entities.projectHubEnvironmentIds = state.projectHubEnvironmentIds ?? null;
  entities.connectedEnvironmentIds = state.connectedEnvironmentIds ?? null;
  entities.enabledHubKeys = state.enabledHubKeys ?? new Set();
  entities.canListShares = state.canListShares ?? true;
  entities.canReadShare = state.canReadShare ?? true;
  entities.canManageShare = state.canManageShare ?? true;
  entities.handleNewThread.mockClear();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread" })],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          Composer
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([
      { environmentId, threadId, title: "Drag this thread" },
    ]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      delegatedUnderParent: new Set([threadKey({ environmentId, threadId: delegatedId })]),
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("starts a thread in an open copy when the current project's copy is archived", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example/acme",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/acme.git",
      },
    };
    const archived = {
      ...makeProject("acme"),
      repositoryIdentity,
      archivedAt: "2026-03-02T00:00:00.000Z",
    };
    const open = {
      ...makeProject("acme"),
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    };
    setup({
      projects: [archived, open],
      activeThread: makeThreadFixture({
        environmentId: archived.environmentId,
        projectId: archived.id,
      }),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await page.getByRole("option", { name: /acme/i }).click();

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: open.environmentId,
        projectId: open.id,
      }),
    );
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl+1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("leaves a submenu only on a fresh, unmodified Backspace", async () => {
    setup({ projects: [makeProject("Acme"), makeProject("Beta")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    const rootInput = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(rootInput).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    const submenuInput = page.getByPlaceholder("Search...");
    await expect.element(submenuInput).toHaveFocus();

    for (const init of [
      { repeat: true },
      { ctrlKey: true },
      { isComposing: true },
    ] satisfies ReadonlyArray<KeyboardEventInit>) {
      const event = new KeyboardEvent("keydown", {
        key: "Backspace",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      await act(() => submenuInput.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(submenuInput).toBeVisible();
    }

    await userEvent.keyboard("{Backspace}");
    await expect.element(rootInput).toHaveFocus();
  });

  it("ignores repeated Escape keydowns after stepping back from file search", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    const palette = page.getByTestId("command-palette");
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");

    await act(() => {
      dispatchCommandPalette({
        _tag: "OpenChildSearch",
        mode: "files",
        context: { query: "", linkedThreadSearch: null },
      });
    });
    await expect.element(palette).toHaveAttribute("data-palette-mode", "files");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();

    await act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(useCommandPaletteStore.getState().open).toBe(true);
    await expect.element(palette).toHaveAttribute("data-palette-mode", "command");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette).not.toBeInTheDocument();
  });

  it("offers Enable Project Hub / Open Project Hub for the active project and Switch Project Hub for other enabled Hubs", async () => {
    const alpha = makeProject("Alpha");
    const beta = makeProject("Beta");

    // Not offered when capabilities.projectHub is false.
    {
      setup({ projects: [alpha], projectHubCapability: false });
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Project Hub" });
      await expect
        .element(page.getByRole("option", { name: /Project Hub/ }))
        .not.toBeInTheDocument();
    }

    // Active project without Hub shows "Enable Project Hub", and another enabled Hub is reachable via "Switch Project Hub".
    {
      setup({
        projects: [alpha, beta],
        activeThread: makeThreadFixture({
          environmentId: alpha.environmentId,
          projectId: alpha.id,
          id: ThreadId.make("t-alpha"),
          title: "Alpha thread",
        }),
        projectHubCapability: true,
        enabledHubKeys: new Set(["local:Beta"]),
      });
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Enable Project Hub" });
      const enableRow = page.getByRole("option", { name: /Enable Project Hub/ });
      await expect.element(enableRow).toBeVisible();
      await enableRow.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Alpha");
      });

      // Searching for the other enabled Hub jumps straight to it via Switch Project Hub.
      openCommandPalette({ query: "Switch Project Hub Beta" });
      const switchBeta = page.getByRole("option", { name: /Switch Project Hub: Beta/ });
      await expect.element(switchBeta).toBeVisible();
      await switchBeta.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
      });
    }

    // Active project with Hub enabled shows "Open Project Hub".
    {
      setup({
        projects: [alpha],
        activeThread: makeThreadFixture({
          environmentId: alpha.environmentId,
          projectId: alpha.id,
          id: ThreadId.make("t-alpha-enabled"),
          title: "Alpha thread",
        }),
        projectHubCapability: true,
        enabledHubKeys: new Set(["local:Alpha"]),
      });
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Open Project Hub" });
      const openRow = page.getByRole("option", { name: /Open Project Hub/ });
      await expect.element(openRow).toBeVisible();
      await openRow.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Alpha");
      });
    }
  });

  it("excludes disconnected Hub checkouts and prefers connected checkouts in Cmd+K", async () => {
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("remote");
    const sharedRepo = {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    };
    const disconnectedLocal: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-local"),
      environmentId: localEnv,
      repositoryIdentity: sharedRepo,
    };
    const connectedRemote: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-remote"),
      environmentId: remoteEnv,
      repositoryIdentity: sharedRepo,
    };

    // Single disconnected checkout with cached capabilities.projectHub shows no Hub action.
    {
      setup({
        projects: [disconnectedLocal],
        activeThread: makeThreadFixture({
          environmentId: localEnv,
          projectId: disconnectedLocal.id,
          id: ThreadId.make("t-disconnected-only"),
          title: "Disconnected thread",
        }),
        projectHubCapability: true,
        projectHubEnvironmentIds: [localEnv],
        connectedEnvironmentIds: [],
        enabledHubKeys: new Set([`${localEnv}:${disconnectedLocal.id}`]),
      });
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Project Hub" });
      await expect
        .element(page.getByRole("option", { name: /Project Hub/ }))
        .not.toBeInTheDocument();
    }

    // Disconnected primary checkout alongside a connected remote checkout targets the connected checkout.
    {
      setup({
        projects: [disconnectedLocal, connectedRemote],
        activeThread: makeThreadFixture({
          environmentId: localEnv,
          projectId: disconnectedLocal.id,
          id: ThreadId.make("t-disconnected-primary"),
          title: "Primary disconnected thread",
        }),
        projectHubCapability: true,
        projectHubEnvironmentIds: [localEnv, remoteEnv],
        connectedEnvironmentIds: [remoteEnv],
        enabledHubKeys: new Set([`${localEnv}:${disconnectedLocal.id}`]),
      });
      await using screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Enable Project Hub" });
      const enableRow = page.getByRole("option", { name: /Enable Project Hub/ });
      await expect.element(enableRow).toBeVisible();
      await enableRow.click();
      await vi.waitFor(() => {
        expect(screen.router?.state.location.pathname).toBe("/project-hub/remote/shared-remote");
      });
    }
  });

  it("targets the current /project-hub/$environmentId/$projectId route project first in Cmd+K", async () => {
    const alpha = makeProject("Alpha");
    const beta = makeProject("Beta");

    setup({
      projects: [alpha, beta],
      activeThread: makeThreadFixture({
        environmentId: alpha.environmentId,
        projectId: alpha.id,
        id: ThreadId.make("t-unrelated-alpha"),
        title: "Unrelated Alpha thread",
      }),
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });

    openCommandPalette({ query: "Open Project Hub" });
    const openRow = page.getByRole("option", { name: /Open Project Hub/ });
    await expect.element(openRow).toBeVisible();
    expect(openRow.element().textContent).toContain("Beta");
    expect(openRow.element().textContent).not.toContain("Alpha");
    await openRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
    });
  });

  it("targets the explicit unconfigured sibling checkout on its /project-hub route instead of an enabled sibling", async () => {
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("remote");
    const sharedRepo = {
      canonicalKey: "github.com/acme/shared",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/shared.git",
      },
    };
    const enabledSibling: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-local"),
      environmentId: localEnv,
      repositoryIdentity: sharedRepo,
    };
    const unconfiguredSibling: Project = {
      ...makeProject("Shared"),
      id: ProjectId.make("shared-remote"),
      environmentId: remoteEnv,
      repositoryIdentity: sharedRepo,
    };

    setup({
      projects: [enabledSibling, unconfiguredSibling],
      projectHubCapability: true,
      projectHubEnvironmentIds: [localEnv, remoteEnv],
      connectedEnvironmentIds: [localEnv, remoteEnv],
      enabledHubKeys: new Set([`${localEnv}:${enabledSibling.id}`]),
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/remote/shared-remote",
    });

    openCommandPalette({ query: "Enable Project Hub" });
    const enableRow = page.getByRole("option", { name: /Enable Project Hub/ });
    await expect.element(enableRow).toBeVisible();
    await enableRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/remote/shared-remote");
    });
  });

  it("offers View shared artifacts and Share current artifact commands when Project Hub is enabled", async () => {
    const beta = makeProject("Beta");

    setup({
      projects: [beta],
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });

    openCommandPalette({ query: "View shared artifacts" });
    const viewSharedRow = page.getByRole("option", { name: /View shared artifacts/ });
    await expect.element(viewSharedRow).toBeVisible();
    await viewSharedRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
      expect(screen.router?.state.location.searchStr).toContain("tab=artifacts");
    });

    openCommandPalette({ query: "Share current artifact" });
    const shareCurrentRow = page.getByRole("option", { name: /Share current artifact/ });
    await expect.element(shareCurrentRow).toBeVisible();
    await shareCurrentRow.click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
      expect(screen.router?.state.location.searchStr).toContain("tab=artifacts");
    });
  });

  it("hides share palette commands when share permissions are denied", async () => {
    const beta = makeProject("Beta");

    setup({
      projects: [beta],
      projectHubCapability: true,
      enabledHubKeys: new Set(["local:Beta"]),
      canListShares: false,
      canReadShare: false,
      canManageShare: false,
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/project-hub/local/Beta",
    });

    openCommandPalette({ query: "View shared artifacts" });
    await expect
      .element(page.getByRole("option", { name: /View shared artifacts/ }))
      .not.toBeInTheDocument();

    openCommandPalette({ query: "Share current artifact" });
    await expect
      .element(page.getByRole("option", { name: /Share current artifact/ }))
      .not.toBeInTheDocument();
    expect(screen.router?.state.location.pathname).toBe("/project-hub/local/Beta");
  });
});
