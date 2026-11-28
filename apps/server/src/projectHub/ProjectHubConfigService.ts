import {
  ModelSelection,
  type ProjectHubAttentionPolicy,
  type ProjectHubConfig,
  type ProjectHubDreamConfig,
  type ProjectHubSummary,
  type ProjectHubWorkerModelPreferences,
  type ProjectHubWorkerModelPreferencesPatch,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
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

const DEFAULT_ATTENTION_POLICY: ProjectHubAttentionPolicy = {
  mode: "balanced",
  digestIntervalMinutes: 60,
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
  attentionPolicy: decodeJson<ProjectHubAttentionPolicy>(row.attention_policy_json),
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
            input.attentionPolicy ?? existing?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY;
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
        (SELECT COUNT(*) FROM hub_outbox_messages o WHERE o.project_id = p.project_id AND o.status IN ('pending', 'delivered') AND o.level IN ('attention', 'urgent')) AS unread_outbox_count,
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
    return rows.map((row): ProjectHubSummary => ({
      projectId: row.project_id as ProjectId,
      enabled: row.enabled === 1,
      goal: row.goal,
      coordinatorThreadId: row.coordinator_thread_id as ThreadId | null,
      unreadOutboxCount: Number(row.unread_outbox_count),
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
