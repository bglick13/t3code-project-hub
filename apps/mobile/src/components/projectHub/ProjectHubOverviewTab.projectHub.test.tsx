import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  EnvironmentId,
  ProjectId,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-overview-batch3");
const PROJECT_ID = ProjectId.make("proj-overview-batch3");

const updateConfigSpy = vi.fn();
const disableHubSpy = vi.fn();
const markAllReadSpy = vi.fn();
const confirmSpy = vi.fn();

vi.mock("react-native", () => {
  const View = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="view" data-class={className}>
      {children}
    </div>
  );
  const ScrollView = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="scrollview" data-class={className}>
      {children}
    </div>
  );
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  );
  return { Platform: { OS: "ios" }, Pressable, ScrollView, Text: View, View };
});

vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../StatusPill", () => ({
  StatusPill: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    onPress,
    disabled,
    selected,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
  }) => (
    <button type="button" disabled={disabled} aria-pressed={selected} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: (options: { onConfirm: () => void }) => {
    confirmSpy(options);
    options.onConfirm();
  },
}));
vi.mock("../ui/SelectionRow", () => ({ SelectionRow: () => null }));
vi.mock("../ui/Sheet", () => ({
  Sheet: ({
    title,
    children,
    onClose,
  }: {
    title: string;
    children?: ReactNode;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={title}>
      <button type="button" onClick={onClose}>
        Close sheet
      </button>
      {children}
    </div>
  ),
}));
vi.mock("../ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
    disabled,
    accessibilityLabel,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    />
  ),
}));
vi.mock("./ProjectHubAutomationsSection", () => ({
  ProjectHubAutomationsSection: () => null,
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}));
vi.mock("./OutboxQuestion", () => ({
  OutboxQuestionChoices: () => null,
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenWebLink: vi.fn(),
}));
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
}));
vi.mock("../../state/server", () => {
  const allow = Atom.make(true);
  return {
    serverEnvironment: {
      projectHubUpdateConfig: { __mockKind: "updateConfig", permissionAtom: () => allow },
      projectHubDisable: { __mockKind: "disableHub", permissionAtom: () => allow },
      projectHubOutboxList: { __mockKind: "listOutbox", permissionAtom: () => allow },
      projectHubOutboxMarkRead: { __mockKind: "markRead", permissionAtom: () => allow },
      projectHubOutboxMarkAllRead: { __mockKind: "markAllRead", permissionAtom: () => allow },
      projectHubOutboxDismiss: { __mockKind: "dismiss", permissionAtom: () => allow },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "updateConfig") updateConfigSpy(payload);
    if (cmd?.__mockKind === "disableHub") disableHubSpy(payload);
    if (cmd?.__mockKind === "markAllRead") {
      markAllReadSpy(payload);
      return { _tag: "Success" as const, value: { markedCount: 1 } };
    }
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-12-09T10:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Calm mobile Overview",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
      },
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

it("edits Project Goal, flattened Quiet Hours, toggles DND, and turns off Project Hub from the native Hub settings sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset();
  disableHubSpy.mockReset();
  confirmSpy.mockReset();

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubSettingsSheet
          open
          onClose={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          onOpenThread={() => {}}
        />,
      );
    });

    const sheet = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Hub settings"]',
    )!;
    expect(sheet).not.toBeNull();
    // Project Goal lives at the top of the Hub settings sheet.
    const sheetText = sheet.textContent ?? "";
    expect(sheetText.indexOf("Project Goal")).toBeGreaterThan(-1);
    expect(sheetText.indexOf("Project Goal")).toBeLessThan(sheetText.indexOf("Politeness & DND"));

    // Toggle Do Not Disturb switch.
    const dndSwitch = sheet.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Do Not Disturb"]',
    )!;
    await act(async () => {
      dndSwitch.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: { dndEnabled: true, dndPausedUntil: null },
      },
    });

    // Toggle Quiet hours switch.
    const quietSwitch = sheet.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Quiet hours"]',
    )!;
    await act(async () => {
      quietSwitch.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: { quietHours: { enabled: true } },
      },
    });

    // Open flat Quiet Hours schedule rows, step start hour, update timezone, and save.
    await act(async () => {
      sheet.querySelector<HTMLButtonElement>('button[aria-label="Edit quiet hours"]')!.click();
    });
    await act(async () => {
      sheet
        .querySelector<HTMLButtonElement>('button[aria-label="Increase quiet hours start"]')!
        .click();
    });
    const tzInput = sheet.querySelector<HTMLInputElement>(
      'input[aria-label="Quiet hours timezone"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        tzInput,
        "America/New_York",
      );
      tzInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = Array.from(sheet.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(updateConfigSpy).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: { startHour: 23, timezone: "America/New_York" },
        },
      },
    });

    // Destructive Turn off Project Hub runs through confirmation and calls disableHub.
    const turnOffBtn = sheet.querySelector<HTMLButtonElement>('button[aria-label="Turn off Hub"]')!;
    expect(turnOffBtn).not.toBeNull();
    await act(async () => {
      turnOffBtn.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(disableHubSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("marks all unread Outbox alerts read in one tap from the mobile Inbox tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  markAllReadSpy.mockReset();

  const base = makeSnapshot();
  const snapshot: ProjectHubSnapshot = {
    ...base,
    outbox: [
      {
        id: "msg-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Build waiting for review",
        body: "Please check build logs.",
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        answer: null,
        createdAt: "2026-12-09T10:00:00.000Z",
        deliveredAt: "2026-12-09T10:00:00.000Z",
        readAt: null,
      },
    ],
  };

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    const markAllBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Mark all read",
    );
    expect(markAllBtn).toBeDefined();
    await act(async () => {
      markAllBtn!.click();
    });
    expect(markAllReadSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
