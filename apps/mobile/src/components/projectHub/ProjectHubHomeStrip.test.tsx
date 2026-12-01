import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, type ProjectHubSummary } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-home-strip");
const NEXT_ID = ProjectId.make("proj-pangram-next");
const VERIFY_ID = ProjectId.make("proj-pangram-verify");

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { ScrollView, View };
});

vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({
    projectTitle,
    projectIcon,
  }: {
    projectTitle: string;
    projectIcon?: { kind: string; emoji?: string; text?: string } | null;
  }) => (
    <span data-testid="hub-strip-favicon" data-title={projectTitle}>
      {projectIcon?.kind === "emoji"
        ? projectIcon.emoji
        : projectIcon?.kind === "monogram"
          ? projectIcon.text
          : projectTitle.slice(0, 2)}
    </span>
  ),
}));

vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    leading,
    accessibilityLabel,
    onPress,
  }: {
    label: string;
    leading?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {leading}
      <span>{label}</span>
    </button>
  ),
}));

vi.mock("../../state/entities", () => ({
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

const mockSummaries = new Map<string, ProjectHubSummary>([
  [
    `${ENV_ID}:${NEXT_ID}`,
    {
      projectId: NEXT_ID,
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
    },
  ],
  [
    `${ENV_ID}:${VERIFY_ID}`,
    {
      projectId: VERIFY_ID,
      enabled: true,
      goal: "",
      coordinatorThreadId: null,
      unreadOutboxCount: 1,
      urgentUnreadCount: 0,
      unreadUrgentOutbox: [],
      readyTaskCount: 0,
      claimedTaskCount: 0,
      blockedTaskCount: 0,
      pendingInboxCount: 0,
    },
  ],
]);

vi.mock("./projectHubAtoms", () => ({
  projectHubSummariesAcrossAtom: () => Atom.make(mockSummaries),
}));

import { ProjectHubHomeStrip } from "./ProjectHubHomeStrip";

function makeProject(
  id: ProjectId,
  title: string,
  projectIcon: EnvironmentProject["projectIcon"],
): EnvironmentProject {
  return {
    id,
    environmentId: ENV_ID,
    title,
    workspaceRoot: "/home/ben/pangram-internal",
    repositoryIdentity: null,
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

it("renders each enabled Project Hub chip with its custom ProjectFavicon", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpenProjectHub = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubHomeStrip
          projects={[
            makeProject(NEXT_ID, "Pangram Next", { kind: "emoji", emoji: "🚀" }),
            makeProject(VERIFY_ID, "Pangram Verify", {
              kind: "monogram",
              text: "PV",
              color: "emerald",
            }),
          ]}
          scopedProjects={null}
          onOpenProjectHub={onOpenProjectHub}
        />,
      );
    });

    const favicons = Array.from(container.querySelectorAll('[data-testid="hub-strip-favicon"]'));
    expect(favicons.map((node) => [node.getAttribute("data-title"), node.textContent])).toEqual([
      ["Pangram Next", "🚀"],
      ["Pangram Verify", "PV"],
    ]);

    const verifyButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open Project Hub for Pangram Verify"]',
    );
    expect(verifyButton).not.toBeNull();
    act(() => {
      verifyButton!.click();
    });
    expect(onOpenProjectHub).toHaveBeenCalledExactlyOnceWith(ENV_ID, VERIFY_ID);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
