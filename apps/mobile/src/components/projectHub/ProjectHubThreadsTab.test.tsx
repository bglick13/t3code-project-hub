import { expect, it } from "@effect/vitest";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-threads-tab");
const PROJECT_ID = ProjectId.make("proj-hub-threads-tab");
const settleThreadSpy = vi.fn(async () => true);
const unsettleThreadSpy = vi.fn(async () => true);

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div data-rn="view">{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; selected?: boolean };
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, View };
});

vi.mock("../../features/home/useThreadListActions", () => ({
  useThreadListActions: () => ({
    settleThread: settleThreadSpy,
    unsettleThread: unsettleThreadSpy,
  }),
}));

vi.mock("../ProviderIcon", () => ({
  ProviderIcon: ({ provider }: { provider: string }) => (
    <span data-testid="provider-icon">{provider}</span>
  ),
}));
vi.mock("../ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span data-testid="working-spinner" />,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    placeholder,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
    placeholder?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../ui/EmptyState", () => ({
  EmptyState: ({ title, detail }: { title: string; detail?: ReactNode }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      <span>{detail}</span>
    </div>
  ),
}));

import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-12-01T03:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "",
      coordinatorThreadId: ThreadId.make("t-coord"),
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
    tasks: [
      {
        id: "task-145",
        projectId: PROJECT_ID,
        channelId: "chan-1",
        seq: 145,
        title: "Fix Duo layout",
        description: "",
        status: "claimed",
        priority: 1,
        labels: [],
        dependsOn: [],
        claimedByThreadId: ThreadId.make("t-work"),
        leaseExpiresAt: null,
        resultSummary: null,
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        targetEnvironmentId: null,
        reviewRound: 0,
        reviewBonusRounds: 0,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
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

function makeWorker(
  overrides: Partial<EnvironmentThreadShell> & { readonly id: ThreadId; readonly title: string },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null,
    remoteWorking: false,
    pendingSubagentRequest: null,
    error: null,
    createdAt: "2026-12-01T02:00:00.000Z",
    updatedAt: "2026-12-01T03:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    pendingToolCallCount: 0,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

it("renders desktop buckets with Settled collapsed by default, opens workers in place, and wires Settle and Un-settle", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  settleThreadSpy.mockClear();
  unsettleThreadSpy.mockClear();
  const onSelectThread = vi.fn();

  const waiting = makeWorker({
    id: ThreadId.make("t-wait"),
    title: "Approve migration PR",
    hasPendingApprovals: true,
    updatedAt: "2026-12-01T03:09:00.000Z",
  });
  const working = makeWorker({
    id: ThreadId.make("t-work"),
    title: "Implement Duo split",
    remoteWorking: true,
    branch: "t3/t145-duo",
    pullRequests: [
      {
        repository: "t3/code",
        number: 412,
        url: "https://github.com/t3/code/pull/412",
        snapshot: { state: "open", isDraft: false, checksState: "passing" },
      } as never,
    ],
    updatedAt: "2026-12-01T03:10:00.000Z",
  });
  const idle = makeWorker({
    id: ThreadId.make("t-idle"),
    title: "Check typography tokens",
    updatedAt: "2026-12-01T03:05:00.000Z",
  });
  const reminder = makeWorker({
    id: ThreadId.make("t-reminder"),
    title: "Follow up on release build",
    snoozedUntil: "2099-01-01T09:00:00.000Z",
    updatedAt: "2026-12-01T03:04:00.000Z",
  });
  const settled = makeWorker({
    id: ThreadId.make("t-settled"),
    title: "Completed Xcode spike",
    settledAt: "2026-12-01T02:30:00.000Z",
    updatedAt: "2026-12-01T02:30:00.000Z",
  });

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubThreadsTab
          snapshot={makeSnapshot()}
          workerThreads={[waiting, working, idle, reminder, settled]}
          selectedThreadId={working.id}
          onSelectThread={onSelectThread}
          onSwitchToOverview={() => {}}
        />,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Waiting on you");
    expect(text).toContain("Working");
    expect(text).toContain("Idle");
    expect(text).toContain("Reminder set");
    expect(text).toContain("Settled");
    expect(text).toContain("Approve migration PR");
    expect(text).toContain("Implement Duo split");
    expect(text).toContain("#145 Fix Duo layout");
    expect(text).toContain("#412");
    expect(text).toContain("Check typography tokens");
    expect(text).toContain("Follow up on release build");
    // Settled bucket starts collapsed.
    expect(text).not.toContain("Completed Xcode spike");
    expect(container.querySelector('[data-testid="working-spinner"]')).not.toBeNull();

    // Tapping a worker opens it in place.
    const workingButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Implement Duo split"]',
    );
    expect(workingButton?.getAttribute("aria-selected")).toBe("true");
    await act(async () => {
      workingButton!.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith(working.id);

    // Tapping Settle on an Idle worker calls settleThread.
    const settleIdleButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Settle Check typography tokens"]',
    );
    expect(settleIdleButton).not.toBeNull();
    await act(async () => {
      settleIdleButton!.click();
    });
    expect(settleThreadSpy).toHaveBeenCalledWith(idle);

    // Working rows do not offer Settle.
    expect(container.querySelector('[aria-label="Settle Implement Duo split"]')).toBeNull();

    // Expanding Settled reveals the settled worker and Un-settle button.
    const settledHeader = container.querySelector<HTMLButtonElement>('[aria-label="Settled"]');
    await act(async () => {
      settledHeader!.click();
    });
    expect(container.textContent).toContain("Completed Xcode spike");
    const unsettleButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Un-settle Completed Xcode spike"]',
    );
    expect(unsettleButton).not.toBeNull();
    await act(async () => {
      unsettleButton!.click();
    });
    expect(unsettleThreadSpy).toHaveBeenCalledWith(settled);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
