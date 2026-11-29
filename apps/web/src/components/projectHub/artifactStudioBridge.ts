import type { ProjectHubSnapshot, ThreadId } from "@t3tools/contracts";
import {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_ERRORS,
  ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
  ArtifactStudioCreateTaskPayload,
  ArtifactStudioIntentMessage,
  ArtifactStudioJsonCache,
  ArtifactStudioOpenThreadPayload,
  ArtifactStudioTriggerRefreshPayload,
  MAX_STUDIO_JSON_SOURCES,
  STUDIO_REFRESH_COOLDOWN_MS,
  artifactStudioJsonCacheKey,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  escapeJsonForInlineScript,
  parseArtifactStudioIntent,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  type ArtifactStudioBoardSummary,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioDataMessage,
  type ArtifactStudioDataPayload,
  type ArtifactStudioIntentResultMessage,
  type ArtifactStudioJsonDatasetEntry,
  type ArtifactStudioTaskSummary,
  type ArtifactStudioTheme,
  type ArtifactStudioThemeMessage,
} from "@t3tools/shared/artifactStudio";

export {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_ERRORS,
  ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
  ArtifactStudioCreateTaskPayload,
  ArtifactStudioIntentMessage,
  ArtifactStudioJsonCache,
  ArtifactStudioOpenThreadPayload,
  ArtifactStudioTriggerRefreshPayload,
  MAX_STUDIO_JSON_SOURCES,
  artifactStudioJsonCacheKey,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  escapeJsonForInlineScript,
  parseArtifactStudioIntent,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  type ArtifactStudioBoardSummary,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioDataMessage,
  type ArtifactStudioDataPayload,
  type ArtifactStudioIntentResultMessage,
  type ArtifactStudioJsonDatasetEntry,
  type ArtifactStudioTaskSummary,
  type ArtifactStudioTheme,
  type ArtifactStudioThemeMessage,
};

export const sharedArtifactStudioJsonCache = new ArtifactStudioJsonCache();

export function resetArtifactStudioJsonCacheForTests(): void {
  sharedArtifactStudioJsonCache.clear();
}

/**
 * Verifies a `postMessage` event came directly from our sandboxed `allow-scripts` iframe
 * (without `allow-same-origin`, the iframe's origin is always the opaque `"null"` string).
 */
export function isTrustedStudioMessageEvent(
  event: Pick<MessageEvent, "origin" | "source">,
  iframe: HTMLIFrameElement | null,
): boolean {
  if (iframe === null || iframe.contentWindow === null) return false;
  if (event.source !== iframe.contentWindow) return false;
  return event.origin === "null";
}

export function collectAllowedProjectThreadIds(
  snapshot: ProjectHubSnapshot,
  projectThreadIds: ReadonlyArray<ThreadId>,
): ReadonlySet<ThreadId> {
  const allowed = new Set<ThreadId>(projectThreadIds);
  if (snapshot.config?.coordinatorThreadId) {
    allowed.add(snapshot.config.coordinatorThreadId);
  }
  for (const task of snapshot.tasks) {
    if (task.claimedByThreadId) allowed.add(task.claimedByThreadId);
    if (task.createdByThreadId) allowed.add(task.createdByThreadId);
  }
  for (const artifact of snapshot.artifacts) {
    if (artifact.sourceThreadId) allowed.add(artifact.sourceThreadId);
  }
  for (const post of snapshot.recentPosts) {
    if (post.authorThreadId) allowed.add(post.authorThreadId);
  }
  return allowed;
}

export interface StudioRefreshGate {
  readonly tryAcquire: (nowMs?: number) => {
    readonly allowed: boolean;
    readonly retryAfterMs: number;
  };
  readonly reset: () => void;
}

export function createStudioRefreshGate(
  cooldownMs: number = STUDIO_REFRESH_COOLDOWN_MS,
): StudioRefreshGate {
  let lastAcceptedAt: number | null = null;
  return {
    tryAcquire(nowMs: number = Date.now()) {
      if (lastAcceptedAt !== null) {
        const elapsed = nowMs - lastAcceptedAt;
        if (elapsed < cooldownMs) {
          return { allowed: false, retryAfterMs: Math.max(0, cooldownMs - elapsed) };
        }
      }
      lastAcceptedAt = nowMs;
      return { allowed: true, retryAfterMs: 0 };
    },
    reset() {
      lastAcceptedAt = null;
    },
  };
}
