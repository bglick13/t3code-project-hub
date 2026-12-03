import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ProjectHubSnapshot,
  type ProjectMemoryRevision,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env-auto");
const PROJECT_ID = ProjectId.make("proj-auto");

const mockState = vi.hoisted(() => ({
  allowed: true,
  updateConfig: vi.fn(),
  resetCircuitBreaker: vi.fn(),
  createTimer: vi.fn(),
  updateTimer: vi.fn(),
  cancelTimer: vi.fn(),
  resumeTimer: vi.fn(),
  triggerDream: vi.fn(),
  revertDreamRun: vi.fn(),
  loadMemoryHistory: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => mockState.allowed) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentProviders: () => new Map(),
}));

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentSettings: () => ({}) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) => {
      if (command === serverEnvironment.projectHubUpdateConfig) return mockState.updateConfig;
      if (command === serverEnvironment.projectHubResetCircuitBreaker) {
        return mockState.resetCircuitBreaker;
      }
      if (command === serverEnvironment.projectHubTimerCreate) return mockState.createTimer;
      if (command === serverEnvironment.projectHubTimerUpdate) return mockState.updateTimer;
      if (command === serverEnvironment.projectHubTimerCancel) return mockState.cancelTimer;
      if (command === serverEnvironment.projectHubTimerResume) return mockState.resumeTimer;
      if (command === serverEnvironment.projectHubDreamTrigger) return mockState.triggerDream;
      if (command === serverEnvironment.projectHubDreamRevert) return mockState.revertDreamRun;
      if (command === serverEnvironment.projectHubMemoryHistory) return mockState.loadMemoryHistory;
      return vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
    }) as never,
  };
});

import { fakeTimers, render } from "../../../test/render";
import "../../index.css";
import { ProjectHubAutomationTab } from "./ProjectHubAutomationTab";
import { parseProjectHubTab } from "./projectHubUtils";

function resetMocks() {
  mockState.allowed = true;
  mockState.updateConfig.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.resetCircuitBreaker.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      circuitBreaker: {
        wakesInWindow: 0,
        maxWakesPerHour: 20,
        tripped: false,
        cooldownUntil: null,
      },
      resumedDrain: true,
    },
  });
  mockState.createTimer.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.updateTimer.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.cancelTimer.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  mockState.resumeTimer.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.triggerDream.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      id: "dream-manual-new",
      summary: "Consolidated 2 completed tasks into MEMORY.md",
    },
  });
  mockState.revertDreamRun.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.loadMemoryHistory.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      revisions: [
        {
          id: "rev-after-2",
          projectId: PROJECT_ID,
          relPath: "MEMORY.md",
          revision: 2,
          content: "# Project Memory Index\n- Updated architecture notes\n- New automation tab",
          reason: "Dream consolidation (manual)",
          actorThreadId: null,
          actorKind: "dream",
          createdAt: "2026-11-28T14:00:00.000Z",
        },
        {
          id: "rev-before-1",
          projectId: PROJECT_ID,
          relPath: "MEMORY.md",
          revision: 1,
          content: "# Project Memory Index\n- Old draft notes",
          reason: "Seeded default",
          actorThreadId: null,
          actorKind: "system",
          createdAt: "2026-11-28T12:00:00.000Z",
        },
      ] satisfies ReadonlyArray<ProjectMemoryRevision>,
    },
  });
}

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-11-28T15:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship Automation Inspector tab",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        dedupeWindowMinutes: 45,
        quietHours: {
          enabled: false,
          startHour: 22,
          endHour: 7,
        },
      },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: "2026-11-28T14:00:00.000Z",
      },
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 40,
        maxHoursBeforeRotate: 24,
        lastRotatedAt: null,
        rotationCount: 0,
      },
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 5000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [
      {
        id: "timer-active-1",
        projectId: PROJECT_ID,
        kind: "interval",
        title: "CI Watchdog",
        promptHint: "Inspect failing checks on main",
        schedule: { type: "interval", everyMs: 30 * 60_000 },
        cancelOnEventKey: "ci:green",
        enabled: true,
        nextFireAt: "2026-11-28T15:30:00.000Z",
        lastFiredAt: "2026-11-28T15:00:00.000Z",
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "timer-paused-2",
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Old Follow-Up",
        promptHint: "Check release tag",
        schedule: { type: "once", runAt: "2026-11-28T12:00:00.000Z" },
        cancelOnEventKey: null,
        enabled: false,
        nextFireAt: null,
        lastFiredAt: "2026-11-28T12:00:00.000Z",
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    outbox: [],
    recentInbox: [
      {
        id: "ev-pending-1",
        projectId: PROJECT_ID,
        kind: "task_completed",
        sourceType: "board",
        sourceId: "task-101",
        dedupeKey: "task:101:done",
        priority: 20,
        payload: { taskId: "task-101", summary: "Dreaming merged" },
        status: "pending",
        coalescedIntoBatchId: null,
        coordinatorRunId: null,
        createdAt: now,
        processedAt: null,
      },
      {
        id: "ev-completed-2",
        projectId: PROJECT_ID,
        kind: "timer_fired",
        sourceType: "timer",
        sourceId: "timer-active-1",
        dedupeKey: null,
        priority: 50,
        payload: { title: "CI Watchdog" },
        status: "completed",
        coalescedIntoBatchId: "batch-abcdef123456",
        coordinatorRunId: RunId.make("run-coord-7"),
        createdAt: now,
        processedAt: now,
      },
      {
        id: "ev-failed-3",
        projectId: PROJECT_ID,
        kind: "webhook_received",
        sourceType: "webhook",
        sourceId: "wh-9",
        dedupeKey: null,
        priority: 10,
        payload: { error: "timeout" },
        status: "failed",
        coalescedIntoBatchId: "batch-failed9999",
        coordinatorRunId: null,
        createdAt: now,
        processedAt: now,
      },
    ],
    recentDreamRuns: [
      {
        id: "dream-run-1",
        projectId: PROJECT_ID,
        trigger: "manual",
        status: "completed",
        modelSelection: null,
        summary: "Consolidated 2 tasks into MEMORY.md",
        changedPaths: ["MEMORY.md"],
        revisionIds: ["rev-after-2"],
        revisions: [
          {
            relPath: "MEMORY.md",
            revisionId: "rev-after-2",
            beforeRevision: 1,
            beforeRevisionId: "rev-before-1",
            afterRevision: 2,
          },
        ],
        errorMessage: null,
        startedAt: "2026-11-28T14:00:00.000Z",
        completedAt: "2026-11-28T14:00:05.000Z",
        revertedAt: null,
      },
    ],
    circuitBreaker: {
      wakesInWindow: 20,
      maxWakesPerHour: 20,
      tripped: true,
      cooldownUntil: "2099-01-01T00:00:00.000Z",
    },
    revision: 1,
  };
}

it("parses automation tab search param for deep linking", () => {
  expect(parseProjectHubTab("automation")).toBe("automation");
});

it("manages circuit breaker reset, attention policy, dreaming config/trigger/diff/revert, timers, and inbox filtering", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={makeSnapshot()}
    />,
    { container },
  );

  // 1. Circuit breaker card displays tripped state and resets on click.
  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Tripped (Paused)");
  expect(breakerSection.textContent).toContain("20 / 20");
  await userEvent.click(screen.getByRole("button", { name: "Reset & Resume Now" }));
  expect(mockState.resetCircuitBreaker).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID },
  });

  // 2. Attention policy editor updates digest interval, dedupe window, and quiet hours.
  const digestInput = screen.getByLabelText("Digest interval minutes");
  await userEvent.clear(digestInput);
  await userEvent.type(digestInput, "90");

  const dedupeInput = screen.getByLabelText("Dedupe window minutes");
  await userEvent.clear(dedupeInput);
  await userEvent.type(dedupeInput, "30");

  await userEvent.click(screen.getByRole("switch", { name: "Enable quiet hours" }));
  await userEvent.click(screen.getByRole("button", { name: "Save Attention Policy" }));

  expect(mockState.updateConfig).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        digestIntervalMinutes: 90,
        dedupeWindowMinutes: 30,
        quietHours: {
          enabled: true,
        },
      },
    },
  });

  // 3. Dreaming config edit, manual trigger, revision diff inspection, and confirmed revert.
  await expect
    .element(
      screen.getByText("Off. Turn on automatic dreaming to consolidate once a day at this time."),
    )
    .toBeVisible();
  await userEvent.click(screen.getByRole("switch", { name: "Enable automatic dreaming" }));
  const idleInput = screen.getByLabelText("Dream idle minutes");
  await userEvent.clear(idleInput);
  await userEvent.type(idleInput, "45");
  await userEvent.click(screen.getByRole("button", { name: "Save Dream Config" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      dreamConfig: {
        enabled: true,
        modelSelection: null,
        idleMinutes: 45,
        minEvents: 5,
      },
    },
  });

  await userEvent.click(screen.getByRole("button", { name: "Dream Now" }));
  expect(mockState.triggerDream).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      reason: "Manual Dream trigger from Automation tab",
    },
  });

  const dreamCard = screen.container.querySelector<HTMLElement>(
    '[data-dream-run-id="dream-run-1"]',
  )!;
  await userEvent.click(screen.getByRole("button", { name: "Inspect Diff" }));
  await vi.waitFor(() => {
    expect(mockState.loadMemoryHistory).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, relPath: "MEMORY.md", limit: 50 },
    });
    expect(dreamCard.textContent).toContain("- - Old draft notes");
    expect(dreamCard.textContent).toContain("+ - New automation tab");
  });

  await userEvent.click(screen.getByRole("button", { name: "Revert" }));
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Revert Dream Run?");
  });
  await userEvent.click(screen.getByRole("button", { name: "Revert Dream Run" }));
  expect(mockState.revertDreamRun).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      dreamRunId: "dream-run-1",
      reason: "Reverted from Automation Inspector UI",
    },
  });

  // 4. Timers & Follow-Ups: filter, cancel active timer, and schedule a new timer.
  const timersSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="timers"]',
  )!;
  expect(timersSection.querySelector('[data-timer-id="timer-active-1"]')).not.toBeNull();
  expect(timersSection.querySelector('[data-timer-id="timer-paused-2"]')).not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Cancel timer CI Watchdog" }));
  expect(mockState.cancelTimer).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, timerId: "timer-active-1" },
  });

  await userEvent.click(screen.getByRole("button", { name: "New Timer" }));
  await userEvent.type(screen.getByLabelText("Timer title"), "Check deployment");
  await userEvent.type(screen.getByLabelText("Timer prompt hint"), "Verify smoke tests pass");
  await userEvent.click(screen.getByRole("button", { name: "Schedule Timer" }));
  expect(mockState.createTimer).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: ENV_ID,
      input: expect.objectContaining({
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Check deployment",
        promptHint: "Verify smoke tests pass",
      }),
    }),
  );

  // 5. Event Inbox Inspector: status filter pills, coalescing batch badge, and expandable payload details.
  const inboxSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="inbox"]',
  )!;
  expect(inboxSection.textContent).toContain("batch:batch-ab");
  expect(inboxSection.querySelectorAll("[data-inbox-event-id]").length).toBe(3);

  await userEvent.click(screen.getByRole("button", { name: "Failed (1)" }));
  expect(inboxSection.querySelectorAll("[data-inbox-event-id]").length).toBe(1);
  expect(inboxSection.querySelector('[data-inbox-event-id="ev-failed-3"]')).not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(inboxSection.textContent).toContain("batch-failed9999");
  expect(inboxSection.textContent).toContain('"timeout"');
});

it("handles inherited dream model labels, expired breaker cooldowns, missing beforeRevision diffs, invalid timers, equal quiet hours, and server inboxCounts", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  // Return history missing beforeRevision (r1) so Finding #4 triggers unavailable state instead of an all-green diff.
  mockState.loadMemoryHistory.mockResolvedValue({
    _tag: "Success",
    value: {
      revisions: [
        {
          id: "rev-after-2",
          projectId: PROJECT_ID,
          relPath: "MEMORY.md",
          revision: 2,
          content: "# Project Memory Index\n- Updated architecture notes",
          reason: "Dream consolidation (manual)",
          actorThreadId: null,
          actorKind: "dream",
          createdAt: "2026-11-28T14:00:00.000Z",
        },
      ] satisfies ReadonlyArray<ProjectMemoryRevision>,
    },
  });

  const base = makeSnapshot();
  const snapshotWithOverrides: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      coordinatorModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      attentionPolicy: {
        ...base.config!.attentionPolicy,
        quietHours: {
          enabled: true,
          startHour: 22,
          endHour: 22,
        },
      },
    },
    circuitBreaker: {
      wakesInWindow: 20,
      maxWakesPerHour: 20,
      tripped: true,
      // Already in the past -> UI must derive Healthy instead of getting stuck Paused.
      cooldownUntil: "2020-01-01T00:00:00.000Z",
    },
    inboxCounts: {
      pending: 3,
      processing: 0,
      completed: 45,
      failed: 1,
      superseded: 0,
    },
  };

  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshotWithOverrides}
    />,
    { container },
  );

  // Finding #3: Expired cooldown renders Healthy instead of Tripped (Paused).
  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Healthy");
  expect(breakerSection.textContent).not.toContain("Tripped (Paused)");

  // Finding #2: Inherited Coordinator model is accurately shown when dream override is unset.
  const dreamingSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="dreaming"]',
  )!;
  expect(dreamingSection.textContent).toContain("Inherit Coordinator model (codex/gpt-5.4)");
  expect(dreamingSection.textContent).not.toContain("Deterministic (no LLM)");

  // Finding #6: Enabled quiet hours with startHour === endHour displays validation error and blocks save.
  const attentionSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="attention-policy"]',
  )!;
  expect(attentionSection.textContent).toContain(
    "Start and end hours must be different when quiet hours are enabled.",
  );
  expect(
    (screen.getByRole("button", { name: "Save Attention Policy" }).element() as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  // Finding #4: Missing beforeRevision renders unavailable state instead of false all-green diff.
  const dreamCard = screen.container.querySelector<HTMLElement>(
    '[data-dream-run-id="dream-run-1"]',
  )!;
  await userEvent.click(screen.getByRole("button", { name: "Inspect Diff" }));
  await vi.waitFor(() => {
    expect(dreamCard.textContent).toContain(
      "Diff unavailable (historical revision outside fetched window).",
    );
    expect(dreamCard.textContent).not.toContain("+ # Project Memory Index");
  });

  // Finding #5: Invalid timer inputs abort submission without calling createTimer.
  await userEvent.click(screen.getByRole("button", { name: "New Timer" }));
  await userEvent.type(screen.getByLabelText("Timer title"), "Invalid timer test");
  const minutesInput = screen.getByLabelText("Timer minutes");
  await userEvent.clear(minutesInput);
  await userEvent.click(screen.getByRole("button", { name: "Schedule Timer" }));
  expect(mockState.createTimer).not.toHaveBeenCalled();

  await userEvent.type(minutesInput, "99999999999");
  await userEvent.click(screen.getByRole("button", { name: "Schedule Timer" }));
  expect(mockState.createTimer).not.toHaveBeenCalled();

  // Finding #7: Inbox header and filter counts reflect authoritative server inboxCounts.
  const inboxSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="inbox"]',
  )!;
  expect(inboxSection.textContent).toContain("All (49)");
  expect(inboxSection.textContent).toContain("Pending (3)");
  expect(inboxSection.textContent).toContain("Completed (45)");
});

it("edits dream timers in place, keeping weekdays and an exact interval the form cannot show", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  const base = makeSnapshot();
  const dreamTimer = (
    id: string,
    title: string,
    schedule: ProjectHubSnapshot["timers"][number]["schedule"],
  ) => ({
    ...base.timers[0]!,
    id,
    kind: "dream" as const,
    title,
    promptHint: "",
    cancelOnEventKey: null,
    schedule,
  });
  const snapshot: ProjectHubSnapshot = {
    ...base,
    timers: [
      dreamTimer("dream-weekly", "Weekly dream", {
        type: "fixed_time",
        timeOfDay: "03:00",
        weekdays: [1, 3],
        timezone: "Europe/Paris",
      }),
      dreamTimer("dream-interval", "Agent dream", { type: "interval", everyMs: 90_000 }),
    ],
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
    { container },
  );

  await userEvent.click(screen.getByRole("button", { name: "Edit timer Agent dream" }));
  await userEvent.click(screen.getByRole("button", { name: "Save Timer" }));
  await vi.waitFor(() => {
    expect(mockState.updateTimer).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        timerId: "dream-interval",
        title: "Agent dream",
        promptHint: "",
        schedule: { type: "interval", everyMs: 90_000 },
        cancelOnEventKey: null,
      },
    });
  });

  await userEvent.click(screen.getByRole("button", { name: "Edit timer Weekly dream" }));
  await userEvent.clear(screen.getByLabelText("Timer time of day"));
  await userEvent.type(screen.getByLabelText("Timer time of day"), "04:30");
  await userEvent.click(screen.getByRole("button", { name: "Save Timer" }));
  await vi.waitFor(() => {
    expect(mockState.updateTimer).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: expect.objectContaining({
        timerId: "dream-weekly",
        schedule: {
          type: "fixed_time",
          timeOfDay: "04:30",
          timezone: "Europe/Paris",
          weekdays: [1, 3],
        },
      }),
    });
  });
  expect(mockState.createTimer).not.toHaveBeenCalled();
  expect(mockState.cancelTimer).not.toHaveBeenCalled();
});

it("displays Deterministic (no LLM) when neither dream override nor coordinator model is configured", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={makeSnapshot()}
    />,
    { container },
  );

  const dreamingSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="dreaming"]',
  )!;
  expect(dreamingSection.textContent).toContain("Deterministic (no LLM)");
  expect(dreamingSection.textContent).not.toContain("Inherit Coordinator model");
});

it("edits maxWakesPerHour with validation and renders tight-loop/consecutive-failure trip reasons with auto-resume ETA", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  const base = makeSnapshot();
  const tightLoopSnapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      maxWakesPerHour: 50,
    },
    circuitBreaker: {
      wakesInWindow: 12,
      maxWakesPerHour: 50,
      tripped: true,
      cooldownUntil: "2099-01-01T00:05:00.000Z",
      tripReason: "tight_loop",
      consecutiveFailures: 0,
      rapidWakesInWindow: 5,
    },
  };

  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={tightLoopSnapshot}
    />,
    { container },
  );

  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Tripped (Paused)");
  expect(breakerSection.textContent).toContain("Tight-loop guard");
  expect(breakerSection.textContent).toContain("5 rapid repeated wakes");
  expect(breakerSection.textContent).toContain("Auto-resumes in");
  expect(breakerSection.textContent).toContain("12 / 50");

  // Out-of-range maxWakesPerHour disables save and displays inline bounds hint.
  const limitInput = screen.getByLabelText("Max wakes per hour");
  await userEvent.clear(limitInput);
  await userEvent.type(limitInput, "3");
  expect(breakerSection.textContent).toContain("Enter a whole number between 5 and 200.");
  expect(
    (screen.getByRole("button", { name: "Save Limit" }).element() as HTMLButtonElement).disabled,
  ).toBe(true);

  // Valid maxWakesPerHour submits updateConfig.
  await userEvent.clear(limitInput);
  await userEvent.type(limitInput, "80");
  await userEvent.click(screen.getByRole("button", { name: "Save Limit" }));
  expect(mockState.updateConfig).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      maxWakesPerHour: 80,
    },
  });
});

it("renders consecutive wake failure trip reason and exact auto-resume ETA", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  const base = makeSnapshot();
  const failuresSnapshot: ProjectHubSnapshot = {
    ...base,
    circuitBreaker: {
      wakesInWindow: 5,
      maxWakesPerHour: 50,
      tripped: true,
      cooldownUntil: "2099-01-01T00:05:00.000Z",
      tripReason: "consecutive_failures",
      consecutiveFailures: 5,
      rapidWakesInWindow: 0,
    },
  };

  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={failuresSnapshot}
    />,
    { container },
  );

  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Consecutive failures");
  expect(breakerSection.textContent).toContain("5 consecutive wake failures");
  expect(breakerSection.textContent).toContain("Auto-resumes in");
});

it("displays live remaining cooldown time on an hour-old Automation tab and never shows 0 rapid repeated wakes", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const startMs = Date.parse("2026-11-28T15:00:00.000Z");
  using _timers = fakeTimers({ now: startMs });

  const base = makeSnapshot();
  const healthySnapshot: ProjectHubSnapshot = {
    ...base,
    circuitBreaker: {
      wakesInWindow: 3,
      maxWakesPerHour: 50,
      tripped: false,
      cooldownUntil: null,
      tripReason: null,
      consecutiveFailures: 0,
      rapidWakesInWindow: 0,
    },
  };

  const container = document.createElement("div");
  container.className = "flex h-[840px] w-[1120px] flex-col";
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={healthySnapshot}
    />,
    { container },
  );

  const breakerSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="circuit-breaker"]',
  )!;
  expect(breakerSection.textContent).toContain("Healthy");

  // Leave the Automation tab open for 1 full hour before a 5-minute tight-loop guard trips.
  await vi.advanceTimersByTimeAsync(60 * 60_000);

  const trippedLaterSnapshot: ProjectHubSnapshot = {
    ...base,
    circuitBreaker: {
      wakesInWindow: 8,
      maxWakesPerHour: 50,
      tripped: true,
      cooldownUntil: new Date(startMs + 65 * 60_000).toISOString(),
      tripReason: "tight_loop",
      consecutiveFailures: 0,
      // Even if a snapshot reports 0 rapid wakes while tripped, UI must never display "0 rapid repeated wakes".
      rapidWakesInWindow: 0,
    },
  };
  await screen.rerender(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={trippedLaterSnapshot}
    />,
  );

  expect(breakerSection.textContent).toContain("Tripped (Paused)");
  expect(breakerSection.textContent).toContain("5 rapid repeated wakes");
  expect(breakerSection.textContent).not.toContain("0 rapid repeated wakes");
  expect(breakerSection.textContent).toContain("Auto-resumes in 5m");
  expect(breakerSection.textContent).not.toContain("1h 5m");

  // Live countdown ticks down as time passes.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(breakerSection.textContent).toContain("Auto-resumes in 4m");

  // Cooldown elapses -> automatically flips back to Healthy.
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(breakerSection.textContent).toContain("Healthy");
  expect(breakerSection.textContent).not.toContain("Tripped (Paused)");
});

it("stays synced with Overview Do Not Disturb and exposes one-click Re-enable DND when paused", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const futurePause = "2099-11-28T16:00:00.000Z";
  const baseSnapshot = makeSnapshot();
  const pausedSnapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    config: {
      ...baseSnapshot.config!,
      attentionPolicy: {
        ...baseSnapshot.config!.attentionPolicy,
        dndEnabled: true,
        dndPausedUntil: futurePause,
      },
    },
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={pausedSnapshot}
    />,
  );

  await expect.element(screen.getByText("Paused for session")).toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Do Not Disturb" })).toBeChecked();

  await userEvent.click(screen.getByRole("button", { name: "Re-enable DND" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        dndPausedUntil: null,
      },
    },
  });
});

it("emits minimal field-only quietHours patches from Automation when editing a single schedule field", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  const enabledQuietSnapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    config: {
      ...baseSnapshot.config!,
      attentionPolicy: {
        ...baseSnapshot.config!.attentionPolicy,
        quietHours: {
          enabled: true,
          startHour: 22,
          endHour: 7,
          timezone: "UTC",
        },
      },
    },
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={enabledQuietSnapshot}
    />,
  );

  // Edit only timezone -> patch contains ONLY quietHours.timezone.
  const tzInput = screen.getByLabelText("Quiet hours timezone");
  await userEvent.clear(tzInput);
  await userEvent.type(tzInput, "America/New_York");
  await userEvent.click(screen.getByRole("button", { name: "Save Attention Policy" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        quietHours: {
          timezone: "America/New_York",
        },
      },
    },
  });

  // Clearing timezone against a baseline with timezone set emits ONLY timezone: null.
  await userEvent.clear(tzInput);
  await userEvent.click(screen.getByRole("button", { name: "Save Attention Policy" }));
  expect(mockState.updateConfig).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      projectId: PROJECT_ID,
      attentionPolicy: {
        quietHours: {
          timezone: null,
        },
      },
    },
  });
});

it("surfaces T-306 Dream code-drift counts, stale paths, rollups, proposals, and actionable error diagnostics", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  const snapshotWithDiagnostics: ProjectHubSnapshot = {
    ...baseSnapshot,
    recentDreamRuns: [
      {
        id: "dream-run-drift-1",
        projectId: PROJECT_ID,
        trigger: "scheduled",
        status: "completed",
        modelSelection: null,
        summary: "Consolidated memory and detected stale paths.",
        changedPaths: ["MEMORY.md", "episodic/weekly/2026-W46.md"],
        revisionIds: ["rev-after-2"],
        revisions: [],
        errorMessage: null,
        diagnostics: {
          codeDriftCount: 2,
          codeDriftPaths: ["apps/server/src/deleted.ts", "docs/stale.md"],
          weeklyRollupPaths: ["episodic/weekly/2026-W46.md"],
          proposedTaskCount: 1,
          preservedOpenUserRequests: true,
          briefOutboxMessageId: "outbox-brief-1",
          error: null,
        },
        startedAt: "2026-11-28T03:00:00.000Z",
        completedAt: "2026-11-28T03:00:05.000Z",
        revertedAt: null,
      },
      {
        id: "dream-run-fail-2",
        projectId: PROJECT_ID,
        trigger: "manual",
        status: "failed",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        },
        summary: "",
        changedPaths: [],
        revisionIds: [],
        revisions: [],
        errorMessage: "dream.executor.llm: 401 Unauthorized",
        diagnostics: {
          codeDriftCount: 0,
          codeDriftPaths: [],
          weeklyRollupPaths: [],
          proposedTaskCount: 0,
          preservedOpenUserRequests: false,
          briefOutboxMessageId: null,
          error: {
            provider: "codex",
            model: "gpt-5.3-codex",
            stage: "llm_generation",
            category: "auth",
            hint: "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
          },
        },
        startedAt: "2026-11-28T02:00:00.000Z",
        completedAt: "2026-11-28T02:00:02.000Z",
        revertedAt: null,
      },
    ],
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshotWithDiagnostics}
    />,
  );

  // Latest run summary badges + stale paths render cleanly.
  expect(screen.getByText("2 stale paths").elements().length).toBeGreaterThanOrEqual(2);
  await expect.element(screen.getByText("1 weekly rollup")).toBeVisible();
  await expect.element(screen.getByText("1 proposed task")).toBeVisible();
  await expect.element(screen.getByText("Stale paths:")).toBeVisible();
  await expect.element(screen.getByText("apps/server/src/deleted.ts")).toBeVisible();
  await expect.element(screen.getByText("docs/stale.md")).toBeVisible();

  // Failed run surfaces localized structured error diagnostics (category, stage, provider/model, hint).
  const failedCard = screen.container.querySelector('[data-dream-run-id="dream-run-fail-2"]');
  expect(failedCard).not.toBeNull();
  const errorBox = failedCard?.querySelector(
    '[data-dream-error-diagnostic="auth"][data-dream-error-stage="llm_generation"]',
  );
  expect(errorBox).not.toBeNull();
  expect(errorBox?.textContent).toContain("Authentication");
  expect(errorBox?.textContent).toContain("Model generation");
  expect(errorBox?.textContent).not.toContain("llm_generation");
  expect(errorBox?.textContent).toContain("codex/gpt-5.3-codex");
  expect(errorBox?.textContent).toContain(
    "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
  );
});

it("resumes paused recurring timers in place and distinguishes fired and canceled one-shot timers", async () => {
  resetMocks();
  await page.viewport(1280, 900);

  const now = "2026-11-28T15:00:00.000Z";
  const base = makeSnapshot();
  const snapshotWithTimerStates: ProjectHubSnapshot = {
    ...base,
    timers: [
      base.timers[0]!,
      {
        id: "timer-recurring-paused",
        projectId: PROJECT_ID,
        kind: "fixed_time",
        title: "Daily Digest Check",
        promptHint: "Review daily digest",
        schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "UTC" },
        cancelOnEventKey: null,
        enabled: false,
        nextFireAt: null,
        lastFiredAt: "2026-11-28T09:00:00.000Z",
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "timer-oneshot-fired",
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Fired Release Check",
        promptHint: "Check release tag",
        schedule: { type: "once", runAt: "2026-11-28T12:00:00.000Z" },
        cancelOnEventKey: null,
        enabled: false,
        nextFireAt: null,
        lastFiredAt: "2026-11-28T12:00:00.000Z",
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "timer-oneshot-canceled",
        projectId: PROJECT_ID,
        kind: "followup",
        title: "Canceled Follow-Up",
        promptHint: "No longer needed",
        schedule: { type: "once", runAt: "2026-11-28T16:00:00.000Z" },
        cancelOnEventKey: null,
        enabled: false,
        nextFireAt: null,
        lastFiredAt: null,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshotWithTimerStates}
    />,
  );

  const timersSection = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="timers"]',
  )!;
  const pausedRow = timersSection.querySelector<HTMLElement>(
    '[data-timer-id="timer-recurring-paused"]',
  )!;
  const firedRow = timersSection.querySelector<HTMLElement>(
    '[data-timer-id="timer-oneshot-fired"]',
  )!;
  const canceledRow = timersSection.querySelector<HTMLElement>(
    '[data-timer-id="timer-oneshot-canceled"]',
  )!;

  expect(pausedRow.dataset.timerStatus).toBe("paused");
  expect(pausedRow.textContent).toContain("Paused");
  expect(firedRow.dataset.timerStatus).toBe("fired");
  expect(firedRow.textContent).toContain("Fired");
  expect(canceledRow.dataset.timerStatus).toBe("canceled");
  expect(canceledRow.textContent).toContain("Canceled");

  // Only the paused recurring timer gets a Resume action.
  expect(firedRow.querySelector("button")).toBeNull();
  expect(canceledRow.querySelector("button")).toBeNull();

  // Paused filter shows only the resumable recurring timer.
  await userEvent.click(screen.getByRole("button", { name: "Paused", exact: true }));
  expect(timersSection.querySelectorAll("[data-timer-id]").length).toBe(1);
  expect(timersSection.querySelector('[data-timer-id="timer-recurring-paused"]')).not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Resume timer Daily Digest Check" }));
  expect(mockState.resumeTimer).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { projectId: PROJECT_ID, timerId: "timer-recurring-paused" },
  });

  // Ended filter shows fired and canceled one-shot timers.
  await userEvent.click(screen.getByRole("button", { name: "Ended", exact: true }));
  expect(timersSection.querySelectorAll("[data-timer-id]").length).toBe(2);
  expect(timersSection.querySelector('[data-timer-id="timer-oneshot-fired"]')).not.toBeNull();
  expect(timersSection.querySelector('[data-timer-id="timer-oneshot-canceled"]')).not.toBeNull();
});

it("shows a partial dream run as revertible, with localized Partial badge, archived worker transcript link, unread items, and stale requests", async () => {
  resetMocks();
  await page.viewport(1280, 900);
  const baseSnapshot = makeSnapshot();
  const dreamThreadId = ThreadId.make("thread:dream:partial-1");
  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={{
        ...baseSnapshot,
        recentDreamRuns: [
          {
            id: "dream-run-partial",
            projectId: PROJECT_ID,
            trigger: "scheduled",
            status: "partial",
            modelSelection: null,
            threadId: dreamThreadId,
            summary: "",
            changedPaths: ["decisions.md"],
            revisionIds: ["rev-after-3"],
            revisions: [
              {
                relPath: "decisions.md",
                revisionId: "rev-after-3",
                beforeRevision: 2,
                afterRevision: 3,
              },
            ],
            errorMessage: "The dream worker stopped before calling dream_finish.",
            diagnostics: {
              codeDriftCount: 0,
              codeDriftPaths: [],
              weeklyRollupPaths: [],
              proposedTaskCount: 0,
              preservedOpenUserRequests: false,
              briefOutboxMessageId: null,
              error: {
                provider: null,
                model: null,
                stage: "worker",
                category: "interrupted",
                hint: "The dream stopped before finishing.",
              },
              remainingInputCount: 12,
              staleRequestIds: ["R-3"],
            },
            startedAt: "2026-11-28T03:00:00.000Z",
            completedAt: "2026-11-28T03:20:00.000Z",
            revertedAt: null,
          },
          {
            ...baseSnapshot.recentDreamRuns[0]!,
            id: "dream-run-no-thread",
            threadId: null,
          },
        ],
      }}
    />,
  );

  const card = screen.container.querySelector('[data-dream-run-id="dream-run-partial"]');
  expect(card?.textContent).toContain("Partial");
  expect(card?.textContent).not.toContain("partial");
  expect(card?.textContent).toContain("12 items left");
  expect(card?.textContent).toContain("Still wanted? R-3");
  expect(card?.textContent).toContain("Dream worker");
  expect(card?.textContent).toContain("Any edits it made were kept");
  expect(card?.textContent).toContain("Revert");

  const transcriptLink = card?.querySelector<HTMLAnchorElement>("a");
  expect(transcriptLink).not.toBeNull();
  expect(transcriptLink?.textContent).toContain("Transcript");
  expect(transcriptLink?.getAttribute("href")).toBe(
    `/${ENV_ID}/${encodeURIComponent(dreamThreadId)}`,
  );

  const noThreadCard = screen.container.querySelector('[data-dream-run-id="dream-run-no-thread"]');
  expect(noThreadCard?.querySelector("a")).toBeNull();
});

it("updates Review Policy maxRounds and escalateUnresolvedP1 via projectHubUpdateConfig", async () => {
  resetMocks();
  const baseSnapshot = makeSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...baseSnapshot,
    config: {
      ...baseSnapshot.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
    },
  };

  await using screen = await render(
    <ProjectHubAutomationTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={snapshot}
    />,
  );

  const section = screen.container.querySelector<HTMLElement>(
    '[data-automation-section="review-policy"]',
  );
  expect(section).not.toBeNull();
  expect(section!.textContent).toContain("Max 2");

  const maxRoundsInput = page.getByLabelText("Max review rounds");
  await userEvent.clear(maxRoundsInput);
  await userEvent.type(maxRoundsInput, "3");
  await userEvent.click(page.getByRole("switch", { name: "Escalate unresolved P1" }));
  await userEvent.click(page.getByRole("button", { name: "Save Review Policy" }));

  await vi.waitFor(() => {
    expect(mockState.updateConfig).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: {
          maxRounds: 3,
          escalateUnresolvedP1: false,
        },
      },
    });
  });
});
