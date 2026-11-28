import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ProjectId, type ProjectHubSummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  mode: "notifications" as "off" | "notifications" | "sound" | "notifications-and-sound",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  navigate: vi.fn(),
  sound: vi.fn(),
  settingsListeners: new Set<() => void>(),
  routeListeners: new Set<() => void>(),
  badgeClearListeners: new Set<() => void>(),
}));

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
    },
  };
});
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

const shellAtom = Atom.family((_id: string) => Atom.make<unknown>({ status: "idle" }));
const summariesAtom = Atom.family((_id: string) =>
  Atom.make<AsyncResult.AsyncResult<{ readonly summaries: ReadonlyArray<ProjectHubSummary> }>>(
    AsyncResult.initial(),
  ),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);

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
