import {
  type ProjectArtifactContent,
  type ProjectArtifactKind,
  type ProjectArtifactMeta,
  type ProjectArtifactVersion,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import {
  decodeJson,
  encodeJson,
  makeSha256Hasher,
  makeUuidGenerator,
  nowIso,
} from "./projectHubUtils.ts";

const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/]|[\w-]-)(?:\d+(?:\.\d+)?|\.\d+)[sld]?v(?:h|b|max)(?![\w-])/i;

const DEFAULT_MIME_BY_KIND: Record<ProjectArtifactKind, string> = {
  markdown: "text/markdown",
  html: "text/html",
  json: "application/json",
  code_ref: "text/plain",
  image: "application/octet-stream",
  file_ref: "text/plain",
};

export const EXT_BY_KIND: Record<ProjectArtifactKind, string> = {
  markdown: "md",
  html: "html",
  json: "json",
  code_ref: "txt",
  image: "bin",
  file_ref: "txt",
};

interface ArtifactRow {
  readonly id: string;
  readonly project_id: string;
  readonly slug: string;
  readonly title: string;
  readonly kind: ProjectArtifactKind;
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

const decodeArtifact = (row: ArtifactRow): ProjectArtifactMeta => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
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
});

const decodeVersion = (row: ArtifactVersionRow): ProjectArtifactVersion => ({
  id: row.id,
  artifactId: row.artifact_id,
  version: Number(row.version),
  sha256: row.sha256,
  byteSize: Number(row.byte_size),
  changeNote: row.change_note,
  createdByThreadId: row.created_by_thread_id as ThreadId | null,
  createdByRunId: row.created_by_run_id as RunId | null,
  createdAt: row.created_at,
});

export class ProjectArtifactService extends Context.Service<
  ProjectArtifactService,
  {
    readonly list: (
      projectId: ProjectId,
      options?: {
        readonly includeArchived?: boolean;
        readonly kind?: ProjectArtifactKind;
        readonly tag?: string;
        readonly pinnedOnly?: boolean;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectArtifactMeta>, ProjectHubStorageError>;
    readonly read: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      version?: number | undefined,
    ) => Effect.Effect<ProjectArtifactContent, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly validatePublishInput: (input: {
      readonly slug: string;
      readonly title: string;
      readonly kind: ProjectArtifactKind;
      readonly mimeType?: string | undefined;
      readonly content: string;
    }) => Effect.Effect<
      {
        readonly slug: string;
        readonly title: string;
        readonly kind: ProjectArtifactKind;
        readonly mimeType: string;
        readonly preparedContent: string;
        readonly byteSize: number;
      },
      ProjectHubValidationError
    >;
    readonly publish: (input: {
      readonly projectId: ProjectId;
      readonly slug: string;
      readonly title: string;
      readonly kind: ProjectArtifactKind;
      readonly mimeType?: string | undefined;
      readonly summary?: string | undefined;
      readonly tags?: ReadonlyArray<string> | undefined;
      readonly pinned?: boolean | undefined;
      readonly content: string;
      readonly changeNote?: string | undefined;
      readonly sourceThreadId?: ThreadId | null | undefined;
      readonly sourceRunId?: RunId | null | undefined;
      readonly sourcePath?: string | null | undefined;
      readonly onInTransaction?: (
        published: ProjectArtifactContent,
      ) => Effect.Effect<void, ProjectHubStorageError>;
    }) => Effect.Effect<ProjectArtifactContent, ProjectHubValidationError | ProjectHubStorageError>;
    readonly pin: (
      projectId: ProjectId,
      artifactId: string,
      pinned: boolean,
    ) => Effect.Effect<ProjectArtifactMeta, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly archive: (
      projectId: ProjectId,
      artifactId: string,
      archived: boolean,
    ) => Effect.Effect<ProjectArtifactMeta, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly history: (
      projectId: ProjectId,
      artifactId: string,
    ) => Effect.Effect<
      ReadonlyArray<ProjectArtifactVersion>,
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
  }
>()("t3/projectHub/ProjectArtifactService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const htmlRenderOpt = yield* Effect.serviceOption(HtmlRender.HtmlRender);
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;

  const list: ProjectArtifactService["Service"]["list"] = Effect.fn("ProjectArtifactService.list")(
    function* (projectId, options) {
      const rows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId}
        ORDER BY pinned DESC, updated_at DESC
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.list", cause }),
        ),
      );
      return rows.map(decodeArtifact).filter((artifact) => {
        if (options?.includeArchived !== true && artifact.archivedAt !== null) return false;
        if (options?.kind !== undefined && artifact.kind !== options.kind) return false;
        if (options?.pinnedOnly === true && !artifact.pinned) return false;
        if (options?.tag !== undefined && !artifact.tags.includes(options.tag)) return false;
        return true;
      });
    },
  );

  const read: ProjectArtifactService["Service"]["read"] = Effect.fn("ProjectArtifactService.read")(
    function* (projectId, artifactIdOrSlug, requestedVersion) {
      const rows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId} AND (id = ${artifactIdOrSlug} OR slug = ${artifactIdOrSlug})
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.read.meta", cause }),
        ),
      );
      const artifactRow = rows[0];
      if (artifactRow === undefined) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectArtifact",
          id: artifactIdOrSlug,
        });
      }
      const targetVersion = requestedVersion ?? Number(artifactRow.current_version);
      const versionRows = yield* db.sql<ArtifactVersionRow>`
        SELECT * FROM hub_artifact_versions
        WHERE artifact_id = ${artifactRow.id} AND version = ${targetVersion}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.read.version", cause }),
        ),
      );
      const versionRow = versionRows[0];
      if (versionRow === undefined) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectArtifactVersion",
          id: `${artifactRow.slug}@v${targetVersion}`,
        });
      }
      const absPath = path.join(db.artifactsDir(projectId), versionRow.storage_rel_path);
      const content = yield* fs
        .readFileString(absPath)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "artifact.read.blob", cause }),
          ),
        );
      return {
        artifact: decodeArtifact(artifactRow),
        version: decodeVersion(versionRow),
        content,
      };
    },
  );

  const validatePublishInput: ProjectArtifactService["Service"]["validatePublishInput"] = Effect.fn(
    "ProjectArtifactService.validatePublishInput",
  )(function* (input) {
    const slug = input.slug.trim().toLowerCase();
    if (!SLUG_PATTERN.test(slug)) {
      return yield* new ProjectHubValidationError({
        field: "slug",
        reason: "must match /^[a-z0-9][a-z0-9._-]{0,127}$/",
      });
    }
    const title = input.title.trim();
    if (title.length === 0) {
      return yield* new ProjectHubValidationError({
        field: "title",
        reason: "must not be empty",
      });
    }
    let preparedContent = input.content;
    if (input.kind === "html") {
      if (preparedContent.trim().length === 0) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: "HTML artifact content must not be empty",
        });
      }
      if (Option.isSome(htmlRenderOpt)) {
        preparedContent = yield* htmlRenderOpt.value.prepare(preparedContent).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "content",
                reason: error.message,
              }),
          ),
        );
      } else {
        const match = VIEWPORT_HEIGHT_UNIT.exec(preparedContent);
        if (match !== null) {
          return yield* new ProjectHubValidationError({
            field: "content",
            reason: `HTML artifact cannot use viewport height units (${match[0]})`,
          });
        }
      }
    }

    const byteSize = Buffer.byteLength(preparedContent, "utf8");
    if (byteSize > MAX_ARTIFACT_BYTES) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: `exceeds maximum artifact size of ${MAX_ARTIFACT_BYTES} bytes`,
      });
    }

    const mimeType = input.mimeType ?? DEFAULT_MIME_BY_KIND[input.kind];
    return {
      slug,
      title,
      kind: input.kind,
      mimeType,
      preparedContent,
      byteSize,
    };
  });

  const publish: ProjectArtifactService["Service"]["publish"] = Effect.fn(
    "ProjectArtifactService.publish",
  )(function* (input) {
    const validated = yield* validatePublishInput({
      slug: input.slug,
      title: input.title,
      kind: input.kind,
      ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
      content: input.content,
    });
    const { slug, preparedContent, byteSize, mimeType } = validated;

    const existingRows = yield* db.sql<ArtifactRow>`
      SELECT * FROM hub_artifacts
      WHERE project_id = ${input.projectId} AND slug = ${slug}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.publish.lookup", cause }),
      ),
    );
    const existing = existingRows[0];
    const now = yield* nowIso;
    const artifactId = existing?.id ?? (yield* nextUuid());
    const nextVersion = existing === undefined ? 1 : Number(existing.current_version) + 1;
    const versionId = yield* nextUuid();
    const summary = input.summary ?? existing?.summary ?? "";
    const tags = Array.from(
      new Set(
        (input.tags ?? (existing ? decodeJson<string[]>(existing.tags_json) : []))
          .map((t) => t.trim())
          .filter(Boolean),
      ),
    );
    const pinned = input.pinned ?? (existing === undefined ? false : existing.pinned === 1);
    const sourceThreadId =
      input.sourceThreadId !== undefined
        ? input.sourceThreadId
        : ((existing?.source_thread_id as ThreadId | null) ?? null);
    const sourceRunId =
      input.sourceRunId !== undefined
        ? input.sourceRunId
        : ((existing?.source_run_id as RunId | null) ?? null);
    const sourcePath =
      input.sourcePath !== undefined ? input.sourcePath : (existing?.source_path ?? null);
    const hash = yield* sha256Hex(preparedContent);
    const storageRelPath = `${artifactId}/v${nextVersion}-${versionId}.${EXT_BY_KIND[input.kind]}`;
    const absPath = path.join(db.artifactsDir(input.projectId), storageRelPath);

    yield* fs
      .makeDirectory(path.dirname(absPath), { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.mkdir", cause }),
        ),
      );
    yield* fs
      .writeFileString(absPath, preparedContent)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.writeBlob", cause }),
        ),
      );

    const createdAt = existing?.created_at ?? now;
    const changeNote = input.changeNote ?? "";
    const published: ProjectArtifactContent = {
      artifact: {
        id: artifactId,
        projectId: input.projectId,
        slug,
        title: input.title,
        kind: input.kind,
        mimeType,
        summary,
        tags,
        pinned,
        currentVersion: nextVersion,
        sourceThreadId,
        sourceRunId,
        sourcePath,
        createdAt,
        updatedAt: now,
        archivedAt: null,
      },
      version: {
        id: versionId,
        artifactId,
        version: nextVersion,
        sha256: hash,
        byteSize,
        changeNote,
        createdByThreadId: sourceThreadId,
        createdByRunId: sourceRunId,
        createdAt: now,
      },
      content: preparedContent,
    };

    yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          if (existing === undefined) {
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
                ${artifactId},
                ${input.projectId},
                ${slug},
                ${input.title},
                ${input.kind},
                ${mimeType},
                ${summary},
                ${encodeJson(tags)},
                ${pinned ? 1 : 0},
                ${nextVersion},
                ${sourceThreadId},
                ${sourceRunId},
                ${sourcePath},
                ${createdAt},
                ${now},
                ${null}
              )
            `;
          } else {
            yield* db.sql`
              UPDATE hub_artifacts SET
                title = ${input.title},
                kind = ${input.kind},
                mime_type = ${mimeType},
                summary = ${summary},
                tags_json = ${encodeJson(tags)},
                pinned = ${pinned ? 1 : 0},
                current_version = ${nextVersion},
                source_thread_id = ${sourceThreadId},
                source_run_id = ${sourceRunId},
                source_path = ${sourcePath},
                updated_at = ${now},
                archived_at = NULL
              WHERE id = ${artifactId}
            `;
          }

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
              ${versionId},
              ${artifactId},
              ${nextVersion},
              ${hash},
              ${byteSize},
              ${storageRelPath},
              ${changeNote},
              ${sourceThreadId},
              ${sourceRunId},
              ${now}
            )
          `;

          if (input.onInTransaction !== undefined) {
            yield* input.onInTransaction(published);
          }
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectHubStorageError({ operation: "artifact.publishTx", cause })),
        }),
        Effect.tapError(() => Effect.ignore(fs.remove(absPath))),
      );

    yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });

    return published;
  });

  const pin: ProjectArtifactService["Service"]["pin"] = Effect.fn("ProjectArtifactService.pin")(
    function* (projectId, artifactId, pinned) {
      const now = yield* nowIso;
      yield* db.sql`
        UPDATE hub_artifacts
        SET pinned = ${pinned ? 1 : 0}, updated_at = ${now}
        WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.pin", cause }),
        ),
      );
      const rows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.pin.read", cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* new ProjectHubNotFoundError({ entity: "ProjectArtifact", id: artifactId });
      }
      yield* configService.notifyChange({ projectId, area: "artifacts" });
      return decodeArtifact(row);
    },
  );

  const archive: ProjectArtifactService["Service"]["archive"] = Effect.fn(
    "ProjectArtifactService.archive",
  )(function* (projectId, artifactId, archived) {
    const now = yield* nowIso;
    yield* db.sql`
      UPDATE hub_artifacts
      SET archived_at = ${archived ? now : null}, updated_at = ${now}
      WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.archive", cause }),
      ),
    );
    const rows = yield* db.sql<ArtifactRow>`
      SELECT * FROM hub_artifacts
      WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.archive.read", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "ProjectArtifact", id: artifactId });
    }
    yield* configService.notifyChange({ projectId, area: "artifacts" });
    return decodeArtifact(row);
  });

  const history: ProjectArtifactService["Service"]["history"] = Effect.fn(
    "ProjectArtifactService.history",
  )(function* (projectId, artifactId) {
    const artifactRows = yield* db.sql<ArtifactRow>`
      SELECT * FROM hub_artifacts
      WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.history.meta", cause }),
      ),
    );
    const artifact = artifactRows[0];
    if (artifact === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "ProjectArtifact", id: artifactId });
    }
    const versionRows = yield* db.sql<ArtifactVersionRow>`
      SELECT * FROM hub_artifact_versions
      WHERE artifact_id = ${artifact.id}
      ORDER BY version DESC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.history.list", cause }),
      ),
    );
    return versionRows.map(decodeVersion);
  });

  return ProjectArtifactService.of({
    list,
    read,
    validatePublishInput,
    publish,
    pin,
    archive,
    history,
  });
});

export const layer = Layer.effect(ProjectArtifactService, make);
