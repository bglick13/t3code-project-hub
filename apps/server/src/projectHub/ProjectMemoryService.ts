import {
  type ProjectId,
  type ProjectMemoryActorKind,
  type ProjectMemoryFile,
  type ProjectMemoryFileMeta,
  type ProjectMemoryRevision,
  type ProjectMemorySearchHit,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { makeSha256Hasher, makeUuidGenerator, nowIso } from "./projectHubUtils.ts";

const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const ALLOWED_EXTENSIONS = new Set([".md", ".txt", ".json"]);

interface MemoryFileRow {
  readonly project_id: string;
  readonly rel_path: string;
  readonly revision: number;
  readonly sha256: string;
  readonly byte_size: number;
  readonly summary: string;
  readonly pinned: number;
  readonly updated_by_thread_id: string | null;
  readonly updated_by_actor: ProjectMemoryActorKind;
  readonly updated_at: string;
}

interface MemoryRevisionRow {
  readonly id: string;
  readonly project_id: string;
  readonly rel_path: string;
  readonly revision: number;
  readonly content: string;
  readonly summary: string | null;
  readonly pinned: number | null;
  readonly reason: string;
  readonly actor_thread_id: string | null;
  readonly actor_kind: ProjectMemoryActorKind;
  readonly created_at: string;
}

export type ProjectMemoryWriteResult = ProjectMemoryFile & {
  readonly revisionId: string;
};

export interface ProjectMemoryRemoveResult {
  readonly relPath: string;
  readonly previousRevision: number | null;
  readonly removed: boolean;
}

export interface ProjectMemoryLockedAccess {
  readonly list: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ProjectMemoryFileMeta>, ProjectHubStorageError>;
  readonly read: (
    projectId: ProjectId,
    relPath: string,
  ) => Effect.Effect<
    ProjectMemoryFile,
    ProjectHubValidationError | ProjectHubNotFoundError | ProjectHubStorageError
  >;
  readonly write: (input: {
    readonly projectId: ProjectId;
    readonly relPath: string;
    readonly content: string;
    readonly summary?: string | undefined;
    readonly pinned?: boolean | undefined;
    readonly expectedRevision?: number | undefined;
    readonly reason?: string | undefined;
    readonly actorThreadId?: ThreadId | null | undefined;
    readonly actorKind: ProjectMemoryActorKind;
  }) => Effect.Effect<
    ProjectMemoryWriteResult,
    ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
  >;
  readonly revert: (input: {
    readonly projectId: ProjectId;
    readonly relPath: string;
    readonly targetRevision: number;
    readonly expectedRevision?: number | undefined;
    readonly reason?: string | undefined;
    readonly actorThreadId?: ThreadId | null | undefined;
    readonly actorKind: ProjectMemoryActorKind;
  }) => Effect.Effect<
    ProjectMemoryWriteResult,
    | ProjectHubValidationError
    | ProjectHubNotFoundError
    | ProjectHubConflictError
    | ProjectHubStorageError
  >;
  readonly remove: (input: {
    readonly projectId: ProjectId;
    readonly relPath: string;
    readonly expectedRevision?: number | undefined;
  }) => Effect.Effect<
    ProjectMemoryRemoveResult,
    ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
  >;
}

interface MemorySearchRow {
  readonly rel_path: string;
  readonly snippet: string;
  readonly revision: number;
  readonly updated_at: string;
}

const decodeMeta = (row: MemoryFileRow): ProjectMemoryFileMeta => ({
  projectId: row.project_id as ProjectId,
  relPath: row.rel_path,
  revision: Number(row.revision),
  sha256: row.sha256,
  byteSize: Number(row.byte_size),
  summary: row.summary,
  pinned: row.pinned === 1,
  updatedByThreadId: row.updated_by_thread_id as ThreadId | null,
  updatedByActor: row.updated_by_actor,
  updatedAt: row.updated_at,
});

const decodeRevision = (row: MemoryRevisionRow): ProjectMemoryRevision => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  relPath: row.rel_path,
  revision: Number(row.revision),
  content: row.content,
  reason: row.reason,
  actorThreadId: row.actor_thread_id as ThreadId | null,
  actorKind: row.actor_kind,
  createdAt: row.created_at,
});

export const normalizeMemoryRelPath = (
  raw: string,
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
        field: "relPath",
        reason: "must be a clean relative path without leading slashes or backslashes",
      }),
    );
  }
  const segments = trimmed.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    return Effect.fail(
      new ProjectHubValidationError({ field: "relPath", reason: "must not be empty" }),
    );
  }
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "relPath",
          reason: "must not contain dot segments or hidden paths",
        }),
      );
    }
  }
  const normalized = segments.join("/");
  const dotIdx = normalized.lastIndexOf(".");
  const ext = dotIdx === -1 ? "" : normalized.slice(dotIdx).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "relPath",
        reason: "only .md, .txt, and .json memory files are allowed",
      }),
    );
  }
  return Effect.succeed(normalized);
};

const deriveSummary = (content: string): string => {
  for (const line of content.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, "").trim();
    if (clean.length > 0) {
      return clean.slice(0, 160);
    }
  }
  return "";
};

const toFtsQuery = (raw: string): string | null => {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/["'*^()]/g, "").trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"`).join(" AND ");
};

export class ProjectMemoryService extends Context.Service<
  ProjectMemoryService,
  {
    readonly seedDefaults: (
      projectId: ProjectId,
      goal?: string,
    ) => Effect.Effect<
      void,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectMemoryFileMeta>, ProjectHubStorageError>;
    readonly read: (
      projectId: ProjectId,
      relPath: string,
    ) => Effect.Effect<
      ProjectMemoryFile,
      ProjectHubValidationError | ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly write: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly content: string;
      readonly summary?: string | undefined;
      readonly pinned?: boolean | undefined;
      readonly expectedRevision?: number | undefined;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly append: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly text: string;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly search: (
      projectId: ProjectId,
      query: string,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectMemorySearchHit>, ProjectHubStorageError>;
    readonly history: (
      projectId: ProjectId,
      relPath: string,
      limit?: number | undefined,
    ) => Effect.Effect<
      ReadonlyArray<ProjectMemoryRevision>,
      ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly revert: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly targetRevision: number;
      readonly expectedRevision?: number | undefined;
      readonly reason?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorKind: ProjectMemoryActorKind;
    }) => Effect.Effect<
      ProjectMemoryWriteResult,
      | ProjectHubValidationError
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly remove: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly expectedRevision?: number | undefined;
    }) => Effect.Effect<
      ProjectMemoryRemoveResult,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly withWriteLock: <A, E, R>(
      fn: (memory: ProjectMemoryLockedAccess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/projectHub/ProjectMemoryService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;
  const writeMutex = Semaphore.makeUnsafe(1);

  const list: ProjectMemoryService["Service"]["list"] = Effect.fn("ProjectMemoryService.list")(
    function* (projectId) {
      const rows = yield* db.sql<MemoryFileRow>`
        SELECT * FROM hub_memory_files
        WHERE project_id = ${projectId}
        ORDER BY pinned DESC, rel_path ASC
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.list", cause })),
      );
      return rows.map(decodeMeta);
    },
  );

  const read: ProjectMemoryService["Service"]["read"] = Effect.fn("ProjectMemoryService.read")(
    function* (projectId, rawRelPath) {
      const relPath = yield* normalizeMemoryRelPath(rawRelPath);
      const rows = yield* db.sql<MemoryFileRow>`
        SELECT * FROM hub_memory_files
        WHERE project_id = ${projectId} AND rel_path = ${relPath}
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.read", cause })),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* new ProjectHubNotFoundError({ entity: "MemoryFile", id: relPath });
      }
      const absPath = path.join(db.memoryDir(projectId), relPath);
      const content = yield* fs
        .readFileString(absPath)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "memory.readFile", cause }),
          ),
        );
      return {
        ...decodeMeta(row),
        content,
      };
    },
  );

  const writeUnlocked = Effect.fn("ProjectMemoryService.writeUnlocked")(function* (
    input: Parameters<ProjectMemoryService["Service"]["write"]>[0],
  ) {
    const relPath = yield* normalizeMemoryRelPath(input.relPath);
    const byteSize = Buffer.byteLength(input.content, "utf8");
    if (byteSize > MAX_MEMORY_FILE_BYTES) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: `exceeds maximum memory file size of ${MAX_MEMORY_FILE_BYTES} bytes`,
      });
    }

    const [existingRows, maxRevisionRows] = yield* Effect.all([
      db.sql<MemoryFileRow>`
        SELECT * FROM hub_memory_files
        WHERE project_id = ${input.projectId} AND LOWER(rel_path) = LOWER(${relPath})
      `,
      db.sql<{ readonly max_revision: number | null }>`
        SELECT MAX(revision) AS max_revision FROM hub_memory_revisions
        WHERE project_id = ${input.projectId} AND LOWER(rel_path) = LOWER(${relPath})
      `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.write.lookup", cause }),
      ),
    );
    const caseCollision = existingRows.find((row) => row.rel_path !== relPath);
    if (caseCollision !== undefined) {
      return yield* new ProjectHubConflictError({
        entity: "MemoryFile",
        id: relPath,
        reason: `path '${relPath}' collides case-insensitively with existing file '${caseCollision.rel_path}'`,
      });
    }
    const existing = existingRows.find((row) => row.rel_path === relPath);

    if (input.expectedRevision !== undefined) {
      const currentRevision = existing === undefined ? 0 : Number(existing.revision);
      if (currentRevision !== input.expectedRevision) {
        return yield* new ProjectHubConflictError({
          entity: "MemoryFile",
          id: relPath,
          reason: `expected revision ${input.expectedRevision}, found ${currentRevision}`,
        });
      }
    }

    // Revisions are strictly monotonic per (project_id, rel_path) even across delete + recreate.
    const highestPriorRevision = Math.max(
      existing === undefined ? 0 : Number(existing.revision),
      Number(maxRevisionRows[0]?.max_revision ?? 0),
    );
    const nextRevision = highestPriorRevision + 1;
    const hash = yield* sha256Hex(input.content);
    const summary = input.summary ?? (existing?.summary || deriveSummary(input.content));
    const pinned = input.pinned ?? (existing === undefined ? false : existing.pinned === 1);
    const now = yield* nowIso;
    const revisionId = yield* nextUuid();
    const actorThreadId = input.actorThreadId ?? null;
    const reason = input.reason ?? "";

    const absPath = path.join(db.memoryDir(input.projectId), relPath);
    const dirPath = path.dirname(absPath);
    const tempPath = path.join(dirPath, `.${path.basename(absPath)}.tmp-${revisionId}`);
    let tempCreated = false;
    let renamed = false;

    yield* Effect.gen(function* () {
      yield* fs
        .makeDirectory(dirPath, { recursive: true })
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "memory.mkdir", cause }),
          ),
        );
      tempCreated = true;
      yield* fs
        .writeFileString(tempPath, input.content)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "memory.stageFile", cause }),
          ),
        );

      // Commit DB metadata/revisions before atomically renaming the staged file into place so
      // a DB failure or interrupt never mutates the live file on disk.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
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
                    ${input.projectId},
                    ${relPath},
                    ${nextRevision},
                    ${hash},
                    ${byteSize},
                    ${summary},
                    ${pinned ? 1 : 0},
                    ${actorThreadId},
                    ${input.actorKind},
                    ${now}
                  )
                  ON CONFLICT(project_id, rel_path) DO UPDATE SET
                    revision = excluded.revision,
                    sha256 = excluded.sha256,
                    byte_size = excluded.byte_size,
                    summary = excluded.summary,
                    pinned = excluded.pinned,
                    updated_by_thread_id = excluded.updated_by_thread_id,
                    updated_by_actor = excluded.updated_by_actor,
                    updated_at = excluded.updated_at
                `;

                yield* db.sql`
                  INSERT INTO hub_memory_revisions (
                    id,
                    project_id,
                    rel_path,
                    revision,
                    content,
                    summary,
                    pinned,
                    reason,
                    actor_thread_id,
                    actor_kind,
                    created_at
                  ) VALUES (
                    ${revisionId},
                    ${input.projectId},
                    ${relPath},
                    ${nextRevision},
                    ${input.content},
                    ${summary},
                    ${pinned ? 1 : 0},
                    ${reason},
                    ${actorThreadId},
                    ${input.actorKind},
                    ${now}
                  )
                `;

                yield* db.sql`
                  DELETE FROM hub_memory_fts
                  WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
                `;
                yield* db.sql`
                  INSERT INTO hub_memory_fts (project_id, rel_path, content)
                  VALUES (${input.projectId}, ${relPath}, ${input.content})
                `;
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.writeTx", cause }),
              ),
            );

          yield* fs
            .rename(tempPath, absPath)
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "memory.commitFile", cause }),
              ),
            );
          renamed = true;
        }),
      );
    }).pipe(
      Effect.onExit(() =>
        tempCreated && !renamed
          ? fs.remove(tempPath, { force: true }).pipe(Effect.ignore)
          : Effect.void,
      ),
    );

    yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });

    return {
      projectId: input.projectId,
      relPath,
      revision: nextRevision,
      revisionId,
      sha256: hash,
      byteSize,
      summary,
      pinned,
      updatedByThreadId: actorThreadId,
      updatedByActor: input.actorKind,
      updatedAt: now,
      content: input.content,
    } satisfies ProjectMemoryWriteResult;
  });

  const write: ProjectMemoryService["Service"]["write"] = Effect.fn("ProjectMemoryService.write")(
    function* (input) {
      return yield* writeMutex.withPermits(1)(writeUnlocked(input));
    },
  );

  const append: ProjectMemoryService["Service"]["append"] = Effect.fn(
    "ProjectMemoryService.append",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* read(input.projectId, input.relPath).pipe(
          Effect.catchTags({
            ProjectHubNotFoundError: () => Effect.succeed(null),
          }),
        );
        const separator =
          existing === null || existing.content.length === 0
            ? ""
            : existing.content.endsWith("\n")
              ? "\n"
              : "\n\n";
        const nextContent = `${existing?.content ?? ""}${separator}${input.text}`;
        return yield* writeUnlocked({
          projectId: input.projectId,
          relPath: input.relPath,
          content: nextContent,
          ...(existing === null ? {} : { expectedRevision: existing.revision }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
          actorKind: input.actorKind,
        });
      }),
    );
  });

  const search: ProjectMemoryService["Service"]["search"] = Effect.fn(
    "ProjectMemoryService.search",
  )(function* (projectId, query, limit = 20) {
    const ftsQuery = toFtsQuery(query);
    if (ftsQuery === null) return [];
    const safeLimit = Math.max(1, Math.min(limit, 50));

    const runLikeFallback = () =>
      db.sql<MemorySearchRow>`
        SELECT
          f.rel_path,
          substr(fts.content, 1, 240) AS snippet,
          f.revision,
          f.updated_at
        FROM hub_memory_fts fts
        INNER JOIN hub_memory_files f
          ON f.project_id = fts.project_id AND f.rel_path = fts.rel_path
        WHERE fts.project_id = ${projectId}
          AND lower(fts.content) LIKE ${`%${query.trim().toLowerCase()}%`}
        ORDER BY f.updated_at DESC
        LIMIT ${safeLimit}
      `;

    const rows = yield* db.sql<MemorySearchRow>`
      SELECT
        f.rel_path,
        snippet(hub_memory_fts, 2, '[', ']', '...', 24) AS snippet,
        f.revision,
        f.updated_at
      FROM hub_memory_fts
      INNER JOIN hub_memory_files f
        ON f.project_id = hub_memory_fts.project_id AND f.rel_path = hub_memory_fts.rel_path
      WHERE hub_memory_fts.project_id = ${projectId}
        AND hub_memory_fts MATCH ${ftsQuery}
      ORDER BY bm25(hub_memory_fts)
      LIMIT ${safeLimit}
    `.pipe(
      Effect.catch(() => runLikeFallback()),
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.search", cause })),
    );

    return rows.map((row): ProjectMemorySearchHit => ({
      relPath: row.rel_path,
      snippet: row.snippet,
      revision: Number(row.revision),
      updatedAt: row.updated_at,
    }));
  });

  const history: ProjectMemoryService["Service"]["history"] = Effect.fn(
    "ProjectMemoryService.history",
  )(function* (projectId, rawRelPath, limit = 25) {
    const relPath = yield* normalizeMemoryRelPath(rawRelPath);
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = yield* db.sql<MemoryRevisionRow>`
      SELECT * FROM hub_memory_revisions
      WHERE project_id = ${projectId} AND rel_path = ${relPath}
      ORDER BY revision DESC
      LIMIT ${safeLimit}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.history", cause }),
      ),
    );
    return rows.map(decodeRevision);
  });

  const revertUnlocked = Effect.fn("ProjectMemoryService.revertUnlocked")(function* (
    input: Parameters<ProjectMemoryService["Service"]["revert"]>[0],
  ) {
    const relPath = yield* normalizeMemoryRelPath(input.relPath);
    const rows = yield* db.sql<MemoryRevisionRow>`
      SELECT * FROM hub_memory_revisions
      WHERE project_id = ${input.projectId}
        AND rel_path = ${relPath}
        AND revision = ${input.targetRevision}
      ORDER BY created_at DESC
      LIMIT 1
    `.pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "memory.revert", cause })),
    );
    const target = rows[0];
    if (target === undefined) {
      return yield* new ProjectHubNotFoundError({
        entity: "MemoryRevision",
        id: `${relPath}@${input.targetRevision}`,
      });
    }
    return yield* writeUnlocked({
      projectId: input.projectId,
      relPath,
      content: target.content,
      ...(target.summary === null ? {} : { summary: target.summary }),
      ...(target.pinned === null ? {} : { pinned: target.pinned === 1 }),
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      reason: input.reason ?? `Reverted to revision ${input.targetRevision}`,
      ...(input.actorThreadId === undefined ? {} : { actorThreadId: input.actorThreadId }),
      actorKind: input.actorKind,
    });
  });

  const revert: ProjectMemoryService["Service"]["revert"] = Effect.fn(
    "ProjectMemoryService.revert",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(revertUnlocked(input));
  });

  const removeUnlocked = Effect.fn("ProjectMemoryService.removeUnlocked")(function* (
    input: Parameters<ProjectMemoryService["Service"]["remove"]>[0],
  ) {
    const relPath = yield* normalizeMemoryRelPath(input.relPath);
    const existingRows = yield* db.sql<MemoryFileRow>`
      SELECT * FROM hub_memory_files
      WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "memory.remove.lookup", cause }),
      ),
    );
    const existing = existingRows[0];
    const currentRevision = existing === undefined ? 0 : Number(existing.revision);
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      return yield* new ProjectHubConflictError({
        entity: "MemoryFile",
        id: relPath,
        reason: `expected revision ${input.expectedRevision}, found ${currentRevision}`,
      });
    }
    if (existing === undefined) {
      return {
        relPath,
        previousRevision: null,
        removed: false,
      } satisfies ProjectMemoryRemoveResult;
    }

    const absPath = path.join(db.memoryDir(input.projectId), relPath);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.sql`
                DELETE FROM hub_memory_files
                WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
              `;
              yield* db.sql`
                DELETE FROM hub_memory_fts
                WHERE project_id = ${input.projectId} AND rel_path = ${relPath}
              `;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "memory.removeTx", cause }),
            ),
          );
        yield* fs
          .remove(absPath, { force: true })
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "memory.removeFile", cause }),
            ),
          );
      }),
    );
    yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
    return {
      relPath,
      previousRevision: Number(existing.revision),
      removed: true,
    } satisfies ProjectMemoryRemoveResult;
  });

  const remove: ProjectMemoryService["Service"]["remove"] = Effect.fn(
    "ProjectMemoryService.remove",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(removeUnlocked(input));
  });

  const lockedAccess: ProjectMemoryLockedAccess = {
    list,
    read,
    write: writeUnlocked,
    revert: revertUnlocked,
    remove: removeUnlocked,
  };

  const withWriteLock: ProjectMemoryService["Service"]["withWriteLock"] = (fn) =>
    writeMutex.withPermits(1)(fn(lockedAccess));

  const seedDefaults: ProjectMemoryService["Service"]["seedDefaults"] = Effect.fn(
    "ProjectMemoryService.seedDefaults",
  )(function* (projectId, goal) {
    const existing = yield* list(projectId);
    const names = new Set(existing.map((file) => file.relPath));

    if (!names.has("INSTRUCTIONS.md")) {
      yield* write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: [
          "# Project Instructions",
          "",
          goal && goal.trim().length > 0
            ? `## Goal\n${goal.trim()}`
            : "## Goal\nDescribe the overarching project mission, invariants, and conventions here.",
          "",
          "## Operating Rules",
          "- Keep `MEMORY.md` concise (pointer index to topic files and decisions).",
          "- Record architectural decisions in `decisions.md` with rationale.",
          "- Publish reusable specs, plans, and dashboards to the Project Artifacts library.",
          "- Coordinate parallel work through Project Board tasks and claims.",
          "",
        ].join("\n"),
        summary: "Static project mission and operating rules",
        pinned: true,
        reason: "Initial Project Hub seed",
        actorKind: "system",
      });
    }

    if (!names.has("MEMORY.md")) {
      yield* write({
        projectId,
        relPath: "MEMORY.md",
        content: [
          "# Project Memory Index",
          "",
          "Keep this file lean so it stays prompt-cache friendly across threads. Link to deeper topic files under `topics/`.",
          "",
          "## Key Files",
          "- `INSTRUCTIONS.md`: Project mission & standing rules",
          "- `decisions.md`: Recorded architectural & product decisions",
          "",
          "## Current Focus",
          goal && goal.trim().length > 0 ? `- ${goal.trim()}` : "- Project initialized.",
          "",
        ].join("\n"),
        summary: "Compact pointer index to project knowledge",
        pinned: true,
        reason: "Initial Project Hub seed",
        actorKind: "system",
      });
    }

    if (!names.has("decisions.md")) {
      yield* write({
        projectId,
        relPath: "decisions.md",
        content:
          "# Architectural & Product Decisions\n\nRecord durable decisions with date and rationale.\n",
        summary: "Chronological architectural decision log",
        pinned: false,
        reason: "Initial Project Hub seed",
        actorKind: "system",
      });
    }
  });

  return ProjectMemoryService.of({
    seedDefaults,
    list,
    read,
    write,
    append,
    search,
    history,
    revert,
    remove,
    withWriteLock,
  });
});

export const layer = Layer.effect(ProjectMemoryService, make);
