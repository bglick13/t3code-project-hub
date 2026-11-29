import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ProjectHubSnapshot,
  type ProjectHubSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { Project } from "../../types";

const LOCAL_ENV_ID = EnvironmentId.make("env-local-mac");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote-devbox");
const LOCAL_PROJECT_ID = ProjectId.make("proj-local-repo");
const REMOTE_PROJECT_ID = ProjectId.make("proj-remote-repo");

const navigateSpy = vi.fn();
let mockRouteParams = {
  environmentId: LOCAL_ENV_ID as string,
  projectId: LOCAL_PROJECT_ID as string,
};
let mockRouteSearch: { readonly tab?: "threads" | "board" } = {};
let mockSnapshot: ProjectHubSnapshot | null = null;
let mockProjectGroups: SidebarProjectSnapshot[] = [];
let mockServerConfigs = new Map<EnvironmentId, unknown>();
let mockSummariesByEnv = new Map<EnvironmentId, ReadonlyArray<ProjectHubSummary>>();

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useParams: (() => mockRouteParams) as never,
  useSearch: (() => mockRouteSearch) as never,
  useLocation: (() => "") as never,
  useNavigate: (() => navigateSpy) as never,
  Link: (({ children }: { readonly children?: ReactNode }) => <a>{children}</a>) as never,
}));

vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => vi.fn(),
}));

vi.mock(import("../../hooks/useSidebarProjectGroups"), () => ({
  useSidebarProjectGroups: () => mockProjectGroups,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (({
    environmentId,
    projectId,
  }: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
  }) => ({
    id: projectId,
    environmentId,
    title: "t3code",
    workspaceRoot: "/workspace/t3code",
  })) as never,
  useQuietThreadShell: () => null,
  useServerConfigs: (() => mockServerConfigs) as never,
  useThreadShellsForProjectRefs: () => [],
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => [LOCAL_ENV_ID, REMOTE_ENV_ID],
  useEnvironmentIdentities: () => [
    { environmentId: LOCAL_ENV_ID, label: "MacBook" },
    { environmentId: REMOTE_ENV_ID, label: "Devbox" },
  ],
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data:
      mockSnapshot === null ? undefined : { status: "supported" as const, snapshot: mockSnapshot },
    error: null,
  })) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSummariesLive: (({ environmentId }: { environmentId: EnvironmentId }) =>
        Atom.make(
          AsyncResult.success({
            summaries: mockSummariesByEnv.get(environmentId) ?? [],
          }),
        )) as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success" as const, value: {} })) as never,
}));

vi.mock(import("../ui/sidebar"), () => ({
  SidebarInset: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock(import("./ProjectHubThreadsTab"), () => ({
  ProjectHubThreadsTab: () => <div>Threads Tab Stub</div>,
}));

vi.mock(import("./ProjectHubEmbeddedThread"), () => ({
  ProjectHubEmbeddedThread: () => <div>Embedded Thread Stub</div>,
}));

import { ProjectHubPage } from "./ProjectHubPage";

function makeProject(overrides: Partial<Project>): Project {
  return {
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    title: "t3code",
    workspaceRoot: "/workspace/t3code",
    repositoryIdentity: {
      canonicalKey: "github.com/t3/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/t3/t3code.git",
      },
    },
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

function makeSnapshot(projectId: ProjectId, enabled: boolean): ProjectHubSnapshot {
  const now = "2026-11-28T15:00:00.000Z";
  return {
    projectId,
    config: enabled
      ? {
          projectId,
          enabled: true,
          goal: "Coordinate multi-env repo",
          coordinatorThreadId: null,
          coordinatorModelSelection: null,
          workerModelPreferences: { implementation: null, review: null },
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: null,
          },
          dreamConfig: {
            enabled: false,
            modelSelection: null,
            idleMinutes: 30,
            minEvents: 5,
            lastDreamAt: null,
          },
          rotationConfig: {
            enabled: true,
            maxTurnsBeforeRotate: 40,
            maxHoursBeforeRotate: 24,
            lastRotatedAt: null,
            rotationCount: 0,
          },
          allowCrossProjectMessages: true,
          inboxCoalesceMs: 1000,
          createdAt: now,
          updatedAt: now,
        }
      : null,
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    inboxCounts: { ...DEFAULT_PROJECT_INBOX_STATUS_COUNTS },
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

function makeSummary(projectId: ProjectId, enabled: boolean): ProjectHubSummary {
  return {
    projectId,
    enabled,
    goal: "",
    coordinatorThreadId: null,
    unreadOutboxCount: 0,
    urgentUnreadCount: 0,
    unreadUrgentOutbox: [],
    readyTaskCount: 0,
    claimedTaskCount: 0,
    blockedTaskCount: 0,
    pendingInboxCount: 0,
  };
}

function setupMultiEnvFixtures() {
  const localProject = makeProject({
    id: LOCAL_PROJECT_ID,
    environmentId: LOCAL_ENV_ID,
    workspaceRoot: "/Users/ben/t3code",
  });
  const remoteProject = makeProject({
    id: REMOTE_PROJECT_ID,
    environmentId: REMOTE_ENV_ID,
    workspaceRoot: "/srv/t3code",
  });
  mockProjectGroups = buildSidebarProjectSnapshots({
    projects: [localProject, remoteProject],
    settings: {
      sidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingOverrides: {},
    },
    primaryEnvironmentId: LOCAL_ENV_ID,
    resolveEnvironmentLabel: (envId) => (envId === REMOTE_ENV_ID ? "Devbox" : "MacBook"),
  });
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
    [REMOTE_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);
  mockSummariesByEnv = new Map([
    [LOCAL_ENV_ID, [makeSummary(LOCAL_PROJECT_ID, false)]],
    [REMOTE_ENV_ID, [makeSummary(REMOTE_PROJECT_ID, true)]],
  ]);
}

it("renders the breadcrumb environment switcher on multi-env Project Hub onboarding and switches environments in one click", async () => {
  navigateSpy.mockClear();
  setupMultiEnvFixtures();
  mockRouteParams = { environmentId: LOCAL_ENV_ID, projectId: LOCAL_PROJECT_ID };
  mockRouteSearch = { tab: "board" };
  mockSnapshot = makeSnapshot(LOCAL_PROJECT_ID, false);

  await using _screen = await render(<ProjectHubPage />);

  const switcher = page.getByRole("button", {
    name: "Switch Project Hub environment (MacBook)",
  });
  await expect.element(switcher).toBeVisible();
  await userEvent.click(switcher);

  await expect.element(page.getByRole("menuitem", { name: /MacBook/ })).toBeVisible();
  const devboxItem = page.getByRole("menuitem", { name: /Devbox/ });
  await expect.element(devboxItem).toBeVisible();
  await expect.element(page.getByText("Enabled", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Not enabled", { exact: true })).toBeVisible();

  await userEvent.click(devboxItem);
  expect(navigateSpy).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: {
      environmentId: REMOTE_ENV_ID,
      projectId: REMOTE_PROJECT_ID,
    },
    search: { tab: "board" },
  });
});

it("renders the breadcrumb environment switcher in enabled split-workspace view and hides it when only one environment supports Project Hub", async () => {
  navigateSpy.mockClear();
  setupMultiEnvFixtures();
  mockRouteParams = { environmentId: REMOTE_ENV_ID, projectId: REMOTE_PROJECT_ID };
  mockRouteSearch = {};
  mockSnapshot = makeSnapshot(REMOTE_PROJECT_ID, true);

  {
    await using _screen = await render(<ProjectHubPage />);
    const switcher = page.getByRole("button", {
      name: "Switch Project Hub environment (Devbox)",
    });
    await expect.element(switcher).toBeVisible();
  }

  // Disable Project Hub capability on local -> only one hub-capable environment remains -> switcher hidden.
  mockServerConfigs = new Map([
    [LOCAL_ENV_ID, { environment: { capabilities: { projectHub: false } } }],
    [REMOTE_ENV_ID, { environment: { capabilities: { projectHub: true } } }],
  ]);

  {
    await using _screen = await render(<ProjectHubPage />);
    await expect
      .element(page.getByRole("button", { name: /Switch Project Hub environment/ }))
      .not.toBeInTheDocument();
  }
});

it("keeps the environment switcher visible on narrow screens when starting on the Workspace pane", async () => {
  await page.viewport(640, 800);
  navigateSpy.mockClear();
  setupMultiEnvFixtures();
  mockRouteParams = { environmentId: REMOTE_ENV_ID, projectId: REMOTE_PROJECT_ID };
  mockRouteSearch = { tab: "board" };
  mockSnapshot = makeSnapshot(REMOTE_PROJECT_ID, true);

  await using _screen = await render(<ProjectHubPage />);

  const switcher = page.getByRole("button", {
    name: "Switch Project Hub environment (Devbox)",
  });
  await expect.element(switcher).toBeVisible();
  await userEvent.click(switcher);

  const macbookItem = page.getByRole("menuitem", { name: /MacBook/ });
  await expect.element(macbookItem).toBeVisible();
  await userEvent.click(macbookItem);
  expect(navigateSpy).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: {
      environmentId: LOCAL_ENV_ID,
      projectId: LOCAL_PROJECT_ID,
    },
    search: { tab: "board" },
  });
});
