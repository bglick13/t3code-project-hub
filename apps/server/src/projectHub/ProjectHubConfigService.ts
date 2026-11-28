import {
  isValidIanaTimezone,
  MAX_ATTENTION_WINDOW_MINUTES,
  ModelSelection,
  ProjectHubAttentionPolicy,
  type ProjectHubAttentionMode,
  type ProjectHubConfig,
  type ProjectHubDreamConfig,
  type ProjectHubQuietHours,
  type ProjectHubSummary,
  type ProjectHubWorkerModelPreferences,
  type ProjectHubWorkerModelPreferencesPatch,
  type ProjectId,
  type ProjectOutboxUrgentAlert,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubNotFoundError, ProjectHubStorageError } from "./ProjectHubErrors.ts";
import { decodeJson, encodeJson, nowIso } from "./projectHubUtils.ts";

export interface ProjectHubChangeSignal {
  readonly projectId: ProjectId;
  readonly area: "config" | "memory" | "artifacts" | "board" | "inbox" | "timers" | "outbox";
}

export const DEFAULT_DEDUPE_WINDOW_MINUTES = 60;

const DEFAULT_QUIET_HOURS: ProjectHubQuietHours = {
  enabled: false,
  startHour: 22,
  endHour: 7,
};

export const DEFAULT_ATTENTION_POLICY: ProjectHubAttentionPolicy = {
  mode: "balanced",
  digestIntervalMinutes: 60,
  quietHours: DEFAULT_QUIET_HOURS,
  dedupeWindowMinutes: DEFAULT_DEDUPE_WINDOW_MINUTES,
};

const MAX_URGENT_ALERTS_PER_SUMMARY = 10;
const MAX_URGENT_BODY_PREVIEW_CHARS = 500;

const VALID_ATTENTION_MODES: ReadonlySet<string> = new Set<ProjectHubAttentionMode>([
  "quiet",
  "balanced",
  "active",
]);

const decodeAttentionPolicyOption = Schema.decodeUnknownOption(ProjectHubAttentionPolicy);

const clampHour = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(23, Math.trunc(value)));
};

const normalizeAttentionMinutes = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated < 1) return fallback;
  return Math.min(truncated, MAX_ATTENTION_WINDOW_MINUTES);
};

const normalizeTimezone = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (!isValidIanaTimezone(trimmed)) return undefined;
  return Option.isSome(DateTime.zoneFromString(trimmed)) ? trimmed : undefined;
};

const normalizeQuietHours = (
  raw: unknown,
  fallback: ProjectHubQuietHours | null = DEFAULT_QUIET_HOURS,
): ProjectHubQuietHours | null => {
  if (raw === null) return null;
  if (raw === undefined) return fallback;
  if (typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const record = raw as Record<string, unknown>;
  const fallbackQuietHours = fallback ?? DEFAULT_QUIET_HOURS;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : fallbackQuietHours.enabled;
  const timezone = normalizeTimezone(record.timezone);
  return {
    enabled,
    startHour: clampHour(record.startHour, fallbackQuietHours.startHour),
    endHour: clampHour(record.endHour, fallbackQuietHours.endHour),
    ...(timezone === undefined ? {} : { timezone }),
  };
};

const normalizeAttentionPolicy = (
  raw: unknown,
  fallback: ProjectHubAttentionPolicy = DEFAULT_ATTENTION_POLICY,
): ProjectHubAttentionPolicy => {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const record = raw as Record<string, unknown>;
  const mode: ProjectHubAttentionMode =
    typeof record.mode === "string" && VALID_ATTENTION_MODES.has(record.mode)
      ? (record.mode as ProjectHubAttentionMode)
      : fallback.mode;
  const digestIntervalMinutes = normalizeAttentionMinutes(
    record.digestIntervalMinutes,
    fallback.digestIntervalMinutes,
  );
  const quietHours = normalizeQuietHours(
    record.quietHours,
    fallback.quietHours === undefined ? DEFAULT_QUIET_HOURS : fallback.quietHours,
  );
  const dedupeWindowMinutes = normalizeAttentionMinutes(
    record.dedupeWindowMinutes,
    fallback.dedupeWindowMinutes ?? DEFAULT_DEDUPE_WINDOW_MINUTES,
  );
  return {
    mode,
    digestIntervalMinutes,
    quietHours,
    dedupeWindowMinutes,
  };
};

const decodeAttentionPolicy = (raw: string | null | undefined): ProjectHubAttentionPolicy => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return DEFAULT_ATTENTION_POLICY;
  }
  try {
    const parsed = decodeJson<unknown>(raw);
    const decoded = decodeAttentionPolicyOption(parsed);
    if (Option.isSome(decoded)) {
      const value = decoded.value;
      return {
        mode: value.mode,
        digestIntervalMinutes: value.digestIntervalMinutes,
        quietHours: value.quietHours === undefined ? DEFAULT_QUIET_HOURS : value.quietHours,
        dedupeWindowMinutes: value.dedupeWindowMinutes ?? DEFAULT_DEDUPE_WINDOW_MINUTES,
      };
    }
    return normalizeAttentionPolicy(parsed, DEFAULT_ATTENTION_POLICY);
  } catch {
    return DEFAULT_ATTENTION_POLICY;
  }
};

const DEFAULT_DREAM_CONFIG: ProjectHubDreamConfig = {
  enabled: false,
  modelSelection: null,
  idleMinutes: 30,
  minEvents: 5,
  lastDreamAt: null,
};

const DEFAULT_WORKER_MODEL_PREFERENCES: ProjectHubWorkerModelPreferences = {
  implementation: null,
  review: null,
};

const DEFAULT_INBOX_COALESCE_MS = 5_000;

interface HubProjectRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly goal: string;
  readonly coordinator_thread_id: string | null;
  readonly coordinator_model_json: string | null;
  readonly worker_model_preferences_json: string | null;
  readonly attention_policy_json: string;
  readonly dream_config_json: string;
  readonly inbox_coalesce_ms: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface HubSummaryRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly goal: string;
  readonly coordinator_thread_id: string | null;
  readonly unread_outbox_count: number;
  readonly urgent_unread_count: number;
  readonly ready_task_count: number;
  readonly claimed_task_count: number;
  readonly blocked_task_count: number;
  readonly pending_inbox_count: number;
}

const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);
const isProjectHubNotFoundError = Schema.is(ProjectHubNotFoundError);
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

const decodeStoredModelSelection = (value: unknown): ModelSelection | null => {
  if (value === null || value === undefined) return null;
  const decoded = decodeModelSelectionOption(value);
  return Option.isSome(decoded) ? decoded.value : null;
};

const decodeWorkerModelPreferences = (
  raw: string | null | undefined,
): ProjectHubWorkerModelPreferences => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return DEFAULT_WORKER_MODEL_PREFERENCES;
  }
  try {
    const parsed = decodeJson<Record<string, unknown> | null>(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_WORKER_MODEL_PREFERENCES;
    }
    return {
      implementation: decodeStoredModelSelection(parsed.implementation),
      review: decodeStoredModelSelection(parsed.review),
    };
  } catch {
    return DEFAULT_WORKER_MODEL_PREFERENCES;
  }
};

const mergeWorkerModelPreferences = (
  existing: ProjectHubWorkerModelPreferences,
  patch: ProjectHubWorkerModelPreferencesPatch | undefined,
): ProjectHubWorkerModelPreferences => {
  if (patch === undefined) return existing;
  return {
    implementation:
      patch.implementation !== undefined ? patch.implementation : existing.implementation,
    review: patch.review !== undefined ? patch.review : existing.review,
  };
};

interface HubUrgentOutboxRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly body: string;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

const decodeRow = (row: HubProjectRow): ProjectHubConfig => ({
  projectId: row.project_id as ProjectId,
  enabled: row.enabled === 1,
  goal: row.goal,
  coordinatorThreadId: row.coordinator_thread_id as ThreadId | null,
  coordinatorModelSelection:
    row.coordinator_model_json === null
      ? null
      : decodeJson<ModelSelection>(row.coordinator_model_json),
  workerModelPreferences: decodeWorkerModelPreferences(row.worker_model_preferences_json),
  attentionPolicy: decodeAttentionPolicy(row.attention_policy_json),
  dreamConfig: decodeJson<ProjectHubDreamConfig>(row.dream_config_json),
  inboxCoalesceMs: Number(row.inbox_coalesce_ms),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class ProjectHubConfigService extends Context.Service<
  ProjectHubConfigService,
  {
    readonly get: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubConfig | null, ProjectHubStorageError>;
    readonly isEnabled: (projectId: ProjectId) => Effect.Effect<boolean, ProjectHubStorageError>;
    readonly listEnabledProjectIds: () => Effect.Effect<
      ReadonlyArray<ProjectId>,
      ProjectHubStorageError
    >;
    readonly upsert: (input: {
      readonly projectId: ProjectId;
      readonly enabled?: boolean | undefined;
      readonly goal?: string | undefined;
      readonly coordinatorThreadId?: ThreadId | null | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly attentionPolicy?: ProjectHubAttentionPolicy | undefined;
      readonly dreamConfig?: ProjectHubDreamConfig | undefined;
      readonly inboxCoalesceMs?: number | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubStorageError>;
    readonly updateExisting: (input: {
      readonly projectId: ProjectId;
      readonly enabled?: boolean | undefined;
      readonly goal?: string | undefined;
      readonly coordinatorThreadId?: ThreadId | null | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly attentionPolicy?: ProjectHubAttentionPolicy | undefined;
      readonly dreamConfig?: ProjectHubDreamConfig | undefined;
      readonly inboxCoalesceMs?: number | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly listSummaries: () => Effect.Effect<
      ReadonlyArray<ProjectHubSummary>,
      ProjectHubStorageError
    >;
    readonly notifyChange: (signal: ProjectHubChangeSignal) => Effect.Effect<void>;
    readonly changes: Stream.Stream<ProjectHubChangeSignal>;
  }
>()("t3/projectHub/ProjectHubConfigService") {}

const make = Effect.gen(function* () {
  const { sql } = yield* ProjectHubDb.ProjectHubDb;
  const hub = yield* PubSub.unbounded<ProjectHubChangeSignal>();
  const writeMutex = Semaphore.makeUnsafe(1);

  const notifyChange: ProjectHubConfigService["Service"]["notifyChange"] = (signal) =>
    PubSub.publish(hub, signal).pipe(Effect.asVoid);

  const get: ProjectHubConfigService["Service"]["get"] = Effect.fn("ProjectHubConfigService.get")(
    function* (projectId) {
      const rows = yield* sql<HubProjectRow>`
        SELECT * FROM hub_projects WHERE project_id = ${projectId}
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "config.get", cause })),
      );
      const row = rows[0];
      return row === undefined ? null : decodeRow(row);
    },
  );

  const isEnabled: ProjectHubConfigService["Service"]["isEnabled"] = Effect.fn(
    "ProjectHubConfigService.isEnabled",
  )(function* (projectId) {
    const config = yield* get(projectId);
    return config !== null && config.enabled;
  });

  const listEnabledProjectIds: ProjectHubConfigService["Service"]["listEnabledProjectIds"] =
    Effect.fn("ProjectHubConfigService.listEnabledProjectIds")(function* () {
      const rows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_projects WHERE enabled = 1 ORDER BY created_at ASC
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "config.listEnabled", cause }),
        ),
      );
      return rows.map((row) => row.project_id as ProjectId);
    });

  const upsertLocked = Effect.fn("ProjectHubConfigService.upsertLocked")(function* (
    input: Parameters<ProjectHubConfigService["Service"]["upsert"]>[0],
    requireExisting: boolean,
  ) {
    const saved = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* get(input.projectId);
          if (requireExisting && existing === null) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectHubConfig",
              id: input.projectId,
            });
          }
          const now = yield* nowIso;
          const enabled = input.enabled ?? existing?.enabled ?? true;
          const goal = input.goal ?? existing?.goal ?? "";
          const coordinatorThreadId =
            input.coordinatorThreadId !== undefined
              ? input.coordinatorThreadId
              : (existing?.coordinatorThreadId ?? null);
          const coordinatorModelSelection =
            input.coordinatorModelSelection !== undefined
              ? input.coordinatorModelSelection
              : (existing?.coordinatorModelSelection ?? null);
          const workerModelPreferences = mergeWorkerModelPreferences(
            existing?.workerModelPreferences ?? DEFAULT_WORKER_MODEL_PREFERENCES,
            input.workerModelPreferences,
          );
          const workerModelPreferencesJson =
            workerModelPreferences.implementation === null && workerModelPreferences.review === null
              ? null
              : encodeJson(workerModelPreferences);
          const attentionPolicy =
            input.attentionPolicy !== undefined
              ? normalizeAttentionPolicy(
                  input.attentionPolicy,
                  existing?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY,
                )
              : (existing?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY);
          const dreamConfig = input.dreamConfig ?? existing?.dreamConfig ?? DEFAULT_DREAM_CONFIG;
          const inboxCoalesceMs =
            input.inboxCoalesceMs ?? existing?.inboxCoalesceMs ?? DEFAULT_INBOX_COALESCE_MS;
          const createdAt = existing?.createdAt ?? now;

          yield* sql`
            INSERT INTO hub_projects (
              project_id,
              enabled,
              goal,
              coordinator_thread_id,
              coordinator_model_json,
              worker_model_preferences_json,
              attention_policy_json,
              dream_config_json,
              inbox_coalesce_ms,
              created_at,
              updated_at
            ) VALUES (
              ${input.projectId},
              ${enabled ? 1 : 0},
              ${goal},
              ${coordinatorThreadId},
              ${coordinatorModelSelection === null ? null : encodeJson(coordinatorModelSelection)},
              ${workerModelPreferencesJson},
              ${encodeJson(attentionPolicy)},
              ${encodeJson(dreamConfig)},
              ${inboxCoalesceMs},
              ${createdAt},
              ${now}
            )
            ON CONFLICT(project_id) DO UPDATE SET
              enabled = excluded.enabled,
              goal = excluded.goal,
              coordinator_thread_id = excluded.coordinator_thread_id,
              coordinator_model_json = excluded.coordinator_model_json,
              worker_model_preferences_json = excluded.worker_model_preferences_json,
              attention_policy_json = excluded.attention_policy_json,
              dream_config_json = excluded.dream_config_json,
              inbox_coalesce_ms = excluded.inbox_coalesce_ms,
              updated_at = excluded.updated_at
          `;

          return {
            projectId: input.projectId,
            enabled,
            goal,
            coordinatorThreadId,
            coordinatorModelSelection,
            workerModelPreferences,
            attentionPolicy,
            dreamConfig,
            inboxCoalesceMs,
            createdAt,
            updatedAt: now,
          } satisfies ProjectHubConfig;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
            ? cause
            : new ProjectHubStorageError({ operation: "config.upsert", cause }),
        ),
      );

    yield* notifyChange({ projectId: input.projectId, area: "config" });
    return saved;
  });

  const upsert: ProjectHubConfigService["Service"]["upsert"] = Effect.fn(
    "ProjectHubConfigService.upsert",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      upsertLocked(input, false).pipe(
        Effect.catchTags({
          ProjectHubNotFoundError: (cause) =>
            Effect.fail(new ProjectHubStorageError({ operation: "config.upsert", cause })),
        }),
      ),
    );
  });

  const updateExisting: ProjectHubConfigService["Service"]["updateExisting"] = Effect.fn(
    "ProjectHubConfigService.updateExisting",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(upsertLocked(input, true));
  });

  const listSummaries: ProjectHubConfigService["Service"]["listSummaries"] = Effect.fn(
    "ProjectHubConfigService.listSummaries",
  )(function* () {
    const rows = yield* sql<HubSummaryRow>`
      SELECT
        p.project_id,
        p.enabled,
        p.goal,
        p.coordinator_thread_id,
        (SELECT COUNT(*) FROM hub_outbox_messages o WHERE o.project_id = p.project_id AND o.status = 'delivered' AND o.level IN ('digest', 'attention', 'urgent')) AS unread_outbox_count,
        (SELECT COUNT(*) FROM hub_outbox_messages o WHERE o.project_id = p.project_id AND o.status = 'delivered' AND o.level = 'urgent') AS urgent_unread_count,
        (SELECT COUNT(*) FROM hub_tasks t WHERE t.project_id = p.project_id AND t.status = 'ready') AS ready_task_count,
        (SELECT COUNT(*) FROM hub_tasks t WHERE t.project_id = p.project_id AND t.status = 'claimed') AS claimed_task_count,
        (SELECT COUNT(*) FROM hub_tasks t WHERE t.project_id = p.project_id AND t.status = 'blocked') AS blocked_task_count,
        (SELECT COUNT(*) FROM hub_inbox_events i WHERE i.project_id = p.project_id AND i.status = 'pending') AS pending_inbox_count
      FROM hub_projects p
      ORDER BY p.updated_at DESC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "config.listSummaries", cause }),
      ),
    );

    const urgentByProject = new Map<string, Array<ProjectOutboxUrgentAlert>>();
    if (rows.some((row) => Number(row.urgent_unread_count) > 0)) {
      const urgentRows = yield* sql<HubUrgentOutboxRow>`
        SELECT id, project_id, title, body, created_at, delivered_at
        FROM hub_outbox_messages
        WHERE status = 'delivered' AND level = 'urgent'
        ORDER BY COALESCE(delivered_at, created_at) DESC, id DESC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "config.listSummaries.urgentOutbox", cause }),
        ),
      );
      for (const urgentRow of urgentRows) {
        const list = urgentByProject.get(urgentRow.project_id) ?? [];
        if (list.length >= MAX_URGENT_ALERTS_PER_SUMMARY) continue;
        list.push({
          id: urgentRow.id,
          title: urgentRow.title,
          body:
            urgentRow.body.length > MAX_URGENT_BODY_PREVIEW_CHARS
              ? `${urgentRow.body.slice(0, MAX_URGENT_BODY_PREVIEW_CHARS)}…`
              : urgentRow.body,
          createdAt: urgentRow.created_at,
          deliveredAt: urgentRow.delivered_at,
        });
        urgentByProject.set(urgentRow.project_id, list);
      }
    }

    return rows.map((row): ProjectHubSummary => ({
      projectId: row.project_id as ProjectId,
      enabled: row.enabled === 1,
      goal: row.goal,
      coordinatorThreadId: row.coordinator_thread_id as ThreadId | null,
      unreadOutboxCount: Number(row.unread_outbox_count),
      urgentUnreadCount: Number(row.urgent_unread_count),
      unreadUrgentOutbox: urgentByProject.get(row.project_id) ?? [],
      readyTaskCount: Number(row.ready_task_count),
      claimedTaskCount: Number(row.claimed_task_count),
      blockedTaskCount: Number(row.blocked_task_count),
      pendingInboxCount: Number(row.pending_inbox_count),
    }));
  });

  return ProjectHubConfigService.of({
    get,
    isEnabled,
    listEnabledProjectIds,
    upsert,
    updateExisting,
    listSummaries,
    notifyChange,
    changes: Stream.fromPubSub(hub),
  });
});

export const layer = Layer.effect(ProjectHubConfigService, make);
