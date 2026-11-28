import {
  CommandId,
  IsoDateTime,
  ModelSelection,
  NonNegativeInt,
  PositiveInt,
  ProjectArtifactKind,
  ProjectBoardAuthorKind,
  ProjectBoardPostKind,
  ProjectBoardTaskStatus,
  ProjectHubAttentionPolicy,
  ProjectHubDreamConfig,
  ProjectHubTimerKind,
  ProjectHubTimerSchedule,
  ProjectHubWorkerModelPreferences,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import {
  decodeJson,
  encodeJson,
  makeUuidGenerator,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

const PROJECT_HUB_BUNDLE_FORMAT_VERSION = 1 as const;

const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const ALLOWED_MEMORY_EXTENSIONS = new Set([".md", ".txt", ".json"]);
const ARTIFACT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const TIME_OF_DAY_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const ProjectHubBundleContentEncoding = Schema.Literals(["utf8", "base64"]);
type ProjectHubBundleContentEncoding = typeof ProjectHubBundleContentEncoding.Type;

const ProjectHubBundleConfig = Schema.Struct({
  enabled: Schema.Boolean,
  goal: Schema.String,
  sourceCoordinatorThreadId: Schema.NullOr(ThreadId),
  coordinatorModelSelection: Schema.NullOr(ModelSelection),
  workerModelPreferences: ProjectHubWorkerModelPreferences,
  attentionPolicy: ProjectHubAttentionPolicy,
  dreamConfig: ProjectHubDreamConfig,
  inboxCoalesceMs: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const ProjectHubBundleMemoryFile = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  revision: PositiveInt,
  sha256: Schema.String,
  byteSize: NonNegativeInt,
  summary: Schema.String,
  pinned: Schema.Boolean,
  updatedByThreadId: Schema.NullOr(ThreadId),
  updatedByActor: Schema.Literals(["user", "coordinator", "worker", "dream", "system"]),
  updatedAt: IsoDateTime,
  content: Schema.String,
});
type ProjectHubBundleMemoryFile = typeof ProjectHubBundleMemoryFile.Type;

const ProjectHubBundleMemoryRevision = Schema.Struct({
  id: TrimmedNonEmptyString,
  relPath: TrimmedNonEmptyString,
  revision: PositiveInt,
  content: Schema.String,
  reason: Schema.String,
  actorThreadId: Schema.NullOr(ThreadId),
  actorKind: Schema.Literals(["user", "coordinator", "worker", "dream", "system"]),
  createdAt: IsoDateTime,
});
type ProjectHubBundleMemoryRevision = typeof ProjectHubBundleMemoryRevision.Type;

const ProjectHubBundleArtifact = Schema.Struct({
  id: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: ProjectArtifactKind,
  mimeType: TrimmedNonEmptyString,
  summary: Schema.String,
  tags: Schema.Array(TrimmedNonEmptyString),
  pinned: Schema.Boolean,
  currentVersion: PositiveInt,
  sourceThreadId: Schema.NullOr(ThreadId),
  sourceRunId: Schema.NullOr(RunId),
  sourcePath: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});
type ProjectHubBundleArtifact = typeof ProjectHubBundleArtifact.Type;

const ProjectHubBundleArtifactVersion = Schema.Struct({
  id: TrimmedNonEmptyString,
  artifactId: TrimmedNonEmptyString,
  version: PositiveInt,
  sha256: Schema.String,
  byteSize: NonNegativeInt,
  storageRelPath: TrimmedNonEmptyString,
  changeNote: Schema.String,
  createdByThreadId: Schema.NullOr(ThreadId),
  createdByRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
  contentEncoding: ProjectHubBundleContentEncoding,
  content: Schema.String,
});
type ProjectHubBundleArtifactVersion = typeof ProjectHubBundleArtifactVersion.Type;

const ProjectHubBundleChannel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  createdAt: IsoDateTime,
});

const ProjectHubBundleTask = Schema.Struct({
  id: TrimmedNonEmptyString,
  channelId: TrimmedNonEmptyString,
  seq: PositiveInt,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  status: ProjectBoardTaskStatus,
  priority: NonNegativeInt,
  labels: Schema.Array(TrimmedNonEmptyString),
  claimedByThreadId: Schema.NullOr(ThreadId),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  resultSummary: Schema.NullOr(Schema.String),
  resultArtifactIds: Schema.Array(TrimmedNonEmptyString),
  linkedPrUrl: Schema.NullOr(Schema.String),
  linkedBranch: Schema.NullOr(Schema.String),
  createdByThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
type ProjectHubBundleTask = typeof ProjectHubBundleTask.Type;

const ProjectHubBundleTaskDep = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  dependsOnTaskId: TrimmedNonEmptyString,
});

const ProjectHubBundlePost = Schema.Struct({
  id: TrimmedNonEmptyString,
  channelId: TrimmedNonEmptyString,
  taskId: Schema.NullOr(TrimmedNonEmptyString),
  authorKind: ProjectBoardAuthorKind,
  authorThreadId: Schema.NullOr(ThreadId),
  authorLabel: TrimmedNonEmptyString,
  kind: ProjectBoardPostKind,
  body: Schema.String,
  artifactIds: Schema.Array(TrimmedNonEmptyString),
  mentions: Schema.Array(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});
type ProjectHubBundlePost = typeof ProjectHubBundlePost.Type;

const ProjectHubBundleTimer = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ProjectHubTimerKind,
  title: TrimmedNonEmptyString,
  promptHint: Schema.String,
  schedule: ProjectHubTimerSchedule,
  cancelOnEventKey: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  nextFireAt: Schema.NullOr(IsoDateTime),
  lastFiredAt: Schema.NullOr(IsoDateTime),
  createdByThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
type ProjectHubBundleTimer = typeof ProjectHubBundleTimer.Type;

const ProjectHubBundlePayload = Schema.Struct({
  config: ProjectHubBundleConfig,
  memoryFiles: Schema.Array(ProjectHubBundleMemoryFile),
  memoryRevisions: Schema.Array(ProjectHubBundleMemoryRevision),
  artifacts: Schema.Array(ProjectHubBundleArtifact),
  artifactVersions: Schema.Array(ProjectHubBundleArtifactVersion),
  channels: Schema.Array(ProjectHubBundleChannel),
  tasks: Schema.Array(ProjectHubBundleTask),
  taskDeps: Schema.Array(ProjectHubBundleTaskDep),
  posts: Schema.Array(ProjectHubBundlePost),
  timers: Schema.Array(ProjectHubBundleTimer),
});
type ProjectHubBundlePayload = typeof ProjectHubBundlePayload.Type;

const ProjectHubTransferBundleSchema = Schema.Struct({
  formatVersion: Schema.Literal(PROJECT_HUB_BUNDLE_FORMAT_VERSION),
  exportedAt: IsoDateTime,
  sourceProjectId: ProjectId,
  bundleSha256: Schema.String,
  payload: ProjectHubBundlePayload,
});
export type ProjectHubTransferBundle = typeof ProjectHubTransferBundleSchema.Type;

export interface ProjectHubImportOptions {
  readonly overwrite?: boolean | undefined;
  readonly preserveCoordinatorThreadId?: boolean | undefined;
  readonly coordinatorThreadId?: ThreadId | null | undefined;
  readonly createCoordinatorThread?: boolean | undefined;
}

export interface ProjectHubImportSummary {
  readonly sourceProjectId: ProjectId;
  readonly targetProjectId: ProjectId;
  readonly bundleSha256: string;
  readonly coordinatorThreadId: ThreadId | null;
  readonly memoryFileCount: number;
  readonly memoryRevisionCount: number;
  readonly artifactCount: number;
  readonly artifactVersionCount: number;
  readonly channelCount: number;
  readonly taskCount: number;
  readonly taskDepCount: number;
  readonly postCount: number;
  readonly timerCount: number;
  readonly resetClaimedTasks: number;
}

interface MemoryFileRow {
  readonly rel_path: string;
  readonly revision: number;
  readonly sha256: string;
  readonly byte_size: number;
  readonly summary: string;
  readonly pinned: number;
  readonly updated_by_thread_id: string | null;
  readonly updated_by_actor: ProjectHubBundleMemoryFile["updatedByActor"];
  readonly updated_at: string;
}

interface MemoryRevisionRow {
  readonly id: string;
  readonly rel_path: string;
  readonly revision: number;
  readonly content: string;
  readonly reason: string;
  readonly actor_thread_id: string | null;
  readonly actor_kind: ProjectHubBundleMemoryRevision["actorKind"];
  readonly created_at: string;
}

interface ArtifactRow {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly kind: ProjectHubBundleArtifact["kind"];
  readonly mime_type: string;
  readonly summary: string;
  readonly tags_json: string;
  readonly pinned: number;
  readonly current_version: number;
  readonly source_thread_id: string | null;
  readonly source_run_id: string | null;
  readonly source_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
}

interface ArtifactVersionRow {
  readonly id: string;
  readonly artifact_id: string;
  readonly version: number;
  readonly sha256: string;
  readonly byte_size: number;
  readonly storage_rel_path: string;
  readonly change_note: string;
  readonly created_by_thread_id: string | null;
  readonly created_by_run_id: string | null;
  readonly created_at: string;
}

interface ChannelRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly created_at: string;
}

interface TaskRow {
  readonly id: string;
  readonly channel_id: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: ProjectHubBundleTask["status"];
  readonly priority: number;
  readonly labels_json: string;
  readonly claimed_by_thread_id: string | null;
  readonly lease_expires_at: string | null;
  readonly result_summary: string | null;
  readonly result_artifact_ids_json: string;
  readonly linked_pr_url: string | null;
  readonly linked_branch: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface TaskDepRow {
  readonly task_id: string;
  readonly depends_on_task_id: string;
}

interface PostRow {
  readonly id: string;
  readonly channel_id: string;
  readonly task_id: string | null;
  readonly author_kind: ProjectHubBundlePost["authorKind"];
  readonly author_thread_id: string | null;
  readonly author_label: string;
  readonly kind: ProjectHubBundlePost["kind"];
  readonly body: string;
  readonly artifact_ids_json: string;
  readonly mentions_json: string;
  readonly created_at: string;
}

interface TimerRow {
  readonly id: string;
  readonly kind: ProjectHubBundleTimer["kind"];
  readonly title: string;
  readonly prompt_hint: string;
  readonly schedule_json: string;
  readonly cancel_on_event_key: string | null;
  readonly enabled: number;
  readonly next_fire_at: string | null;
  readonly last_fired_at: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeBundleUnknown = Schema.decodeUnknownEffect(ProjectHubTransferBundleSchema);
const encodeBundlePrettyJson = Schema.encodeEffect(
  fromJsonStringPretty(ProjectHubTransferBundleSchema),
);
const decodeUnknownJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isProjectHubConflictError = Schema.is(ProjectHubConflictError);
const isProjectHubValidationError = Schema.is(ProjectHubValidationError);
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

const canonicalizeValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
};

const canonicalJsonStringify = (value: unknown): string => encodeJson(canonicalizeValue(value));

const isUniqueConstraintError = (cause: unknown): boolean => {
  const visited = new Set<unknown>();
  let current: unknown = cause;
  while (current !== null && current !== undefined && !visited.has(current)) {
    visited.add(current);
    const text =
      current instanceof Error
        ? `${current.name}: ${current.message}`
        : typeof current === "string"
          ? current
          : "";
    if (
      text.includes("UNIQUE constraint failed") ||
      text.includes("PRIMARY KEY constraint failed") ||
      text.includes("SQLITE_CONSTRAINT_UNIQUE") ||
      text.includes("SQLITE_CONSTRAINT_PRIMARYKEY")
    ) {
      return true;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { readonly cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
};

const validateSafeRelPath = (
  raw: string,
  field: string,
  allowedExtensions?: ReadonlySet<string>,
): Effect.Effect<string, ProjectHubValidationError> => {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/")
  ) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "must be a clean relative path without leading slashes, backslashes, or null bytes",
      }),
    );
  }
  const rawSegments = trimmed.split("/");
  if (rawSegments.some((segment) => segment.length === 0)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "must not contain empty or trailing path segments",
      }),
    );
  }
  for (const segment of rawSegments) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) {
      return Effect.fail(
        new ProjectHubValidationError({
          field,
          reason: "must not contain dot segments or hidden paths",
        }),
      );
    }
  }
  const normalized = rawSegments.join("/");
  if (allowedExtensions !== undefined) {
    const dotIdx = normalized.lastIndexOf(".");
    const ext = dotIdx === -1 ? "" : normalized.slice(dotIdx).toLowerCase();
    if (!allowedExtensions.has(ext)) {
      return Effect.fail(
        new ProjectHubValidationError({
          field,
          reason: "only .md, .txt, and .json memory files are allowed",
        }),
      );
    }
  }
  return Effect.succeed(normalized);
};

const resolveJailedPath = (
  path: Path.Path,
  rootDir: string,
  relPath: string,
  field: string,
): Effect.Effect<string, ProjectHubValidationError> => {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "resolved path escapes the project hub storage directory",
      }),
    );
  }
  return Effect.succeed(resolvedTarget);
};

const validateTimerSchedule = (
  schedule: ProjectHubBundleTimer["schedule"],
  field: string,
): Effect.Effect<void, ProjectHubValidationError> => {
  switch (schedule.type) {
    case "once": {
      if (parseIsoEpochMs(schedule.runAt) === null) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "once schedule runAt must be a valid ISO-8601 timestamp",
          }),
        );
      }
      return Effect.void;
    }
    case "interval": {
      if (schedule.everyMs < 1_000) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "interval schedule everyMs must be at least 1000 ms",
          }),
        );
      }
      return Effect.void;
    }
    case "fixed_time": {
      if (!TIME_OF_DAY_PATTERN.test(schedule.timeOfDay.trim())) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "fixed_time schedule timeOfDay must match HH:MM (24-hour)",
          }),
        );
      }
      if (
        schedule.weekdays !== undefined &&
        schedule.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
      ) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "fixed_time schedule weekdays must be integers in 0..6",
          }),
        );
      }
      return Effect.void;
    }
  }
};

const encodeArtifactBytes = (
  bytes: Uint8Array,
  kind: ProjectHubBundleArtifact["kind"],
): { readonly contentEncoding: ProjectHubBundleContentEncoding; readonly content: string } => {
  if (kind !== "image") {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { contentEncoding: "utf8", content: text };
    } catch {
      // Fall back to base64 when bytes are not valid UTF-8.
    }
  }
  return {
    contentEncoding: "base64",
    content: Buffer.from(bytes).toString("base64"),
  };
};

const decodeArtifactBytes = (
  encoding: ProjectHubBundleContentEncoding,
  content: string,
  field: string,
): Effect.Effect<Uint8Array, ProjectHubValidationError> => {
  if (encoding === "utf8") {
    return Effect.succeed(new TextEncoder().encode(content));
  }
  if (!BASE64_PATTERN.test(content)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "must contain valid base64 data",
      }),
    );
  }
  return Effect.succeed(new Uint8Array(Buffer.from(content, "base64")));
};

export class ProjectHubTransferService extends Context.Service<
  ProjectHubTransferService,
  {
    readonly exportProjectHubBundle: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ProjectHubTransferBundle,
      ProjectHubNotFoundError | ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly importProjectHubBundle: (
      targetProjectId: ProjectId,
      bundle: unknown,
      options?: ProjectHubImportOptions,
    ) => Effect.Effect<
      ProjectHubImportSummary,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly exportProjectHubBundleToFile: (
      projectId: ProjectId,
      outFile: string,
    ) => Effect.Effect<
      {
        readonly outFile: string;
        readonly bundle: ProjectHubTransferBundle;
        readonly byteSize: number;
      },
      ProjectHubNotFoundError | ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly importProjectHubBundleFromFile: (
      targetProjectId: ProjectId,
      inFile: string,
      options?: ProjectHubImportOptions,
    ) => Effect.Effect<
      ProjectHubImportSummary,
      | ProjectHubNotFoundError
      | ProjectHubValidationError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
  }
>()("t3/projectHub/ProjectHubTransferService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const nextUuid = yield* makeUuidGenerator;

  // Optional so isolated CLI / unit tests run without full Orchestrator V2 layers.
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  const sha256Bytes = (bytes: Uint8Array) =>
    digester.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
  const sha256Text = (text: string) => sha256Bytes(new TextEncoder().encode(text));

  const pickDefaultModelSelection = Effect.fn(
    "ProjectHubTransferService.pickDefaultModelSelection",
  )(function* (projectId: ProjectId, explicit: ModelSelection | null) {
    if (explicit !== null) return explicit;
    if (Option.isSome(projectServiceOpt)) {
      const projectOpt = yield* projectServiceOpt.value
        .getById(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const project = Option.getOrNull(projectOpt);
      if (project?.defaultModelSelection != null) {
        return project.defaultModelSelection;
      }
    }
    if (Option.isSome(providerRegistryOpt)) {
      const providers = yield* providerRegistryOpt.value.getProviders.pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<import("@t3tools/contracts").ServerProvider>,
        ),
      );
      const available = providers.find(
        (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
      );
      const firstModel = available?.models[0];
      if (available !== undefined && firstModel !== undefined) {
        return {
          instanceId: available.instanceId,
          model: firstModel.slug,
        } satisfies ModelSelection;
      }
    }
    return null;
  });

  const exportProjectHubBundle: ProjectHubTransferService["Service"]["exportProjectHubBundle"] =
    Effect.fn("ProjectHubTransferService.exportProjectHubBundle")(function* (projectId) {
      const config = yield* configService.get(projectId);
      if (config === null) {
        return yield* new ProjectHubNotFoundError({ entity: "ProjectHubConfig", id: projectId });
      }

      const [
        memoryFileRows,
        memoryRevisionRows,
        artifactRows,
        artifactVersionRows,
        channelRows,
        taskRows,
        taskDepRows,
        postRows,
        timerRows,
      ] = yield* Effect.all([
        db.sql<MemoryFileRow>`
          SELECT rel_path, revision, sha256, byte_size, summary, pinned,
                 updated_by_thread_id, updated_by_actor, updated_at
          FROM hub_memory_files
          WHERE project_id = ${projectId}
          ORDER BY rel_path ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "transfer.export.memory", cause }),
          ),
        ),
        db.sql<MemoryRevisionRow>`
          SELECT id, rel_path, revision, content, reason, actor_thread_id, actor_kind, created_at
          FROM hub_memory_revisions
          WHERE project_id = ${projectId}
          ORDER BY rel_path ASC, revision ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.export.memoryRevisions", cause }),
          ),
        ),
        db.sql<ArtifactRow>`
          SELECT id, slug, title, kind, mime_type, summary, tags_json, pinned,
                 current_version, source_thread_id, source_run_id, source_path,
                 created_at, updated_at, archived_at
          FROM hub_artifacts
          WHERE project_id = ${projectId}
          ORDER BY slug ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.export.artifacts", cause }),
          ),
        ),
        db.sql<ArtifactVersionRow>`
          SELECT v.id, v.artifact_id, v.version, v.sha256, v.byte_size,
                 v.storage_rel_path, v.change_note, v.created_by_thread_id,
                 v.created_by_run_id, v.created_at
          FROM hub_artifact_versions v
          INNER JOIN hub_artifacts a ON a.id = v.artifact_id
          WHERE a.project_id = ${projectId}
          ORDER BY v.artifact_id ASC, v.version ASC, v.id ASC
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.export.artifactVersions", cause }),
          ),
        ),
        db.sql<ChannelRow>`
          SELECT id, name, description, created_at
          FROM hub_channels
          WHERE project_id = ${projectId}
          ORDER BY created_at ASC, name ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "transfer.export.channels", cause }),
          ),
        ),
        db.sql<TaskRow>`
          SELECT id, channel_id, seq, title, description, status, priority, labels_json,
                 claimed_by_thread_id, lease_expires_at, result_summary,
                 result_artifact_ids_json, linked_pr_url, linked_branch,
                 created_by_thread_id, created_at, updated_at, completed_at
          FROM hub_tasks
          WHERE project_id = ${projectId}
          ORDER BY seq ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "transfer.export.tasks", cause }),
          ),
        ),
        db.sql<TaskDepRow>`
          SELECT d.task_id, d.depends_on_task_id
          FROM hub_task_deps d
          INNER JOIN hub_tasks t ON t.id = d.task_id
          WHERE t.project_id = ${projectId}
          ORDER BY d.task_id ASC, d.depends_on_task_id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "transfer.export.taskDeps", cause }),
          ),
        ),
        db.sql<PostRow>`
          SELECT id, channel_id, task_id, author_kind, author_thread_id, author_label,
                 kind, body, artifact_ids_json, mentions_json, created_at
          FROM hub_posts
          WHERE project_id = ${projectId}
          ORDER BY created_at ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "transfer.export.posts", cause }),
          ),
        ),
        db.sql<TimerRow>`
          SELECT id, kind, title, prompt_hint, schedule_json, cancel_on_event_key,
                 enabled, next_fire_at, last_fired_at, created_by_thread_id,
                 created_at, updated_at
          FROM hub_timers
          WHERE project_id = ${projectId} AND enabled = 1
          ORDER BY created_at ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "transfer.export.timers", cause }),
          ),
        ),
      ]);

      const memoryRoot = db.memoryDir(projectId);
      const memoryFiles: Array<ProjectHubBundleMemoryFile> = [];
      for (const row of memoryFileRows) {
        const relPath = yield* validateSafeRelPath(
          row.rel_path,
          "memoryFiles.relPath",
          ALLOWED_MEMORY_EXTENSIONS,
        );
        const absPath = yield* resolveJailedPath(path, memoryRoot, relPath, "memoryFiles.relPath");
        const content = yield* fs
          .readFileString(absPath)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "transfer.export.readMemoryFile", cause }),
            ),
          );
        const contentBytes = new TextEncoder().encode(content);
        const actualSha256 = yield* sha256Bytes(contentBytes);
        memoryFiles.push({
          relPath,
          revision: Number(row.revision),
          sha256: actualSha256,
          byteSize: contentBytes.byteLength,
          summary: row.summary,
          pinned: row.pinned === 1,
          updatedByThreadId: row.updated_by_thread_id as ThreadId | null,
          updatedByActor: row.updated_by_actor,
          updatedAt: row.updated_at,
          content,
        });
      }

      const artifactKindById = new Map<string, ProjectHubBundleArtifact["kind"]>();
      const artifacts: Array<ProjectHubBundleArtifact> = artifactRows.map((row) => {
        artifactKindById.set(row.id, row.kind);
        return {
          id: row.id,
          slug: row.slug,
          title: row.title,
          kind: row.kind,
          mimeType: row.mime_type,
          summary: row.summary,
          tags: decodeJson<ReadonlyArray<string>>(row.tags_json),
          pinned: row.pinned === 1,
          currentVersion: Number(row.current_version),
          sourceThreadId: row.source_thread_id as ThreadId | null,
          sourceRunId: row.source_run_id as RunId | null,
          sourcePath: row.source_path,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          archivedAt: row.archived_at,
        };
      });

      const artifactsRoot = db.artifactsDir(projectId);
      const artifactVersions: Array<ProjectHubBundleArtifactVersion> = [];
      for (const row of artifactVersionRows) {
        const storageRelPath = yield* validateSafeRelPath(
          row.storage_rel_path,
          "artifactVersions.storageRelPath",
        );
        const absPath = yield* resolveJailedPath(
          path,
          artifactsRoot,
          storageRelPath,
          "artifactVersions.storageRelPath",
        );
        const bytes = yield* fs.readFile(absPath).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "transfer.export.readArtifactBlob",
                cause,
              }),
          ),
        );
        const actualSha256 = yield* sha256Bytes(bytes);
        const kind = artifactKindById.get(row.artifact_id) ?? "file_ref";
        const encoded = encodeArtifactBytes(bytes, kind);
        artifactVersions.push({
          id: row.id,
          artifactId: row.artifact_id,
          version: Number(row.version),
          sha256: actualSha256,
          byteSize: bytes.byteLength,
          storageRelPath,
          changeNote: row.change_note,
          createdByThreadId: row.created_by_thread_id as ThreadId | null,
          createdByRunId: row.created_by_run_id as RunId | null,
          createdAt: row.created_at,
          contentEncoding: encoded.contentEncoding,
          content: encoded.content,
        });
      }

      const payload: ProjectHubBundlePayload = {
        config: {
          enabled: config.enabled,
          goal: config.goal,
          sourceCoordinatorThreadId: config.coordinatorThreadId,
          coordinatorModelSelection: config.coordinatorModelSelection,
          workerModelPreferences: config.workerModelPreferences,
          attentionPolicy: config.attentionPolicy,
          dreamConfig: config.dreamConfig,
          inboxCoalesceMs: config.inboxCoalesceMs,
          createdAt: config.createdAt,
          updatedAt: config.updatedAt,
        },
        memoryFiles,
        memoryRevisions: memoryRevisionRows.map((row) => ({
          id: row.id,
          relPath: row.rel_path,
          revision: Number(row.revision),
          content: row.content,
          reason: row.reason,
          actorThreadId: row.actor_thread_id as ThreadId | null,
          actorKind: row.actor_kind,
          createdAt: row.created_at,
        })),
        artifacts,
        artifactVersions,
        channels: channelRows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          createdAt: row.created_at,
        })),
        tasks: taskRows.map((row) => ({
          id: row.id,
          channelId: row.channel_id,
          seq: Number(row.seq),
          title: row.title,
          description: row.description,
          status: row.status,
          priority: Number(row.priority),
          labels: decodeJson<ReadonlyArray<string>>(row.labels_json),
          claimedByThreadId: row.claimed_by_thread_id as ThreadId | null,
          leaseExpiresAt: row.lease_expires_at,
          resultSummary: row.result_summary,
          resultArtifactIds: decodeJson<ReadonlyArray<string>>(row.result_artifact_ids_json),
          linkedPrUrl: row.linked_pr_url,
          linkedBranch: row.linked_branch,
          createdByThreadId: row.created_by_thread_id as ThreadId | null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          completedAt: row.completed_at,
        })),
        taskDeps: taskDepRows.map((row) => ({
          taskId: row.task_id,
          dependsOnTaskId: row.depends_on_task_id,
        })),
        posts: postRows.map((row) => ({
          id: row.id,
          channelId: row.channel_id,
          taskId: row.task_id,
          authorKind: row.author_kind,
          authorThreadId: row.author_thread_id as ThreadId | null,
          authorLabel: row.author_label,
          kind: row.kind,
          body: row.body,
          artifactIds: decodeJson<ReadonlyArray<string>>(row.artifact_ids_json),
          mentions: decodeJson<ReadonlyArray<string>>(row.mentions_json),
          createdAt: row.created_at,
        })),
        timers: timerRows.map((row) => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          promptHint: row.prompt_hint,
          schedule: decodeJson<ProjectHubBundleTimer["schedule"]>(row.schedule_json),
          cancelOnEventKey: row.cancel_on_event_key,
          enabled: row.enabled === 1,
          nextFireAt: row.next_fire_at,
          lastFiredAt: row.last_fired_at,
          createdByThreadId: row.created_by_thread_id as ThreadId | null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
      };

      const bundleSha256 = yield* sha256Text(canonicalJsonStringify(payload));
      const exportedAt = yield* nowIso;

      return {
        formatVersion: PROJECT_HUB_BUNDLE_FORMAT_VERSION,
        exportedAt,
        sourceProjectId: projectId,
        bundleSha256,
        payload,
      };
    });

  const validateAndPrepareBundle = Effect.fn("ProjectHubTransferService.validateAndPrepareBundle")(
    function* (rawBundle: unknown) {
      const bundle = yield* decodeBundleUnknown(rawBundle).pipe(
        Effect.mapError(
          () =>
            new ProjectHubValidationError({
              field: "bundle",
              reason: "does not match ProjectHubTransferBundle v1 schema",
            }),
        ),
      );

      if (!SHA256_HEX_PATTERN.test(bundle.bundleSha256)) {
        return yield* new ProjectHubValidationError({
          field: "bundleSha256",
          reason: "must be a 64-character lowercase hex SHA-256 digest",
        });
      }
      const computedBundleSha256 = yield* sha256Text(canonicalJsonStringify(bundle.payload));
      if (computedBundleSha256 !== bundle.bundleSha256) {
        return yield* new ProjectHubValidationError({
          field: "bundleSha256",
          reason: "bundle checksum mismatch (corrupted or tampered payload)",
        });
      }

      const { payload } = bundle;
      const seenMemoryPaths = new Set<string>();
      const preparedMemoryFiles: Array<{
        readonly file: ProjectHubBundleMemoryFile;
        readonly normalizedRelPath: string;
      }> = [];
      for (const file of payload.memoryFiles) {
        const normalizedRelPath = yield* validateSafeRelPath(
          file.relPath,
          "memoryFiles.relPath",
          ALLOWED_MEMORY_EXTENSIONS,
        );
        if (seenMemoryPaths.has(normalizedRelPath)) {
          return yield* new ProjectHubValidationError({
            field: "memoryFiles.relPath",
            reason: `duplicate memory file path '${normalizedRelPath}'`,
          });
        }
        seenMemoryPaths.add(normalizedRelPath);

        const bytes = new TextEncoder().encode(file.content);
        if (bytes.byteLength > MAX_MEMORY_FILE_BYTES) {
          return yield* new ProjectHubValidationError({
            field: `memoryFiles[${normalizedRelPath}].content`,
            reason: `exceeds maximum memory file size of ${MAX_MEMORY_FILE_BYTES} bytes`,
          });
        }
        if (bytes.byteLength !== file.byteSize) {
          return yield* new ProjectHubValidationError({
            field: `memoryFiles[${normalizedRelPath}].byteSize`,
            reason: `byteSize mismatch (declared ${file.byteSize}, actual ${bytes.byteLength})`,
          });
        }
        const actualSha256 = yield* sha256Bytes(bytes);
        if (actualSha256 !== file.sha256) {
          return yield* new ProjectHubValidationError({
            field: `memoryFiles[${normalizedRelPath}].sha256`,
            reason: "memory file checksum mismatch",
          });
        }
        preparedMemoryFiles.push({ file, normalizedRelPath });
      }

      const seenRevisionIds = new Set<string>();
      const preparedMemoryRevisions: Array<{
        readonly revision: ProjectHubBundleMemoryRevision;
        readonly normalizedRelPath: string;
      }> = [];
      for (const revision of payload.memoryRevisions) {
        if (seenRevisionIds.has(revision.id)) {
          return yield* new ProjectHubValidationError({
            field: "memoryRevisions.id",
            reason: `duplicate memory revision id '${revision.id}'`,
          });
        }
        seenRevisionIds.add(revision.id);
        const normalizedRelPath = yield* validateSafeRelPath(
          revision.relPath,
          "memoryRevisions.relPath",
          ALLOWED_MEMORY_EXTENSIONS,
        );
        preparedMemoryRevisions.push({ revision, normalizedRelPath });
      }

      const artifactIds = new Set<string>();
      const artifactSlugs = new Set<string>();
      for (const artifact of payload.artifacts) {
        if (!ARTIFACT_SLUG_PATTERN.test(artifact.slug)) {
          return yield* new ProjectHubValidationError({
            field: `artifacts[${artifact.id}].slug`,
            reason: "must match /^[a-z0-9][a-z0-9._-]{0,127}$/",
          });
        }
        if (
          artifact.id.includes("/") ||
          artifact.id.includes("\\") ||
          artifact.id.includes("\0") ||
          artifact.id === "." ||
          artifact.id === ".."
        ) {
          return yield* new ProjectHubValidationError({
            field: "artifacts.id",
            reason: "contains forbidden path characters",
          });
        }
        if (artifactIds.has(artifact.id)) {
          return yield* new ProjectHubValidationError({
            field: "artifacts.id",
            reason: `duplicate artifact id '${artifact.id}'`,
          });
        }
        if (artifactSlugs.has(artifact.slug)) {
          return yield* new ProjectHubValidationError({
            field: "artifacts.slug",
            reason: `duplicate artifact slug '${artifact.slug}'`,
          });
        }
        artifactIds.add(artifact.id);
        artifactSlugs.add(artifact.slug);
      }

      const seenVersionIds = new Set<string>();
      const seenArtifactVersionKeys = new Set<string>();
      const seenStoragePaths = new Set<string>();
      const preparedArtifactVersions: Array<{
        readonly version: ProjectHubBundleArtifactVersion;
        readonly normalizedStorageRelPath: string;
        readonly bytes: Uint8Array;
      }> = [];
      for (const version of payload.artifactVersions) {
        if (!artifactIds.has(version.artifactId)) {
          return yield* new ProjectHubValidationError({
            field: `artifactVersions[${version.id}].artifactId`,
            reason: `references unknown artifact '${version.artifactId}'`,
          });
        }
        if (seenVersionIds.has(version.id)) {
          return yield* new ProjectHubValidationError({
            field: "artifactVersions.id",
            reason: `duplicate artifact version id '${version.id}'`,
          });
        }
        seenVersionIds.add(version.id);

        const versionKey = `${version.artifactId}:${version.version}`;
        if (seenArtifactVersionKeys.has(versionKey)) {
          return yield* new ProjectHubValidationError({
            field: "artifactVersions.version",
            reason: `duplicate artifact version '${versionKey}'`,
          });
        }
        seenArtifactVersionKeys.add(versionKey);

        const normalizedStorageRelPath = yield* validateSafeRelPath(
          version.storageRelPath,
          `artifactVersions[${version.id}].storageRelPath`,
        );
        if (seenStoragePaths.has(normalizedStorageRelPath)) {
          return yield* new ProjectHubValidationError({
            field: "artifactVersions.storageRelPath",
            reason: `duplicate artifact blob path '${normalizedStorageRelPath}'`,
          });
        }
        seenStoragePaths.add(normalizedStorageRelPath);

        const bytes = yield* decodeArtifactBytes(
          version.contentEncoding,
          version.content,
          `artifactVersions[${version.id}].content`,
        );
        if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
          return yield* new ProjectHubValidationError({
            field: `artifactVersions[${version.id}].content`,
            reason: `exceeds maximum artifact size of ${MAX_ARTIFACT_BYTES} bytes`,
          });
        }
        if (bytes.byteLength !== version.byteSize) {
          return yield* new ProjectHubValidationError({
            field: `artifactVersions[${version.id}].byteSize`,
            reason: `byteSize mismatch (declared ${version.byteSize}, actual ${bytes.byteLength})`,
          });
        }
        const actualSha256 = yield* sha256Bytes(bytes);
        if (actualSha256 !== version.sha256) {
          return yield* new ProjectHubValidationError({
            field: `artifactVersions[${version.id}].sha256`,
            reason: "artifact blob checksum mismatch",
          });
        }
        preparedArtifactVersions.push({ version, normalizedStorageRelPath, bytes });
      }

      const channelIds = new Set<string>();
      const channelNames = new Set<string>();
      for (const channel of payload.channels) {
        if (!CHANNEL_NAME_PATTERN.test(channel.name)) {
          return yield* new ProjectHubValidationError({
            field: `channels[${channel.id}].name`,
            reason: "must match /^[a-z0-9][a-z0-9_-]{0,47}$/",
          });
        }
        if (channelIds.has(channel.id)) {
          return yield* new ProjectHubValidationError({
            field: "channels.id",
            reason: `duplicate channel id '${channel.id}'`,
          });
        }
        if (channelNames.has(channel.name)) {
          return yield* new ProjectHubValidationError({
            field: "channels.name",
            reason: `duplicate channel name '${channel.name}'`,
          });
        }
        channelIds.add(channel.id);
        channelNames.add(channel.name);
      }

      const taskIds = new Set<string>();
      const taskSeqs = new Set<number>();
      for (const task of payload.tasks) {
        if (!channelIds.has(task.channelId)) {
          return yield* new ProjectHubValidationError({
            field: `tasks[${task.id}].channelId`,
            reason: `references unknown channel '${task.channelId}'`,
          });
        }
        if (taskIds.has(task.id)) {
          return yield* new ProjectHubValidationError({
            field: "tasks.id",
            reason: `duplicate task id '${task.id}'`,
          });
        }
        if (taskSeqs.has(task.seq)) {
          return yield* new ProjectHubValidationError({
            field: "tasks.seq",
            reason: `duplicate task sequence '${task.seq}'`,
          });
        }
        taskIds.add(task.id);
        taskSeqs.add(task.seq);
      }

      const seenDeps = new Set<string>();
      for (const dep of payload.taskDeps) {
        if (!taskIds.has(dep.taskId) || !taskIds.has(dep.dependsOnTaskId)) {
          return yield* new ProjectHubValidationError({
            field: "taskDeps",
            reason: `dependency (${dep.taskId} -> ${dep.dependsOnTaskId}) references unknown task`,
          });
        }
        if (dep.taskId === dep.dependsOnTaskId) {
          return yield* new ProjectHubValidationError({
            field: "taskDeps",
            reason: `task '${dep.taskId}' cannot depend on itself`,
          });
        }
        const depKey = `${dep.taskId}:${dep.dependsOnTaskId}`;
        if (seenDeps.has(depKey)) {
          return yield* new ProjectHubValidationError({
            field: "taskDeps",
            reason: `duplicate task dependency '${depKey}'`,
          });
        }
        seenDeps.add(depKey);
      }

      const seenPostIds = new Set<string>();
      for (const post of payload.posts) {
        if (seenPostIds.has(post.id)) {
          return yield* new ProjectHubValidationError({
            field: "posts.id",
            reason: `duplicate post id '${post.id}'`,
          });
        }
        if (!channelIds.has(post.channelId)) {
          return yield* new ProjectHubValidationError({
            field: `posts[${post.id}].channelId`,
            reason: `references unknown channel '${post.channelId}'`,
          });
        }
        if (post.taskId !== null && !taskIds.has(post.taskId)) {
          return yield* new ProjectHubValidationError({
            field: `posts[${post.id}].taskId`,
            reason: `references unknown task '${post.taskId}'`,
          });
        }
        seenPostIds.add(post.id);
      }

      const seenTimerIds = new Set<string>();
      for (const timer of payload.timers) {
        if (seenTimerIds.has(timer.id)) {
          return yield* new ProjectHubValidationError({
            field: "timers.id",
            reason: `duplicate timer id '${timer.id}'`,
          });
        }
        yield* validateTimerSchedule(timer.schedule, `timers[${timer.id}].schedule`);
        seenTimerIds.add(timer.id);
      }

      return {
        bundle,
        preparedMemoryFiles,
        preparedMemoryRevisions,
        preparedArtifactVersions,
      };
    },
  );

  const importProjectHubBundle: ProjectHubTransferService["Service"]["importProjectHubBundle"] =
    Effect.fn("ProjectHubTransferService.importProjectHubBundle")(
      function* (targetProjectId, rawBundle, options) {
        if (targetProjectId.trim().length === 0 || targetProjectId.includes("\0")) {
          return yield* new ProjectHubValidationError({
            field: "targetProjectId",
            reason: "must be a non-empty project identifier",
          });
        }

        const overwrite = options?.overwrite === true;
        const { bundle, preparedMemoryFiles, preparedMemoryRevisions, preparedArtifactVersions } =
          yield* validateAndPrepareBundle(rawBundle);
        const { payload } = bundle;

        const existing = yield* configService.get(targetProjectId);
        if (existing !== null && !overwrite) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectHubConfig",
            id: targetProjectId,
            reason: "project hub already exists on destination (pass overwrite to replace)",
          });
        }

        const txUuid = yield* nextUuid();
        const projectsRoot = path.join(db.rootDir, "projects");
        const stagingDir = path.join(projectsRoot, `.import-staging-${txUuid}`);
        const stagingMemoryDir = path.join(stagingDir, "memory");
        const stagingArtifactsDir = path.join(stagingDir, "artifacts");
        const backupDir = path.join(projectsRoot, `.import-backup-${txUuid}`);
        const targetDir = db.projectDir(targetProjectId);

        let swapped = false;
        let backedUp = false;

        const cleanupOnFailure = Effect.gen(function* () {
          if (swapped) {
            yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
            if (backedUp) {
              yield* fs.rename(backupDir, targetDir).pipe(Effect.ignore);
            }
          }
          yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore);
        });

        const resolvedInitialCoordinatorThreadId: ThreadId | null =
          options?.coordinatorThreadId !== undefined
            ? options.coordinatorThreadId
            : options?.preserveCoordinatorThreadId === true
              ? payload.config.sourceCoordinatorThreadId
              : null;

        let resetClaimedTasks = 0;

        yield* Effect.gen(function* () {
          yield* fs
            .makeDirectory(stagingMemoryDir, { recursive: true })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "transfer.import.mkdirMemory", cause }),
              ),
            );
          yield* fs.makeDirectory(stagingArtifactsDir, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({
                  operation: "transfer.import.mkdirArtifacts",
                  cause,
                }),
            ),
          );

          for (const { file, normalizedRelPath } of preparedMemoryFiles) {
            const destPath = yield* resolveJailedPath(
              path,
              stagingMemoryDir,
              normalizedRelPath,
              "memoryFiles.relPath",
            );
            yield* fs
              .makeDirectory(path.dirname(destPath), { recursive: true })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "transfer.import.memoryDir", cause }),
                ),
              );
            yield* fs
              .writeFileString(destPath, file.content)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "transfer.import.writeMemory", cause }),
                ),
              );
          }

          for (const { normalizedStorageRelPath, bytes } of preparedArtifactVersions) {
            const destPath = yield* resolveJailedPath(
              path,
              stagingArtifactsDir,
              normalizedStorageRelPath,
              "artifactVersions.storageRelPath",
            );
            yield* fs
              .makeDirectory(path.dirname(destPath), { recursive: true })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "transfer.import.artifactDir", cause }),
                ),
              );
            yield* fs.writeFile(destPath, bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "transfer.import.writeArtifact",
                    cause,
                  }),
              ),
            );
          }

          const workerModelPreferencesJson =
            payload.config.workerModelPreferences.implementation === null &&
            payload.config.workerModelPreferences.review === null
              ? null
              : encodeJson(payload.config.workerModelPreferences);

          yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                const existingRows = yield* db.sql<{ readonly project_id: string }>`
                SELECT project_id FROM hub_projects WHERE project_id = ${targetProjectId}
              `;
                if (existingRows.length > 0) {
                  if (!overwrite) {
                    return yield* new ProjectHubConflictError({
                      entity: "ProjectHubConfig",
                      id: targetProjectId,
                      reason:
                        "project hub already exists on destination (pass overwrite to replace)",
                    });
                  }
                  yield* db.sql`
                  DELETE FROM hub_memory_fts WHERE project_id = ${targetProjectId}
                `;
                  yield* db.sql`
                  DELETE FROM hub_projects WHERE project_id = ${targetProjectId}
                `;
                } else {
                  yield* db.sql`
                  DELETE FROM hub_memory_fts WHERE project_id = ${targetProjectId}
                `;
                }

                yield* db.sql`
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
                  ${targetProjectId},
                  ${payload.config.enabled ? 1 : 0},
                  ${payload.config.goal},
                  ${resolvedInitialCoordinatorThreadId},
                  ${
                    payload.config.coordinatorModelSelection === null
                      ? null
                      : encodeJson(payload.config.coordinatorModelSelection)
                  },
                  ${workerModelPreferencesJson},
                  ${encodeJson(payload.config.attentionPolicy)},
                  ${encodeJson(payload.config.dreamConfig)},
                  ${payload.config.inboxCoalesceMs},
                  ${payload.config.createdAt},
                  ${payload.config.updatedAt}
                )
              `;

                for (const { file, normalizedRelPath } of preparedMemoryFiles) {
                  yield* db.sql`
                  INSERT INTO hub_memory_files (
                    project_id,
                    rel_path,
                    revision,
                    sha256,
                    byte_size,
                    summary,
                    pinned,
                    updated_by_thread_id,
                    updated_by_actor,
                    updated_at
                  ) VALUES (
                    ${targetProjectId},
                    ${normalizedRelPath},
                    ${file.revision},
                    ${file.sha256},
                    ${file.byteSize},
                    ${file.summary},
                    ${file.pinned ? 1 : 0},
                    ${file.updatedByThreadId},
                    ${file.updatedByActor},
                    ${file.updatedAt}
                  )
                `;
                  yield* db.sql`
                  INSERT INTO hub_memory_fts (project_id, rel_path, content)
                  VALUES (${targetProjectId}, ${normalizedRelPath}, ${file.content})
                `;
                }

                for (const { revision, normalizedRelPath } of preparedMemoryRevisions) {
                  yield* db.sql`
                  INSERT INTO hub_memory_revisions (
                    id,
                    project_id,
                    rel_path,
                    revision,
                    content,
                    reason,
                    actor_thread_id,
                    actor_kind,
                    created_at
                  ) VALUES (
                    ${revision.id},
                    ${targetProjectId},
                    ${normalizedRelPath},
                    ${revision.revision},
                    ${revision.content},
                    ${revision.reason},
                    ${revision.actorThreadId},
                    ${revision.actorKind},
                    ${revision.createdAt}
                  )
                `;
                }

                for (const artifact of payload.artifacts) {
                  yield* db.sql`
                  INSERT INTO hub_artifacts (
                    id,
                    project_id,
                    slug,
                    title,
                    kind,
                    mime_type,
                    summary,
                    tags_json,
                    pinned,
                    current_version,
                    source_thread_id,
                    source_run_id,
                    source_path,
                    created_at,
                    updated_at,
                    archived_at
                  ) VALUES (
                    ${artifact.id},
                    ${targetProjectId},
                    ${artifact.slug},
                    ${artifact.title},
                    ${artifact.kind},
                    ${artifact.mimeType},
                    ${artifact.summary},
                    ${encodeJson(artifact.tags)},
                    ${artifact.pinned ? 1 : 0},
                    ${artifact.currentVersion},
                    ${artifact.sourceThreadId},
                    ${artifact.sourceRunId},
                    ${artifact.sourcePath},
                    ${artifact.createdAt},
                    ${artifact.updatedAt},
                    ${artifact.archivedAt}
                  )
                `;
                }

                for (const { version, normalizedStorageRelPath } of preparedArtifactVersions) {
                  yield* db.sql`
                  INSERT INTO hub_artifact_versions (
                    id,
                    artifact_id,
                    version,
                    sha256,
                    byte_size,
                    storage_rel_path,
                    change_note,
                    created_by_thread_id,
                    created_by_run_id,
                    created_at
                  ) VALUES (
                    ${version.id},
                    ${version.artifactId},
                    ${version.version},
                    ${version.sha256},
                    ${version.byteSize},
                    ${normalizedStorageRelPath},
                    ${version.changeNote},
                    ${version.createdByThreadId},
                    ${version.createdByRunId},
                    ${version.createdAt}
                  )
                `;
                }

                for (const channel of payload.channels) {
                  yield* db.sql`
                  INSERT INTO hub_channels (
                    id,
                    project_id,
                    name,
                    description,
                    created_at
                  ) VALUES (
                    ${channel.id},
                    ${targetProjectId},
                    ${channel.name},
                    ${channel.description},
                    ${channel.createdAt}
                  )
                `;
                }

                resetClaimedTasks = 0;
                for (const task of payload.tasks) {
                  const isClaimed = task.status === "claimed";
                  if (isClaimed) resetClaimedTasks += 1;
                  const importedStatus = isClaimed ? "ready" : task.status;
                  const importedClaimedBy = isClaimed ? null : task.claimedByThreadId;
                  const importedLeaseExpiresAt = isClaimed ? null : task.leaseExpiresAt;

                  yield* db.sql`
                  INSERT INTO hub_tasks (
                    id,
                    project_id,
                    channel_id,
                    seq,
                    title,
                    description,
                    status,
                    priority,
                    labels_json,
                    claimed_by_thread_id,
                    lease_token,
                    lease_expires_at,
                    result_summary,
                    result_artifact_ids_json,
                    linked_pr_url,
                    linked_branch,
                    created_by_thread_id,
                    created_at,
                    updated_at,
                    completed_at
                  ) VALUES (
                    ${task.id},
                    ${targetProjectId},
                    ${task.channelId},
                    ${task.seq},
                    ${task.title},
                    ${task.description},
                    ${importedStatus},
                    ${task.priority},
                    ${encodeJson(task.labels)},
                    ${importedClaimedBy},
                    NULL,
                    ${importedLeaseExpiresAt},
                    ${task.resultSummary},
                    ${encodeJson(task.resultArtifactIds)},
                    ${task.linkedPrUrl},
                    ${task.linkedBranch},
                    ${task.createdByThreadId},
                    ${task.createdAt},
                    ${task.updatedAt},
                    ${task.completedAt}
                  )
                `;
                }

                for (const dep of payload.taskDeps) {
                  yield* db.sql`
                  INSERT INTO hub_task_deps (task_id, depends_on_task_id)
                  VALUES (${dep.taskId}, ${dep.dependsOnTaskId})
                `;
                }

                for (const post of payload.posts) {
                  yield* db.sql`
                  INSERT INTO hub_posts (
                    id,
                    project_id,
                    channel_id,
                    task_id,
                    author_kind,
                    author_thread_id,
                    author_label,
                    kind,
                    body,
                    artifact_ids_json,
                    mentions_json,
                    created_at
                  ) VALUES (
                    ${post.id},
                    ${targetProjectId},
                    ${post.channelId},
                    ${post.taskId},
                    ${post.authorKind},
                    ${post.authorThreadId},
                    ${post.authorLabel},
                    ${post.kind},
                    ${post.body},
                    ${encodeJson(post.artifactIds)},
                    ${encodeJson(post.mentions)},
                    ${post.createdAt}
                  )
                `;
                }

                for (const timer of payload.timers) {
                  yield* db.sql`
                  INSERT INTO hub_timers (
                    id,
                    project_id,
                    kind,
                    title,
                    prompt_hint,
                    schedule_json,
                    cancel_on_event_key,
                    enabled,
                    next_fire_at,
                    last_fired_at,
                    created_by_thread_id,
                    created_at,
                    updated_at
                  ) VALUES (
                    ${timer.id},
                    ${targetProjectId},
                    ${timer.kind},
                    ${timer.title},
                    ${timer.promptHint},
                    ${encodeJson(timer.schedule)},
                    ${timer.cancelOnEventKey},
                    ${timer.enabled ? 1 : 0},
                    ${timer.nextFireAt},
                    ${timer.lastFiredAt},
                    ${timer.createdByThreadId},
                    ${timer.createdAt},
                    ${timer.updatedAt}
                  )
                `;
                }

                // Swap staged directory into place only after all SQLite writes succeed.
                const targetExists = yield* fs
                  .exists(targetDir)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({ operation: "transfer.import.exists", cause }),
                    ),
                  );
                if (targetExists) {
                  yield* fs.rename(targetDir, backupDir).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({
                          operation: "transfer.import.backup",
                          cause,
                        }),
                    ),
                  );
                  backedUp = true;
                }
                yield* fs
                  .rename(stagingDir, targetDir)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({ operation: "transfer.import.swap", cause }),
                    ),
                  );
                swapped = true;
              }),
            )
            .pipe(
              Effect.mapError((cause) => {
                if (
                  isProjectHubConflictError(cause) ||
                  isProjectHubValidationError(cause) ||
                  isProjectHubStorageError(cause)
                ) {
                  return cause;
                }
                if (isUniqueConstraintError(cause)) {
                  return new ProjectHubConflictError({
                    entity: "ProjectHubBundle",
                    id: targetProjectId,
                    reason:
                      "one or more record IDs in this bundle already belong to another project in this Project Hub database",
                  });
                }
                return new ProjectHubStorageError({ operation: "transfer.import.tx", cause });
              }),
            );
        }).pipe(Effect.onError(() => cleanupOnFailure));

        if (backedUp) {
          yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(Effect.ignore);
        }

        let finalCoordinatorThreadId = resolvedInitialCoordinatorThreadId;
        if (
          finalCoordinatorThreadId === null &&
          options?.createCoordinatorThread === true &&
          Option.isSome(threadLaunchOpt)
        ) {
          const modelSelection = yield* pickDefaultModelSelection(
            targetProjectId,
            payload.config.coordinatorModelSelection,
          );
          if (modelSelection !== null) {
            const launched = yield* threadLaunchOpt.value
              .launch({
                commandId: CommandId.make(yield* nextUuid()),
                projectId: targetProjectId,
                title: "Project Coordinator",
                titleRenamed: true,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "user",
                creationSource: "server",
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (launched !== null) {
              finalCoordinatorThreadId = launched.threadId;
              yield* configService
                .updateExisting({
                  projectId: targetProjectId,
                  coordinatorThreadId: finalCoordinatorThreadId,
                })
                .pipe(Effect.ignore);
            }
          }
        }

        yield* Effect.all([
          configService.notifyChange({ projectId: targetProjectId, area: "config" }),
          configService.notifyChange({ projectId: targetProjectId, area: "memory" }),
          configService.notifyChange({ projectId: targetProjectId, area: "artifacts" }),
          configService.notifyChange({ projectId: targetProjectId, area: "board" }),
          configService.notifyChange({ projectId: targetProjectId, area: "timers" }),
        ]);

        return {
          sourceProjectId: bundle.sourceProjectId,
          targetProjectId,
          bundleSha256: bundle.bundleSha256,
          coordinatorThreadId: finalCoordinatorThreadId,
          memoryFileCount: preparedMemoryFiles.length,
          memoryRevisionCount: preparedMemoryRevisions.length,
          artifactCount: payload.artifacts.length,
          artifactVersionCount: preparedArtifactVersions.length,
          channelCount: payload.channels.length,
          taskCount: payload.tasks.length,
          taskDepCount: payload.taskDeps.length,
          postCount: payload.posts.length,
          timerCount: payload.timers.length,
          resetClaimedTasks,
        } satisfies ProjectHubImportSummary;
      },
    );

  const exportProjectHubBundleToFile: ProjectHubTransferService["Service"]["exportProjectHubBundleToFile"] =
    Effect.fn("ProjectHubTransferService.exportProjectHubBundleToFile")(
      function* (projectId, outFile) {
        const resolvedOutFile = path.resolve(outFile);
        const bundle = yield* exportProjectHubBundle(projectId);
        const encoded = yield* encodeBundlePrettyJson(bundle).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.exportFile.encode", cause }),
          ),
        );
        const serialized = `${encoded}\n`;
        const byteSize = Buffer.byteLength(serialized, "utf8");
        const tempFile = path.join(
          path.dirname(resolvedOutFile),
          `.${path.basename(resolvedOutFile)}.tmp-${yield* nextUuid()}`,
        );

        yield* fs
          .makeDirectory(path.dirname(resolvedOutFile), { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "transfer.exportFile.mkdir", cause }),
            ),
          );

        yield* Effect.gen(function* () {
          yield* fs
            .writeFileString(tempFile, serialized)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "transfer.exportFile.write", cause }),
              ),
            );
          yield* fs
            .rename(tempFile, resolvedOutFile)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "transfer.exportFile.rename", cause }),
              ),
            );
        }).pipe(Effect.onError(() => fs.remove(tempFile, { force: true }).pipe(Effect.ignore)));

        return { outFile: resolvedOutFile, bundle, byteSize };
      },
    );

  const importProjectHubBundleFromFile: ProjectHubTransferService["Service"]["importProjectHubBundleFromFile"] =
    Effect.fn("ProjectHubTransferService.importProjectHubBundleFromFile")(
      function* (targetProjectId, inFile, options) {
        const resolvedInFile = path.resolve(inFile);
        const exists = yield* fs
          .exists(resolvedInFile)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "transfer.importFile.exists", cause }),
            ),
          );
        if (!exists) {
          return yield* new ProjectHubNotFoundError({
            entity: "ProjectHubBundleFile",
            id: resolvedInFile,
          });
        }
        const rawText = yield* fs
          .readFileString(resolvedInFile)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "transfer.importFile.read", cause }),
            ),
          );
        const parsed = yield* decodeUnknownJsonString(rawText).pipe(
          Effect.mapError(
            () =>
              new ProjectHubValidationError({
                field: "bundleFile",
                reason: "file is not valid JSON",
              }),
          ),
        );
        return yield* importProjectHubBundle(targetProjectId, parsed, options);
      },
    );

  return ProjectHubTransferService.of({
    exportProjectHubBundle,
    importProjectHubBundle,
    exportProjectHubBundleToFile,
    importProjectHubBundleFromFile,
  });
});

export const layer = Layer.effect(ProjectHubTransferService, make);
