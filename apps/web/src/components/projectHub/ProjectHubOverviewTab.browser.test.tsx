import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  EnvironmentId,
  ProjectId,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-overview");
const PROJECT_ID = ProjectId.make("proj-overview");
const updateConfigSpy = vi.fn();
let mockProjectHubFederationCapability: boolean | undefined = true;

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [
        ENV_ID,
        {
          environment: {
            capabilities:
              mockProjectHubFederationCapability === undefined
                ? {}
                : { projectHubFederation: mockProjectHubFederationCapability },
          },
        },
      ],
    ])) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowPermission = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubUpdateConfig: {
        ...actual.serverEnvironment.projectHubUpdateConfig,
        permissionAtom: () => allowPermission,
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((cmd: unknown) => async (payload: unknown) => {
    updateConfigSpy(cmd, payload);
    return { _tag: "Success" as const, value: {} };
  }) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => new Map(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({})) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
  Link: (({ children }: { readonly children?: ReactNode }) => <a>{children}</a>) as never,
}));

import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";

function makeSnapshot(allowCrossProjectMessages: boolean): ProjectHubSnapshot {
  const now = "2026-11-28T15:00:00.000Z";
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship federated Project Hubs",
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
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages,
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
    recentInbox: [
      {
        id: "inbox-cross-1",
        projectId: PROJECT_ID,
        kind: "cross_project_message",
        sourceType: "system",
        sourceId: "proj-alpha",
        dedupeKey: "cross-project:proj-alpha:friction-1",
        priority: 20,
        payload: {
          sourceProjectId: "proj-alpha",
          sourceProjectTitle: "Alpha Platform",
          hopCount: 1,
          body: "Reported CLI friction",
        },
        status: "pending",
        coalescedIntoBatchId: null,
        coordinatorRunId: null,
        createdAt: now,
        processedAt: null,
      },
    ],
    recentDreamRuns: [],
    inboxCounts: { ...DEFAULT_PROJECT_INBOX_STATUS_COUNTS, pending: 1 },
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: 1,
  };
}

it("toggles allowCrossProjectMessages and renders incoming cross_project_message badge when server supports federation", async () => {
  mockProjectHubFederationCapability = true;
  updateConfigSpy.mockClear();
  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot(true)}
    />,
  );

  const toggle = page.getByRole("switch", { name: "Allow cross-project messages" });
  await expect.element(toggle).toBeChecked();
  await expect.element(page.getByText("Cross-project")).toBeVisible();
  await expect.element(page.getByText("from Alpha Platform")).toBeVisible();

  await userEvent.click(toggle);
  expect(updateConfigSpy).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        allowCrossProjectMessages: false,
      },
    }),
  );
});

it("hides allowCrossProjectMessages switch against pre-T-210 servers lacking capabilities.projectHubFederation", async () => {
  for (const capability of [undefined, false] as const) {
    mockProjectHubFederationCapability = capability;
    await using _screen = await render(
      <ProjectHubOverviewTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        snapshot={makeSnapshot(true)}
      />,
    );

    await expect
      .element(page.getByRole("switch", { name: "Allow cross-project messages" }))
      .not.toBeInTheDocument();
  }
});
