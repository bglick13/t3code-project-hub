import { EnvironmentId, ProjectId, ThreadId, type ProjectHubSnapshot } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-board");
const PROJECT_ID = ProjectId.make("proj-board");
const THREAD_ID = ThreadId.make("worker-thread-42");

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => noConfig) as never,
    },
  };
});

vi.mock(import("../../state/session"), async (original) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    ref?.environmentId === ENV_ID && ref.threadId === THREAD_ID
      ? ({
          environmentId: ENV_ID,
          id: THREAD_ID,
          title: "Fix markdown worker",
          projectId: PROJECT_ID,
          lineage: {
            rootThreadId: THREAD_ID,
            parentThreadId: null,
            relationshipToParent: null,
          },
        } as never)
      : null,
  readThreadShell: () => null,
  useThreadRefs: () => [],
  useProject: () => null,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  usePrimaryEnvironmentId: (() => ENV_ID) as never,
  useEnvironmentIdentities: () => [{ environmentId: ENV_ID, label: "Local" }],
  useConnectedEnvironmentIds: () => [ENV_ID] as never,
}));

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: () => new Map(),
}));

vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => <span aria-hidden>P</span>,
}));

vi.mock(import("../ThreadChipHoverCard"), () => ({
  ThreadChipHoverCard: () => <span />,
}));

vi.mock(import("../../remoteOpen"), () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
  resolveRemoteOpenState: () => ({ mode: "local-exec" }) as never,
}));

import { ProjectHubBoardTab } from "./ProjectHubBoardTab";

function makeSnapshot(): ProjectHubSnapshot {
  const now = "2026-11-27T20:00:00.000Z";
  const channelId = "chan-general";
  const longUrl = `https://example.com/${"very-long-segment-".repeat(12)}end`;
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship markdown rendering",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      inboxCoalesceMs: 1000,
      createdAt: now,
      updatedAt: now,
    },
    channels: [
      {
        id: channelId,
        projectId: PROJECT_ID,
        name: "general",
        description: "General channel",
        createdAt: now,
      },
    ],
    tasks: [
      {
        id: "task-md-1",
        projectId: PROJECT_ID,
        channelId,
        seq: 108,
        title: "Render Markdown in Board",
        description: [
          "Render **bold summary** with `ChatMarkdown` and [Docs](https://example.com/docs).",
          "",
          "- First bullet item",
          `- See worker [Fix markdown worker](t3-thread://v2/${ENV_ID}/${THREAD_ID})`,
          "",
          "```ts",
          `const veryLongIdentifier = "${"x".repeat(160)}";`,
          "```",
          "",
          longUrl,
        ].join("\n"),
        status: "completed",
        priority: 1,
        labels: ["area=web"],
        dependsOn: [],
        claimedByThreadId: null,
        leaseExpiresAt: null,
        resultSummary:
          "Verified **formatted result** with `ProjectHubBoardTab` and [Spec](https://example.com/spec).",
        resultArtifactIds: [],
        linkedPrUrl: null,
        linkedBranch: null,
        createdByThreadId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      },
    ],
    recentPosts: [
      {
        id: "post-md-1",
        projectId: PROJECT_ID,
        channelId,
        taskId: "task-md-1",
        authorKind: "coordinator",
        authorThreadId: null,
        authorLabel: "Coordinator",
        kind: "status",
        body: [
          "Update with **strong text**, `inline_code`, and [Release Notes](https://example.com/notes).",
          "",
          "- Check [Fix markdown worker](t3-thread://v2/env-board/worker-thread-42)",
          "",
          longUrl,
        ].join("\n"),
        artifactIds: [],
        mentions: [],
        createdAt: now,
      },
    ],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    revision: 1,
  };
}

it("renders Markdown formatting and clickable thread links in board tasks and posts without overflow", async () => {
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[960px] flex-col";
  await using screen = await render(
    <ProjectHubBoardTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      workspaceRoot="/tmp/project"
      snapshot={makeSnapshot()}
    />,
    { container },
  );

  const taskCard = screen.container.querySelector<HTMLElement>('[data-board-task-id="task-md-1"]');
  const postCard = screen.container.querySelector<HTMLElement>('[data-board-post-id="post-md-1"]');
  expect(taskCard).not.toBeNull();
  expect(postCard).not.toBeNull();

  // Task description renders Markdown HTML instead of raw syntax.
  const taskStrongs = [...taskCard!.querySelectorAll("strong")].map((el) => el.textContent);
  expect(taskStrongs).toContain("bold summary");
  expect(taskStrongs).toContain("formatted result");

  const taskInlineCodes = [...taskCard!.querySelectorAll(":not(pre) > code")].map(
    (el) => el.textContent,
  );
  expect(taskInlineCodes).toContain("ChatMarkdown");
  expect(taskInlineCodes).toContain("ProjectHubBoardTab");

  expect(taskCard!.querySelectorAll("ul li").length).toBeGreaterThanOrEqual(2);
  expect(taskCard!.textContent).not.toContain("**bold summary**");
  expect(taskCard!.textContent).not.toContain("**formatted result**");
  expect(taskCard!.textContent).not.toContain("t3-thread://");

  const taskDocsLink = taskCard!.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/docs"]',
  );
  expect(taskDocsLink?.textContent).toContain("Docs");
  const taskSpecLink = taskCard!.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/spec"]',
  );
  expect(taskSpecLink?.textContent).toContain("Spec");
  const taskThreadLink = taskCard!.querySelector<HTMLAnchorElement>(
    `a[href="/${ENV_ID}/${THREAD_ID}"]`,
  );
  expect(taskThreadLink).not.toBeNull();
  expect(taskThreadLink!.textContent).toContain("Fix markdown worker");

  // Board post body renders Markdown HTML and clickable thread links instead of raw syntax.
  const postStrongs = [...postCard!.querySelectorAll("strong")].map((el) => el.textContent);
  expect(postStrongs).toContain("strong text");

  const postInlineCodes = [...postCard!.querySelectorAll(":not(pre) > code")].map(
    (el) => el.textContent,
  );
  expect(postInlineCodes).toContain("inline_code");

  expect(postCard!.querySelectorAll("ul li").length).toBeGreaterThanOrEqual(1);
  expect(postCard!.textContent).not.toContain("**strong text**");
  expect(postCard!.textContent).not.toContain("t3-thread://");

  const postExternalLink = postCard!.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/notes"]',
  );
  expect(postExternalLink?.textContent).toContain("Release Notes");
  const postThreadLink = postCard!.querySelector<HTMLAnchorElement>(
    `a[href="/${ENV_ID}/${THREAD_ID}"]`,
  );
  expect(postThreadLink).not.toBeNull();
  expect(postThreadLink!.textContent).toContain("Fix markdown worker");

  // Cards and board container do not overflow horizontally with code blocks or long URLs.
  expect(taskCard!.scrollWidth).toBeLessThanOrEqual(taskCard!.clientWidth);
  expect(postCard!.scrollWidth).toBeLessThanOrEqual(postCard!.clientWidth);
});
