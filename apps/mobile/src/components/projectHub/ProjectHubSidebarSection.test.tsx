import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, type ProjectHubSummary } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-hub-sidebar");
const ALPHA_ID = ProjectId.make("proj-alpha");
const BETA_ID = ProjectId.make("proj-beta");
const GAMMA_ID = ProjectId.make("proj-gamma");
const DELTA_ID = ProjectId.make("proj-delta");
const EPSILON_ID = ProjectId.make("proj-epsilon");
const NO_HUB_ID = ProjectId.make("proj-no-hub");

const { preferencesAtom, savePreferencesSpy } = vi.hoisted(() => {
  const state = {
    registry: null as AtomRegistry.AtomRegistry | null,
    atom: null as Atom.Writable<unknown, unknown> | null,
  };
  return {
    preferencesAtom: state,
    savePreferencesSpy: vi.fn(async (patch: { readonly sidebarHubsExpanded?: boolean }) => {
      if (state.registry && state.atom) {
        const { AsyncResult: AR } = await import("effect/reactivity");
        state.registry.set(
          state.atom,
          AR.success({ sidebarHubsExpanded: patch.sidebarHubsExpanded }),
        );
      }
      return { _tag: "Success" as const, value: {} };
    }),
  };
});

vi.mock("react-native", () => {
  const View = ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-rn="view" data-class={className}>
      {children}
    </div>
  );
  const Pressable = ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; selected?: boolean };
    className?: string;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
      data-class={className}
      onClick={onPress}
    >
      {children}
    </button>
  );
  return { Pressable, View };
});

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string; text?: string } | null;
  }) => (
    <span data-testid="hub-sidebar-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji"
        ? projectIcon.emoji
        : projectIcon?.kind === "monogram"
          ? projectIcon.text
          : projectTitle.slice(0, 2)}
    </span>
  ),
}));

vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span data-class={className}>{children}</span>
  ),
}));

let mockCoordinatorShell: {
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingGuestMessageCount: number;
  readonly pendingBackgroundTasks: ReadonlyArray<unknown>;
  readonly session: null;
  readonly latestTurn: null;
  readonly activeTurn: null;
} | null = null;

vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => mockCoordinatorShell,
  useServerConfigs: () =>
    new Map([
      [
        ENV_ID,
        {
          environment: { capabilities: { projectHub: true } },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
}));

vi.mock("../../state/preferences", async () => {
  const { AsyncResult: AR, Atom: A } = await import("effect/reactivity");
  const atom = A.make<unknown>(AR.success({ sidebarHubsExpanded: true }));
  preferencesAtom.atom = atom;
  return {
    mobilePreferencesAtom: atom,
    saveMobilePreferences: {},
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => savePreferencesSpy,
}));

function makeSummary(
  projectId: ProjectId,
  overrides: Partial<ProjectHubSummary> = {},
): ProjectHubSummary {
  return {
    projectId,
    enabled: true,
    goal: "",
    coordinatorThreadId: null,
    unreadOutboxCount: 0,
    urgentUnreadCount: 0,
    unreadUrgentOutbox: [],
    readyTaskCount: 0,
    claimedTaskCount: 0,
    blockedTaskCount: 0,
    pendingInboxCount: 0,
    ...overrides,
  };
}

let mockSummaries = new Map<string, ProjectHubSummary>();

vi.mock("./projectHubAtoms", () => ({
  projectHubSummariesAcrossAtom: () => Atom.make(mockSummaries),
  projectHubEnablePermittedEnvironmentsAtom: () => Atom.make(new Set()),
}));

vi.mock("./NewProjectHubSheet", () => ({
  NewProjectHubSheet: () => null,
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
}));

import { ProjectHubSidebarSection } from "./ProjectHubSidebarSection";

function makeProject(
  id: ProjectId,
  title: string,
  projectIcon?: EnvironmentProject["projectIcon"],
): EnvironmentProject {
  return {
    id,
    environmentId: ENV_ID,
    title,
    workspaceRoot: `/home/ben/${title.toLowerCase()}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon: projectIcon ?? null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

it("renders enabled Hubs alphabetically with task summaries, urgent red badges, active highlight, cap at 4 + Show all, collapse persistence, and setup row", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  preferencesAtom.registry = registry;
  if (preferencesAtom.atom) {
    registry.set(preferencesAtom.atom, AsyncResult.success({ sidebarHubsExpanded: true }));
  }
  savePreferencesSpy.mockClear();

  mockSummaries = new Map([
    [
      `${ENV_ID}:${ALPHA_ID}`,
      makeSummary(ALPHA_ID, {
        claimedTaskCount: 2,
        readyTaskCount: 9,
        blockedTaskCount: 1,
        unreadOutboxCount: 2,
        urgentUnreadCount: 1,
      }),
    ],
    [
      `${ENV_ID}:${BETA_ID}`,
      makeSummary(BETA_ID, {
        claimedTaskCount: 1,
        readyTaskCount: 3,
        unreadOutboxCount: 1,
        urgentUnreadCount: 0,
      }),
    ],
    [`${ENV_ID}:${GAMMA_ID}`, makeSummary(GAMMA_ID, { readyTaskCount: 4 })],
    [`${ENV_ID}:${DELTA_ID}`, makeSummary(DELTA_ID, { claimedTaskCount: 1 })],
    [`${ENV_ID}:${EPSILON_ID}`, makeSummary(EPSILON_ID)],
  ]);

  const projects = [
    makeProject(EPSILON_ID, "Epsilon"),
    makeProject(BETA_ID, "Beta", { kind: "monogram", text: "BT", color: "emerald" }),
    makeProject(ALPHA_ID, "Alpha", { kind: "emoji", emoji: "🚀" }),
    makeProject(DELTA_ID, "Delta"),
    makeProject(GAMMA_ID, "Gamma"),
    makeProject(NO_HUB_ID, "No Hub Yet"),
  ];

  const onOpenProjectHub = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  const renderSection = (scopedProjects: ReadonlyArray<EnvironmentProject> | null = null) => (
    <RegistryContext.Provider value={registry}>
      <ProjectHubSidebarSection
        projects={projects}
        scopedProjects={scopedProjects}
        activeHubKey={`${ENV_ID}:${BETA_ID}`}
        onOpenProjectHub={onOpenProjectHub}
      />
    </RegistryContext.Provider>
  );

  try {
    await act(async () => {
      root.render(renderSection());
    });

    // Alphabetical order, capped at first 4 Hubs ("Gamma" is 5th -> hidden until Show all).
    const favicons = Array.from(container.querySelectorAll('[data-testid="hub-sidebar-favicon"]'));
    expect(favicons.map((n) => n.getAttribute("data-title"))).toEqual([
      "Alpha",
      "Beta",
      "Delta",
      "Epsilon",
    ]);

    // Task summaries rendered for each Hub.
    expect(container.textContent).toContain("2 in flight · 9 ready · 1 blocked");
    expect(container.textContent).toContain("1 in flight · 3 ready");

    // Current Hub (Beta) is highlighted via aria-selected.
    const alphaRow = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open Project Hub for Alpha"]',
    )!;
    const betaRow = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open Project Hub for Beta"]',
    )!;
    expect(betaRow.getAttribute("aria-selected")).toBe("true");
    expect(alphaRow.getAttribute("aria-selected")).toBe("false");

    // Urgent badge uses danger red styling; non-urgent uses warning amber styling.
    expect(alphaRow.querySelector('[data-class*="bg-danger"]')).not.toBeNull();
    expect(betaRow.querySelector('[data-class*="bg-warning"]')).not.toBeNull();

    // Tapping a Hub row calls onOpenProjectHub.
    await act(async () => {
      alphaRow.click();
    });
    expect(onOpenProjectHub).toHaveBeenCalledWith(ENV_ID, ALPHA_ID);

    // "Show all 5" expands the 5th Hub ("Gamma"), then "Show less" collapses back to 4.
    // Both interactive controls use the themed primary-text token rather than undefined text-accent.
    const showAllButton = container.querySelector<HTMLButtonElement>('[aria-label="Show all 5"]');
    expect(showAllButton).not.toBeNull();
    expect(showAllButton!.querySelector('[data-class*="text-primary-text"]')).not.toBeNull();
    expect(showAllButton!.querySelector('[data-class*="text-accent"]')).toBeNull();
    await act(async () => {
      showAllButton!.click();
    });
    expect(container.textContent).toContain("Gamma");
    const showLessButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Show fewer hubs"]',
    );
    expect(showLessButton).not.toBeNull();
    expect(showLessButton!.querySelector('[data-class*="text-primary-text"]')).not.toBeNull();
    expect(showLessButton!.querySelector('[data-class*="text-accent"]')).toBeNull();
    await act(async () => {
      showLessButton!.click();
    });
    expect(container.textContent).not.toContain("Gamma");

    // Filtering to a project with no Hub shows a "Set up a Hub" row alongside enabled Hubs.
    await act(async () => {
      root.render(renderSection([makeProject(NO_HUB_ID, "No Hub Yet")]));
    });
    const setupRow = container.querySelector<HTMLButtonElement>(
      '[aria-label="Set up a Hub for No Hub Yet"]',
    );
    expect(setupRow).not.toBeNull();
    expect(setupRow!.querySelector('[data-class*="text-primary-text"]')).not.toBeNull();
    expect(setupRow!.querySelector('[data-class*="text-accent"]')).toBeNull();
    await act(async () => {
      setupRow!.click();
    });
    expect(onOpenProjectHub).toHaveBeenCalledWith(ENV_ID, NO_HUB_ID);

    // Collapsing header persists sidebarHubsExpanded: false and displays collapsed Hub count + urgent total badge.
    const hubsHeader = container.querySelector<HTMLButtonElement>('[aria-label="Hubs"]')!;
    await act(async () => {
      hubsHeader.click();
    });
    expect(savePreferencesSpy).toHaveBeenCalledWith({ sidebarHubsExpanded: false });

    await act(async () => {
      root.render(renderSection());
    });
    expect(container.querySelector('[aria-label="Open Project Hub for Alpha"]')).toBeNull();
    expect(hubsHeader.getAttribute("aria-expanded")).toBe("false");
    expect(hubsHeader.textContent).toContain("5");
    expect(hubsHeader.textContent).toContain("3");
    expect(hubsHeader.querySelector('[data-class*="bg-danger"]')).not.toBeNull();
  } finally {
    preferencesAtom.registry = null;
    mockCoordinatorShell = null;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("hides idle status dots when the Coordinator is idle with zero unread alerts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  preferencesAtom.registry = registry;
  if (preferencesAtom.atom) {
    registry.set(preferencesAtom.atom, AsyncResult.success({ sidebarHubsExpanded: true }));
  }

  mockCoordinatorShell = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    session: null,
    latestTurn: null,
    activeTurn: null,
  };
  mockSummaries = new Map([
    [
      `${ENV_ID}:${ALPHA_ID}`,
      makeSummary(ALPHA_ID, {
        coordinatorThreadId: "coord-idle" as never,
        unreadOutboxCount: 0,
      }),
    ],
  ]);

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <ProjectHubSidebarSection
            projects={[makeProject(ALPHA_ID, "Alpha")]}
            scopedProjects={null}
            activeHubKey={null}
            onOpenProjectHub={vi.fn()}
          />
        </RegistryContext.Provider>,
      );
    });

    const alphaRow = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open Project Hub for Alpha"]',
    )!;
    expect(alphaRow.querySelector('[data-class*="bg-primary/50"]')).toBeNull();
    expect(alphaRow.querySelector('[data-class*="rounded-full"]')).toBeNull();
  } finally {
    preferencesAtom.registry = null;
    mockCoordinatorShell = null;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
