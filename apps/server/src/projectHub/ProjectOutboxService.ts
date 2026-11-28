import {
  type ProjectId,
  type ProjectOutboxLevel,
  type ProjectOutboxMessage,
  type ProjectOutboxStatus,
  type RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubNotFoundError, ProjectHubStorageError } from "./ProjectHubErrors.ts";
import { makeUuidGenerator, nowIso } from "./projectHubUtils.ts";

interface OutboxRow {
  readonly id: string;
  readonly project_id: string;
  readonly level: ProjectOutboxLevel;
  readonly title: string;
  readonly body: string;
  readonly dedupe_key: string | null;
  readonly source_run_id: string | null;
  readonly related_task_id: string | null;
  readonly related_artifact_id: string | null;
  readonly status: ProjectOutboxStatus;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly read_at: string | null;
}

const decodeRow = (row: OutboxRow): ProjectOutboxMessage => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  level: row.level,
  title: row.title,
  body: row.body,
  dedupeKey: row.dedupe_key,
  sourceRunId: row.source_run_id as RunId | null,
  relatedTaskId: row.related_task_id,
  relatedArtifactId: row.related_artifact_id,
  status: row.status,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
  readAt: row.read_at,
});

export class ProjectOutboxService extends Context.Service<
  ProjectOutboxService,
  {
    readonly publish: (input: {
      readonly projectId: ProjectId;
      readonly level: ProjectOutboxLevel;
      readonly title: string;
      readonly body: string;
      readonly dedupeKey?: string | null | undefined;
      readonly sourceRunId?: RunId | null | undefined;
      readonly relatedTaskId?: string | null | undefined;
      readonly relatedArtifactId?: string | null | undefined;
    }) => Effect.Effect<ProjectOutboxMessage, ProjectHubStorageError>;
    readonly list: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectOutboxMessage>, ProjectHubStorageError>;
    readonly markRead: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly dismiss: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly unreadCount: (projectId: ProjectId) => Effect.Effect<number, ProjectHubStorageError>;
  }
>()("t3/projectHub/ProjectOutboxService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const nextUuid = yield* makeUuidGenerator;

  const publish: ProjectOutboxService["Service"]["publish"] = Effect.fn(
    "ProjectOutboxService.publish",
  )(function* (input) {
    const config = yield* configService.get(input.projectId);
    const attentionMode = config?.attentionPolicy.mode ?? "balanced";
    const dedupeKey = input.dedupeKey ?? null;

    let suppressed =
      input.level === "silent" || (attentionMode === "quiet" && input.level === "digest");

    if (!suppressed && dedupeKey !== null) {
      const existing = yield* db.sql<{ readonly id: string }>`
        SELECT id FROM hub_outbox_messages
        WHERE project_id = ${input.projectId}
          AND dedupe_key = ${dedupeKey}
          AND status IN ('pending', 'delivered')
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "outbox.dedupeCheck", cause }),
        ),
      );
      if (existing.length > 0) suppressed = true;
    }

    const now = yield* nowIso;
    const id = yield* nextUuid();
    const status: ProjectOutboxStatus = suppressed ? "suppressed" : "delivered";
    const deliveredAt = suppressed ? null : now;
    const sourceRunId = input.sourceRunId ?? null;
    const relatedTaskId = input.relatedTaskId ?? null;
    const relatedArtifactId = input.relatedArtifactId ?? null;

    yield* db.sql`
      INSERT INTO hub_outbox_messages (
        id,
        project_id,
        level,
        title,
        body,
        dedupe_key,
        source_run_id,
        related_task_id,
        related_artifact_id,
        status,
        created_at,
        delivered_at,
        read_at
      ) VALUES (
        ${id},
        ${input.projectId},
        ${input.level},
        ${input.title},
        ${input.body},
        ${dedupeKey},
        ${sourceRunId},
        ${relatedTaskId},
        ${relatedArtifactId},
        ${status},
        ${now},
        ${deliveredAt},
        NULL
      )
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.publish", cause }),
      ),
    );

    yield* configService.notifyChange({ projectId: input.projectId, area: "outbox" });

    return {
      id,
      projectId: input.projectId,
      level: input.level,
      title: input.title,
      body: input.body,
      dedupeKey,
      sourceRunId,
      relatedTaskId,
      relatedArtifactId,
      status,
      createdAt: now,
      deliveredAt,
      readAt: null,
    };
  });

  const list: ProjectOutboxService["Service"]["list"] = Effect.fn("ProjectOutboxService.list")(
    function* (projectId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(limit, 200));
      const rows = yield* db.sql<OutboxRow>`
        SELECT * FROM hub_outbox_messages
        WHERE project_id = ${projectId}
        ORDER BY created_at DESC
        LIMIT ${safeLimit}
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "outbox.list", cause })),
      );
      return rows.map(decodeRow);
    },
  );

  const markRead: ProjectOutboxService["Service"]["markRead"] = Effect.fn(
    "ProjectOutboxService.markRead",
  )(function* (projectId, messageId) {
    const now = yield* nowIso;
    const rows = yield* db.sql<OutboxRow>`
      UPDATE hub_outbox_messages
      SET status = 'read', read_at = ${now}
      WHERE project_id = ${projectId} AND id = ${messageId}
      RETURNING *
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.markRead", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "OutboxMessage", id: messageId });
    }
    yield* configService.notifyChange({ projectId, area: "outbox" });
    return decodeRow(row);
  });

  const dismiss: ProjectOutboxService["Service"]["dismiss"] = Effect.fn(
    "ProjectOutboxService.dismiss",
  )(function* (projectId, messageId) {
    const rows = yield* db.sql<OutboxRow>`
      UPDATE hub_outbox_messages
      SET status = 'dismissed'
      WHERE project_id = ${projectId} AND id = ${messageId}
      RETURNING *
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.dismiss", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "OutboxMessage", id: messageId });
    }
    yield* configService.notifyChange({ projectId, area: "outbox" });
    return decodeRow(row);
  });

  const unreadCount: ProjectOutboxService["Service"]["unreadCount"] = Effect.fn(
    "ProjectOutboxService.unreadCount",
  )(function* (projectId) {
    const rows = yield* db.sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM hub_outbox_messages
      WHERE project_id = ${projectId}
        AND status IN ('pending', 'delivered')
        AND level IN ('attention', 'urgent')
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.unreadCount", cause }),
      ),
    );
    return Number(rows[0]?.count ?? 0);
  });

  return ProjectOutboxService.of({
    publish,
    list,
    markRead,
    dismiss,
    unreadCount,
  });
});

export const layer = Layer.effect(ProjectOutboxService, make);
