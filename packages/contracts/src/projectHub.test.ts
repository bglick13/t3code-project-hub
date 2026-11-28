import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  ProjectDreamRunRevision,
  ProjectHubConfig,
  ProjectHubSnapshot,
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

  it("decodes both legacy ProjectDreamRunRevision entries without beforeSha256 and entries with beforeSha256", () => {
    const legacy = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-1",
      beforeRevision: 1,
      afterRevision: 2,
    });
    expect(legacy.beforeSha256).toBeUndefined();

    const withSha = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-2",
      beforeRevision: 2,
      beforeSha256: "a".repeat(64),
      afterRevision: 3,
    });
    expect(withSha.beforeSha256).toBe("a".repeat(64));
  });
});
