import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_PROJECT_BOARD_LEASE_MS,
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  ProjectDreamRunRevision,
  ProjectHubCircuitBreakerState,
  ProjectHubConfig,
  ProjectHubSnapshot,
  ProjectHubSubscribeInput,
  ProjectHubUpdateConfigInput,
  ProjectInboxEvent,
} from "./projectHub.ts";

const decodeProjectHubConfig = Schema.decodeUnknownSync(ProjectHubConfig);
const decodeProjectHubSnapshot = Schema.decodeUnknownSync(ProjectHubSnapshot);
const decodeProjectDreamRunRevision = Schema.decodeUnknownSync(ProjectDreamRunRevision);

const LEGACY_CONFIG_WITHOUT_ROTATION = {
  projectId: "proj-legacy-109",
  enabled: true,
  goal: "Ship Project Hub",
  coordinatorThreadId: "thread-coord-legacy",
  coordinatorModelSelection: null,
  workerModelPreferences: {
    implementation: null,
    review: null,
  },
  attentionPolicy: {
    mode: "balanced",
    digestIntervalMinutes: 60,
  },
  dreamConfig: {
    enabled: false,
    modelSelection: null,
    idleMinutes: 30,
    minEvents: 5,
    lastDreamAt: null,
  },
  inboxCoalesceMs: 5_000,
  createdAt: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-09-20T00:00:00.000Z",
} as const;

describe("ProjectHubConfig wire compatibility", () => {
  it("decodes a legacy ProjectHubConfig payload without rotationConfig using defaults", () => {
    const decoded = decodeProjectHubConfig(LEGACY_CONFIG_WITHOUT_ROTATION);
    expect(decoded.rotationConfig).toEqual(DEFAULT_PROJECT_HUB_ROTATION_CONFIG);
    expect(decoded.allowCrossProjectMessages).toBe(true);
    expect(decoded.maxWakesPerHour).toBe(DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR);
    expect(DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR).toBe(50);
    expect(DEFAULT_PROJECT_BOARD_LEASE_MS).toBe(25 * 60_000);
  });

  it("validates maxWakesPerHour bounds and decodes legacy/upgraded circuitBreaker payloads", () => {
    const decodeUpdate = Schema.decodeUnknownSync(ProjectHubUpdateConfigInput);
    const decodeBreaker = Schema.decodeUnknownSync(ProjectHubCircuitBreakerState);

    expect(
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      }).maxWakesPerHour,
    ).toBe(5);
    expect(
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      }).maxWakesPerHour,
    ).toBe(200);
    expect(() =>
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR - 1,
      }),
    ).toThrow();
    expect(() =>
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR + 1,
      }),
    ).toThrow();

    const legacyBreaker = decodeBreaker({
      wakesInWindow: 20,
      maxWakesPerHour: 20,
      tripped: true,
      cooldownUntil: "2026-11-28T16:00:00.000Z",
    });
    expect(legacyBreaker.tripReason).toBeUndefined();
    expect(legacyBreaker.consecutiveFailures).toBeUndefined();
    expect(legacyBreaker.rapidWakesInWindow).toBeUndefined();

    const upgradedBreaker = decodeBreaker({
      wakesInWindow: 7,
      maxWakesPerHour: 80,
      tripped: true,
      cooldownUntil: "2026-11-28T16:05:00.000Z",
      tripReason: "tight_loop",
      consecutiveFailures: 0,
      rapidWakesInWindow: 5,
    });
    expect(upgradedBreaker.tripReason).toBe("tight_loop");
    expect(upgradedBreaker.rapidWakesInWindow).toBe(5);
  });

  it("preserves explicit allowCrossProjectMessages false when present", () => {
    const decoded = decodeProjectHubConfig({
      ...LEGACY_CONFIG_WITHOUT_ROTATION,
      allowCrossProjectMessages: false,
    });
    expect(decoded.allowCrossProjectMessages).toBe(false);
  });

  it("decodes a legacy ProjectHubSnapshot whose config omits rotationConfig", () => {
    const decoded = decodeProjectHubSnapshot({
      projectId: "proj-legacy-109",
      config: LEGACY_CONFIG_WITHOUT_ROTATION,
      channels: [],
      tasks: [],
      recentPosts: [],
      memoryFiles: [],
      artifacts: [],
      timers: [],
      outbox: [],
      recentInbox: [],
      revision: 1,
    });
    expect(decoded.config?.rotationConfig).toEqual(DEFAULT_PROJECT_HUB_ROTATION_CONFIG);
    expect(decoded.recentDreamRuns).toEqual([]);
    expect(decoded.circuitBreaker).toEqual(DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE);
    expect(decoded.inboxCounts).toBeUndefined();

    const withCounts = decodeProjectHubSnapshot({
      projectId: "proj-legacy-109",
      config: LEGACY_CONFIG_WITHOUT_ROTATION,
      channels: [],
      tasks: [],
      recentPosts: [],
      memoryFiles: [],
      artifacts: [],
      timers: [],
      outbox: [],
      recentInbox: [],
      inboxCounts: {
        pending: 3,
        processing: 1,
        completed: 45,
        failed: 2,
        superseded: 0,
      },
      revision: 2,
    });
    expect(withCounts.inboxCounts).toEqual({
      pending: 3,
      processing: 1,
      completed: 45,
      failed: 2,
      superseded: 0,
    });
  });

  it("preserves explicit rotationConfig values when present", () => {
    const customRotation = {
      enabled: false,
      maxTurnsBeforeRotate: 25,
      maxHoursBeforeRotate: 12,
      lastRotatedAt: "2026-09-21T12:00:00.000Z",
      rotationCount: 3,
    } as const;
    const decoded = decodeProjectHubConfig({
      ...LEGACY_CONFIG_WITHOUT_ROTATION,
      rotationConfig: customRotation,
    });
    expect(decoded.rotationConfig).toEqual(customRotation);
  });

  it("decodes legacy, v8, v9, and v10 ProjectDreamRunRevision entries with optional before metadata fields", () => {
    const legacy = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-1",
      beforeRevision: 1,
      afterRevision: 2,
    });
    expect(legacy.beforeRevisionId).toBeUndefined();
    expect(legacy.beforeSha256).toBeUndefined();
    expect(legacy.beforeSummary).toBeUndefined();
    expect(legacy.beforePinned).toBeUndefined();

    const withShaOnly = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-2",
      beforeRevision: 2,
      beforeSha256: "a".repeat(64),
      afterRevision: 3,
    });
    expect(withShaOnly.beforeRevisionId).toBeUndefined();
    expect(withShaOnly.beforeSha256).toBe("a".repeat(64));
    expect(withShaOnly.beforeSummary).toBeUndefined();
    expect(withShaOnly.beforePinned).toBeUndefined();

    const withRevisionId = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-3",
      beforeRevision: 3,
      beforeRevisionId: "rev-before-3",
      beforeSha256: "b".repeat(64),
      afterRevision: 4,
    });
    expect(withRevisionId.beforeRevisionId).toBe("rev-before-3");
    expect(withRevisionId.beforeSha256).toBe("b".repeat(64));
    expect(withRevisionId.beforeSummary).toBeUndefined();
    expect(withRevisionId.beforePinned).toBeUndefined();

    const withBeforeMetadata = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-4",
      beforeRevision: 4,
      beforeRevisionId: "rev-before-4",
      beforeSha256: "c".repeat(64),
      beforeSummary: "Original pre-v3 summary",
      beforePinned: true,
      afterRevision: 5,
    });
    expect(withBeforeMetadata.beforeSummary).toBe("Original pre-v3 summary");
    expect(withBeforeMetadata.beforePinned).toBe(true);

    const withEmptyAndFalseMetadata = decodeProjectDreamRunRevision({
      relPath: "notes.md",
      revisionId: "rev-5",
      beforeRevision: 1,
      beforeRevisionId: "rev-before-5",
      beforeSha256: "d".repeat(64),
      beforeSummary: "",
      beforePinned: false,
      afterRevision: 2,
    });
    expect(withEmptyAndFalseMetadata.beforeSummary).toBe("");
    expect(withEmptyAndFalseMetadata.beforePinned).toBe(false);

    const withNullBeforeFields = decodeProjectDreamRunRevision({
      relPath: "topics/new.md",
      revisionId: "rev-6",
      beforeRevision: null,
      beforeRevisionId: null,
      beforeSha256: null,
      beforeSummary: null,
      beforePinned: null,
      afterRevision: 1,
    });
    expect(withNullBeforeFields.beforeRevisionId).toBeNull();
    expect(withNullBeforeFields.beforeSha256).toBeNull();
    expect(withNullBeforeFields.beforeSummary).toBeNull();
    expect(withNullBeforeFields.beforePinned).toBeNull();
  });

  it("supports legacy and upgraded ProjectHubSubscribeInput shapes for cross-project snapshot compatibility", () => {
    const decodeSubscribe = Schema.decodeUnknownSync(ProjectHubSubscribeInput);
    expect(decodeSubscribe({ projectId: "proj-legacy-109" })).toEqual({
      projectId: "proj-legacy-109",
    });
    expect(
      decodeSubscribe({ projectId: "proj-legacy-109", includeCrossProjectEvents: true }),
    ).toEqual({
      projectId: "proj-legacy-109",
      includeCrossProjectEvents: true,
    });

    const preT210EventKind = Schema.Literals([
      "user_message",
      "thread_completed",
      "thread_failed",
      "task_ready",
      "task_completed",
      "task_failed",
      "task_blocked",
      "lease_expired",
      "board_mention",
      "board_comment",
      "timer_fired",
      "artifact_published",
      "pr_status_changed",
      "webhook_received",
      "dream_completed",
      "manual_wake",
    ]);
    const preT210EventSchema = Schema.Struct({
      ...ProjectInboxEvent.fields,
      kind: preT210EventKind,
    });
    const baseEvent = {
      id: "evt-fed-1",
      projectId: "proj-legacy-109",
      sourceType: "system",
      sourceId: "proj-alpha",
      dedupeKey: null,
      priority: 20,
      payload: { sourceProjectId: "proj-alpha", hopCount: 1, body: "Hello" },
      status: "pending",
      coalescedIntoBatchId: null,
      coordinatorRunId: null,
      createdAt: "2026-11-28T00:00:00.000Z",
      processedAt: null,
    };

    expect(() =>
      Schema.decodeUnknownSync(preT210EventSchema)({
        ...baseEvent,
        kind: "cross_project_message",
      }),
    ).toThrow();
    expect(
      Schema.decodeUnknownSync(preT210EventSchema)({
        ...baseEvent,
        kind: "manual_wake",
      }).payload,
    ).toEqual(baseEvent.payload);
  });
});
