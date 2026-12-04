import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-ws");
const PROJECT_ID = ProjectId.make("proj-hub-ws");
const COORD_THREAD_ID = ThreadId.make("thread-coord");

let mockedWindowWidth = 402;
let mockedWindowHeight = 874;
let mockedCoordinatorViewMode: "all" | "for_me" = "all";
const setCoordinatorViewModeSpy = vi.fn((mode: "all" | "for_me") => {
  mockedCoordinatorViewMode = mode;
});
const keyboardDismissSpy = vi.fn();

vi.mock("react-native", () => {
  const View = ({
    children,
    style,
    pointerEvents,
    accessibilityElementsHidden,
  }: {
    children?: ReactNode;
    style?: CSSProperties;
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
  }) => (
    <div
      data-rn="view"
      data-pointer-events={pointerEvents}
      data-a11y-hidden={accessibilityElementsHidden ? "true" : "false"}
      data-style={style ? JSON.stringify(style) : undefined}
    >
      {children}
    </div>
  );
  return {
    Keyboard: { dismiss: () => keyboardDismissSpy() },
    Platform: { OS: "ios" },
    View,
    useWindowDimensions: () => ({ width: mockedWindowWidth, height: mockedWindowHeight }),
  };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../../features/agent-awareness/notificationScreenState", () => ({
  clearVisibleProjectHubPane: vi.fn(),
  setVisibleProjectHubPane: vi.fn(),
}));

vi.mock("../../features/layout/workspace-content-width", () => ({
  useWorkspaceSettledContentWidth: () => mockedWindowWidth,
}));

vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () => null,
  useNativeLayoutMetrics: () => null,
}));

vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => null,
}));

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubEnable: { permissionAtom: () => Atom.make(true) },
    projectHubAcknowledgeVisit: { permissionAtom: () => Atom.make(false) },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

vi.mock("../../state/useCoordinatorThreadViewMode", () => ({
  useCoordinatorThreadViewMode: () =>
    [mockedCoordinatorViewMode, setCoordinatorViewModeSpy] as const,
}));

vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/Button", () => ({ Button: () => null }));
vi.mock("../ui/Chip", () => ({ Chip: () => null }));
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    selected,
    onSelect,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    selected: string;
    onSelect: (value: string) => void;
  }) => (
    <div data-testid="segmented-control" data-selected={selected}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-segment={option.value}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("./OutboxQuestion", () => ({ CoordinatorOutboxQuestions: () => null }));
vi.mock("./ProjectHubOverviewTab", () => ({
  ProjectHubOverviewTab: ({ scrollsToTop }: { scrollsToTop?: boolean }) => (
    <div data-testid="hub-overview" data-scrolls-to-top={String(scrollsToTop)} />
  ),
}));
vi.mock("./ProjectHubBoardTab", () => ({
  ProjectHubBoardTab: ({ scrollsToTop }: { scrollsToTop?: boolean }) => (
    <div data-testid="hub-board" data-scrolls-to-top={String(scrollsToTop)} />
  ),
}));
vi.mock("./ProjectHubMemoryTab", () => ({
  ProjectHubMemoryTab: ({ scrollsToTop }: { scrollsToTop?: boolean }) => (
    <div data-testid="hub-memory" data-scrolls-to-top={String(scrollsToTop)} />
  ),
}));
vi.mock("./ProjectHubArtifactsTab", () => ({
  ProjectHubArtifactsTab: ({ scrollsToTop }: { scrollsToTop?: boolean }) => (
    <div data-testid="hub-artifacts" data-scrolls-to-top={String(scrollsToTop)} />
  ),
}));

import { ProjectHubWorkspace } from "./ProjectHubWorkspace";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "",
      coordinatorThreadId: COORD_THREAD_ID,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 60 },
      dreamConfig: {
        enabled: true,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 1000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("defers mounting the compact thread pane until visible, dismisses keyboard on switch, and tracks scrollsToTop without collapsing to 0x0", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  keyboardDismissSpy.mockClear();
  mockedWindowWidth = 402;
  mockedWindowHeight = 874;

  const renderThreadPane = vi.fn((threadId: ThreadId, isVisible: boolean) => (
    <div data-testid="embedded-thread" data-thread-id={threadId} data-visible={String(isVisible)} />
  ));

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={renderThreadPane}
        />,
      );
    });

    // Initial compact render opens on Hub; thread pane must NOT mount hidden at 0x0,
    // Keyboard.dismiss() must not fire spuriously, and Hub tab owns scrollsToTop.
    expect(renderThreadPane).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="embedded-thread"]')).toBeNull();
    expect(keyboardDismissSpy).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="hub-overview"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");

    // Switch Hub tab to Board and verify Board owns scrollsToTop while Hub is visible.
    const boardTab = container.querySelector<HTMLButtonElement>('[data-segment="board"]');
    expect(boardTab).not.toBeNull();
    await act(async () => {
      boardTab!.click();
    });
    expect(
      container.querySelector('[data-testid="hub-board"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");
    expect(keyboardDismissSpy).not.toHaveBeenCalled();

    // Switch to Coordinator pane: dismisses outgoing Hub keyboard, relinquishes Board scrollsToTop,
    // and mounts Coordinator inside full-size flex container with isVisible = true.
    const coordinatorTab = container.querySelector<HTMLButtonElement>('[data-segment="thread"]');
    expect(coordinatorTab).not.toBeNull();
    await act(async () => {
      coordinatorTab!.click();
    });

    expect(keyboardDismissSpy).toHaveBeenCalledTimes(1);
    const embeddedThread = container.querySelector('[data-testid="embedded-thread"]');
    expect(embeddedThread).not.toBeNull();
    expect(embeddedThread?.getAttribute("data-visible")).toBe("true");
    expect(
      container.querySelector('[data-testid="hub-board"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("false");

    // Switch back to Hub: dismisses Coordinator keyboard, restores Board scrollsToTop, and keeps
    // Coordinator mounted (preserving scroll/draft) with isVisible = false via full-bounds overlay.
    const hubTab = container.querySelector<HTMLButtonElement>('[data-segment="hub"]');
    expect(hubTab).not.toBeNull();
    await act(async () => {
      hubTab!.click();
    });

    expect(keyboardDismissSpy).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="hub-board"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");

    const hiddenThread = container.querySelector('[data-testid="embedded-thread"]');
    expect(hiddenThread).not.toBeNull();
    expect(hiddenThread?.getAttribute("data-visible")).toBe("false");

    const threadHost = hiddenThread!.closest('[data-a11y-hidden="true"]');
    expect(threadHost).not.toBeNull();
    const hostStyle = JSON.parse(threadHost!.getAttribute("data-style") ?? "{}") as Record<
      string,
      unknown
    >;
    expect(hostStyle.display).toBeUndefined();
    expect(hostStyle.width).toBeUndefined();
    expect(hostStyle.height).toBeUndefined();
    expect(hostStyle.position).toBe("absolute");
    expect(hostStyle.opacity).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("mounts the thread pane immediately with isVisible = true and Hub scrollsToTop = true in split-pane layout", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  keyboardDismissSpy.mockClear();
  mockedWindowWidth = 900;
  mockedWindowHeight = 800;

  const renderThreadPane = vi.fn((threadId: ThreadId, isVisible: boolean) => (
    <div data-testid="embedded-thread" data-thread-id={threadId} data-visible={String(isVisible)} />
  ));

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubWorkspace
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          activeWorkerCount={0}
          renderThreadPane={renderThreadPane}
        />,
      );
    });

    expect(keyboardDismissSpy).not.toHaveBeenCalled();
    const embeddedThread = container.querySelector('[data-testid="embedded-thread"]');
    expect(embeddedThread).not.toBeNull();
    expect(embeddedThread?.getAttribute("data-visible")).toBe("true");
    expect(
      container.querySelector('[data-testid="hub-overview"]')?.getAttribute("data-scrolls-to-top"),
    ).toBe("true");

    // Coordinator thread header renders the All activity | For me toggle defaulting to All activity.
    const forMeButton = container.querySelector<HTMLButtonElement>('[data-segment="for_me"]');
    const allActivityButton = container.querySelector<HTMLButtonElement>('[data-segment="all"]');
    expect(allActivityButton).not.toBeNull();
    expect(forMeButton).not.toBeNull();
    expect(
      forMeButton?.closest('[data-testid="segmented-control"]')?.getAttribute("data-selected"),
    ).toBe("all");
    await act(async () => {
      forMeButton!.click();
    });
    expect(setCoordinatorViewModeSpy).toHaveBeenCalledWith("for_me");
  } finally {
    mockedCoordinatorViewMode = "all";
    setCoordinatorViewModeSpy.mockClear();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
