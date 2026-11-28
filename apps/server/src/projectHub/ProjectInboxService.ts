import {
  type EnvironmentId,
  type ProjectId,
  type ProjectInboxEvent,
  type ProjectInboxEventKind,
  type ProjectInboxEventSourceType,
  type ProjectInboxEventStatus,
  type ProjectInboxStatusCounts,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import {
  MAX_PEER_HOP_DEPTH,
  MAX_PEER_OUTBOUND_PER_WINDOW,
  MAX_PEER_PAIR_EXCHANGES,
  PEER_LOOP_WINDOW_MS,
} from "./projectHubPeers.ts";
import {
  decodeJson,
  encodeJson,
  isoFromEpochMs,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
} from "./projectHubUtils.ts";

export const TRACK_STATE_MARKER_BATCH_ID = "__track_state_marker__";
export const WORKER_DELIVERY_MARKER_BATCH_ID = "__worker_delivery_marker__";
const WORKER_DELIVERY_MARKER_ID_PREFIX = "worker-delivery:";
const WORKER_DELIVERY_MARKER_DEDUPE_PREFIX = "worker-post:";
const SQL_IN_CHUNK_SIZE = 500;

export type WorkerDeliveryKind = "task_comment" | "peer_mention";

export const isWorkerDeliveryMarkerInboxRow = (row: {
  readonly id?: string | null;
  readonly coalescedIntoBatchId?: string | null;
  readonly dedupeKey?: string | null;
}): boolean =>
  row.coalescedIntoBatchId === WORKER_DELIVERY_MARKER_BATCH_ID ||
  (row.coalescedIntoBatchId?.startsWith(WORKER_DELIVERY_MARKER_ID_PREFIX) ?? false) ||
  (row.id?.startsWith(WORKER_DELIVERY_MARKER_ID_PREFIX) ?? false) ||
  (row.dedupeKey?.startsWith(WORKER_DELIVERY_MARKER_DEDUPE_PREFIX) ?? false);

const workerDeliveryMarkerId = (
  projectId: ProjectId,
  workerThreadId: ThreadId,
  postId: string,
  deliveryKind: WorkerDeliveryKind = "task_comment",
): string =>
  deliveryKind === "peer_mention"
    ? `${WORKER_DELIVERY_MARKER_ID_PREFIX}peer:${projectId}:${workerThreadId}:${postId}`
    : `${WORKER_DELIVERY_MARKER_ID_PREFIX}${projectId}:${workerThreadId}:${postId}`;

const workerDeliveryMarkerDedupeKey = (
  workerThreadId: ThreadId,
  postId: string,
  deliveryKind: WorkerDeliveryKind = "task_comment",
): string =>
  deliveryKind === "peer_mention"
    ? `${WORKER_DELIVERY_MARKER_DEDUPE_PREFIX}peer:${workerThreadId}:${postId}`
    : `${WORKER_DELIVERY_MARKER_DEDUPE_PREFIX}${workerThreadId}:${postId}`;

function prefixUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

function parseTrackDedupeKey(
  dedupeKey: string,
  prefix: string,
): { readonly gen: number; readonly state: string } | null {
  if (!dedupeKey.startsWith(prefix)) return null;
  const rest = dedupeKey.slice(prefix.length);
  const match = /^g(\d+):(.*)$/.exec(rest);
  if (match !== null) {
    return { gen: Number(match[1]), state: match[2]! };
  }
  return { gen: 1, state: rest };
}

export interface InboxEnqueuedSignal {
  readonly projectId: ProjectId;
  readonly priority: number;
}

export interface InterruptedWorkerDelivery {
  readonly projectId: ProjectId;
  readonly workerThreadId: ThreadId;
  readonly postId: string;
  readonly deliveryKind?: "peer_mention";
  readonly authorThreadId?: ThreadId | null;
  readonly targetEnvironmentId?: EnvironmentId | null;
  readonly hopDepth?: number;
}

export type PeerDeliveryGuardResult =
  | { readonly allowed: true; readonly hopDepth: number }
  | { readonly allowed: false; readonly reason: string; readonly hopDepth: number };

export interface EnqueueInboxEventInput {
  readonly projectId: ProjectId;
  readonly kind: ProjectInboxEventKind;
  readonly sourceType: ProjectInboxEventSourceType;
  readonly sourceId?: string | null;
  readonly dedupeKey?: string | null;
  readonly priority?: number;
  readonly payload: Schema.Json;
}

interface InboxRow {
  readonly id: string;
  readonly project_id: string;
  readonly kind: ProjectInboxEventKind;
  readonly source_type: ProjectInboxEventSourceType;
  readonly source_id: string | null;
  readonly dedupe_key: string | null;
  readonly priority: number;
  readonly payload_json: string;
  readonly status: ProjectInboxEventStatus;
  readonly coalesced_into_batch_id: string | null;
  readonly coordinator_run_id: string | null;
  readonly created_at: string;
  readonly processed_at: string | null;
}

const parseInterruptedWorkerDeliveryPayload = (
  payloadJson: string,
): {
  readonly workerThreadId?: unknown;
  readonly postId?: unknown;
  readonly deliveryKind?: unknown;
  readonly authorThreadId?: unknown;
  readonly targetEnvironmentId?: unknown;
  readonly hopDepth?: unknown;
} | null => {
  try {
    return decodeJson<{
      readonly workerThreadId?: unknown;
      readonly postId?: unknown;
      readonly deliveryKind?: unknown;
      readonly authorThreadId?: unknown;
      readonly targetEnvironmentId?: unknown;
      readonly hopDepth?: unknown;
    }>(payloadJson);
  } catch {
    return null;
  }
};

const parseCrossProjectHopCount = (payloadJson: string): number => {
  try {
    const parsed = decodeJson<unknown>(payloadJson);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const candidate = (parsed as { readonly hopCount?: unknown }).hopCount;
      if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1) {
        return candidate;
      }
    }
  } catch {
    return 1;
  }
  return 1;
};

const decodeRow = (row: InboxRow): ProjectInboxEvent => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  kind: row.kind,
  sourceType: row.source_type,
  sourceId: row.source_id,
  dedupeKey: row.dedupe_key,
  priority: Number(row.priority),
  payload: decodeJson<Schema.Json>(row.payload_json),
  status: row.status,
  coalescedIntoBatchId: row.coalesced_into_batch_id,
  coordinatorRunId: row.coordinator_run_id as RunId | null,
  createdAt: row.created_at,
  processedAt: row.processed_at,
});

export class ProjectInboxService extends Context.Service<
  ProjectInboxService,
  {
    readonly enqueued: Stream.Stream<InboxEnqueuedSignal>;
    readonly notifyEnqueued: (projectId: ProjectId, priority: number) => Effect.Effect<void>;
    readonly getEventById: (
      projectId: ProjectId,
      eventId: string,
    ) => Effect.Effect<ProjectInboxEvent | null, ProjectHubStorageError>;
    readonly getMaxActiveCrossProjectHopCount: (
      projectId: ProjectId,
      activeRunId: RunId | null,
    ) => Effect.Effect<number | null, ProjectHubStorageError>;
    readonly enqueue: (
      input: EnqueueInboxEventInput,
    ) => Effect.Effect<ProjectInboxEvent, ProjectHubStorageError>;
    readonly enqueueIfUnseen: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectInboxEventKind;
      readonly sourceType: ProjectInboxEventSourceType;
      readonly sourceId?: string | null;
      readonly dedupeKey: string;
      readonly priority?: number;
      readonly payload: Schema.Json;
      readonly includeAllStatuses?: boolean | undefined;
      readonly onInTransaction?: (
        inserted: ProjectInboxEvent,
      ) => Effect.Effect<void, ProjectHubStorageError>;
    }) => Effect.Effect<ProjectInboxEvent | null, ProjectHubStorageError>;
    readonly enqueueTrackTransitionIfChanged: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectInboxEventKind;
      readonly sourceType: ProjectInboxEventSourceType;
      readonly sourceId: string;
      readonly trackPrefix: string;
      readonly stateSignature: string;
      readonly priority?: number;
      readonly payload: Schema.Json;
    }) => Effect.Effect<
      { readonly event: ProjectInboxEvent | null; readonly dedupeKey: string },
      ProjectHubStorageError
    >;
    readonly recordTrackState: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectInboxEventKind;
      readonly sourceType: ProjectInboxEventSourceType;
      readonly sourceId: string;
      readonly trackPrefix: string;
      readonly stateSignature: string;
    }) => Effect.Effect<void, ProjectHubStorageError>;
    readonly recordAuditEvent: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectInboxEventKind;
      readonly sourceType: ProjectInboxEventSourceType;
      readonly sourceId?: string | null;
      readonly dedupeKey?: string | null;
      readonly priority?: number;
      readonly payload: Schema.Json;
    }) => Effect.Effect<ProjectInboxEvent, ProjectHubStorageError>;
    readonly listRecent: (
      projectId: ProjectId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<ProjectInboxEvent>, ProjectHubStorageError>;
    readonly listForSnapshot: (
      projectId: ProjectId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<ProjectInboxEvent>, ProjectHubStorageError>;
    readonly countByStatus: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectInboxStatusCounts, ProjectHubStorageError>;
    readonly countPending: (projectId: ProjectId) => Effect.Effect<number, ProjectHubStorageError>;
    readonly listProjectsWithPending: () => Effect.Effect<
      ReadonlyArray<ProjectId>,
      ProjectHubStorageError
    >;
    readonly listProjectsWithProcessingBatches: () => Effect.Effect<
      ReadonlyArray<ProjectId>,
      ProjectHubStorageError
    >;
    readonly listProcessingBatchIds: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<string>, ProjectHubStorageError>;
    readonly claimPendingBatch: (projectId: ProjectId) => Effect.Effect<
      {
        readonly batchId: string;
        readonly events: ReadonlyArray<ProjectInboxEvent>;
      } | null,
      ProjectHubStorageError
    >;
    readonly completeBatch: (
      projectId: ProjectId,
      batchId: string,
      coordinatorRunId?: RunId | null,
      options?: {
        readonly includedEventIds?: ReadonlyArray<string>;
        readonly omittedEventIds?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<void, ProjectHubStorageError>;
    readonly requeuePreservedBatch: (
      projectId: ProjectId,
      batchId: string,
    ) => Effect.Effect<void, ProjectHubStorageError>;
    readonly failBatch: (
      projectId: ProjectId,
      batchId: string,
      requeue?: boolean,
      options?: {
        readonly includedEventIds?: ReadonlyArray<string>;
        readonly omittedEventIds?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<void, ProjectHubStorageError>;
    readonly recoverStuckProcessing: () => Effect.Effect<number, ProjectHubStorageError>;
    readonly listInterruptedWorkerDeliveries: () => Effect.Effect<
      ReadonlyArray<InterruptedWorkerDelivery>,
      ProjectHubStorageError
    >;
    readonly findCompletedWorkerDelivery: (
      projectId: ProjectId,
      postId: string,
    ) => Effect.Effect<ThreadId | null, ProjectHubStorageError>;
    readonly tryClaimWorkerDelivery: (input: {
      readonly projectId: ProjectId;
      readonly workerThreadId: ThreadId;
      readonly postId: string;
      readonly deliveryKind?: WorkerDeliveryKind | undefined;
      readonly authorThreadId?: ThreadId | null | undefined;
      readonly targetEnvironmentId?: EnvironmentId | null | undefined;
      readonly hopDepth?: number | undefined;
    }) => Effect.Effect<boolean, ProjectHubStorageError>;
    readonly completeWorkerDelivery: (input: {
      readonly projectId: ProjectId;
      readonly workerThreadId: ThreadId;
      readonly postId: string;
      readonly deliveryKind?: WorkerDeliveryKind | undefined;
      readonly staleWorkerThreadIds?: ReadonlyArray<ThreadId>;
      readonly coordinatorEvent?: Omit<EnqueueInboxEventInput, "projectId">;
    }) => Effect.Effect<
      {
        readonly coordinatorEvent: ProjectInboxEvent | null;
        readonly enqueuedCoordinatorEvent: boolean;
      },
      ProjectHubStorageError
    >;
    readonly transitionWorkerDeliveryToCoordinatorFallback: (input: {
      readonly projectId: ProjectId;
      readonly postId: string;
      readonly workerThreadIds: ReadonlyArray<ThreadId>;
      readonly fallbackEvent: Omit<EnqueueInboxEventInput, "projectId">;
    }) => Effect.Effect<
      {
        readonly event: ProjectInboxEvent;
        readonly enqueued: boolean;
      },
      ProjectHubStorageError
    >;
    readonly releaseWorkerDelivery: (input: {
      readonly projectId: ProjectId;
      readonly workerThreadId: ThreadId;
      readonly postId: string;
      readonly deliveryKind?: WorkerDeliveryKind | undefined;
    }) => Effect.Effect<void, ProjectHubStorageError>;
    readonly checkPeerDeliveryGuard: (input: {
      readonly projectId: ProjectId;
      readonly authorThreadId: ThreadId;
      readonly workerThreadId: ThreadId;
      readonly excludePostId?: string | undefined;
      readonly nowMs?: number | undefined;
    }) => Effect.Effect<PeerDeliveryGuardResult, ProjectHubStorageError>;
  }
>()("t3/projectHub/ProjectInboxService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const enqueuedPubSub = yield* PubSub.unbounded<InboxEnqueuedSignal>();
  const nextUuid = yield* makeUuidGenerator;

  const enqueueWithinTx = Effect.fn("ProjectInboxService.enqueueWithinTx")(function* (
    input: EnqueueInboxEventInput & { readonly dedupeAcrossAllStatuses?: boolean },
    now: string,
    newId: string,
  ) {
    const priority = Math.max(0, Math.min(input.priority ?? 50, 1000));
    const dedupeKey = input.dedupeKey ?? null;
    const sourceId = input.sourceId ?? null;
    const payloadJson = encodeJson(input.payload);

    if (dedupeKey !== null) {
      const existing = input.dedupeAcrossAllStatuses
        ? yield* db.sql<InboxRow>`
            SELECT * FROM hub_inbox_events
            WHERE project_id = ${input.projectId}
              AND dedupe_key = ${dedupeKey}
              AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
              AND status IN ('pending', 'processing', 'completed')
            ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 ELSE 2 END, created_at DESC
            LIMIT 1
          `
        : yield* db.sql<InboxRow>`
            SELECT * FROM hub_inbox_events
            WHERE project_id = ${input.projectId}
              AND dedupe_key = ${dedupeKey}
              AND coalesced_into_batch_id IS NULL
              AND status = 'pending'
            LIMIT 1
          `;
      if (existing[0] !== undefined) {
        if (existing[0].status !== "pending" || existing[0].coalesced_into_batch_id !== null) {
          return { row: existing[0], shouldNotify: false };
        }
        const nextPriority = Math.min(Number(existing[0].priority), priority);
        const updated = yield* db.sql<InboxRow>`
          UPDATE hub_inbox_events
          SET payload_json = ${payloadJson}, priority = ${nextPriority}
          WHERE id = ${existing[0].id}
          RETURNING *
        `;
        return { row: updated[0]!, shouldNotify: true };
      }
    }
    const inserted = yield* db.sql<InboxRow>`
      INSERT INTO hub_inbox_events (
        id,
        project_id,
        kind,
        source_type,
        source_id,
        dedupe_key,
        priority,
        payload_json,
        status,
        created_at
      ) VALUES (
        ${newId},
        ${input.projectId},
        ${input.kind},
        ${input.sourceType},
        ${sourceId},
        ${dedupeKey},
        ${priority},
        ${payloadJson},
        'pending',
        ${now}
      )
      RETURNING *
    `;
    return { row: inserted[0]!, shouldNotify: true };
  });

  const enqueue: ProjectInboxService["Service"]["enqueue"] = Effect.fn(
    "ProjectInboxService.enqueue",
  )(function* (input) {
    const now = yield* nowIso;
    const newId = yield* nextUuid();

    const { row } = yield* db.sql
      .withTransaction(enqueueWithinTx(input, now, newId))
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "inbox.enqueue", cause }),
        ),
      );

    const decoded = decodeRow(row);
    yield* PubSub.publish(enqueuedPubSub, {
      projectId: input.projectId,
      priority: decoded.priority,
    });
    yield* configService.notifyChange({ projectId: input.projectId, area: "inbox" });
    return decoded;
  });

  const enqueueIfUnseen: ProjectInboxService["Service"]["enqueueIfUnseen"] = Effect.fn(
    "ProjectInboxService.enqueueIfUnseen",
  )(function* (input) {
    const priority = Math.max(0, Math.min(input.priority ?? 50, 1000));
    const sourceId = input.sourceId ?? null;
    const payloadJson = encodeJson(input.payload);
    const now = yield* nowIso;
    const newId = yield* nextUuid();

    const decoded = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const existing =
            input.includeAllStatuses === true
              ? yield* db.sql<{ readonly id: string }>`
                  SELECT id FROM hub_inbox_events
                  WHERE project_id = ${input.projectId}
                    AND dedupe_key = ${input.dedupeKey}
                  LIMIT 1
                `
              : yield* db.sql<{ readonly id: string }>`
                  SELECT id FROM hub_inbox_events
                  WHERE project_id = ${input.projectId}
                    AND dedupe_key = ${input.dedupeKey}
                    AND status IN ('pending', 'processing', 'completed')
                  LIMIT 1
                `;
          if (existing[0] !== undefined) {
            return null;
          }
          const inserted = yield* db.sql<InboxRow>`
            INSERT INTO hub_inbox_events (
              id,
              project_id,
              kind,
              source_type,
              source_id,
              dedupe_key,
              priority,
              payload_json,
              status,
              created_at
            ) VALUES (
              ${newId},
              ${input.projectId},
              ${input.kind},
              ${input.sourceType},
              ${sourceId},
              ${input.dedupeKey},
              ${priority},
              ${payloadJson},
              'pending',
              ${now}
            )
            RETURNING *
          `;
          const event = decodeRow(inserted[0]!);
          if (input.onInTransaction !== undefined) {
            yield* input.onInTransaction(event);
          }
          return event;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectHubStorageError({ operation: "inbox.enqueueIfUnseen", cause })),
        }),
      );

    if (decoded === null) return null;
    yield* PubSub.publish(enqueuedPubSub, {
      projectId: input.projectId,
      priority: decoded.priority,
    });
    yield* configService.notifyChange({ projectId: input.projectId, area: "inbox" });
    return decoded;
  });

  // Records an already-completed audit event without publishing to enqueuedPubSub (prevents wake loops).
  const recordAuditEvent: ProjectInboxService["Service"]["recordAuditEvent"] = Effect.fn(
    "ProjectInboxService.recordAuditEvent",
  )(function* (input) {
    const priority = Math.max(0, Math.min(input.priority ?? 80, 1000));
    const dedupeKey = input.dedupeKey ?? null;
    const sourceId = input.sourceId ?? null;
    const payloadJson = encodeJson(input.payload);
    const now = yield* nowIso;
    const newId = yield* nextUuid();

    const rows = yield* db.sql<InboxRow>`
      INSERT INTO hub_inbox_events (
        id,
        project_id,
        kind,
        source_type,
        source_id,
        dedupe_key,
        priority,
        payload_json,
        status,
        created_at,
        processed_at
      ) VALUES (
        ${newId},
        ${input.projectId},
        ${input.kind},
        ${input.sourceType},
        ${sourceId},
        ${dedupeKey},
        ${priority},
        ${payloadJson},
        'completed',
        ${now},
        ${now}
      )
      RETURNING *
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.recordAuditEvent", cause }),
      ),
    );

    const decoded = decodeRow(rows[0]!);
    yield* configService.notifyChange({ projectId: input.projectId, area: "inbox" });
    return decoded;
  });

  const enqueueTrackTransitionIfChanged: ProjectInboxService["Service"]["enqueueTrackTransitionIfChanged"] =
    Effect.fn("ProjectInboxService.enqueueTrackTransitionIfChanged")(function* (input) {
      const priority = Math.max(0, Math.min(input.priority ?? 50, 1000));
      const payloadJson = encodeJson(input.payload);
      const now = yield* nowIso;
      const newId = yield* nextUuid();
      const prefix = input.trackPrefix;
      const prefixEnd = prefixUpperBound(prefix);

      const outcome = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const latestRows = yield* db.sql<{ readonly dedupe_key: string }>`
              SELECT dedupe_key FROM hub_inbox_events
              WHERE project_id = ${input.projectId}
                AND source_id = ${input.sourceId}
                AND dedupe_key >= ${prefix}
                AND dedupe_key < ${prefixEnd}
              ORDER BY rowid DESC
              LIMIT 1
            `;
            const latestKey = latestRows[0]?.dedupe_key ?? null;
            const prev = latestKey === null ? null : parseTrackDedupeKey(latestKey, prefix);
            if (prev !== null && prev.state === input.stateSignature) {
              return { event: null as InboxRow | null, dedupeKey: latestKey! };
            }
            const nextGen = (prev?.gen ?? 0) + 1;
            const dedupeKey = `${prefix}g${nextGen}:${input.stateSignature}`;
            const existing = yield* db.sql<{ readonly id: string }>`
              SELECT id FROM hub_inbox_events
              WHERE project_id = ${input.projectId}
                AND dedupe_key = ${dedupeKey}
              LIMIT 1
            `;
            if (existing[0] !== undefined) {
              return { event: null as InboxRow | null, dedupeKey };
            }
            const inserted = yield* db.sql<InboxRow>`
              INSERT INTO hub_inbox_events (
                id,
                project_id,
                kind,
                source_type,
                source_id,
                dedupe_key,
                priority,
                payload_json,
                status,
                created_at
              ) VALUES (
                ${newId},
                ${input.projectId},
                ${input.kind},
                ${input.sourceType},
                ${input.sourceId},
                ${dedupeKey},
                ${priority},
                ${payloadJson},
                'pending',
                ${now}
              )
              RETURNING *
            `;
            return { event: inserted[0]!, dedupeKey };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "inbox.enqueueTrackTransitionIfChanged",
                cause,
              }),
          ),
        );

      if (outcome.event === null) {
        return { event: null, dedupeKey: outcome.dedupeKey };
      }
      const decoded = decodeRow(outcome.event);
      yield* PubSub.publish(enqueuedPubSub, {
        projectId: input.projectId,
        priority: decoded.priority,
      });
      yield* configService.notifyChange({ projectId: input.projectId, area: "inbox" });
      return { event: decoded, dedupeKey: outcome.dedupeKey };
    });

  const recordTrackState: ProjectInboxService["Service"]["recordTrackState"] = Effect.fn(
    "ProjectInboxService.recordTrackState",
  )(function* (input) {
    if (input.trackPrefix.length === 0) return;
    const now = yield* nowIso;
    const newId = yield* nextUuid();
    const prefix = input.trackPrefix;
    const prefixEnd = prefixUpperBound(prefix);

    yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const latestRows = yield* db.sql<{ readonly dedupe_key: string }>`
            SELECT dedupe_key FROM hub_inbox_events
            WHERE project_id = ${input.projectId}
              AND source_id = ${input.sourceId}
              AND dedupe_key >= ${prefix}
              AND dedupe_key < ${prefixEnd}
            ORDER BY rowid DESC
            LIMIT 1
          `;
          const latestKey = latestRows[0]?.dedupe_key ?? null;
          if (latestKey === null) return;
          const prev = parseTrackDedupeKey(latestKey, prefix);
          if (prev === null || prev.state === input.stateSignature) return;
          const nextGen = prev.gen + 1;
          const dedupeKey = `${prefix}g${nextGen}:${input.stateSignature}`;
          yield* db.sql`
            INSERT INTO hub_inbox_events (
              id,
              project_id,
              kind,
              source_type,
              source_id,
              dedupe_key,
              priority,
              payload_json,
              status,
              coalesced_into_batch_id,
              created_at,
              processed_at
            ) VALUES (
              ${newId},
              ${input.projectId},
              ${input.kind},
              ${input.sourceType},
              ${input.sourceId},
              ${dedupeKey},
              1000,
              '{"_trackStateMarker":true}',
              'completed',
              ${TRACK_STATE_MARKER_BATCH_ID},
              ${now},
              ${now}
            )
          `;
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "inbox.recordTrackState", cause }),
        ),
      );
  });
  const listRecent: ProjectInboxService["Service"]["listRecent"] = Effect.fn(
    "ProjectInboxService.listRecent",
  )(function* (projectId, limit = 50) {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const rows = yield* db.sql<InboxRow>`
      SELECT * FROM hub_inbox_events
      WHERE project_id = ${projectId}
        AND COALESCE(coalesced_into_batch_id, '') != ${TRACK_STATE_MARKER_BATCH_ID}
        AND (coalesced_into_batch_id IS NULL OR coalesced_into_batch_id != ${WORKER_DELIVERY_MARKER_BATCH_ID})
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${safeLimit}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.listRecent", cause }),
      ),
    );
    return rows.map(decodeRow);
  });

  // Prioritize active processing/pending events before recent terminal history so high-volume
  // completed audit events cannot evict pending backlog from bounded UI snapshots.
  const listForSnapshot: ProjectInboxService["Service"]["listForSnapshot"] = Effect.fn(
    "ProjectInboxService.listForSnapshot",
  )(function* (projectId, limit = 40) {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const rows = yield* db.sql<InboxRow>`
      SELECT * FROM hub_inbox_events
      WHERE project_id = ${projectId}
        AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
      ORDER BY
        CASE status WHEN 'processing' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END ASC,
        CASE WHEN status IN ('processing', 'pending') THEN priority ELSE 0 END ASC,
        created_at DESC,
        rowid DESC
      LIMIT ${safeLimit}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.listForSnapshot", cause }),
      ),
    );
    return rows.map(decodeRow);
  });

  const countByStatus: ProjectInboxService["Service"]["countByStatus"] = Effect.fn(
    "ProjectInboxService.countByStatus",
  )(function* (projectId) {
    const rows = yield* db.sql<{
      readonly status: ProjectInboxEventStatus;
      readonly count: number;
    }>`
      SELECT status, COUNT(*) AS count FROM hub_inbox_events
      WHERE project_id = ${projectId}
        AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
      GROUP BY status
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.countByStatus", cause }),
      ),
    );
    const counts = {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      superseded: 0,
    };
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status] = Number(row.count);
      }
    }
    return counts;
  });

  const countPending: ProjectInboxService["Service"]["countPending"] = Effect.fn(
    "ProjectInboxService.countPending",
  )(function* (projectId) {
    const rows = yield* db.sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM hub_inbox_events
      WHERE project_id = ${projectId}
        AND status = 'pending'
        AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.countPending", cause }),
      ),
    );
    return Number(rows[0]?.count ?? 0);
  });

  const listProjectsWithPending: ProjectInboxService["Service"]["listProjectsWithPending"] =
    Effect.fn("ProjectInboxService.listProjectsWithPending")(function* () {
      const rows = yield* db.sql<{ readonly project_id: string }>`
        SELECT DISTINCT project_id FROM hub_inbox_events
        WHERE status = 'pending'
          AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "inbox.listProjectsWithPending", cause }),
        ),
      );
      return rows.map((row) => row.project_id as ProjectId);
    });

  const listProjectsWithProcessingBatches: ProjectInboxService["Service"]["listProjectsWithProcessingBatches"] =
    Effect.fn("ProjectInboxService.listProjectsWithProcessingBatches")(function* () {
      const rows = yield* db.sql<{ readonly project_id: string }>`
        SELECT DISTINCT project_id FROM hub_inbox_events
        WHERE status = 'processing'
          AND coalesced_into_batch_id IS NOT NULL
          AND coalesced_into_batch_id NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "inbox.listProjectsWithProcessingBatches",
              cause,
            }),
        ),
      );
      return rows.map((row) => row.project_id as ProjectId);
    });

  const listProcessingBatchIds: ProjectInboxService["Service"]["listProcessingBatchIds"] =
    Effect.fn("ProjectInboxService.listProcessingBatchIds")(function* (projectId) {
      const rows = yield* db.sql<{ readonly coalesced_into_batch_id: string }>`
        SELECT DISTINCT coalesced_into_batch_id FROM hub_inbox_events
        WHERE project_id = ${projectId}
          AND status = 'processing'
          AND coalesced_into_batch_id IS NOT NULL
          AND coalesced_into_batch_id NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
        ORDER BY created_at ASC, rowid ASC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "inbox.listProcessingBatchIds", cause }),
        ),
      );
      return rows.map((row) => row.coalesced_into_batch_id);
    });

  const claimPendingBatch: ProjectInboxService["Service"]["claimPendingBatch"] = Effect.fn(
    "ProjectInboxService.claimPendingBatch",
  )(function* (projectId) {
    const freshBatchId = yield* nextUuid();
    const claimed = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          // Reclaim any recovered interrupted batch first with its preserved batchId so retries
          // replay identical deterministic commandId/messageId without mixing in newer events.
          const interruptedBatch = yield* db.sql<{ readonly coalesced_into_batch_id: string }>`
            SELECT coalesced_into_batch_id FROM hub_inbox_events
            WHERE project_id = ${projectId}
              AND status = 'pending'
              AND coalesced_into_batch_id IS NOT NULL
              AND coalesced_into_batch_id NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
            ORDER BY created_at ASC, rowid ASC
            LIMIT 1
          `;
          const preservedBatchId = interruptedBatch[0]?.coalesced_into_batch_id;
          if (preservedBatchId !== undefined) {
            const recoveredRows = yield* db.sql<InboxRow>`
              SELECT * FROM hub_inbox_events
              WHERE project_id = ${projectId}
                AND status = 'pending'
                AND coalesced_into_batch_id = ${preservedBatchId}
              ORDER BY priority ASC, created_at ASC, rowid ASC
            `;
            if (recoveredRows.length > 0) {
              yield* db.sql`
                UPDATE hub_inbox_events
                SET status = 'processing'
                WHERE project_id = ${projectId}
                  AND status = 'pending'
                  AND coalesced_into_batch_id = ${preservedBatchId}
              `;
              return {
                batchId: preservedBatchId,
                rows: recoveredRows.map((row) => ({
                  ...row,
                  status: "processing" as const,
                })),
              };
            }
          }

          const pending = yield* db.sql<InboxRow>`
            SELECT * FROM hub_inbox_events
            WHERE project_id = ${projectId}
              AND status = 'pending'
              AND coalesced_into_batch_id IS NULL
            ORDER BY priority ASC, created_at ASC, rowid ASC
          `;
          if (pending.length === 0) return null;
          yield* db.sql`
            UPDATE hub_inbox_events
            SET status = 'processing', coalesced_into_batch_id = ${freshBatchId}
            WHERE project_id = ${projectId}
              AND status = 'pending'
              AND coalesced_into_batch_id IS NULL
          `;
          return {
            batchId: freshBatchId,
            rows: pending.map((row) => ({
              ...row,
              status: "processing" as const,
              coalesced_into_batch_id: freshBatchId,
            })),
          };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "inbox.claimPendingBatch", cause }),
        ),
      );

    if (claimed === null || claimed.rows.length === 0) return null;
    yield* configService.notifyChange({ projectId, area: "inbox" });
    return {
      batchId: claimed.batchId,
      events: claimed.rows.map(decodeRow),
    };
  });

  const completeBatch: ProjectInboxService["Service"]["completeBatch"] = Effect.fn(
    "ProjectInboxService.completeBatch",
  )(function* (projectId, batchId, coordinatorRunId = null, options) {
    const now = yield* nowIso;
    const includedEventIds = options?.includedEventIds;
    const omittedEventIds = options?.omittedEventIds ?? [];

    yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          if (includedEventIds === undefined && omittedEventIds.length === 0) {
            yield* db.sql`
              UPDATE hub_inbox_events
              SET status = 'completed', coordinator_run_id = ${coordinatorRunId}, processed_at = ${now}
              WHERE project_id = ${projectId} AND coalesced_into_batch_id = ${batchId}
            `;
            return;
          }

          for (let i = 0; i < omittedEventIds.length; i += SQL_IN_CHUNK_SIZE) {
            const chunk = omittedEventIds.slice(i, i + SQL_IN_CHUNK_SIZE);
            yield* db.sql`
              UPDATE hub_inbox_events
              SET status = 'pending', coalesced_into_batch_id = NULL
              WHERE project_id = ${projectId}
                AND coalesced_into_batch_id = ${batchId}
                AND id IN ${db.sql.in(chunk)}
            `;
          }

          if (includedEventIds === undefined) {
            yield* db.sql`
              UPDATE hub_inbox_events
              SET status = 'completed', coordinator_run_id = ${coordinatorRunId}, processed_at = ${now}
              WHERE project_id = ${projectId} AND coalesced_into_batch_id = ${batchId}
            `;
            return;
          }

          for (let i = 0; i < includedEventIds.length; i += SQL_IN_CHUNK_SIZE) {
            const chunk = includedEventIds.slice(i, i + SQL_IN_CHUNK_SIZE);
            yield* db.sql`
              UPDATE hub_inbox_events
              SET status = 'completed', coordinator_run_id = ${coordinatorRunId}, processed_at = ${now}
              WHERE project_id = ${projectId}
                AND coalesced_into_batch_id = ${batchId}
                AND id IN ${db.sql.in(chunk)}
            `;
          }
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "inbox.completeBatch", cause }),
        ),
      );

    if (omittedEventIds.length > 0) {
      // Priority > 10 avoids interrupting an active scheduled drain while ensuring follow-up drains run.
      yield* PubSub.publish(enqueuedPubSub, {
        projectId,
        priority: 50,
      });
    }
    yield* configService.notifyChange({ projectId, area: "inbox" });
  });

  const requeuePreservedBatch: ProjectInboxService["Service"]["requeuePreservedBatch"] = Effect.fn(
    "ProjectInboxService.requeuePreservedBatch",
  )(function* (projectId, batchId) {
    yield* db.sql`
      UPDATE hub_inbox_events
      SET status = 'pending'
      WHERE project_id = ${projectId}
        AND coalesced_into_batch_id = ${batchId}
        AND status = 'processing'
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.requeuePreservedBatch", cause }),
      ),
    );
    yield* configService.notifyChange({ projectId, area: "inbox" });
  });

  const failBatch: ProjectInboxService["Service"]["failBatch"] = Effect.fn(
    "ProjectInboxService.failBatch",
  )(function* (projectId, batchId, requeue = false, options) {
    const now = yield* nowIso;
    const includedEventIds = options?.includedEventIds;
    const omittedEventIds = options?.omittedEventIds ?? [];

    if (requeue) {
      yield* db.sql`
        UPDATE hub_inbox_events
        SET status = 'pending'
        WHERE project_id = ${projectId} AND coalesced_into_batch_id = ${batchId}
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "inbox.requeueBatch", cause }),
        ),
      );
    } else if (includedEventIds === undefined && omittedEventIds.length === 0) {
      yield* db.sql`
        UPDATE hub_inbox_events
        SET status = 'failed', processed_at = ${now}
        WHERE project_id = ${projectId} AND coalesced_into_batch_id = ${batchId}
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "inbox.failBatch", cause }),
        ),
      );
    } else {
      yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < omittedEventIds.length; i += SQL_IN_CHUNK_SIZE) {
              const chunk = omittedEventIds.slice(i, i + SQL_IN_CHUNK_SIZE);
              yield* db.sql`
                UPDATE hub_inbox_events
                SET status = 'pending', coalesced_into_batch_id = NULL
                WHERE project_id = ${projectId}
                  AND coalesced_into_batch_id = ${batchId}
                  AND id IN ${db.sql.in(chunk)}
              `;
            }

            if (includedEventIds === undefined) {
              yield* db.sql`
                UPDATE hub_inbox_events
                SET status = 'failed', processed_at = ${now}
                WHERE project_id = ${projectId} AND coalesced_into_batch_id = ${batchId}
              `;
              return;
            }

            for (let i = 0; i < includedEventIds.length; i += SQL_IN_CHUNK_SIZE) {
              const chunk = includedEventIds.slice(i, i + SQL_IN_CHUNK_SIZE);
              yield* db.sql`
                UPDATE hub_inbox_events
                SET status = 'failed', processed_at = ${now}
                WHERE project_id = ${projectId}
                  AND coalesced_into_batch_id = ${batchId}
                  AND id IN ${db.sql.in(chunk)}
              `;
            }
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "inbox.failBatch", cause }),
          ),
        );
    }
    if (!requeue && omittedEventIds.length > 0) {
      // Priority > 10 avoids interrupting an active scheduled drain while ensuring follow-up drains run.
      yield* PubSub.publish(enqueuedPubSub, {
        projectId,
        priority: 50,
      });
    }
    yield* configService.notifyChange({ projectId, area: "inbox" });
  });

  const recoverStuckProcessing: ProjectInboxService["Service"]["recoverStuckProcessing"] =
    Effect.fn("ProjectInboxService.recoverStuckProcessing")(function* () {
      return yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            // Preserve coalesced_into_batch_id on stuck Coordinator rows so recovery replays the exact
            // interrupted batch with identical deterministic commandId/messageId.
            const rows = yield* db.sql<{ readonly id: string }>`
              UPDATE hub_inbox_events
              SET status = 'pending'
              WHERE status = 'processing'
                AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
              RETURNING id
            `;
            return rows.length;
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "inbox.recoverStuckProcessing", cause }),
          ),
        );
    });

  const listInterruptedWorkerDeliveries: ProjectInboxService["Service"]["listInterruptedWorkerDeliveries"] =
    Effect.fn("ProjectInboxService.listInterruptedWorkerDeliveries")(function* () {
      const rows = yield* db.sql<{
        readonly project_id: string;
        readonly kind: ProjectInboxEventKind;
        readonly source_id: string | null;
        readonly payload_json: string;
      }>`
        SELECT project_id, kind, source_id, payload_json
        FROM hub_inbox_events
        WHERE status = 'processing'
          AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
        ORDER BY created_at ASC, rowid ASC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "inbox.listInterruptedWorkerDeliveries",
              cause,
            }),
        ),
      );
      const markers: Array<InterruptedWorkerDelivery> = [];
      for (const row of rows) {
        const parsed = parseInterruptedWorkerDeliveryPayload(row.payload_json);
        const workerThreadId =
          typeof parsed?.workerThreadId === "string" && parsed.workerThreadId.length > 0
            ? (parsed.workerThreadId as ThreadId)
            : null;
        const postId =
          typeof parsed?.postId === "string" && parsed.postId.length > 0
            ? parsed.postId
            : row.source_id;
        if (workerThreadId !== null && postId !== null && postId.length > 0) {
          const isPeerMention =
            parsed?.deliveryKind === "peer_mention" || row.kind === "board_mention";
          if (isPeerMention) {
            const authorThreadId =
              typeof parsed?.authorThreadId === "string" && parsed.authorThreadId.length > 0
                ? (parsed.authorThreadId as ThreadId)
                : null;
            const targetEnvironmentId =
              typeof parsed?.targetEnvironmentId === "string" &&
              parsed.targetEnvironmentId.length > 0
                ? (parsed.targetEnvironmentId as EnvironmentId)
                : null;
            const hopDepth =
              typeof parsed?.hopDepth === "number" && Number.isFinite(parsed.hopDepth)
                ? parsed.hopDepth
                : undefined;
            markers.push({
              projectId: row.project_id as ProjectId,
              workerThreadId,
              postId,
              deliveryKind: "peer_mention",
              ...(authorThreadId !== null ? { authorThreadId } : {}),
              ...(targetEnvironmentId !== null ? { targetEnvironmentId } : {}),
              ...(hopDepth !== undefined ? { hopDepth } : {}),
            });
          } else {
            markers.push({
              projectId: row.project_id as ProjectId,
              workerThreadId,
              postId,
            });
          }
        }
      }
      return markers;
    });

  const findCompletedWorkerDelivery: ProjectInboxService["Service"]["findCompletedWorkerDelivery"] =
    Effect.fn("ProjectInboxService.findCompletedWorkerDelivery")(function* (projectId, postId) {
      const rows = yield* db.sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM hub_inbox_events
        WHERE project_id = ${projectId}
          AND source_id = ${postId}
          AND kind = 'board_comment'
          AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
          AND status = 'completed'
        ORDER BY processed_at DESC, rowid DESC
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "inbox.findCompletedWorkerDelivery",
              cause,
            }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      const parsed = parseInterruptedWorkerDeliveryPayload(row.payload_json);
      return typeof parsed?.workerThreadId === "string" && parsed.workerThreadId.length > 0
        ? (parsed.workerThreadId as ThreadId)
        : null;
    });

  const tryClaimWorkerDelivery: ProjectInboxService["Service"]["tryClaimWorkerDelivery"] =
    Effect.fn("ProjectInboxService.tryClaimWorkerDelivery")(function* (input) {
      const deliveryKind: WorkerDeliveryKind = input.deliveryKind ?? "task_comment";
      const markerId = workerDeliveryMarkerId(
        input.projectId,
        input.workerThreadId,
        input.postId,
        deliveryKind,
      );
      const dedupeKey = workerDeliveryMarkerDedupeKey(
        input.workerThreadId,
        input.postId,
        deliveryKind,
      );
      const kind: ProjectInboxEventKind =
        deliveryKind === "peer_mention" ? "board_mention" : "board_comment";
      const payloadJson = encodeJson(
        deliveryKind === "peer_mention"
          ? {
              deliveryKind: "peer_mention",
              workerThreadId: input.workerThreadId,
              postId: input.postId,
              authorThreadId: input.authorThreadId ?? null,
              targetEnvironmentId: input.targetEnvironmentId ?? null,
              ...(input.hopDepth !== undefined ? { hopDepth: input.hopDepth } : {}),
            }
          : {
              workerThreadId: input.workerThreadId,
              postId: input.postId,
            },
      );
      const now = yield* nowIso;
      const inserted = yield* db.sql<{ readonly id: string }>`
        INSERT OR IGNORE INTO hub_inbox_events (
          id,
          project_id,
          kind,
          source_type,
          source_id,
          dedupe_key,
          priority,
          payload_json,
          status,
          coalesced_into_batch_id,
          created_at,
          processed_at
        ) VALUES (
          ${markerId},
          ${input.projectId},
          ${kind},
          'board',
          ${input.postId},
          ${dedupeKey},
          15,
          ${payloadJson},
          'processing',
          ${WORKER_DELIVERY_MARKER_BATCH_ID},
          ${now},
          NULL
        )
        RETURNING id
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "inbox.tryClaimWorkerDelivery", cause }),
        ),
      );
      return inserted.length > 0;
    });

  const completeWorkerDelivery: ProjectInboxService["Service"]["completeWorkerDelivery"] =
    Effect.fn("ProjectInboxService.completeWorkerDelivery")(function* (input) {
      const deliveryKind: WorkerDeliveryKind = input.deliveryKind ?? "task_comment";
      const markerId = workerDeliveryMarkerId(
        input.projectId,
        input.workerThreadId,
        input.postId,
        deliveryKind,
      );
      const now = yield* nowIso;
      const newEventId = input.coordinatorEvent !== undefined ? yield* nextUuid() : null;
      const staleWorkerThreadIds = Array.from(
        new Set((input.staleWorkerThreadIds ?? []).filter((id) => id !== input.workerThreadId)),
      );

      const outcome = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* db.sql`
              UPDATE hub_inbox_events
              SET status = 'completed', processed_at = ${now}
              WHERE id = ${markerId}
                AND project_id = ${input.projectId}
                AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
            `;
            if (deliveryKind === "task_comment") {
              for (const staleWorkerThreadId of staleWorkerThreadIds) {
                const staleMarkerId = workerDeliveryMarkerId(
                  input.projectId,
                  staleWorkerThreadId,
                  input.postId,
                  "task_comment",
                );
                yield* db.sql`
                  DELETE FROM hub_inbox_events
                  WHERE id = ${staleMarkerId}
                    AND project_id = ${input.projectId}
                    AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
                    AND status = 'processing'
                `;
              }
              yield* db.sql`
                DELETE FROM hub_inbox_events
                WHERE project_id = ${input.projectId}
                  AND source_id = ${input.postId}
                  AND kind = 'board_comment'
                  AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
                  AND status = 'processing'
                  AND id != ${markerId}
              `;
            }
            if (input.coordinatorEvent === undefined) {
              return { row: null as InboxRow | null, shouldNotify: false };
            }
            return yield* enqueueWithinTx(
              {
                ...input.coordinatorEvent,
                projectId: input.projectId,
                dedupeAcrossAllStatuses: true,
              },
              now,
              newEventId!,
            );
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "inbox.completeWorkerDelivery", cause }),
          ),
        );

      const decoded = outcome.row === null ? null : decodeRow(outcome.row);
      if (decoded !== null && outcome.shouldNotify) {
        yield* PubSub.publish(enqueuedPubSub, {
          projectId: input.projectId,
          priority: decoded.priority,
        });
        yield* configService.notifyChange({ projectId: input.projectId, area: "inbox" });
      }
      return {
        coordinatorEvent: decoded,
        enqueuedCoordinatorEvent: outcome.shouldNotify,
      };
    });

  const transitionWorkerDeliveryToCoordinatorFallback: ProjectInboxService["Service"]["transitionWorkerDeliveryToCoordinatorFallback"] =
    Effect.fn("ProjectInboxService.transitionWorkerDeliveryToCoordinatorFallback")(
      function* (input) {
        const now = yield* nowIso;
        const newEventId = yield* nextUuid();
        const workerThreadIds = Array.from(new Set(input.workerThreadIds));

        const outcome = yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              const enqueued = yield* enqueueWithinTx(
                {
                  ...input.fallbackEvent,
                  projectId: input.projectId,
                  dedupeAcrossAllStatuses: true,
                },
                now,
                newEventId,
              );
              for (const workerThreadId of workerThreadIds) {
                const markerId = workerDeliveryMarkerId(
                  input.projectId,
                  workerThreadId,
                  input.postId,
                  "task_comment",
                );
                yield* db.sql`
                  DELETE FROM hub_inbox_events
                  WHERE id = ${markerId}
                    AND project_id = ${input.projectId}
                    AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
                    AND status = 'processing'
                `;
              }
              return enqueued;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({
                  operation: "inbox.transitionWorkerDeliveryToCoordinatorFallback",
                  cause,
                }),
            ),
          );

        const decoded = decodeRow(outcome.row);
        if (outcome.shouldNotify) {
          yield* PubSub.publish(enqueuedPubSub, {
            projectId: input.projectId,
            priority: decoded.priority,
          });
          yield* configService.notifyChange({ projectId: input.projectId, area: "inbox" });
        }
        return {
          event: decoded,
          enqueued: outcome.shouldNotify,
        };
      },
    );

  const releaseWorkerDelivery: ProjectInboxService["Service"]["releaseWorkerDelivery"] = Effect.fn(
    "ProjectInboxService.releaseWorkerDelivery",
  )(function* (input) {
    const markerId = workerDeliveryMarkerId(
      input.projectId,
      input.workerThreadId,
      input.postId,
      input.deliveryKind ?? "task_comment",
    );
    yield* db.sql`
      DELETE FROM hub_inbox_events
      WHERE id = ${markerId}
        AND project_id = ${input.projectId}
        AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
        AND status = 'processing'
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.releaseWorkerDelivery", cause }),
      ),
    );
  });

  const notifyEnqueued: ProjectInboxService["Service"]["notifyEnqueued"] = (projectId, priority) =>
    PubSub.publish(enqueuedPubSub, { projectId, priority }).pipe(
      Effect.andThen(configService.notifyChange({ projectId, area: "inbox" })),
    );

  const getEventById: ProjectInboxService["Service"]["getEventById"] = Effect.fn(
    "ProjectInboxService.getEventById",
  )(function* (projectId, eventId) {
    const rows = yield* db.sql<InboxRow>`
      SELECT * FROM hub_inbox_events
      WHERE project_id = ${projectId}
        AND id = ${eventId}
        AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "inbox.getEventById", cause }),
      ),
    );
    return rows[0] === undefined ? null : decodeRow(rows[0]);
  });

  const getMaxActiveCrossProjectHopCount: ProjectInboxService["Service"]["getMaxActiveCrossProjectHopCount"] =
    Effect.fn("ProjectInboxService.getMaxActiveCrossProjectHopCount")(
      function* (projectId, activeRunId) {
        const rows =
          activeRunId !== null
            ? yield* db.sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM hub_inbox_events
              WHERE project_id = ${projectId}
                AND kind = 'cross_project_message'
                AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
                AND (status = 'processing' OR coordinator_run_id = ${activeRunId})
            `
            : yield* db.sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM hub_inbox_events
              WHERE project_id = ${projectId}
                AND kind = 'cross_project_message'
                AND COALESCE(coalesced_into_batch_id, '') NOT IN (${WORKER_DELIVERY_MARKER_BATCH_ID}, ${TRACK_STATE_MARKER_BATCH_ID})
                AND status = 'processing'
            `;
        let maxHop: number | null = null;
        for (const row of rows) {
          const hop = parseCrossProjectHopCount(row.payload_json);
          maxHop = maxHop === null ? hop : Math.max(maxHop, hop);
        }
        return maxHop;
      },
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "inbox.getMaxActiveCrossProjectHopCount",
            cause,
          }),
      ),
    );

  const checkPeerDeliveryGuard: ProjectInboxService["Service"]["checkPeerDeliveryGuard"] =
    Effect.fn("ProjectInboxService.checkPeerDeliveryGuard")(function* (input) {
      const nowMs = input.nowMs ?? (yield* nowEpochMs);
      const windowStartIso = isoFromEpochMs(nowMs - PEER_LOOP_WINDOW_MS);
      const rows = yield* db.sql<{
        readonly source_id: string | null;
        readonly payload_json: string;
      }>`
      SELECT source_id, payload_json
      FROM hub_inbox_events
      WHERE project_id = ${input.projectId}
        AND kind = 'board_mention'
        AND coalesced_into_batch_id = ${WORKER_DELIVERY_MARKER_BATCH_ID}
        AND status IN ('processing', 'completed')
        AND created_at >= ${windowStartIso}
      ORDER BY created_at DESC, rowid DESC
      LIMIT 200
    `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "inbox.checkPeerDeliveryGuard", cause }),
        ),
      );

      let maxInboundHop = 0;
      let pairCount = 0;
      let outboundCount = 0;

      for (const row of rows) {
        const parsed = parseInterruptedWorkerDeliveryPayload(row.payload_json);
        if (parsed === null) continue;
        const postId = typeof parsed.postId === "string" ? parsed.postId : row.source_id;
        if (input.excludePostId !== undefined && postId === input.excludePostId) continue;

        const targetId =
          typeof parsed.workerThreadId === "string" ? (parsed.workerThreadId as ThreadId) : null;
        const senderId =
          typeof parsed.authorThreadId === "string" ? (parsed.authorThreadId as ThreadId) : null;
        const hopDepth =
          typeof parsed.hopDepth === "number" && Number.isFinite(parsed.hopDepth)
            ? parsed.hopDepth
            : 1;

        if (targetId === input.authorThreadId && senderId !== null) {
          if (hopDepth > maxInboundHop) {
            maxInboundHop = hopDepth;
          }
        }
        if (senderId === input.authorThreadId) {
          outboundCount += 1;
        }
        if (
          (senderId === input.authorThreadId && targetId === input.workerThreadId) ||
          (senderId === input.workerThreadId && targetId === input.authorThreadId)
        ) {
          pairCount += 1;
        }
      }

      const nextHopDepth = maxInboundHop + 1;
      if (nextHopDepth > MAX_PEER_HOP_DEPTH) {
        return {
          allowed: false as const,
          hopDepth: nextHopDepth,
          reason: `Peer reply hop limit reached (${MAX_PEER_HOP_DEPTH} hops in ${Math.round(PEER_LOOP_WINDOW_MS / 60_000)}m) to prevent worker ping-pong loops. Pause or mention @coordinator if escalation is needed.`,
        };
      }
      if (pairCount >= MAX_PEER_PAIR_EXCHANGES) {
        return {
          allowed: false as const,
          hopDepth: nextHopDepth,
          reason: `Peer exchange limit reached between these two workers (${MAX_PEER_PAIR_EXCHANGES} messages in ${Math.round(PEER_LOOP_WINDOW_MS / 60_000)}m). Pause or mention @coordinator if escalation is needed.`,
        };
      }
      if (outboundCount >= MAX_PEER_OUTBOUND_PER_WINDOW) {
        return {
          allowed: false as const,
          hopDepth: nextHopDepth,
          reason: `Outbound peer notification limit reached (${MAX_PEER_OUTBOUND_PER_WINDOW} messages in ${Math.round(PEER_LOOP_WINDOW_MS / 60_000)}m).`,
        };
      }
      return { allowed: true as const, hopDepth: nextHopDepth };
    });

  return ProjectInboxService.of({
    enqueued: Stream.fromPubSub(enqueuedPubSub),
    notifyEnqueued,
    getEventById,
    getMaxActiveCrossProjectHopCount,
    enqueue,
    enqueueIfUnseen,
    enqueueTrackTransitionIfChanged,
    recordTrackState,
    recordAuditEvent,
    listRecent,
    listForSnapshot,
    countByStatus,
    countPending,
    listProjectsWithPending,
    listProjectsWithProcessingBatches,
    listProcessingBatchIds,
    claimPendingBatch,
    completeBatch,
    requeuePreservedBatch,
    failBatch,
    recoverStuckProcessing,
    listInterruptedWorkerDeliveries,
    findCompletedWorkerDelivery,
    tryClaimWorkerDelivery,
    completeWorkerDelivery,
    transitionWorkerDeliveryToCoordinatorFallback,
    releaseWorkerDelivery,
    checkPeerDeliveryGuard,
  });
});

export const layer = Layer.effect(ProjectInboxService, make);
