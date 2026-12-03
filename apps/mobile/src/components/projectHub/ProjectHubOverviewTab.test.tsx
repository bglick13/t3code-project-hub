import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  EnvironmentId,
  ProjectId,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-overview");
const PROJECT_ID = ProjectId.make("proj-mobile-overview");
const markReadSpy = vi.fn();
const dismissSpy = vi.fn();
const listOutboxSpy = vi.fn();
const updateConfigSpy = vi.fn();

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

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string; text?: string } | null;
  }) => (
    <span data-testid="mobile-project-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji"
        ? projectIcon.emoji
        : projectIcon?.kind === "monogram"
          ? projectIcon.text
          : projectTitle.slice(0, 2)}
    </span>
  ),
}));
vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../StatusPill", () => ({
  StatusPill: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Chip", () => ({
  Chip: ({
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
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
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
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown, compact }: { markdown: string; compact?: boolean }) => (
    <div data-markdown={compact ? "compact" : "full"}>{markdown}</div>
  ),
}));
vi.mock("./OutboxQuestion", () => ({
  OutboxQuestionChoices: () => <div data-testid="outbox-choices" />,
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

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  return {
    serverEnvironment: {
      projectHubUpdateConfig: {
        __mockKind: "updateConfig",
        permissionAtom: () => allow,
      },
      projectHubDisable: {
        permissionAtom: () => allow,
      },
      projectHubWake: {
        permissionAtom: () => allow,
      },
      projectHubOutboxList: {
        __mockKind: "listOutbox",
        permissionAtom: () => allow,
      },
      projectHubOutboxMarkRead: {
        __mockKind: "markRead",
        permissionAtom: () => allow,
      },
      projectHubOutboxDismiss: {
        __mockKind: "dismiss",
        permissionAtom: () => allow,
      },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "listOutbox") return await listOutboxSpy(payload);
    if (cmd?.__mockKind === "markRead") markReadSpy(payload);
    if (cmd?.__mockKind === "dismiss") dismissSpy(payload);
    if (cmd?.__mockKind === "updateConfig") updateConfigSpy(payload);
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";

function makeSnapshot(outboxBody: string): ProjectHubSnapshot {
  const now = "2026-12-01T03:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Keep mobile Hub ergonomic",
      coordinatorThreadId: null,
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
    outbox: [
      {
        id: "brief-1",
        projectId: PROJECT_ID,
        level: "attention",
        title: "Nightly Dream Brief",
        body: outboxBody,
        dedupeKey: null,
        sourceRunId: null,
        relatedTaskId: null,
        relatedArtifactId: null,
        status: "delivered",
        createdAt: now,
        deliveredAt: now,
        readAt: null,
      },
    ],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("expands long mobile Outbox briefs inline and opens the full scrollable Sheet reader", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  markReadSpy.mockClear();
  dismissSpy.mockClear();
  const longBrief = [
    "# Nightly Dream Brief",
    "Line 1: consolidated memory",
    "Line 2: verified tasks",
    "Line 3: audited PRs",
    "Line 4: checked regressions",
    "Line 5: queued next actions",
    "Line 6: FULL_BRIEF_MOBILE_END",
  ].join("\n");

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot(longBrief)}
          activeWorkerCount={2}
          onJumpToCoordinator={() => {}}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    // Collapsed by default inside max-h-40 wrapper, with Read more & Read full brief controls.
    const findButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent === label);

    const readMore = findButton("Read more");
    expect(readMore).toBeDefined();
    act(() => {
      readMore!.click();
    });
    expect(findButton("Show less")).toBeDefined();

    // Open full-screen reader sheet.
    const readFull = findButton("Read full brief");
    expect(readFull).toBeDefined();
    act(() => {
      readFull!.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-label")).toBe("Nightly Dream Brief");
    expect(dialog!.querySelector('[data-markdown="full"]')?.textContent).toContain(
      "FULL_BRIEF_MOBILE_END",
    );

    const sheetMarkRead = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Mark read",
    );
    expect(sheetMarkRead).toBeDefined();
    await act(async () => {
      sheetMarkRead!.click();
    });
    expect(markReadSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "brief-1" },
    });

    const sheetDismiss = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Dismiss",
    );
    expect(sheetDismiss).toBeDefined();
    await act(async () => {
      sheetDismiss!.click();
    });
    expect(dismissSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, messageId: "brief-1" },
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders custom project favicon and Project Settings action in Mobile ProjectHubOverviewTab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpenProjectSettings = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          project={{
            id: PROJECT_ID,
            environmentId: ENV_ID,
            title: "Pangram Verify",
            workspaceRoot: "/home/ben/pangram-internal",
            repositoryIdentity: null,
            defaultModelSelection: null,
            projectIcon: { kind: "emoji", emoji: "🚀" },
            faviconPath: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }}
          snapshot={makeSnapshot("Short brief")}
          activeWorkerCount={1}
          onOpenProjectSettings={onOpenProjectSettings}
          onJumpToCoordinator={() => {}}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    const favicon = container.querySelector('[data-testid="mobile-project-favicon"]');
    expect(favicon?.textContent).toBe("🚀");
    expect(container.textContent).toContain("Pangram Verify");
    expect(container.textContent).toContain("/home/ben/pangram-internal");

    const settingsBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Project settings for Pangram Verify"]',
    );
    expect(settingsBtn).not.toBeNull();
    act(() => {
      settingsBtn!.click();
    });
    expect(onOpenProjectSettings).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("displays exact unread counts beyond snapshot caps and paginates older Outbox alerts on Mobile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listOutboxSpy.mockReset();

  const base = makeSnapshot("Newest mobile alert");
  const newestItem = base.outbox[0]!;
  const olderUnreadItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "brief-old-unread",
    title: "Older Mobile Unread Alert",
    body: "Older alert outside the 100-item snapshot cap.",
    createdAt: "2026-11-25T03:00:00.000Z",
    deliveredAt: "2026-11-25T03:00:00.000Z",
  };
  const olderReadItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "brief-old-read",
    title: "Older Mobile Read Alert",
    body: "Older read message.",
    status: "read",
    createdAt: "2026-11-20T03:00:00.000Z",
    deliveredAt: "2026-11-20T03:00:00.000Z",
    readAt: "2026-11-20T04:00:00.000Z",
  };

  listOutboxSpy.mockImplementation(
    async (payload: {
      readonly input: { readonly unreadOnly?: boolean; readonly cursor?: string };
    }) => {
      if (payload.input.unreadOnly === true && payload.input.cursor === undefined) {
        return {
          _tag: "Success",
          value: {
            messages: [newestItem],
            nextCursor: "mob-cur-unread",
            hasMore: true,
            totalCount: 114,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      if (payload.input.unreadOnly === true && payload.input.cursor === "mob-cur-unread") {
        return {
          _tag: "Success",
          value: {
            messages: [olderUnreadItem],
            nextCursor: null,
            hasMore: false,
            totalCount: 114,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      if (payload.input.unreadOnly === undefined && payload.input.cursor === undefined) {
        return {
          _tag: "Success",
          value: {
            messages: [newestItem],
            nextCursor: "mob-cur-all",
            hasMore: true,
            totalCount: 150,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      return {
        _tag: "Success",
        value: {
          messages: [olderReadItem],
          nextCursor: null,
          hasMore: false,
          totalCount: 150,
          unreadCount: 114,
          urgentUnreadCount: 0,
        },
      };
    },
  );

  const snapshot: ProjectHubSnapshot = {
    ...base,
    outboxCounts: {
      total: 150,
      unread: 114,
      urgentUnread: 0,
      pending: 0,
      delivered: 114,
      read: 36,
      dismissed: 0,
      suppressed: 0,
    },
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
          activeWorkerCount={1}
          onJumpToCoordinator={() => {}}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    // Exact unread badge (114) and partial indicator render even though snapshot.outbox has 1 item.
    expect(container.textContent).toContain("114");
    expect(container.textContent).toContain("Showing 1 of 114");

    const loadOlderUnread = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Load older",
    );
    expect(loadOlderUnread).toBeDefined();
    await act(async () => {
      loadOlderUnread!.click();
    });
    expect(container.textContent).toContain("Older Mobile Unread Alert");

    // Switching to All loads older read history cleanly.
    const allChip = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "All",
    );
    expect(allChip).toBeDefined();
    await act(async () => {
      allChip!.click();
    });
    expect(container.textContent).toContain("Showing 1 of 150");
    const loadOlderAll = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Load older",
    );
    expect(loadOlderAll).toBeDefined();
    await act(async () => {
      loadOlderAll!.click();
    });
    expect(container.textContent).toContain("Older Mobile Read Alert");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("reconciles older paged Outbox alerts on remote cross-device reads and retains live alerts after snapshot rollover on Mobile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listOutboxSpy.mockReset();

  const base = makeSnapshot("Initial snapshot body");
  const newestItem: ProjectHubSnapshot["outbox"][number] = {
    ...base.outbox[0]!,
    title: "Newest mobile snapshot alert",
    body: "Body for newest snapshot item",
  };
  const olderPagedItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "mob-older-remote-read",
    title: "Older Mobile Alert Marked Read Remotely",
    body: "Body for older remote read item",
    createdAt: "2026-11-20T03:00:00.000Z",
    deliveredAt: "2026-11-20T03:00:00.000Z",
  };
  const liveMidItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "mob-live-mid",
    title: "Mobile Live Alert That Ages Out",
    body: "Body for live mid item",
    createdAt: "2026-12-01T05:00:00.000Z",
    deliveredAt: "2026-12-01T05:00:00.000Z",
  };
  const postRolloverItem: ProjectHubSnapshot["outbox"][number] = {
    ...newestItem,
    id: "mob-post-rollover",
    title: "Mobile Brand New Post-Rollover Alert",
    body: "Body for post rollover item",
    createdAt: "2026-12-01T06:00:00.000Z",
    deliveredAt: "2026-12-01T06:00:00.000Z",
  };

  let serverState: "initial" | "older_marked_read" | "rolled_over" = "initial";
  listOutboxSpy.mockImplementation(
    async (payload: { readonly input: { readonly cursor?: string } }) => {
      if (serverState === "initial") {
        if (payload.input.cursor === undefined) {
          return {
            _tag: "Success",
            value: {
              messages: [newestItem],
              nextCursor: "mob-cur-1",
              hasMore: true,
              totalCount: 114,
              unreadCount: 114,
              urgentUnreadCount: 0,
            },
          };
        }
        return {
          _tag: "Success",
          value: {
            messages: [olderPagedItem],
            nextCursor: "mob-cur-2",
            hasMore: true,
            totalCount: 114,
            unreadCount: 114,
            urgentUnreadCount: 0,
          },
        };
      }
      if (serverState === "older_marked_read") {
        return {
          _tag: "Success",
          value: {
            messages: [newestItem],
            nextCursor: "mob-cur-after-read",
            hasMore: true,
            totalCount: 113,
            unreadCount: 113,
            urgentUnreadCount: 0,
          },
        };
      }
      return {
        _tag: "Failure",
        cause: new Error("offline"),
      };
    },
  );

  const makeSnap = (
    outbox: ProjectHubSnapshot["outbox"],
    unread: number,
    read: number,
  ): ProjectHubSnapshot => ({
    ...base,
    outbox,
    outboxCounts: {
      total: unread + read,
      unread,
      urgentUnread: 0,
      pending: 0,
      delivered: unread,
      read,
      dismissed: 0,
      suppressed: 0,
    },
  });

  const container = document.createElement("div");
  const root = createRoot(container);
  const renderWith = async (snap: ProjectHubSnapshot) => {
    await act(async () => {
      root.render(
        <ProjectHubOverviewTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snap}
          activeWorkerCount={1}
          onJumpToCoordinator={() => {}}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });
  };

  try {
    await renderWith(makeSnap([newestItem], 114, 20));
    const loadOlder = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Load older",
    );
    expect(loadOlder).toBeDefined();
    await act(async () => {
      loadOlder!.click();
    });
    expect(container.textContent).toContain("Older Mobile Alert Marked Read Remotely");

    // Remote cross-device read drops unread 114 -> 113 while olderPagedItem is outside snapshot.outbox.
    serverState = "older_marked_read";
    await renderWith(makeSnap([newestItem], 113, 21));
    expect(container.textContent).toContain("113");
    expect(container.textContent).not.toContain("Older Mobile Alert Marked Read Remotely");
    expect(container.textContent).toContain("Newest mobile snapshot alert");

    // Live item arrives, then ages out of snapshot.outbox -> stays visible & ordered.
    serverState = "rolled_over";
    await renderWith(makeSnap([liveMidItem, newestItem], 114, 21));
    expect(container.textContent).toContain("Mobile Live Alert That Ages Out");

    await renderWith(makeSnap([postRolloverItem], 220, 21));
    const text = container.textContent ?? "";
    expect(text).toContain("Mobile Brand New Post-Rollover Alert");
    expect(text).toContain("Mobile Live Alert That Ages Out");
    expect(text).toContain("Newest mobile snapshot alert");
    expect(text.indexOf("Mobile Brand New Post-Rollover Alert")).toBeLessThan(
      text.indexOf("Mobile Live Alert That Ages Out"),
    );
    expect(text.indexOf("Mobile Live Alert That Ages Out")).toBeLessThan(
      text.indexOf("Newest mobile snapshot alert"),
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("updates Review policy maxRounds and escalateUnresolvedP1 from Mobile Overview", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateConfigSpy.mockReset();
  const base = makeSnapshot("Mobile review policy test");
  const snapshot: ProjectHubSnapshot = {
    ...base,
    config: {
      ...base.config!,
      reviewPolicy: { maxRounds: 2, escalateUnresolvedP1: true },
    },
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
          activeWorkerCount={0}
          onJumpToCoordinator={() => {}}
          onOpenThread={() => {}}
          onOpenArtifact={() => {}}
        />,
      );
    });

    expect(container.textContent).toContain("Review policy");
    expect(container.textContent).toContain("Max 2");

    const increaseBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("aria-label") === "Increase max review rounds",
    );
    expect(increaseBtn).toBeDefined();
    await act(async () => {
      increaseBtn!.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: { maxRounds: 3 },
      },
    });

    const escalateChip = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Escalate unresolved P1: On"),
    );
    expect(escalateChip).toBeDefined();
    await act(async () => {
      escalateChip!.click();
    });
    expect(updateConfigSpy).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        reviewPolicy: { escalateUnresolvedP1: false },
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
