import { resetProjectHubCatchUpStoreForTests } from "@t3tools/client-runtime/project-hub-catch-up";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  EnvironmentId,
  ProjectId,
  type ProjectHubAttentionPolicy,
  type ProjectHubCatchUpBrief,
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
const acknowledgeVisitSpy = vi.fn();
let mockAcknowledgeVisitResponse: Record<string, unknown> = {
  wasSuppressed: false,
  dndPaused: false,
  pausedUntil: null,
  lastUserVisitAt: "2026-11-28T15:00:00.000Z",
  previousVisitAt: null,
  brief: null,
  config: null,
};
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
        __mockKind: "updateConfig",
        permissionAtom: () => allowPermission,
      } as never,
      projectHubAcknowledgeVisit: {
        ...actual.serverEnvironment.projectHubAcknowledgeVisit,
        __mockKind: "acknowledgeVisit",
        permissionAtom: () => allowPermission,
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((cmd: { readonly __mockKind?: string }) => async (payload: unknown) => {
    if (cmd?.__mockKind === "acknowledgeVisit") {
      acknowledgeVisitSpy(cmd, payload);
      return { _tag: "Success" as const, value: mockAcknowledgeVisitResponse };
    }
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

function makeSnapshot(
  allowCrossProjectMessages: boolean,
  attentionPolicy: ProjectHubAttentionPolicy = {
    mode: "balanced",
    digestIntervalMinutes: 60,
    quietHours: null,
  },
  serverTimeZone?: string,
): ProjectHubSnapshot {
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
      attentionPolicy,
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
    ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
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

it("names the timezone a new daily fixed-time timer runs in", async () => {
  mockProjectHubFederationCapability = true;
  for (const [snapshot, label] of [
    [
      makeSnapshot(true, {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "Asia/Tokyo" },
      }),
      "Runs daily in Asia/Tokyo",
    ],
    [makeSnapshot(true, undefined, "Europe/Paris"), "Runs daily in Europe/Paris"],
    [makeSnapshot(true), "Runs daily in the server's local timezone"],
  ] as const) {
    await using _screen = await render(
      <ProjectHubOverviewTab environmentId={ENV_ID} projectId={PROJECT_ID} snapshot={snapshot} />,
    );
    await userEvent.click(page.getByRole("button", { name: "Add Timer" }));
    await userEvent.click(page.getByRole("combobox", { name: "Timer type" }));
    await userEvent.click(page.getByRole("option", { name: "Daily Fixed Time" }));
    await expect.element(page.getByText(label)).toBeVisible();
  }
});

it("edits Politeness level, Do Not Disturb, and Quiet Hours directly from Overview", async () => {
  mockProjectHubFederationCapability = true;
  updateConfigSpy.mockClear();
  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot(true, {
        mode: "balanced",
        digestIntervalMinutes: 60,
        dedupeWindowMinutes: 60,
        quietHours: { enabled: false, startHour: 22, endHour: 7 },
      })}
      catchUpBrief={null}
    />,
  );

  // Switch politeness level from Balanced -> Quiet using minimal partial patch.
  await userEvent.click(page.getByRole("button", { name: "Quiet" }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          mode: "quiet",
        },
      },
    }),
  );

  // Enable Do Not Disturb using minimal partial patch.
  const dndSwitch = page.getByRole("switch", { name: "Do Not Disturb" });
  await expect.element(dndSwitch).not.toBeChecked();
  await userEvent.click(dndSwitch);
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          dndEnabled: true,
          dndPausedUntil: null,
        },
      },
    }),
  );

  // Enable Quiet Hours sends ONLY { quietHours: { enabled: true } } without overwriting sibling fields.
  const quietSwitch = page.getByRole("switch", { name: "Enable quiet hours" });
  await userEvent.click(quietSwitch);
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            enabled: true,
          },
        },
      },
    }),
  );

  // Editing only timezone sends ONLY { quietHours: { timezone: "America/New_York" } }.
  const tzInput = page.getByLabelText("Quiet hours timezone");
  await userEvent.type(tzInput, "America/New_York");
  await userEvent.click(page.getByRole("button", { name: "Save quiet hours" }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            timezone: "America/New_York",
          },
        },
      },
    }),
  );

  // Clearing the previously set timezone sends ONLY { quietHours: { timezone: null } }.
  await userEvent.clear(tzInput);
  await userEvent.click(page.getByRole("button", { name: "Save quiet hours" }));
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            timezone: null,
          },
        },
      },
    }),
  );

  // Toggling Quiet Hours off sends ONLY { quietHours: { enabled: false } }.
  await userEvent.click(quietSwitch);
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          quietHours: {
            enabled: false,
          },
        },
      },
    }),
  );
});

it("renders out-of-hours Catch-Up Brief with linked PRs, merged PRs, one-click Re-enable DND, and server-backed Dismiss", async () => {
  resetProjectHubCatchUpStoreForTests();
  updateConfigSpy.mockClear();
  acknowledgeVisitSpy.mockClear();
  const futurePause = "2099-11-28T16:00:00.000Z";
  const brief: ProjectHubCatchUpBrief = {
    since: "2026-11-28T02:00:00.000Z",
    generatedAt: "2026-11-28T14:00:00.000Z",
    triggeredBy: "dnd",
    pausedUntil: futurePause,
    completedTasks: [
      {
        id: "task-done-1",
        seq: 12,
        title: "Merge outbox engine",
        status: "completed",
        resultSummary: "All tests green",
        linkedPrUrl: "https://github.com/t3code/t3code/pull/412",
        updatedAt: "2026-11-28T10:00:00.000Z",
      },
    ],
    completedTasksTotal: 1,
    blockedOrFailedTasks: [
      {
        id: "task-blk-1",
        seq: 13,
        title: "Fix flaky CI step",
        status: "blocked",
        resultSummary: "Waiting on credentials",
        linkedPrUrl: null,
        updatedAt: "2026-11-28T11:00:00.000Z",
      },
    ],
    blockedOrFailedTasksTotal: 1,
    unreadOutbox: [
      {
        id: "outbox-1",
        level: "attention",
        title: "Nightly build digest",
        body: "3 PRs merged overnight",
        status: "delivered",
        createdAt: "2026-11-28T09:00:00.000Z",
      },
    ],
    unreadOutboxTotal: 1,
    recentDecisionsAndReviews: [
      {
        id: "post-1",
        kind: "decision",
        authorLabel: "Coordinator",
        body: "Keep DND pause bounded to 4 hours.",
        taskId: null,
        createdAt: "2026-11-28T08:00:00.000Z",
      },
    ],
    recentDecisionsAndReviewsTotal: 1,
    mergedPullRequests: [
      {
        id: "ev-pr-412",
        prKey: "github:t3code/t3code#412",
        number: 412,
        repository: "t3code/t3code",
        title: "Fix catch-up brief merges",
        url: "https://github.com/t3code/t3code/pull/412",
        baseBranch: "main",
        mergedBy: "octocat",
        mergedAt: "2026-11-28T10:05:00.000Z",
      },
    ],
    mergedPullRequestsTotal: 1,
  };
  mockAcknowledgeVisitResponse = {
    wasSuppressed: true,
    dndPaused: true,
    pausedUntil: futurePause,
    lastUserVisitAt: "2026-11-28T14:00:00.000Z",
    previousVisitAt: "2026-11-28T02:00:00.000Z",
    brief,
    config: null,
  };

  await using _screen = await render(
    <ProjectHubOverviewTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={makeSnapshot(
        true,
        {
          mode: "balanced",
          digestIntervalMinutes: 60,
          dndEnabled: true,
          dndPausedUntil: futurePause,
          quietHours: { enabled: true, startHour: 22, endHour: 7 },
        },
        "Europe/London",
      )}
    />,
  );

  await expect.element(page.getByText("Catch-Up Brief")).toBeVisible();
  await expect.element(page.getByText("DND paused for this session")).toBeVisible();
  await expect.element(page.getByText("#12 Merge outbox engine")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "PR #412" })).toBeVisible();
  await expect.element(page.getByText("#13 Fix flaky CI step")).toBeVisible();
  await expect.element(page.getByText("Nightly build digest")).toBeVisible();
  await expect.element(page.getByText("Keep DND pause bounded to 4 hours.")).toBeVisible();
  await expect.element(page.getByText("Merged Pull Requests")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "#412 Fix catch-up brief merges" }))
    .toBeVisible();
  await expect
    .element(page.getByLabelText("Quiet hours timezone"))
    .toHaveAttribute("placeholder", "Europe/London");
  expect(acknowledgeVisitSpy).toHaveBeenCalledTimes(1);

  // One-click Re-enable DND sends minimal partial patch clearing only dndPausedUntil.
  await userEvent.click(page.getByRole("button", { name: "Re-enable DND" }).first());
  expect(updateConfigSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        attentionPolicy: {
          dndPausedUntil: null,
        },
      },
    }),
  );

  // Dismiss removes the Catch-Up Brief card and notifies server to clear persisted brief.
  await userEvent.click(page.getByRole("button", { name: "Dismiss catch-up brief" }));
  await expect.element(page.getByText("Catch-Up Brief")).not.toBeInTheDocument();
  expect(acknowledgeVisitSpy).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        dismissBrief: true,
      },
    }),
  );
});
