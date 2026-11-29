import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  ProjectId,
  ThreadId,
  type ProjectArtifactMeta,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
  ArtifactStudioJsonCache,
  MAX_STUDIO_JSON_SOURCES,
  artifactStudioJsonCacheKey,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  collectAllowedProjectThreadIds,
  createStudioRefreshGate,
  escapeJsonForInlineScript,
  isTrustedStudioMessageEvent,
  parseArtifactStudioIntent,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
} from "./artifactStudioBridge";
import { ARTIFACT_STUDIO_TEMPLATES } from "./artifactStudioTemplates";

const PROJECT_ID = ProjectId.make("proj-studio-unit");
const NOW = "2026-11-28T20:00:00.000Z";

function makeArtifact(overrides: Partial<ProjectArtifactMeta> = {}): ProjectArtifactMeta {
  return {
    id: overrides.id ?? "art-1",
    projectId: PROJECT_ID,
    slug: overrides.slug ?? "metrics-json",
    title: overrides.title ?? "Metrics JSON",
    kind: overrides.kind ?? "json",
    mimeType: overrides.mimeType ?? "application/json",
    summary: overrides.summary ?? "",
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    currentVersion: overrides.currentVersion ?? 1,
    sourceThreadId: overrides.sourceThreadId ?? null,
    sourceRunId: overrides.sourceRunId ?? null,
    sourcePath: overrides.sourcePath ?? null,
    createdAt: NOW,
    updatedAt: overrides.updatedAt ?? NOW,
    archivedAt: overrides.archivedAt ?? null,
  };
}

function makeTask(overrides: Partial<ProjectBoardTask> = {}): ProjectBoardTask {
  return {
    id: overrides.id ?? "task-1",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq: overrides.seq ?? 1,
    title: overrides.title ?? "Ship dashboard",
    description: overrides.description ?? "Implement live data bridge",
    status: overrides.status ?? "ready",
    priority: overrides.priority ?? 80,
    labels: overrides.labels ?? ["area=web"],
    dependsOn: overrides.dependsOn ?? [],
    claimedByThreadId: overrides.claimedByThreadId ?? null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    reviewRound: 0,
    createdByThreadId: overrides.createdByThreadId ?? null,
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
      goal: "Ship Artifact Studio",
      coordinatorThreadId: ThreadId.make("thread-coordinator"),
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
    recentPosts: overrides.recentPosts ?? [],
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

describe("artifactStudioBridge", () => {
  it("injects strict CSP meta and live bootstrap before document head scripts", () => {
    const snapshot = makeSnapshot();
    const initialData = buildArtifactStudioPayload({
      snapshot,
      artifact: { id: "art-html", slug: "dash", title: "Dash", version: 1 },
      declaredSlugs: [],
      selectedJsonArtifacts: [],
      missingSlugs: [],
      jsonEntriesByKey: new Map(),
      nowIso: NOW,
    });

    const html =
      "<!doctype html><html><!-- <head>fake</head> --><head><title>Test</title><script>console.log(1)</script></head><body>Hi</body></html>";
    const srcDoc = buildArtifactStudioSrcDoc({ html, initialData });

    const cspTag = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`;
    const cspIndex = srcDoc.indexOf(cspTag);
    const titleIndex = srcDoc.indexOf("<title>Test</title>");
    const fakeCommentIndex = srcDoc.indexOf("<!-- <head>fake</head> -->");

    expect(cspIndex).toBeGreaterThan(fakeCommentIndex);
    expect(cspIndex).toBeLessThan(titleIndex);
    expect(srcDoc).toContain("window.__T3_ARTIFACT_DATA__=");
    expect(srcDoc).toContain("default-src 'none'");
  });

  it("escapes closing script tags, HTML comments, and U+2028/U+2029 line terminators", () => {
    const hostile = {
      title: "</script><script>alert(1)</script><!--",
      text: "line1\u2028line2\u2029&<>",
    };

    const escaped = escapeJsonForInlineScript(hostile);
    expect(escaped).not.toContain("</script>");
    expect(escaped).not.toContain("<");
    expect(escaped).not.toContain(">");
    expect(escaped).not.toContain("&");
    expect(escaped).not.toContain("\u2028");
    expect(escaped).not.toContain("\u2029");
    expect(JSON.parse(escaped)).toEqual(hostile);

    const snapshot = makeSnapshot({
      tasks: [makeTask({ title: "</script><img src=x onerror=alert(1)>" })],
    });
    const payload = buildArtifactStudioPayload({
      snapshot,
      artifact: { id: "art-1", slug: "x", title: "X", version: 1 },
      declaredSlugs: [],
      selectedJsonArtifacts: [],
      missingSlugs: [],
      jsonEntriesByKey: new Map(),
      nowIso: NOW,
    });
    const srcDoc = buildArtifactStudioSrcDoc({
      html: "<!doctype html><html><head></head><body>ok</body></html>",
      initialData: payload,
    });

    // Only the bootstrap script closing tag should exist.
    expect(srcDoc.match(/<\/script>/gi)?.length).toBe(1);
    expect(srcDoc).toContain("\\u003c/script\\u003e");
  });

  it("parses declared JSON sources from HTML comments and meta tags and bounds them", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <!-- t3-studio-sources: ml-experiments-data, invalid slug!, release-data -->
          <meta content="release-data, extra-1, extra-2" name="t3-studio-sources">
        </head>
        <body></body>
      </html>
    `;
    expect(parseDeclaredStudioJsonSources(html)).toEqual([
      "ml-experiments-data",
      "release-data",
      "extra-1",
      "extra-2",
    ]);

    const manySlugs = Array.from({ length: MAX_STUDIO_JSON_SOURCES + 5 }, (_, i) => `ds-${i}`).join(
      ", ",
    );
    expect(parseDeclaredStudioJsonSources(`<!-- t3-studio-sources: ${manySlugs} -->`).length).toBe(
      MAX_STUDIO_JSON_SOURCES,
    );
  });

  it("selects declared JSON artifacts cleanly and auto-binds pinned/recent JSON when undeclared", () => {
    const artifacts = [
      makeArtifact({
        id: "j1",
        slug: "recent-unpinned",
        pinned: false,
        updatedAt: "2026-11-28T22:00:00.000Z",
      }),
      makeArtifact({
        id: "j2",
        slug: "pinned-older",
        pinned: true,
        updatedAt: "2026-11-28T10:00:00.000Z",
      }),
      makeArtifact({
        id: "j3",
        slug: "archived-json",
        archivedAt: NOW,
      }),
      makeArtifact({
        id: "m1",
        slug: "readme",
        kind: "markdown",
      }),
    ];

    const autoBound = selectStudioJsonArtifacts(artifacts, []);
    expect(autoBound.selected.map((a) => a.slug)).toEqual(["pinned-older", "recent-unpinned"]);
    expect(autoBound.missing).toEqual([]);

    const declared = selectStudioJsonArtifacts(artifacts, ["recent-unpinned", "missing-slug"]);
    expect(declared.selected.map((a) => a.slug)).toEqual(["recent-unpinned"]);
    expect(declared.missing).toEqual(["missing-slug"]);
  });

  it("validates postMessage intents with Effect Schema and verifies opaque iframe origin + source", () => {
    const fakeWindow = {} as Window;
    const fakeIframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement;

    expect(isTrustedStudioMessageEvent({ source: fakeWindow, origin: "null" }, fakeIframe)).toBe(
      true,
    );
    expect(
      isTrustedStudioMessageEvent(
        { source: fakeWindow, origin: "http://localhost:5173" },
        fakeIframe,
      ),
    ).toBe(false);
    expect(isTrustedStudioMessageEvent({ source: {} as Window, origin: "null" }, fakeIframe)).toBe(
      false,
    );
    expect(isTrustedStudioMessageEvent({ source: fakeWindow, origin: "null" }, null)).toBe(false);

    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        action: "open_thread",
        payload: { threadId: "thread-123" },
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
      action: "open_thread",
      payload: { threadId: ThreadId.make("thread-123") },
    });

    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        action: "create_task",
        requestId: "req-1",
        payload: {
          title: "Verify GPU metrics",
          description: "Check baseline delta",
          labels: ["ml", "eval"],
          priority: 90,
        },
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
      action: "create_task",
      requestId: "req-1",
      payload: {
        title: "Verify GPU metrics",
        description: "Check baseline delta",
        labels: ["ml", "eval"],
        priority: 90,
      },
    });

    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        action: "trigger_refresh",
        payload: { slugs: ["ml-experiments-data"] },
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
      action: "trigger_refresh",
      payload: { slugs: ["ml-experiments-data"] },
    });

    // Reject invalid payloads
    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        action: "create_task",
        payload: { title: "   " },
      }),
    ).toBeNull();
    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        action: "delete_everything",
        payload: {},
      }),
    ).toBeNull();
    expect(
      parseArtifactStudioIntent({
        type: "other-message",
        action: "open_thread",
        payload: { threadId: "t1" },
      }),
    ).toBeNull();
  });

  it("caches JSON artifacts by (projectId, artifactId, version) and enforces size bounds", () => {
    const cache = new ArtifactStudioJsonCache(2);
    const k1 = artifactStudioJsonCacheKey(PROJECT_ID, "a1", 1);
    const k2 = artifactStudioJsonCacheKey(PROJECT_ID, "a2", 1);
    const k3 = artifactStudioJsonCacheKey(PROJECT_ID, "a1", 2);

    const parsed = parseBoundedStudioJsonContent(JSON.stringify({ ok: true }));
    expect(parsed.parseError).toBeNull();
    expect(parsed.truncated).toBe(false);
    expect(parsed.data).toEqual({ ok: true });

    cache.set(k1, parsed);
    cache.set(k2, parsed);
    expect(cache.get(k1)).toBeDefined();
    // Adding k3 evicts oldest (k2, since k1 was just touched).
    cache.set(k3, parsed);
    expect(cache.get(k2)).toBeUndefined();
    expect(cache.get(k1)).toBeDefined();
    expect(cache.get(k3)).toBeDefined();

    cache.invalidateArtifact(PROJECT_ID, "a1");
    expect(cache.get(k1)).toBeUndefined();
    expect(cache.get(k3)).toBeUndefined();

    const oversized = parseBoundedStudioJsonContent(JSON.stringify({ x: "a".repeat(200) }), 64);
    expect(oversized.truncated).toBe(true);
    expect(oversized.data).toBeNull();

    const invalid = parseBoundedStudioJsonContent("{not-json");
    expect(invalid.parseError).not.toBeNull();
    expect(invalid.data).toBeNull();
  });

  it("collects allowed project thread IDs and enforces refresh cooldown", () => {
    const workerThread = ThreadId.make("thread-worker-1");
    const extraThread = ThreadId.make("thread-shell-2");
    const snapshot = makeSnapshot({
      tasks: [makeTask({ claimedByThreadId: workerThread })],
    });
    const allowed = collectAllowedProjectThreadIds(snapshot, [extraThread]);
    expect(allowed.has(ThreadId.make("thread-coordinator"))).toBe(true);
    expect(allowed.has(workerThread)).toBe(true);
    expect(allowed.has(extraThread)).toBe(true);
    expect(allowed.has(ThreadId.make("thread-other-project"))).toBe(false);

    const gate = createStudioRefreshGate(1_000);
    expect(gate.tryAcquire(10_000).allowed).toBe(true);
    expect(gate.tryAcquire(10_500)).toEqual({ allowed: false, retryAfterMs: 500 });
    expect(gate.tryAcquire(11_001).allowed).toBe(true);
  });

  it("ships 3 self-contained starter templates free of external URLs, viewport height units, and continuous animations", () => {
    expect(ARTIFACT_STUDIO_TEMPLATES.length).toBeGreaterThanOrEqual(3);
    const viewportHeightUnit =
      /(?<![\w.+/]|[\w-]-)(?:\d+(?:\.\d+)?|\.\d+)[sld]?v(?:h|b|max)(?![\w-])/i;

    for (const template of ARTIFACT_STUDIO_TEMPLATES) {
      expect(() => JSON.parse(template.sampleDataset.content)).not.toThrow();
      expect(parseDeclaredStudioJsonSources(template.html)).toContain(template.sampleDataset.slug);
      expect(template.html).not.toMatch(/https?:\/\//i);
      expect(template.html).not.toMatch(viewportHeightUnit);
      expect(template.html).not.toMatch(/@keyframes/i);
    }
  });
});
