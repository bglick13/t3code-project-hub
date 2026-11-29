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
  readonly level: "attention" | "urgent";
}

const summaryAlerts = (
  summary: ProjectHubSummary,
): ReadonlyArray<Pick<ProjectHubUrgentDelivery, "alert" | "level">> => [
  ...summary.unreadUrgentOutbox.map((alert) => ({ alert, level: "urgent" as const })),
  ...(summary.unreadAttentionOutbox ?? []).map((alert) => ({ alert, level: "attention" as const })),
];

export interface ProjectHubUrgentWatermark {
  readonly deliveredAtMs: number;
  readonly seq: number | null;
  readonly id: string;
}

interface EnvironmentWatermarkState {
  watermark: ProjectHubUrgentWatermark | null;
}

const parseAlertTimestampMs = (alert: ProjectOutboxUrgentAlert): number => {
  if (alert.deliveredAt !== null) {
    const deliveredMs = Date.parse(alert.deliveredAt);
    if (Number.isFinite(deliveredMs)) return deliveredMs;
  }
  const createdMs = Date.parse(alert.createdAt);
  return Number.isFinite(createdMs) ? createdMs : 0;
};

const alertWatermark = (alert: ProjectOutboxUrgentAlert): ProjectHubUrgentWatermark => ({
  deliveredAtMs: parseAlertTimestampMs(alert),
  seq: typeof alert.seq === "number" && Number.isFinite(alert.seq) ? alert.seq : null,
  id: alert.id,
});

const compareWatermarks = (a: ProjectHubUrgentWatermark, b: ProjectHubUrgentWatermark): number => {
  if (a.deliveredAtMs !== b.deliveredAtMs) {
    return a.deliveredAtMs - b.deliveredAtMs;
  }
  if (a.seq !== null && b.seq !== null && a.seq !== b.seq) {
    return a.seq - b.seq;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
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
 * Seeds a per-environment monotonic watermark on the first snapshot using a strict total order on
 * `(deliveredAtMs, seq)` (falling back to `(deliveredAtMs, id)` when `seq` is absent), emitting
 * only alerts strictly newer than the watermark.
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
      const prevWatermark = existing?.watermark ?? null;

      let nextWatermark = prevWatermark;
      const emittedThisPass = new Set<string>();
      const newlyDelivered: Array<ProjectHubUrgentDelivery> = [];

      for (const summary of summaries) {
        if (!summary.enabled) continue;
        for (const { alert, level } of summaryAlerts(summary)) {
          const alertKey = `${summary.projectId}:${alert.id}`;
          const cursor = alertWatermark(alert);

          if (!isInitial && !emittedThisPass.has(alertKey)) {
            const isNew = prevWatermark === null || compareWatermarks(cursor, prevWatermark) > 0;
            if (isNew) {
              emittedThisPass.add(alertKey);
              newlyDelivered.push({
                environmentId,
                projectId: summary.projectId,
                alert,
                level,
              });
            }
          }

          if (nextWatermark === null || compareWatermarks(cursor, nextWatermark) > 0) {
            nextWatermark = cursor;
          }
        }
      }

      stateByEnvironment.set(environmentId, {
        watermark: nextWatermark,
      });

      return newlyDelivered;
    },
    getWatermarkMs(environmentId: EnvironmentId): number | null {
      return stateByEnvironment.get(environmentId)?.watermark?.deliveredAtMs ?? null;
    },
    getWatermark(environmentId: EnvironmentId): ProjectHubUrgentWatermark | null {
      return stateByEnvironment.get(environmentId)?.watermark ?? null;
    },
    clear(): void {
      stateByEnvironment.clear();
    },
  };
}
