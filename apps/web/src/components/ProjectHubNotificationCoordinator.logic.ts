import type {
  EnvironmentId,
  ProjectHubSummary,
  ProjectId,
  ProjectOutboxUrgentAlert,
} from "@t3tools/contracts";

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

export interface ProjectHubUrgentDelivery {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly alert: ProjectOutboxUrgentAlert;
}

interface EnvironmentWatermarkState {
  watermarkMs: number | null;
  idsAtWatermark: Set<string>;
}

const parseAlertTimestampMs = (alert: ProjectOutboxUrgentAlert): number => {
  if (alert.deliveredAt !== null) {
    const deliveredMs = Date.parse(alert.deliveredAt);
    if (Number.isFinite(deliveredMs)) return deliveredMs;
  }
  const createdMs = Date.parse(alert.createdAt);
  return Number.isFinite(createdMs) ? createdMs : 0;
};

/** Windows drops toast notifications with tags longer than ~64 chars. */
export function projectHubOutboxNotificationTag(
  environmentId: EnvironmentId,
  messageId: string,
): string {
  const key = `project-hub:${environmentId}:${messageId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return `hub-${hash.toString(16).padStart(16, "0")}`;
}

/**
 * Seeds a per-environment monotonic delivery watermark on the first snapshot and only emits
 * alerts newer than that watermark (with an ID tie-breaker set for same-millisecond alerts).
 */
export function createProjectHubUrgentNotificationGate() {
  const stateByEnvironment = new Map<EnvironmentId, EnvironmentWatermarkState>();

  return {
    observe(
      environmentId: EnvironmentId,
      summaries: ReadonlyArray<ProjectHubSummary>,
    ): ReadonlyArray<ProjectHubUrgentDelivery> {
      const existing = stateByEnvironment.get(environmentId);
      const isInitial = existing === undefined;
      const prevWatermarkMs = existing?.watermarkMs ?? null;
      const prevIdsAtWatermark = existing?.idsAtWatermark ?? new Set<string>();

      let nextWatermarkMs = prevWatermarkMs;
      let nextIdsAtWatermark = new Set(prevIdsAtWatermark);
      const emittedThisPass = new Set<string>();
      const newlyDelivered: Array<ProjectHubUrgentDelivery> = [];

      for (const summary of summaries) {
        if (!summary.enabled) continue;
        for (const alert of summary.unreadUrgentOutbox) {
          const alertKey = `${summary.projectId}:${alert.id}`;
          const alertTs = parseAlertTimestampMs(alert);

          if (!isInitial && !emittedThisPass.has(alertKey)) {
            const isNew =
              prevWatermarkMs === null ||
              alertTs > prevWatermarkMs ||
              (alertTs === prevWatermarkMs && !prevIdsAtWatermark.has(alertKey));
            if (isNew) {
              emittedThisPass.add(alertKey);
              newlyDelivered.push({
                environmentId,
                projectId: summary.projectId,
                alert,
              });
            }
          }

          if (nextWatermarkMs === null || alertTs > nextWatermarkMs) {
            nextWatermarkMs = alertTs;
            nextIdsAtWatermark = new Set([alertKey]);
          } else if (alertTs === nextWatermarkMs) {
            nextIdsAtWatermark.add(alertKey);
          }
        }
      }

      stateByEnvironment.set(environmentId, {
        watermarkMs: nextWatermarkMs,
        idsAtWatermark: nextIdsAtWatermark,
      });

      return newlyDelivered;
    },
    getWatermarkMs(environmentId: EnvironmentId): number | null {
      return stateByEnvironment.get(environmentId)?.watermarkMs ?? null;
    },
    clear(): void {
      stateByEnvironment.clear();
    },
  };
}
