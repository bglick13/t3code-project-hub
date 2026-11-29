import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectArtifactContent,
  type ProjectArtifactMeta,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-studio");
const PROJECT_ID = ProjectId.make("proj-studio");
const VALID_THREAD_ID = ThreadId.make("thread-worker-studio");
const FOREIGN_THREAD_ID = ThreadId.make("thread-foreign-project");
const NOW = "2026-11-28T20:00:00.000Z";

const {
  mockReadCommand,
  mockHistoryCommand,
  mockPublishCommand,
  mockPinCommand,
  mockCreateTaskCommand,
  mockArtifactRead,
  mockArtifactHistory,
  mockArtifactPublish,
  mockBoardCreateTask,
  permissionState,
} = vi.hoisted(() => {
  const state = {
    canCreateTask: true,
    canPublish: true,
    canPin: true,
  };
  return {
    permissionState: state,
    mockReadCommand: { _mock: "artifactRead" },
    mockHistoryCommand: { _mock: "artifactHistory" },
    mockPublishCommand: { _mock: "artifactPublish" },
    mockPinCommand: { _mock: "artifactPin" },
    mockCreateTaskCommand: { _mock: "boardCreateTask" },
    mockArtifactRead:
      vi.fn<
        (input: {
          readonly projectId: string;
          readonly artifactIdOrSlug: string;
          readonly version?: number;
        }) => Promise<
          | { readonly _tag: "Success"; readonly value: ProjectArtifactContent }
          | { readonly _tag: "Failure"; readonly cause: unknown }
        >
      >(),
    mockArtifactHistory: vi.fn(async () => ({
      _tag: "Success" as const,
      value: { versions: [] },
    })),
    mockArtifactPublish:
      vi.fn<
        (input: {
          readonly projectId: string;
          readonly slug: string;
          readonly title: string;
          readonly kind: string;
          readonly content: string;
          readonly summary?: string;
          readonly tags?: ReadonlyArray<string>;
          readonly changeNote?: string;
        }) => Promise<{ readonly _tag: "Success"; readonly value: ProjectArtifactContent }>
      >(),
    mockBoardCreateTask:
      vi.fn<
        (input: {
          readonly projectId: string;
          readonly title: string;
          readonly description?: string;
          readonly labels?: ReadonlyArray<string>;
          readonly priority?: number;
          readonly channelName?: string;
        }) => Promise<{ readonly _tag: "Success"; readonly value: ProjectBoardTask }>
      >(),
  };
});

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      registry: unknown,
      command: unknown,
      payload: unknown,
      options: unknown,
    ) => {
      if (command === mockReadCommand) {
        return await mockArtifactRead(
          (payload as { input: Parameters<typeof mockArtifactRead>[0] }).input,
        );
      }
      if (command === mockHistoryCommand) {
        return await mockArtifactHistory();
      }
      return actual.runAtomCommand(
        registry as never,
        command as never,
        payload as never,
        options as never,
      );
    }) as typeof actual.runAtomCommand,
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubArtifactRead: mockReadCommand as never,
      projectHubArtifactHistory: mockHistoryCommand as never,
      projectHubArtifactPublish: {
        ...mockPublishCommand,
        permissionAtom: () => ReactivityAtom.make(() => permissionState.canPublish),
      } as never,
      projectHubArtifactPin: {
        ...mockPinCommand,
        permissionAtom: () => ReactivityAtom.make(() => permissionState.canPin),
      } as never,
      projectHubBoardCreateTask: {
        ...mockCreateTaskCommand,
        permissionAtom: () => ReactivityAtom.make(() => permissionState.canCreateTask),
      } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { _mock?: string }) => {
    if (command?._mock === "boardCreateTask") {
      return async (payload: { input: Parameters<typeof mockBoardCreateTask>[0] }) =>
        await mockBoardCreateTask(payload.input);
    }
    if (command?._mock === "artifactPublish") {
      return async (payload: { input: Parameters<typeof mockArtifactPublish>[0] }) =>
        await mockArtifactPublish(payload.input);
    }
    return async () => ({ _tag: "Failure" as const, cause: new Error("Unmocked command") });
  }) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShellsForProjectRefs: () => [
    {
      environmentId: ENV_ID,
      id: VALID_THREAD_ID,
      title: "Studio Worker",
      projectId: PROJECT_ID,
    } as never,
  ],
}));

vi.mock(import("../../hooks/useHtmlRenderTheme"), () => ({
  useHtmlRenderTheme: () => ({
    appearance: "dark" as const,
    variables: {
      "--background": "#0d1117",
      "--foreground": "#e6edf3",
      "--card": "#161b22",
      "--border": "#30363d",
      "--accent": "#2f81f7",
    },
  }),
}));

import { ArtifactStudioFrame } from "./ArtifactStudioFrame";
import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { resetArtifactStudioJsonCacheForTests } from "./artifactStudioBridge";

function makeArtifactMeta(overrides: Partial<ProjectArtifactMeta> = {}): ProjectArtifactMeta {
  return {
    id: overrides.id ?? "art-html-1",
    projectId: PROJECT_ID,
    slug: overrides.slug ?? "live-dash",
    title: overrides.title ?? "Live Studio Dashboard",
    kind: overrides.kind ?? "html",
    mimeType: overrides.mimeType ?? "text/html",
    summary: overrides.summary ?? "Interactive dashboard",
    tags: overrides.tags ?? ["studio"],
    pinned: overrides.pinned ?? false,
    currentVersion: overrides.currentVersion ?? 1,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

function makeTask(overrides: Partial<ProjectBoardTask> = {}): ProjectBoardTask {
  return {
    id: overrides.id ?? "task-1",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq: overrides.seq ?? 1,
    title: overrides.title ?? "Train v1 baseline",
    description: overrides.description ?? "",
    status: overrides.status ?? "claimed",
    priority: overrides.priority ?? 80,
    labels: overrides.labels ?? ["ml"],
    dependsOn: overrides.dependsOn ?? [],
    claimedByThreadId: overrides.claimedByThreadId ?? VALID_THREAD_ID,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    reviewRound: 0,
    createdByThreadId: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
  };
}

function makeSnapshot(overrides: Partial<ProjectHubSnapshot> = {}): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Evaluate ablations cleanly",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      inboxCoalesceMs: 1_000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: overrides.tasks ?? [makeTask()],
    recentPosts: [],
    memoryFiles: [],
    artifacts: overrides.artifacts ?? [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: overrides.revision ?? 1,
  };
}

function makeLoadedContent(
  meta: ProjectArtifactMeta,
  content: string,
  version: number = meta.currentVersion,
): ProjectArtifactContent {
  return {
    artifact: { ...meta, currentVersion: version },
    version: {
      id: `ver-${meta.id}-${version}`,
      artifactId: meta.id,
      version,
      sha256: `sha-${meta.id}-${version}`,
      byteSize: content.length,
      changeNote: "",
      createdByThreadId: null,
      createdByRunId: null,
      createdAt: NOW,
    },
    content,
  };
}

function resetTestState() {
  resetArtifactStudioJsonCacheForTests();
  permissionState.canCreateTask = true;
  permissionState.canPublish = true;
  permissionState.canPin = true;
  mockArtifactRead.mockReset();
  mockArtifactHistory.mockClear();
  mockArtifactPublish.mockReset();
  mockBoardCreateTask.mockReset();
}

describe("ArtifactStudioFrame & ProjectHubArtifactsTab", () => {
  it("renders sandboxed iframe with strict CSP, binds live JSON with (artifactId, version) caching, and updates on revision bumps without reloading", async () => {
    resetTestState();
    const jsonMeta = makeArtifactMeta({
      id: "art-json-1",
      slug: "ml-experiments-data",
      title: "ML Data",
      kind: "json",
      mimeType: "application/json",
      currentVersion: 1,
    });
    const htmlMeta = makeArtifactMeta({
      id: "art-html-1",
      slug: "live-dash",
      title: "Live Studio Dashboard",
      kind: "html",
    });

    // Test dashboard echoes received live data updates back via postMessage using a custom marker
    // so the browser test can assert both iframe sandbox isolation and live revision updates.
    const testHtml = `<!doctype html>
<html>
<head>
  <meta name="t3-studio-sources" content="ml-experiments-data">
</head>
<body>
  <div id="status">init</div>
  <script>
    (function () {
      var bootCount = (window.__BOOT_COUNT__ || 0) + 1;
      window.__BOOT_COUNT__ = bootCount;
      function report(data) {
        if (!data) return;
        var score = data.datasets && data.datasets["ml-experiments-data"]
          ? data.datasets["ml-experiments-data"].bestScore
          : null;
        window.parent.postMessage({
          type: "test:studio-probe",
          bootCount: bootCount,
          revision: data.revision,
          taskCount: data.board.summary.total,
          bestScore: score
        }, "*");
      }
      if (window.__T3_ARTIFACT_STUDIO__) {
        window.__T3_ARTIFACT_STUDIO__.onData(report);
      }
      report(window.__T3_ARTIFACT_DATA__);
    })();
  </script>
</body>
</html>`;

    mockArtifactRead.mockImplementation(async (input) => {
      if (input.artifactIdOrSlug === "art-json-1" && input.version === 1) {
        return {
          _tag: "Success",
          value: makeLoadedContent(jsonMeta, JSON.stringify({ bestScore: 67.8 }), 1),
        };
      }
      if (input.artifactIdOrSlug === "art-json-1" && input.version === 2) {
        return {
          _tag: "Success",
          value: makeLoadedContent(jsonMeta, JSON.stringify({ bestScore: 71.4 }), 2),
        };
      }
      return { _tag: "Failure", cause: new Error("Not found") };
    });

    const probes: Array<{
      bootCount: number;
      revision: number;
      taskCount: number;
      bestScore: number | null;
    }> = [];
    const onProbe = (event: MessageEvent) => {
      if (event.data && event.data.type === "test:studio-probe") {
        probes.push(event.data);
      }
    };
    window.addEventListener("message", onProbe);

    try {
      const snapshotV1 = makeSnapshot({
        revision: 1,
        artifacts: [htmlMeta, jsonMeta],
        tasks: [makeTask({ id: "t1", seq: 1 })],
      });
      const loadedHtml = makeLoadedContent(htmlMeta, testHtml, 1);

      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotV1}
          loaded={loadedHtml}
        />,
      );

      const iframe = screen.container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(iframe?.getAttribute("srcdoc")).toContain("Content-Security-Policy");
      expect(iframe?.getAttribute("srcdoc")).toContain("default-src 'none'");

      await vi.waitFor(() => {
        expect(probes.some((p) => p.revision === 1 && p.bestScore === 67.8)).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(1);

      // Advance snapshot revision to 2 with a new Board task while JSON version stays v1:
      // JSON must be served from cache (no second RPC!) and iframe must receive live postMessage update without reloading.
      const snapshotV2 = makeSnapshot({
        revision: 2,
        artifacts: [htmlMeta, jsonMeta],
        tasks: [makeTask({ id: "t1", seq: 1 }), makeTask({ id: "t2", seq: 2 })],
      });

      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotV2}
          loaded={loadedHtml}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes.some(
            (p) =>
              p.revision === 2 && p.taskCount === 2 && p.bestScore === 67.8 && p.bootCount === 1,
          ),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(1);

      // Bump JSON artifact to v2 on revision 3: fetches ONLY v2 and pushes updated score 71.4 live!
      const snapshotV3 = makeSnapshot({
        revision: 3,
        artifacts: [htmlMeta, { ...jsonMeta, currentVersion: 2 }],
        tasks: [makeTask({ id: "t1", seq: 1 }), makeTask({ id: "t2", seq: 2 })],
      });

      await screen.rerender(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshotV3}
          loaded={loadedHtml}
        />,
      );

      await vi.waitFor(() => {
        expect(
          probes.some((p) => p.revision === 3 && p.bestScore === 71.4 && p.bootCount === 1),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("message", onProbe);
    }
  });

  it("requires explicit user confirmation before executing create_task intent and validates open_thread membership", async () => {
    resetTestState();
    const htmlMeta = makeArtifactMeta({
      id: "art-intents",
      slug: "intents-dash",
      title: "Intents Dashboard",
      kind: "html",
    });

    const intentHtml = `<!doctype html>
<html>
<head></head>
<body>
  <script>
    window.addEventListener("message", function (e) {
      if (e.data && e.data.type === "test:fire-create") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", {
          title: "Verify latency regression",
          description: "Run benchmark suite on candidate v3",
          labels: ["perf", "release"],
          priority: 95
        }, "req-create-1");
      } else if (e.data && e.data.type === "test:fire-open-valid") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("open_thread", {
          threadId: ${JSON.stringify(VALID_THREAD_ID)}
        }, "req-open-valid");
      } else if (e.data && e.data.type === "test:fire-open-foreign") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("open_thread", {
          threadId: ${JSON.stringify(FOREIGN_THREAD_ID)}
        }, "req-open-foreign");
      }
    });
    window.parent.postMessage({ type: "test:intents-ready" }, "*");
  </script>
</body>
</html>`;

    mockBoardCreateTask.mockResolvedValue({
      _tag: "Success",
      value: makeTask({
        id: "task-created-99",
        seq: 99,
        title: "Verify latency regression",
      }),
    });

    const onOpenThread = vi.fn();
    let ready = false;
    const onReady = (event: MessageEvent) => {
      if (event.data && event.data.type === "test:intents-ready") {
        ready = true;
      }
    };
    window.addEventListener("message", onReady);

    try {
      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta] })}
          loaded={makeLoadedContent(htmlMeta, intentHtml, 1)}
          onOpenThread={onOpenThread}
        />,
      );

      await vi.waitFor(() => {
        expect(ready).toBe(true);
      });

      const iframe = screen.container.querySelector("iframe")!;

      // 1. Foreign threadId is rejected; valid project threadId calls onOpenThread.
      iframe.contentWindow!.postMessage({ type: "test:fire-open-foreign" }, "*");
      iframe.contentWindow!.postMessage({ type: "test:fire-open-valid" }, "*");
      await vi.waitFor(() => {
        expect(onOpenThread).toHaveBeenCalledWith(VALID_THREAD_ID);
      });
      expect(onOpenThread).not.toHaveBeenCalledWith(FOREIGN_THREAD_ID);

      // 2. create_task opens host confirmation dialog and NEVER mutates silently.
      iframe.contentWindow!.postMessage({ type: "test:fire-create" }, "*");
      await expect.element(page.getByText("Create Board task from dashboard?")).toBeVisible();
      await expect.element(page.getByText("Verify latency regression")).toBeVisible();
      expect(mockBoardCreateTask).not.toHaveBeenCalled();

      // Cancel dismisses without calling RPC.
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));
      expect(mockBoardCreateTask).not.toHaveBeenCalled();

      // Trigger again and explicitly confirm.
      iframe.contentWindow!.postMessage({ type: "test:fire-create" }, "*");
      await expect.element(page.getByText("Create Board task from dashboard?")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Create Task" }));

      await vi.waitFor(() => {
        expect(mockBoardCreateTask).toHaveBeenCalledTimes(1);
      });
      expect(mockBoardCreateTask).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        title: "Verify latency regression",
        description: "Run benchmark suite on candidate v3",
        labels: ["perf", "release"],
        priority: 95,
      });
    } finally {
      window.removeEventListener("message", onReady);
    }
  });

  it("publishes companion JSON dataset and HTML dashboard from Studio Templates and hides write buttons for read-only viewers", async () => {
    resetTestState();
    const publishedCalls: Array<{ slug: string; kind: string }> = [];
    mockArtifactPublish.mockImplementation(async (input) => {
      publishedCalls.push({ slug: input.slug, kind: input.kind });
      const meta = makeArtifactMeta({
        id: `art-${input.slug}`,
        slug: input.slug,
        title: input.title,
        kind: input.kind as ProjectArtifactMeta["kind"],
        mimeType: input.kind === "json" ? "application/json" : "text/html",
      });
      return {
        _tag: "Success",
        value: makeLoadedContent(meta, input.content, 1),
      };
    });
    mockArtifactRead.mockResolvedValue({
      _tag: "Success",
      value: makeLoadedContent(
        makeArtifactMeta({
          id: "art-ml-experiment-tracker",
          slug: "ml-experiment-tracker",
          title: "ML Experiment & Ablation Tracker",
          kind: "html",
        }),
        "<!doctype html><html><head></head><body>ok</body></html>",
        1,
      ),
    });

    await using screen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [] })}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Studio Templates" }));
    await expect.element(page.getByText("Artifact Studio Templates")).toBeVisible();
    await expect.element(page.getByText("ML Experiment & Ablation Tracker")).toBeVisible();

    const useButtons = page.getByRole("button", { name: "Use Template" });
    await userEvent.click(useButtons.first());

    await vi.waitFor(() => {
      expect(publishedCalls).toEqual([
        { slug: "ml-experiments-data", kind: "json" },
        { slug: "ml-experiment-tracker", kind: "html" },
      ]);
    });

    // Verify sandboxed Studio iframe renders immediately for the created dashboard.
    await vi.waitFor(() => {
      const iframe = screen.container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    });

    // Read-only viewer should not see Studio Templates or Publish Artifact buttons.
    permissionState.canPublish = false;
    await using readOnlyScreen = await render(
      <ProjectHubArtifactsTab
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        workspaceRoot="/workspace/t3code"
        snapshot={makeSnapshot({ artifacts: [] })}
      />,
    );
    expect(readOnlyScreen.container.textContent).not.toContain("Studio Templates");
    expect(readOnlyScreen.container.textContent).not.toContain("Publish Artifact");
  });

  it("rate-limits trigger_refresh intents and blocks create_task intents when permission is denied", async () => {
    resetTestState();
    permissionState.canCreateTask = false;
    const jsonMeta = makeArtifactMeta({
      id: "art-json-refresh",
      slug: "release-readiness-data",
      title: "Release Data",
      kind: "json",
      mimeType: "application/json",
      currentVersion: 1,
    });
    const htmlMeta = makeArtifactMeta({
      id: "art-html-refresh",
      slug: "refresh-dash",
      title: "Refresh Dash",
      kind: "html",
    });

    const html = `<!doctype html>
<html>
<head><meta name="t3-studio-sources" content="release-readiness-data"></head>
<body>
  <script>
    window.addEventListener("message", function (e) {
      if (e.data && e.data.type === "t3:artifact-intent-result") {
        window.parent.postMessage({ type: "test:intent-result", result: e.data }, "*");
      } else if (e.data && e.data.type === "test:trigger-refresh") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("trigger_refresh", { slugs: ["release-readiness-data"] }, e.data.requestId);
      } else if (e.data && e.data.type === "test:try-create-denied") {
        window.__T3_ARTIFACT_STUDIO__.sendIntent("create_task", { title: "Unauthorized task" }, "req-denied");
      }
    });
    window.parent.postMessage({ type: "test:refresh-ready" }, "*");
  </script>
</body>
</html>`;

    let fetchCount = 0;
    mockArtifactRead.mockImplementation(async () => {
      fetchCount += 1;
      return {
        _tag: "Success",
        value: makeLoadedContent(jsonMeta, JSON.stringify({ fetchCount }), 1),
      };
    });

    const results: Array<{ requestId?: string; action: string; ok: boolean; error?: string }> = [];
    let ready = false;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:refresh-ready") ready = true;
      if (event.data?.type === "test:intent-result") results.push(event.data.result);
    };
    window.addEventListener("message", onMessage);

    try {
      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot({ artifacts: [htmlMeta, jsonMeta] })}
          loaded={makeLoadedContent(htmlMeta, html, 1)}
        />,
      );

      await vi.waitFor(() => {
        expect(ready).toBe(true);
        expect(mockArtifactRead).toHaveBeenCalledTimes(1);
      });

      const iframe = screen.container.querySelector("iframe")!;

      // First trigger_refresh succeeds and invalidates cache to re-read JSON.
      iframe.contentWindow!.postMessage(
        { type: "test:trigger-refresh", requestId: "req-refresh-1" },
        "*",
      );
      await vi.waitFor(() => {
        expect(results.some((r) => r.requestId === "req-refresh-1" && r.ok === true)).toBe(true);
        expect(mockArtifactRead).toHaveBeenCalledTimes(2);
      });

      // Immediate second trigger_refresh within cooldown is rate-limited without firing another RPC.
      iframe.contentWindow!.postMessage(
        { type: "test:trigger-refresh", requestId: "req-refresh-2" },
        "*",
      );
      await vi.waitFor(() => {
        expect(
          results.some(
            (r) =>
              r.requestId === "req-refresh-2" &&
              r.ok === false &&
              r.error === "Refresh rate limited",
          ),
        ).toBe(true);
      });
      expect(mockArtifactRead).toHaveBeenCalledTimes(2);

      // Permission-denied create_task replies with Permission denied and never opens dialog or calls RPC.
      iframe.contentWindow!.postMessage({ type: "test:try-create-denied" }, "*");
      await vi.waitFor(() => {
        expect(
          results.some(
            (r) =>
              r.requestId === "req-denied" && r.ok === false && r.error === "Permission denied",
          ),
        ).toBe(true);
      });
      expect(mockBoardCreateTask).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });
});
