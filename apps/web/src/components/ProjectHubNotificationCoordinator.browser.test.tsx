import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectHubSnapshot,
  type ProjectHubSummary,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  mode: "notifications" as "off" | "notifications" | "sound" | "notifications-and-sound",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  navigate: vi.fn(),
  hubNavigate: vi.fn(),
  sound: vi.fn(),
  settingsListeners: new Set<() => void>(),
  routeListeners: new Set<() => void>(),
  badgeClearListeners: new Set<() => void>(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useNavigate: (() => state.hubNavigate) as never,
    Link: (({ children }: { children?: unknown }) => children ?? null) as never,
  };
});
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSummariesLive: (({ environmentId }: { environmentId: string }) =>
        summariesAtom(environmentId)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
      get connectedEnvironmentIdsAtom() {
        return connectedEnvironmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => null) as never,
  useThreadShellsForProjectRefs: (() => []) as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => vi.fn(async () => ({ _tag: "Success" }))) as never,
}));
vi.mock(import("../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: () => vi.fn(),
}));
vi.mock(import("./projectHub/ProjectHubEmbeddedThread"), () => ({
  ProjectHubEmbeddedThread: ({ threadId }: { readonly threadId: string }) => (
    <div data-testid={`embedded-thread-${threadId}`}>{threadId}</div>
  ),
}));
vi.mock(import("./projectHub/ProjectHubThreadsTab"), () => ({
  ProjectHubThreadsTab: ({
    onSelectThread,
  }: {
    readonly onSelectThread: (threadId: ThreadId) => void;
  }) => (
    <div data-testid="hub-tab-threads">
      <button type="button" onClick={() => onSelectThread(ThreadId.make("worker-1"))}>
        Inspect worker
      </button>
    </div>
  ),
}));
vi.mock(import("./projectHub/ProjectHubBoardTab"), () => ({
  ProjectHubBoardTab: () => <div data-testid="hub-tab-board">Board</div>,
}));
vi.mock(import("./projectHub/ProjectHubMemoryTab"), () => ({
  ProjectHubMemoryTab: () => <div data-testid="hub-tab-memory">Memory</div>,
}));
vi.mock(import("./projectHub/ProjectHubArtifactsTab"), () => ({
  ProjectHubArtifactsTab: () => <div data-testid="hub-tab-artifacts">Artifacts</div>,
}));
vi.mock(import("./projectHub/ProjectHubOverviewTab"), () => ({
  ProjectHubOverviewTab: () => <div data-testid="hub-tab-overview">Overview</div>,
}));
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
}));

import { startProjectHubNotifications } from "./ProjectHubNotificationCoordinator";
import { ProjectHubSplitWorkspace } from "./projectHub/ProjectHubPage";
import { projectHubTabFocusRequestAtom } from "./projectHub/projectHubUtils";

const shellAtom = Atom.family((_id: string) => Atom.make<unknown>({ status: "idle" }));
const summariesAtom = Atom.family((_id: string) =>
  Atom.make<AsyncResult.AsyncResult<{ readonly summaries: ReadonlyArray<ProjectHubSummary> }>>(
    AsyncResult.initial(),
  ),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const makeSummary = (
  projectId: ProjectId,
  alerts: ProjectHubSummary["unreadUrgentOutbox"],
): ProjectHubSummary => ({
  projectId,
  enabled: true,
  goal: "Ship Hub",
  coordinatorThreadId: null,
  unreadOutboxCount: alerts.length,
  urgentUnreadCount: alerts.length,
  unreadUrgentOutbox: alerts,
  readyTaskCount: 0,
  claimedTaskCount: 0,
  blockedTaskCount: 0,
  pendingInboxCount: 0,
});

function createTestRouter(initialMatches: ReadonlyArray<Record<string, unknown>> = []) {
  const routerState = { matches: [...initialMatches] };
  const router = {
    state: routerState,
    navigate: state.navigate,
    subscribe: (event: string, listener: () => void) => {
      if (event === "onResolved") state.routeListeners.add(listener);
      return () => {
        state.routeListeners.delete(listener);
      };
    },
  } as unknown as AnyRouter;
  return {
    router,
    setMatches: (matches: ReadonlyArray<Record<string, unknown>>) => {
      routerState.matches = [...matches];
      for (const listener of state.routeListeners) listener();
    },
  };
}

it("focuses the desktop window and opens the Project Hub overview/outbox tab when an urgent notification is clicked", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = false;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.closeToast.mockReset();
  state.sound.mockReset();
  state.badgeClearListeners.clear();

  const revealWindow = vi.fn(() => Promise.resolve());
  const windowFocus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => {
    windowFocus.mockRestore();
    hasFocus.mockRestore();
  });

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow,
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const remoteEnvId = EnvironmentId.make("environment:devbox:prod-1");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(remoteEnvId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "Devbox Hub" }],
    }),
  });
  registry.set(environmentIdsAtom, [remoteEnvId]);
  registry.set(connectedEnvironmentIdsAtom, [remoteEnvId]);
  // Initial snapshot seeds the watermark without firing.
  registry.set(
    summariesAtom(remoteEnvId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  // Deliver a fresh urgent outbox alert from the remote Devbox environment.
  registry.set(
    summariesAtom(remoteEnvId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-1",
            seq: 1,
            title: "Production deploy blocked",
            body: "Approval needed on release PR",
            createdAt: "2026-11-28T13:00:00.000Z",
            deliveredAt: "2026-11-28T13:00:00.000Z",
          },
        ]),
      ],
    }),
  );

  expect(TestNotification.sent).toHaveLength(1);
  const sent = TestNotification.sent[0]!;
  expect(sent.title).toBe("Devbox Hub: Production deploy blocked");
  expect(sent.options.body).toBe("Approval needed on release PR");

  // Click the OS notification -> closes it, focuses window, reveals Electron window, opens Overview tab.
  sent.dispatchEvent(new Event("click"));

  expect(sent.close).toHaveBeenCalledTimes(1);
  expect(windowFocus).toHaveBeenCalledTimes(1);
  expect(revealWindow).toHaveBeenCalledTimes(1);
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: { environmentId: remoteEnvId, projectId },
    search: { tab: "overview" },
  });
});

it("closes open Project Hub desktop notifications on window focus and closes toasts on navigation or disconnect", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = true;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.toast.mockReturnValue("toast-1");
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow: vi.fn(() => Promise.resolve()),
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("environment:local:mac");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(envId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "T3 Code" }],
    }),
  });
  registry.set(environmentIdsAtom, [envId]);
  registry.set(connectedEnvironmentIdsAtom, [envId]);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router, setMatches } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  // Unfocused urgent alert -> desktop notification.
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-focus",
            seq: 1,
            title: "Build failed",
            body: "Check DMG build logs",
            createdAt: "2026-11-28T13:01:00.000Z",
            deliveredAt: "2026-11-28T13:01:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);
  window.dispatchEvent(new Event("focus"));
  expect(TestNotification.sent[0]!.close).toHaveBeenCalledTimes(1);

  // Focused urgent alert (while not viewing hub) -> in-app toast; opening hub closes toast.
  hasFocus.mockReturnValue(true);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-toast",
            seq: 2,
            title: "Coordinator waiting",
            body: "Decision required",
            createdAt: "2026-11-28T13:02:00.000Z",
            deliveredAt: "2026-11-28T13:02:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);

  const toastArg = state.toast.mock.calls[0]![0] as {
    actionProps: { onClick: () => void };
  };
  toastArg.actionProps.onClick();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/project-hub/$environmentId/$projectId",
    params: { environmentId: envId, projectId },
    search: { tab: "overview" },
  });

  // Navigating to the hub closes any remaining toast for that hub.
  state.toast.mockReturnValue("toast-2");
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-toast-2",
            seq: 3,
            title: "Second alert",
            body: "Still waiting",
            createdAt: "2026-11-28T13:03:00.000Z",
            deliveredAt: "2026-11-28T13:03:00.000Z",
          },
        ]),
      ],
    }),
  );
  setMatches([
    {
      routeId: "/_chat/project-hub/$environmentId/$projectId",
      params: { environmentId: envId, projectId },
    },
  ]);
  expect(state.closeToast).toHaveBeenCalledWith("toast-2");
});

it("closes active notifications and toasts when a saved environment transitions to disconnected while keeping its catalog ID", () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = true;
  state.navigate.mockReset();
  state.toast.mockReset();
  state.toast.mockReturnValue("toast-saved");
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow: vi.fn(() => Promise.resolve()),
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const savedEnvId = EnvironmentId.make("environment:devbox:saved-1");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(savedEnvId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "Saved Devbox" }],
    }),
  });
  registry.set(environmentIdsAtom, [savedEnvId]);
  registry.set(connectedEnvironmentIdsAtom, [savedEnvId]);
  registry.set(
    summariesAtom(savedEnvId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter();
  stack.defer(startProjectHubNotifications(registry, router));

  // Unfocused urgent alert -> open desktop notification.
  registry.set(
    summariesAtom(savedEnvId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-disc-1",
            seq: 1,
            title: "Worker stalled",
            body: "Needs input",
            createdAt: "2026-11-28T13:10:00.000Z",
            deliveredAt: "2026-11-28T13:10:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);

  // Focused urgent alert -> open in-app toast.
  hasFocus.mockReturnValue(true);
  registry.set(
    summariesAtom(savedEnvId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-disc-2",
            seq: 2,
            title: "Approval requested",
            body: "Review diff",
            createdAt: "2026-11-28T13:11:00.000Z",
            deliveredAt: "2026-11-28T13:11:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);

  // Saved environment drops connection: catalog ID remains in environmentIdsAtom,
  // but connectedEnvironmentIdsAtom no longer contains savedEnvId.
  registry.set(connectedEnvironmentIdsAtom, []);

  expect(TestNotification.sent[0]!.close).toHaveBeenCalledTimes(1);
  expect(state.closeToast).toHaveBeenCalledWith("toast-saved");
});

it("syncs tab changes to URL search params and returns to Overview on a second notification click even when URL already has tab=overview", async () => {
  using stack = new DisposableStack();
  TestNotification.sent = [];
  state.mode = "notifications";
  state.inApp = false;
  state.navigate.mockReset();
  state.hubNavigate.mockReset();
  state.toast.mockReset();
  state.closeToast.mockReset();
  state.badgeClearListeners.clear();

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());

  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal("desktopBridge", {
      revealWindow: vi.fn(() => Promise.resolve()),
      onNotificationBadgeClear: (listener: () => void) => {
        state.badgeClearListeners.add(listener);
        return () => state.badgeClearListeners.delete(listener);
      },
    }),
  );

  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("environment:local:mac");
  const projectId = ProjectId.make("proj-hub");
  registry.set(shellAtom(envId), {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: projectId, title: "T3 Hub" }],
    }),
  });
  registry.set(environmentIdsAtom, [envId]);
  registry.set(connectedEnvironmentIdsAtom, [envId]);
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({ summaries: [makeSummary(projectId, [])] }),
  );

  const { router } = createTestRouter([
    {
      routeId: "/_chat/project-hub/$environmentId/$projectId",
      params: { environmentId: envId, projectId },
    },
  ]);
  stack.defer(startProjectHubNotifications(registry, router));

  const now = "2026-11-28T13:00:00.000Z";
  const snapshot: ProjectHubSnapshot = {
    projectId,
    config: {
      projectId,
      enabled: true,
      goal: "Ship Hub",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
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
      inboxCoalesceMs: 1000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [],
    recentPosts: [],
    tasks: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    revision: 1,
  };

  // Start on ?tab=overview from first notification click.
  await using screen = await render(
    <ProjectHubSplitWorkspace
      environmentId={envId}
      projectId={projectId}
      projectName="T3 Hub"
      workspaceRoot="/tmp/repo"
      snapshot={snapshot}
      requestedTab="overview"
      navigationKey="nav-1"
      focusRequest={registry.get(projectHubTabFocusRequestAtom)}
    />,
  );
  await expect.element(page.getByTestId("hub-tab-overview")).toBeVisible();

  // User clicks Board tab -> local state switches AND URL search param updates to tab=board.
  await userEvent.click(page.getByRole("button", { name: "Board" }));
  await expect.element(page.getByTestId("hub-tab-board")).toBeVisible();
  expect(state.hubNavigate).toHaveBeenCalledTimes(1);
  const navCall = state.hubNavigate.mock.calls[0]![0] as {
    search: (prev: Record<string, unknown>) => Record<string, unknown>;
    replace: boolean;
  };
  expect(navCall.replace).toBe(true);
  expect(navCall.search({ tab: "overview" })).toEqual({ tab: "board" });

  // Switch to Threads and open an inspected worker thread pane.
  await userEvent.click(page.getByRole("button", { name: "Threads" }));
  await userEvent.click(page.getByRole("button", { name: "Inspect worker" }));
  await expect.element(page.getByTestId("embedded-thread-worker-1")).toBeVisible();

  // Second urgent notification arrives and is clicked while URL still says tab=overview & nav-1.
  registry.set(
    summariesAtom(envId),
    AsyncResult.success({
      summaries: [
        makeSummary(projectId, [
          {
            id: "urgent-second-click",
            seq: 1,
            title: "Second urgent alert",
            body: "Click to return to overview",
            createdAt: "2026-11-28T13:20:00.000Z",
            deliveredAt: "2026-11-28T13:20:00.000Z",
          },
        ]),
      ],
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));

  const nextFocusRequest = registry.get(projectHubTabFocusRequestAtom);
  expect(nextFocusRequest).not.toBeNull();
  expect(nextFocusRequest!.tab).toBe("overview");

  // Re-render with IDENTICAL requestedTab="overview" & navigationKey="nav-1", plus the bumped focusRequest.
  await screen.rerender(
    <ProjectHubSplitWorkspace
      environmentId={envId}
      projectId={projectId}
      projectName="T3 Hub"
      workspaceRoot="/tmp/repo"
      snapshot={snapshot}
      requestedTab="overview"
      navigationKey="nav-1"
      focusRequest={nextFocusRequest}
    />,
  );
  await expect.element(page.getByTestId("hub-tab-overview")).toBeVisible();
});
