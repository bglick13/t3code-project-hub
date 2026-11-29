import type {
  EnvironmentId,
  ProjectHubSummary,
  ProjectId,
  ProjectOutboxUrgentAlert,
} from "@t3tools/contracts";

export type ProjectHubAlertLevel = "attention" | "urgent";

export interface ProjectHubAlertEntry {
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly projectId: ProjectId;
  readonly level: ProjectHubAlertLevel;
  readonly alert: ProjectOutboxUrgentAlert;
}

export interface ProjectHubAlertObservation {
  /** Alerts delivered since this client last looked; notify these. */
  readonly fresh: ReadonlyArray<ProjectHubAlertEntry>;
  /** Previously visible alerts that were read, answered, or disabled; clear these. */
  readonly retired: ReadonlyArray<ProjectHubAlertEntry>;
}

interface AlertPosition {
  readonly ms: number;
  readonly seq: number | null;
  readonly id: string;
}

interface EnvironmentAlertState {
  watermarkMs: number | null;
  seenAtWatermark: Set<string>;
  /** Oldest preview of a list the server truncated; anything at or below it was hidden, not new. */
  readonly floors: Map<string, AlertPosition>;
  active: Map<string, ProjectHubAlertEntry>;
}

export const projectHubAlertKey = (projectId: ProjectId, alertId: string): string =>
  `${projectId}:${alertId}`;

const position = (alert: ProjectOutboxUrgentAlert): AlertPosition => {
  const delivered = alert.deliveredAt === null ? Number.NaN : Date.parse(alert.deliveredAt);
  const created = Date.parse(alert.createdAt);
  return {
    ms: Number.isFinite(delivered) ? delivered : Number.isFinite(created) ? created : 0,
    seq: typeof alert.seq === "number" && Number.isFinite(alert.seq) ? alert.seq : null,
    id: alert.id,
  };
};

/** The server's preview order: delivery time, then insert order. */
const compareServerOrder = (a: AlertPosition, b: AlertPosition): number => {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return a.seq - b.seq;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

const summaryLists = (summary: ProjectHubSummary) =>
  [
    {
      level: "urgent" as const,
      alerts: summary.unreadUrgentOutbox,
      unreadCount: summary.urgentUnreadCount,
    },
    {
      level: "attention" as const,
      alerts: summary.unreadAttentionOutbox ?? [],
      unreadCount: summary.attentionUnreadCount ?? summary.unreadAttentionOutbox?.length ?? 0,
    },
  ] as const;

/**
 * New means delivered after the watermark, or at it with an unseen ID: a quiet-hours release
 * keeps its old insert order under a fresh delivery time, so insert order cannot break ties.
 * A disconnect keeps the cursor so the reconnect catches up.
 */
export function createProjectHubAlertTracker() {
  const stateByEnvironment = new Map<EnvironmentId, EnvironmentAlertState>();

  return {
    observe(
      environmentId: EnvironmentId,
      summaries: ReadonlyArray<ProjectHubSummary>,
    ): ProjectHubAlertObservation {
      const existing = stateByEnvironment.get(environmentId);
      const state: EnvironmentAlertState = existing ?? {
        watermarkMs: null,
        seenAtWatermark: new Set(),
        floors: new Map(),
        active: new Map(),
      };
      const isNew = (key: string, at: AlertPosition, floor: AlertPosition | undefined) => {
        if (floor !== undefined && compareServerOrder(at, floor) <= 0) return false;
        if (state.watermarkMs === null || at.ms > state.watermarkMs) return true;
        return at.ms === state.watermarkMs && !state.seenAtWatermark.has(key);
      };

      const fresh: Array<ProjectHubAlertEntry> = [];
      const nextActive = new Map<string, ProjectHubAlertEntry>();
      const oldestPreviewByList = new Map<string, AlertPosition>();
      let nextWatermarkMs = state.watermarkMs;
      let keysAtNextWatermark: Array<string> = [];

      for (const summary of summaries) {
        if (!summary.enabled) continue;
        for (const { level, alerts, unreadCount } of summaryLists(summary)) {
          const listKey = `${summary.projectId}:${level}`;
          const floor = state.floors.get(listKey);
          let oldest: AlertPosition | undefined;
          for (const alert of alerts) {
            const key = projectHubAlertKey(summary.projectId, alert.id);
            if (nextActive.has(key)) continue;
            const entry: ProjectHubAlertEntry = {
              environmentId,
              key,
              projectId: summary.projectId,
              level,
              alert,
            };
            const at = position(alert);
            nextActive.set(key, entry);
            if (existing !== undefined && isNew(key, at, floor)) fresh.push(entry);
            if (oldest === undefined || compareServerOrder(at, oldest) < 0) oldest = at;
            if (nextWatermarkMs === null || at.ms > nextWatermarkMs) {
              nextWatermarkMs = at.ms;
              keysAtNextWatermark = [key];
            } else if (at.ms === nextWatermarkMs) {
              keysAtNextWatermark.push(key);
            }
          }
          if (oldest !== undefined && unreadCount > alerts.length) {
            oldestPreviewByList.set(listKey, oldest);
            if (floor === undefined || compareServerOrder(oldest, floor) > 0) {
              state.floors.set(listKey, oldest);
            }
          }
        }
      }

      const retired: Array<ProjectHubAlertEntry> = [];
      for (const [key, entry] of state.active) {
        if (nextActive.has(key)) continue;
        const oldest = oldestPreviewByList.get(`${entry.projectId}:${entry.level}`);
        // Still unread, just pushed past the server's preview cap by newer alerts.
        if (oldest !== undefined && compareServerOrder(position(entry.alert), oldest) < 0) {
          nextActive.set(key, entry);
        } else {
          retired.push(entry);
        }
      }

      if (nextWatermarkMs !== state.watermarkMs) {
        state.seenAtWatermark = new Set(keysAtNextWatermark);
        state.watermarkMs = nextWatermarkMs;
      } else {
        for (const key of keysAtNextWatermark) state.seenAtWatermark.add(key);
      }
      state.active = nextActive;
      stateByEnvironment.set(environmentId, state);
      return { fresh, retired };
    },

    isActive(environmentId: EnvironmentId, key: string): boolean {
      return stateByEnvironment.get(environmentId)?.active.has(key) ?? false;
    },

    /** Forgets what is on screen for an environment but keeps its cursor for the reconnect. */
    disconnect(environmentId: EnvironmentId): ReadonlyArray<ProjectHubAlertEntry> {
      const state = stateByEnvironment.get(environmentId);
      if (!state) return [];
      const active = [...state.active.values()];
      state.active = new Map();
      return active;
    },

    clear(): ReadonlyArray<ProjectHubAlertEntry> {
      const active = [...stateByEnvironment.values()].flatMap((state) => [
        ...state.active.values(),
      ]);
      stateByEnvironment.clear();
      return active;
    },
  };
}
