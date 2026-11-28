import {
  isLiveSubagentShell,
  ModelSelection,
  NonNegativeInt,
  PositiveInt,
  type ProjectArtifactMeta,
  type ProjectBoardTask,
  type ProjectDreamRun,
  ProjectDreamRunRevision,
  ProjectDreamRunStatus,
  ProjectDreamTrigger,
  type ProjectId,
  type ProjectMemoryFile,
  type ProjectMemoryFileMeta,
  type TextGenerationError,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  type ProjectHubDomainError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import {
  encodeJson,
  makeSha256Hasher,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

export const MEMORY_INDEX_BUDGET_CHARS = 1_200;
const MAX_EPISODIC_FILES = 20;
const MAX_RECENT_ARTIFACTS = 15;
const MAX_ARTIFACT_PREVIEW_CHARS = 1_000;
const DEFAULT_LIST_LIMIT = 30;
const MAX_LIST_LIMIT = 100;
const INDEX_BUDGET_SUFFIX = "\n...[capped to index budget]\n";

export interface ProjectDreamMemoryUpdate {
  readonly relPath: string;
  readonly content: string;
  readonly summary?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface ProjectDreamInput {
  readonly projectId: ProjectId;
  readonly dreamRunId: string;
  readonly trigger: ProjectDreamTrigger;
  readonly goal: string;
  readonly modelSelection: ModelSelection | null;
  readonly lastDreamAt: string | null;
  readonly memoryIndexBudgetChars: number;
  readonly currentMemoryFiles: ReadonlyArray<ProjectMemoryFile>;
  readonly episodicMemoryFiles: ReadonlyArray<ProjectMemoryFile>;
  readonly completedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly recentArtifacts: ReadonlyArray<{
    readonly meta: ProjectArtifactMeta;
    readonly contentPreview: string;
  }>;
  readonly reason?: string | undefined;
}

export interface ProjectDreamOutput {
  readonly summary: string;
  readonly updates: ReadonlyArray<ProjectDreamMemoryUpdate>;
}

export interface ProjectDreamExecutorPort {
  readonly consolidate: (
    input: ProjectDreamInput,
  ) => Effect.Effect<ProjectDreamOutput, ProjectHubStorageError>;
}

export class ProjectDreamExecutor extends Context.Service<
  ProjectDreamExecutor,
  ProjectDreamExecutorPort
>()("t3/projectHub/ProjectDreamService/ProjectDreamExecutor") {}

export interface ProjectDreamIdleEligibility {
  readonly eligible: boolean;
  readonly reason:
    | "eligible"
    | "disabled"
    | "in_flight"
    | "active_runs"
    | "pending_inbox"
    | "insufficient_events"
    | "no_activity"
    | "idle_window_not_elapsed";
  readonly completedEventCount: number;
  readonly minEvents: number;
  readonly lastActivityAt: string | null;
  readonly idleMinutesElapsed: number | null;
}

interface DreamRunRow {
  readonly id: string;
  readonly project_id: string;
  readonly trigger: string;
  readonly status: string;
  readonly model_selection_json: string | null;
  readonly summary: string;
  readonly changed_paths_json: string;
  readonly revisions_json: string;
  readonly error_message: string | null;
  readonly started_at: string;
  readonly completed_at: string | null;
  readonly reverted_at: string | null;
}

export const DreamConsolidationOutputSchema = Schema.Struct({
  summary: Schema.String,
  updates: Schema.Array(
    Schema.Struct({
      relPath: Schema.String,
      content: Schema.String,
      summary: Schema.NullOr(Schema.String),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});

const normalizeDreamConsolidationUpdates = (
  updates: Schema.Schema.Type<typeof DreamConsolidationOutputSchema>["updates"],
): ReadonlyArray<ProjectDreamMemoryUpdate> =>
  updates.map((update) => ({
    relPath: update.relPath,
    content: update.content,
    ...(typeof update.summary === "string" ? { summary: update.summary } : {}),
    ...(typeof update.reason === "string" ? { reason: update.reason } : {}),
  }));

const LegacyDreamRunRevisionSchema = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  fromRevision: Schema.NullOr(NonNegativeInt),
  toRevision: PositiveInt,
});

const decodeDreamTriggerOption = Schema.decodeUnknownOption(ProjectDreamTrigger);
const decodeDreamRunStatusOption = Schema.decodeUnknownOption(ProjectDreamRunStatus);
const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);
const decodeTrimmedNonEmptyStringOption = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodeDreamRunRevisionOption = Schema.decodeUnknownOption(ProjectDreamRunRevision);
const decodeLegacyDreamRunRevisionOption = Schema.decodeUnknownOption(LegacyDreamRunRevisionSchema);

type ParsedDreamRevisionEntry =
  | { readonly kind: "canonical"; readonly revision: ProjectDreamRunRevision }
  | {
      readonly kind: "legacy";
      readonly index: number;
      readonly relPath: string;
      readonly beforeRevision: number | null;
      readonly afterRevision: number;
    }
  | { readonly kind: "invalid"; readonly index: number; readonly reason: string };

const parseJsonUnknownSafe = (raw: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(raw) as unknown);
  } catch {
    return Option.none();
  }
};

const parseDreamRevisions = (
  rawJson: string,
): {
  readonly entries: ReadonlyArray<ParsedDreamRevisionEntry>;
  readonly invalidReasons: ReadonlyArray<string>;
} => {
  const parsedOpt = parseJsonUnknownSafe(rawJson);
  if (Option.isNone(parsedOpt)) {
    return { entries: [], invalidReasons: ["revisions_json is not valid JSON"] };
  }
  const parsed = parsedOpt.value;
  if (!Array.isArray(parsed)) {
    return { entries: [], invalidReasons: ["revisions_json is not a JSON array"] };
  }

  const entries: Array<ParsedDreamRevisionEntry> = [];
  const invalidReasons: Array<string> = [];
  for (let idx = 0; idx < parsed.length; idx += 1) {
    const item: unknown = parsed[idx];
    const canonical = decodeDreamRunRevisionOption(item);
    if (Option.isSome(canonical)) {
      entries.push({ kind: "canonical", revision: canonical.value });
      continue;
    }

    const hasCanonicalKeys =
      typeof item === "object" &&
      item !== null &&
      ("revisionId" in item || "beforeRevision" in item || "afterRevision" in item);
    if (hasCanonicalKeys) {
      const reason = `revisions[${idx}] failed ProjectDreamRunRevision validation`;
      entries.push({ kind: "invalid", index: idx, reason });
      invalidReasons.push(reason);
      continue;
    }

    const legacy = decodeLegacyDreamRunRevisionOption(item);
    if (Option.isSome(legacy)) {
      const beforeRevision =
        legacy.value.fromRevision !== null && legacy.value.fromRevision > 0
          ? legacy.value.fromRevision
          : null;
      entries.push({
        kind: "legacy",
        index: idx,
        relPath: legacy.value.relPath,
        beforeRevision,
        afterRevision: legacy.value.toRevision,
      });
      continue;
    }

    const reason = `revisions[${idx}] is neither a canonical ProjectDreamRunRevision nor a legacy { relPath, fromRevision, toRevision } entry`;
    entries.push({ kind: "invalid", index: idx, reason });
    invalidReasons.push(reason);
  }
  return { entries, invalidReasons };
};

const parseDreamChangedPaths = (rawJson: string): ReadonlyArray<string> => {
  const parsedOpt = parseJsonUnknownSafe(rawJson);
  if (Option.isNone(parsedOpt) || !Array.isArray(parsedOpt.value)) {
    return [];
  }
  const paths: Array<string> = [];
  for (const item of parsedOpt.value) {
    const decoded = decodeTrimmedNonEmptyStringOption(item);
    if (Option.isSome(decoded)) {
      paths.push(decoded.value);
    }
  }
  return paths;
};

const parseDreamModelSelection = (rawJson: string | null): ModelSelection | null => {
  if (rawJson === null) return null;
  const parsedOpt = parseJsonUnknownSafe(rawJson);
  if (Option.isNone(parsedOpt)) return null;
  const decoded = decodeModelSelectionOption(parsedOpt.value);
  return Option.isSome(decoded) ? decoded.value : null;
};

export const enforceMemoryIndexBudget = (content: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length + 1 <= maxChars) {
    return `${trimmed}\n`;
  }
  if (maxChars <= INDEX_BUDGET_SUFFIX.length) {
    return trimmed.slice(0, maxChars);
  }
  const targetLen = maxChars - INDEX_BUDGET_SUFFIX.length;
  const lines = trimmed.split("\n");
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    const addition = kept.length === 0 ? line.length : line.length + 1;
    if (length + addition > targetLen) {
      break;
    }
    kept.push(line);
    length += addition;
  }
  const body =
    kept.length === 0 ? trimmed.slice(0, targetLen).trimEnd() : kept.join("\n").trimEnd();
  const result = `${body}${INDEX_BUDGET_SUFFIX}`;
  return result.length <= maxChars ? result : result.slice(0, maxChars);
};

const isInstructionsRelPath = (rawPath: string): boolean => {
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+$/, "");
  return ProjectMemoryService.foldMemoryRelPath(cleaned) === "instructions.md";
};

const canonicalizeDreamRelPath = (
  rawPath: string,
): Effect.Effect<
  | { readonly kind: "blocked_instructions" }
  | { readonly kind: "allowed"; readonly relPath: string },
  ProjectHubValidationError
> => {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || isInstructionsRelPath(trimmed)) {
    return Effect.succeed({ kind: "blocked_instructions" } as const);
  }
  return ProjectMemoryService.normalizeMemoryRelPath(trimmed).pipe(
    Effect.map((normalized) => {
      const folded = ProjectMemoryService.foldMemoryRelPath(normalized);
      if (folded === "instructions.md") {
        return { kind: "blocked_instructions" } as const;
      }
      if (folded === "memory.md") {
        return { kind: "allowed", relPath: "MEMORY.md" } as const;
      }
      if (folded === "decisions.md") {
        return { kind: "allowed", relPath: "decisions.md" } as const;
      }
      return { kind: "allowed", relPath: normalized } as const;
    }),
  );
};

const isProviderUnavailableError = (error: TextGenerationError): boolean => {
  const detail = error.detail.toLowerCase();
  return (
    detail.includes("no provider instance registered") ||
    detail.includes("no text generation provider is available")
  );
};

const buildDreamConsolidationPrompt = (input: ProjectDreamInput): string => {
  const sections: string[] = [
    "You are the Project Hub Sleep-Time Memory Consolidator ('Dreaming').",
    "Distill recent episodic logs, completed Board tasks, and published Artifacts into concise, durable project memory updates.",
    "",
    "Strict rules:",
    `- Keep \`MEMORY.md\` strictly under ${input.memoryIndexBudgetChars} characters. It is a lean pointer index linking to \`decisions.md\` and \`topics/*.md\`.`,
    "- NEVER modify `INSTRUCTIONS.md`.",
    "- Record durable architectural/product decisions in `decisions.md` and deeper subject notes in `topics/*.md`.",
    "- Only emit updates for files that actually need changes. Return an empty `updates` array if nothing meaningful changed.",
    '- Reply ONLY with valid JSON matching: {"summary": string, "updates": [{"relPath": string, "content": string, "summary": string | null, "reason": string | null}]}. Use `null` for `summary` or `reason` when unchanged or omitted.',
    "",
    `Project Goal: ${input.goal || "(not set)"}`,
    `Last Dream At: ${input.lastDreamAt ?? "never"}`,
  ];

  if (input.reason) {
    sections.push(`Trigger Reason: ${input.reason}`);
  }

  sections.push(
    "",
    "## Current Memory Files",
    ...input.currentMemoryFiles
      .filter((f) => !f.relPath.startsWith("episodic/"))
      .map((f) => `### ${f.relPath} (rev ${f.revision})\n${f.content.slice(0, 2_000)}`),
  );

  if (input.episodicMemoryFiles.length > 0) {
    sections.push(
      "",
      "## Recent Episodic Memory (`episodic/*.md`)",
      ...input.episodicMemoryFiles.map(
        (f) => `### ${f.relPath} (updated ${f.updatedAt})\n${f.content.slice(0, 2_000)}`,
      ),
    );
  }

  if (input.completedTasks.length > 0) {
    sections.push(
      "",
      "## Completed Tasks Since Last Dream",
      ...input.completedTasks.map(
        (t) =>
          `- #${t.seq} ${t.title} (completed ${t.completedAt ?? t.updatedAt})${t.resultSummary ? `: ${t.resultSummary}` : ""}`,
      ),
    );
  }

  if (input.recentArtifacts.length > 0) {
    sections.push(
      "",
      "## New/Updated Artifacts Since Last Dream",
      ...input.recentArtifacts.map(
        ({ meta, contentPreview }) =>
          `- \`${meta.slug}\` (${meta.kind}, v${meta.currentVersion}): ${meta.title}${meta.summary ? `: ${meta.summary}` : ""}\n  Preview: ${contentPreview.slice(0, 400)}`,
      ),
    );
  }

  return sections.join("\n");
};

const firstMeaningfulLine = (content: string): string => {
  for (const rawLine of content.split(/\r?\n/)) {
    const clean = rawLine
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s*/, "")
      .trim();
    if (clean.length > 0) {
      return clean.slice(0, 140);
    }
  }
  return "";
};

const deterministicConsolidate = (input: ProjectDreamInput): ProjectDreamOutput => {
  const hasEpisodic = input.episodicMemoryFiles.length > 0;
  const hasTasks = input.completedTasks.length > 0;
  const hasArtifacts = input.recentArtifacts.length > 0;

  if (!hasEpisodic && !hasTasks && !hasArtifacts) {
    return {
      summary: "No new episodic notes, completed tasks, or artifacts to consolidate.",
      updates: [],
    };
  }

  const updates: ProjectDreamMemoryUpdate[] = [];
  const existingByPath = new Map(input.currentMemoryFiles.map((file) => [file.relPath, file]));

  if (hasEpisodic || hasTasks) {
    const existingDecisions =
      existingByPath.get("decisions.md")?.content.trim() ??
      "# Architectural & Product Decisions\n\nRecord durable decisions with date and rationale.";
    const entryLines: string[] = [];
    for (const task of input.completedTasks.slice(0, 10)) {
      const marker = `#${task.seq} ${task.title}`;
      if (!existingDecisions.includes(marker)) {
        entryLines.push(
          `- Completed ${marker}${task.resultSummary ? `: ${task.resultSummary.slice(0, 160)}` : ""}`,
        );
      }
    }
    for (const episodic of input.episodicMemoryFiles.slice(0, 10)) {
      const snippet = firstMeaningfulLine(episodic.content);
      const marker = `\`${episodic.relPath}\``;
      if (snippet.length > 0 && !existingDecisions.includes(marker)) {
        entryLines.push(`- Distilled ${marker}: ${snippet}`);
      }
    }
    if (entryLines.length > 0) {
      const nextDecisions = `${existingDecisions}\n\n## Consolidated (${input.dreamRunId.slice(0, 8)})\n${entryLines.join("\n")}\n`;
      updates.push({
        relPath: "decisions.md",
        content: nextDecisions,
        summary: "Chronological architectural decision and consolidation log",
        reason: `Dream consolidation (${input.trigger})`,
      });
    }
  }

  const topicFiles = input.currentMemoryFiles
    .filter(
      (file) =>
        file.relPath.toLowerCase() !== "instructions.md" &&
        file.relPath.toLowerCase() !== "memory.md" &&
        file.relPath.toLowerCase() !== "decisions.md" &&
        !file.relPath.startsWith("episodic/"),
    )
    .slice(0, 8);

  const memoryLines: string[] = [
    "# Project Memory Index",
    "",
    "## Key Files",
    "- `INSTRUCTIONS.md`: Project mission & standing rules",
    "- `decisions.md`: Recorded decisions & distilled progress",
    ...topicFiles.map(
      (file) => `- \`${file.relPath}\`${file.summary ? `: ${file.summary.slice(0, 80)}` : ""}`,
    ),
  ];

  if (input.recentArtifacts.length > 0) {
    memoryLines.push(
      "",
      "## Recent Artifacts",
      ...input.recentArtifacts
        .slice(0, 5)
        .map(({ meta }) => `- \`${meta.slug}\` (v${meta.currentVersion}): ${meta.title}`),
    );
  }

  memoryLines.push(
    "",
    "## Current Focus",
    ...(input.goal.trim().length > 0 ? [`- Goal: ${input.goal.trim().slice(0, 160)}`] : []),
    ...input.completedTasks
      .slice(0, 4)
      .map((task) => `- Done #${task.seq}: ${task.title.slice(0, 100)}`),
  );

  const nextMemoryIndex = enforceMemoryIndexBudget(
    memoryLines.join("\n"),
    input.memoryIndexBudgetChars,
  );
  const currentMemory = existingByPath.get("MEMORY.md")?.content;
  if (currentMemory !== nextMemoryIndex) {
    updates.push({
      relPath: "MEMORY.md",
      content: nextMemoryIndex,
      summary: "Compact pointer index to project knowledge",
      pinned: true,
      reason: `Dream consolidation (${input.trigger})`,
    });
  }

  const parts: string[] = [];
  if (hasTasks) parts.push(`${input.completedTasks.length} completed task(s)`);
  if (hasEpisodic) parts.push(`${input.episodicMemoryFiles.length} episodic note(s)`);
  if (hasArtifacts) parts.push(`${input.recentArtifacts.length} artifact(s)`);

  return {
    summary: `Consolidated ${parts.join(", ")} into ${updates.length} memory file update(s).`,
    updates,
  };
};

export const layerDefaultDreamExecutor = Layer.effect(
  ProjectDreamExecutor,
  Effect.gen(function* () {
    const textGeneratorsOpt = yield* Effect.serviceOption(TextGenerators.TextGenerators);
    const textGenerationOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
    const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);

    const resolveProjectCwd = Effect.fn("ProjectDreamExecutor.resolveProjectCwd")(function* (
      projectId: ProjectId,
    ) {
      if (Option.isSome(projectServiceOpt)) {
        const projectOpt = yield* projectServiceOpt.value
          .getById(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const project = Option.getOrNull(projectOpt);
        if (project?.workspaceRoot) {
          return project.workspaceRoot;
        }
      }
      return process.cwd();
    });

    return ProjectDreamExecutor.of({
      consolidate: Effect.fn("ProjectDreamExecutor.consolidate")(function* (input) {
        if (input.modelSelection === null) {
          return deterministicConsolidate(input);
        }

        const prompt = buildDreamConsolidationPrompt(input);

        if (Option.isSome(textGeneratorsOpt)) {
          const runner = yield* textGeneratorsOpt.value.runner(input.modelSelection.instanceId);
          if (runner !== undefined) {
            const cwd = yield* resolveProjectCwd(input.projectId);
            const generated = yield* runner({
              operation: "generatePrContent",
              cwd,
              prompt,
              outputSchema: DreamConsolidationOutputSchema,
              modelSelection: input.modelSelection,
            }).pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "dream.executor.llm", cause }),
              ),
            );
            return {
              summary: generated.summary.trim() || "Consolidated project memory.",
              updates: normalizeDreamConsolidationUpdates(generated.updates),
            };
          }
        }

        if (Option.isSome(textGenerationOpt)) {
          const cwd = yield* resolveProjectCwd(input.projectId);
          const service = textGenerationOpt.value;
          const runEffect =
            service.runStructured !== undefined
              ? service.runStructured({
                  operation: "generatePrContent",
                  cwd,
                  prompt,
                  outputSchema: DreamConsolidationOutputSchema,
                  modelSelection: input.modelSelection,
                  projectId: input.projectId,
                })
              : service
                  .generateTranscriptionPostProcessing({
                    cwd,
                    prompt: `${prompt}\n\nPut the raw JSON object string directly in the "transcription" field.`,
                    modelSelection: input.modelSelection,
                  })
                  .pipe(
                    Effect.flatMap((result) =>
                      TextGenerationOperations.decodeJsonReply(
                        {
                          operation: "generateTranscriptionPostProcessing",
                          outputSchema: DreamConsolidationOutputSchema,
                        },
                        "TextGeneration",
                        result.transcription,
                      ),
                    ),
                  );

          const outcome = yield* runEffect.pipe(
            Effect.map((generated) => ({ ok: true as const, generated })),
            Effect.catch((error) =>
              isProviderUnavailableError(error)
                ? Effect.succeed({ ok: false as const, unavailable: true as const })
                : Effect.fail(
                    new ProjectHubStorageError({ operation: "dream.executor.llm", cause: error }),
                  ),
            ),
          );
          if (outcome.ok) {
            return {
              summary: outcome.generated.summary.trim() || "Consolidated project memory.",
              updates: normalizeDreamConsolidationUpdates(outcome.generated.updates),
            };
          }
        }

        return deterministicConsolidate(input);
      }),
    });
  }),
);

const maxIso = (...values: ReadonlyArray<string | null | undefined>): string | null => {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const ms = parseIsoEpochMs(value);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      bestIso = value;
    }
  }
  return bestIso;
};

const MAX_ERROR_MESSAGE_CHARS = 500;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

const sanitizeErrorText = (raw: string): string =>
  raw.replace(ANSI_ESCAPE_RE, "").replace(/\s+/g, " ").trim();

const truncateErrorMessage = (message: string, maxChars = MAX_ERROR_MESSAGE_CHARS): string => {
  const sanitized = sanitizeErrorText(message);
  if (sanitized.length <= maxChars) {
    return sanitized;
  }
  const suffix = "...";
  const end = Math.max(0, maxChars - suffix.length);
  return `${sanitized.slice(0, end).trimEnd()}${suffix}`;
};

const extractCauseDetail = (
  value: unknown,
  seen: Set<unknown> = new Set(),
  depth = 0,
): string | null => {
  if (value === null || value === undefined || depth >= 6) {
    return null;
  }
  if (typeof value === "string") {
    const cleaned = sanitizeErrorText(value);
    return cleaned.length > 0 ? cleaned : null;
  }
  if (typeof value !== "object" || seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (isProjectHubStorageError(value)) {
    const inner = extractCauseDetail(value.cause, seen, depth + 1);
    return inner !== null ? `${value.operation}: ${inner}` : sanitizeErrorText(value.message);
  }

  const record = value as Record<string, unknown>;
  const nested = "cause" in record ? extractCauseDetail(record.cause, seen, depth + 1) : null;

  if (typeof record.detail === "string") {
    const detail = sanitizeErrorText(record.detail);
    if (detail.length > 0) {
      return nested !== null && !detail.includes(nested) ? `${detail} (${nested})` : detail;
    }
    if (nested !== null) {
      return nested;
    }
  }

  if (value instanceof Error) {
    const message = sanitizeErrorText(value.message);
    if (message.length > 0) {
      return nested !== null && !message.includes(nested) ? `${message} (${nested})` : message;
    }
  } else if (typeof record.message === "string") {
    const message = sanitizeErrorText(record.message);
    if (message.length > 0) {
      return nested !== null && !message.includes(nested) ? `${message} (${nested})` : message;
    }
  }

  if (typeof record.reason === "string") {
    const reason = sanitizeErrorText(record.reason);
    if (reason.length > 0) {
      return nested !== null && !reason.includes(nested) ? `${reason} (${nested})` : reason;
    }
  }

  return nested;
};

const formatDreamErrorMessage = (
  error: unknown,
  fallback = "Dream consolidation failed.",
): string => {
  if (isProjectHubStorageError(error)) {
    const detail = extractCauseDetail(error.cause);
    const raw =
      detail !== null && detail.length > 0 ? `${error.operation}: ${detail}` : error.message;
    return truncateErrorMessage(raw);
  }
  const detail = extractCauseDetail(error);
  return truncateErrorMessage(detail ?? fallback);
};

const formatCauseMessage = (cause: Cause.Cause<unknown>): string => {
  if (Cause.hasInterruptsOnly(cause)) {
    return "Dream consolidation interrupted";
  }
  return formatDreamErrorMessage(Cause.squash(cause), Cause.pretty(cause));
};

export class ProjectDreamService extends Context.Service<
  ProjectDreamService,
  {
    readonly evaluateIdleEligibility: (
      projectId: ProjectId,
      overrideNowIso?: string | undefined,
    ) => Effect.Effect<ProjectDreamIdleEligibility, ProjectHubStorageError>;
    readonly triggerDream: (input: {
      readonly projectId: ProjectId;
      readonly trigger: ProjectDreamTrigger;
      readonly reason?: string | undefined;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<ProjectDreamRun, ProjectHubDomainError>;
    readonly listRuns: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectDreamRun>, ProjectHubStorageError>;
    readonly revertDreamRun: (input: {
      readonly projectId: ProjectId;
      readonly dreamRunId: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectDreamRun, ProjectHubDomainError>;
    readonly sweepIdleDreams: (
      overrideNowIso?: string | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectDreamRun>, ProjectHubStorageError>;
    readonly recoverStuckRunning: () => Effect.Effect<number, ProjectHubStorageError>;
    readonly listProjectsWithQueued: () => Effect.Effect<
      ReadonlyArray<ProjectId>,
      ProjectHubStorageError
    >;
    readonly processQueuedDreams: (
      overrideNowIso?: string | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectDreamRun>, ProjectHubStorageError>;
    readonly processQueuedDreamsForProject: (
      projectId: ProjectId,
      overrideNowIso?: string | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectDreamRun>, ProjectHubStorageError>;
  }
>()("t3/projectHub/ProjectDreamService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
  const artifactService = yield* ProjectArtifactService.ProjectArtifactService;
  const boardService = yield* ProjectBoardService.ProjectBoardService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const executor = yield* ProjectDreamExecutor;
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;

  const decodeDreamRunRow = Effect.fn("ProjectDreamService.decodeDreamRunRow")(function* (
    row: DreamRunRow,
  ) {
    const projectId = row.project_id as ProjectId;
    const parsed = parseDreamRevisions(row.revisions_json);
    const revisions: Array<ProjectDreamRunRevision> = [];
    const invalidRevisionReasons: Array<string> = [...parsed.invalidReasons];

    for (const entry of parsed.entries) {
      if (entry.kind === "canonical") {
        revisions.push(entry.revision);
        continue;
      }
      if (entry.kind === "invalid") {
        continue;
      }

      const afterRows = yield* db.sql<{
        readonly id: string;
        readonly content: string;
        readonly summary: string | null;
        readonly pinned: number | null;
      }>`
        SELECT id, content, summary, pinned
        FROM hub_memory_revisions
        WHERE project_id = ${projectId}
          AND rel_path = ${entry.relPath}
          AND revision = ${entry.afterRevision}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "dream.decodeLegacyRevision.after", cause }),
        ),
      );
      if (afterRows.length !== 1) {
        invalidRevisionReasons.push(
          `revisions[${entry.index}] legacy entry for '${entry.relPath}' at revision ${entry.afterRevision} matched ${afterRows.length} hub_memory_revisions rows`,
        );
        continue;
      }

      let beforeRow:
        | {
            readonly id: string;
            readonly content: string;
            readonly summary: string | null;
            readonly pinned: number | null;
          }
        | undefined;
      if (entry.beforeRevision !== null) {
        const beforeRows = yield* db.sql<{
          readonly id: string;
          readonly content: string;
          readonly summary: string | null;
          readonly pinned: number | null;
        }>`
          SELECT id, content, summary, pinned
          FROM hub_memory_revisions
          WHERE project_id = ${projectId}
            AND rel_path = ${entry.relPath}
            AND revision = ${entry.beforeRevision}
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "dream.decodeLegacyRevision.before",
                cause,
              }),
          ),
        );
        if (beforeRows.length === 1) {
          beforeRow = beforeRows[0];
        }
      }

      const beforeSha256 =
        beforeRow === undefined ? undefined : yield* sha256Hex(beforeRow.content);
      const normalized = decodeDreamRunRevisionOption({
        relPath: entry.relPath,
        revisionId: afterRows[0]!.id,
        beforeRevision: entry.beforeRevision,
        ...(beforeRow !== undefined ? { beforeRevisionId: beforeRow.id } : {}),
        ...(beforeSha256 !== undefined ? { beforeSha256 } : {}),
        ...(beforeRow?.summary !== null && beforeRow?.summary !== undefined
          ? { beforeSummary: beforeRow.summary }
          : {}),
        ...(beforeRow?.pinned !== null && beforeRow?.pinned !== undefined
          ? { beforePinned: beforeRow.pinned === 1 }
          : {}),
        afterRevision: entry.afterRevision,
      });
      if (Option.isNone(normalized)) {
        invalidRevisionReasons.push(
          `revisions[${entry.index}] normalized legacy entry for '${entry.relPath}' failed ProjectDreamRunRevision validation`,
        );
        continue;
      }
      revisions.push(normalized.value);
    }

    const triggerOpt = decodeDreamTriggerOption(row.trigger);
    const statusOpt = decodeDreamRunStatusOption(row.status);
    const run: ProjectDreamRun = {
      id: row.id,
      projectId,
      trigger: Option.isSome(triggerOpt) ? triggerOpt.value : "manual",
      status: Option.isSome(statusOpt) ? statusOpt.value : "failed",
      modelSelection: parseDreamModelSelection(row.model_selection_json),
      summary: row.summary,
      changedPaths: parseDreamChangedPaths(row.changed_paths_json),
      revisionIds: revisions.map((entry) => entry.revisionId),
      revisions,
      errorMessage: row.error_message,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      revertedAt: row.reverted_at,
    };

    return {
      run,
      invalidRevisionReasons,
    };
  });

  const resolveAuthoritativeBeforeRevisionId = Effect.fn(
    "ProjectDreamService.resolveAuthoritativeBeforeRevisionId",
  )(function* (projectId: ProjectId, meta: ProjectMemoryFileMeta) {
    const rows = yield* db.sql<{
      readonly id: string;
      readonly content: string;
      readonly summary: string | null;
      readonly pinned: number | null;
      readonly actor_thread_id: string | null;
      readonly actor_kind: string;
      readonly created_at: string;
    }>`
      SELECT id, content, summary, pinned, actor_thread_id, actor_kind, created_at
      FROM hub_memory_revisions
      WHERE project_id = ${projectId}
        AND rel_path = ${meta.relPath}
        AND revision = ${meta.revision}
      ORDER BY created_at DESC, rowid DESC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "dream.lookupBeforeRevisionId", cause }),
      ),
    );
    if (rows.length === 0) {
      return null;
    }
    const shaMatches: Array<(typeof rows)[number]> = [];
    for (const row of rows) {
      if ((yield* sha256Hex(row.content)) === meta.sha256) {
        shaMatches.push(row);
      }
    }
    if (shaMatches.length === 0) {
      return null;
    }
    if (shaMatches.length === 1) {
      return shaMatches[0]!.id;
    }

    const pinnedInt = meta.pinned ? 1 : 0;
    const exactMetaMatches = shaMatches.filter(
      (row) => row.summary === meta.summary && row.pinned === pinnedInt,
    );
    const candidates = exactMetaMatches.length > 0 ? exactMetaMatches : shaMatches;
    if (candidates.length === 1) {
      return candidates[0]!.id;
    }

    const exactAuditMatches = candidates.filter(
      (row) =>
        row.created_at === meta.updatedAt &&
        row.actor_kind === meta.updatedByActor &&
        row.actor_thread_id === meta.updatedByThreadId,
    );
    const narrowed = exactAuditMatches.length > 0 ? exactAuditMatches : candidates;
    if (narrowed.length === 1) {
      return narrowed[0]!.id;
    }

    const first = narrowed[0]!;
    const allAgree = narrowed.every(
      (row) =>
        row.content === first.content &&
        row.summary === first.summary &&
        row.pinned === first.pinned,
    );
    return allAgree ? first.id : null;
  });

  // Single-flight per-project lock prevents overlapping dream runs or concurrent revert/dream races.
  const activeProjects = new Set<ProjectId>();

  const acquireProjectSlot = (
    projectId: ProjectId,
    operation: string,
  ): Effect.Effect<void, ProjectHubConflictError> =>
    Effect.suspend(() => {
      if (activeProjects.has(projectId)) {
        return Effect.fail(
          new ProjectHubConflictError({
            entity: "ProjectDreamRun",
            id: projectId,
            reason: `A dream consolidation operation is already in progress for this project (${operation}).`,
          }),
        );
      }
      activeProjects.add(projectId);
      return Effect.void;
    });

  const releaseProjectSlot = (projectId: ProjectId): Effect.Effect<void> =>
    Effect.sync(() => {
      activeProjects.delete(projectId);
    }).pipe(
      Effect.andThen(
        db.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM hub_dream_runs
          WHERE project_id = ${projectId} AND status = 'queued'
        `.pipe(
          Effect.flatMap((rows) =>
            Number(rows[0]?.count ?? 0) > 0
              ? configService.notifyChange({ projectId, area: "dreams" })
              : Effect.void,
          ),
          Effect.ignore,
        ),
      ),
    );

  // Declared before recoverStuckRunning so startup recovery never hits a TDZ ReferenceError.
  const rollbackPartialDreamWrites = Effect.fn("ProjectDreamService.rollbackPartialDreamWrites")(
    function* (
      projectId: ProjectId,
      dreamRunId: string,
      appliedRevisions: ReadonlyArray<ProjectDreamRunRevision>,
    ) {
      const unreverted: ProjectDreamRunRevision[] = [];
      for (const entry of [...appliedRevisions].reverse()) {
        const rolledBack =
          entry.beforeRevision !== null
            ? yield* memoryService
                .revert({
                  projectId,
                  relPath: entry.relPath,
                  targetRevision: entry.beforeRevision,
                  expectedRevision: entry.afterRevision,
                  ...(typeof entry.beforeRevisionId === "string" &&
                  entry.beforeRevisionId.length > 0
                    ? { expectedTargetRevisionId: entry.beforeRevisionId }
                    : {}),
                  ...(typeof entry.beforeSha256 === "string" && entry.beforeSha256.length > 0
                    ? { expectedTargetSha256: entry.beforeSha256 }
                    : {}),
                  ...(entry.beforeSummary !== undefined
                    ? { expectedTargetSummary: entry.beforeSummary }
                    : {}),
                  ...(typeof entry.beforePinned === "boolean"
                    ? { expectedTargetPinned: entry.beforePinned }
                    : {}),
                  reason: `Rolled back partial dream run ${dreamRunId}`,
                  actorKind: "system",
                })
                .pipe(
                  Effect.as(true),
                  Effect.catch((error) =>
                    Effect.logWarning("ProjectDreamService failed to revert partial dream write", {
                      projectId,
                      dreamRunId,
                      relPath: entry.relPath,
                      error: error.message,
                    }).pipe(Effect.as(false)),
                  ),
                )
            : yield* memoryService
                .remove({
                  projectId,
                  relPath: entry.relPath,
                  expectedRevision: entry.afterRevision,
                })
                .pipe(
                  Effect.as(true),
                  Effect.catch((error) =>
                    Effect.logWarning("ProjectDreamService failed to remove partial dream file", {
                      projectId,
                      dreamRunId,
                      relPath: entry.relPath,
                      error: error.message,
                    }).pipe(Effect.as(false)),
                  ),
                );
        if (!rolledBack) {
          unreverted.push(entry);
        }
      }
      return unreverted.reverse();
    },
  );

  const recoverStuckRunning: ProjectDreamService["Service"]["recoverStuckRunning"] = Effect.fn(
    "ProjectDreamService.recoverStuckRunning",
  )(function* () {
    const runningRows = yield* db.sql<DreamRunRow>`
      SELECT * FROM hub_dream_runs
      WHERE status = 'running'
      ORDER BY started_at DESC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({ operation: "dream.recoverStuckRunning.list", cause }),
      ),
    );
    if (runningRows.length === 0) {
      return 0;
    }

    const recoveredAt = yield* nowIso;
    const affectedProjects = new Set<ProjectId>();
    let recoveredCount = 0;

    for (const row of runningRows) {
      const { run, invalidRevisionReasons } = yield* decodeDreamRunRow(row);
      if (invalidRevisionReasons.length > 0) {
        yield* Effect.logWarning("ProjectDreamService skipped invalid revisions during recovery", {
          projectId: run.projectId,
          dreamRunId: run.id,
          reasons: invalidRevisionReasons,
        });
      }
      if (activeProjects.has(run.projectId)) {
        continue;
      }
      const remainingRevisions =
        run.revisions.length > 0
          ? yield* rollbackPartialDreamWrites(run.projectId, run.id, run.revisions)
          : [];
      yield* memoryService.reconcileProjectDisk(run.projectId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("ProjectDreamService failed to reconcile disk during recovery", {
            projectId: run.projectId,
            dreamRunId: run.id,
            error: error.message,
          }),
        ),
      );
      const remainingPaths = remainingRevisions.map((entry) => entry.relPath);
      const updated = yield* db.sql<{ readonly id: string }>`
        UPDATE hub_dream_runs
        SET
          status = 'failed',
          changed_paths_json = ${encodeJson(remainingPaths)},
          revisions_json = ${encodeJson(remainingRevisions)},
          error_message = COALESCE(error_message, 'Interrupted by server restart'),
          completed_at = COALESCE(completed_at, ${recoveredAt})
        WHERE id = ${run.id} AND status = 'running'
        RETURNING id
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "dream.recoverStuckRunning.update", cause }),
        ),
      );
      if (updated.length > 0) {
        recoveredCount += 1;
        affectedProjects.add(run.projectId);
      }
    }

    for (const projectId of affectedProjects) {
      yield* configService.notifyChange({ projectId, area: "dreams" });
    }
    return recoveredCount;
  });

  // Recover any stale running rows left behind by a previous process crash, then reconcile disk
  // state across all projects against committed SQLite state (healing post-commit disk errors).
  yield* recoverStuckRunning().pipe(
    Effect.catch((error) =>
      Effect.logWarning("ProjectDreamService startup recovery failed", {
        error: error.message,
      }),
    ),
  );
  yield* memoryService.reconcileAllProjectsDisk().pipe(
    Effect.catch((error) =>
      Effect.logWarning("ProjectDreamService startup disk reconciliation failed", {
        error: error.message,
      }),
    ),
  );

  const hasActiveProjectRuns = (projectId: ProjectId): Effect.Effect<boolean> => {
    if (Option.isNone(projectionStoreOpt)) {
      return Effect.succeed(false);
    }
    return projectionStoreOpt.value.getShellSnapshot({ projectId, location: "active" }).pipe(
      Effect.map((snapshot) =>
        snapshot.threads.some((thread) => thread.deletedAt === null && isLiveSubagentShell(thread)),
      ),
      Effect.orElseSucceed(() => false),
    );
  };

  const evaluateIdleEligibility: ProjectDreamService["Service"]["evaluateIdleEligibility"] =
    Effect.fn("ProjectDreamService.evaluateIdleEligibility")(function* (projectId, overrideNowIso) {
      const config = yield* configService.get(projectId);
      if (config === null || !config.enabled || !config.dreamConfig.enabled) {
        return {
          eligible: false,
          reason: "disabled",
          completedEventCount: 0,
          minEvents: config?.dreamConfig.minEvents ?? 5,
          lastActivityAt: null,
          idleMinutesElapsed: null,
        };
      }

      if (activeProjects.has(projectId)) {
        return {
          eligible: false,
          reason: "in_flight",
          completedEventCount: 0,
          minEvents: config.dreamConfig.minEvents,
          lastActivityAt: null,
          idleMinutesElapsed: null,
        };
      }

      if (yield* hasActiveProjectRuns(projectId)) {
        return {
          eligible: false,
          reason: "active_runs",
          completedEventCount: 0,
          minEvents: config.dreamConfig.minEvents,
          lastActivityAt: null,
          idleMinutesElapsed: null,
        };
      }

      const currentIso = overrideNowIso ?? (yield* nowIso);
      const nowMs = parseIsoEpochMs(currentIso) ?? (yield* nowEpochMs);
      const sinceIso = config.dreamConfig.lastDreamAt;

      const [
        pendingInboxRows,
        completedTaskRows,
        completedInboxRows,
        latestTaskRows,
        latestInboxRows,
        latestMemoryRows,
        latestArtifactRows,
        latestPostRows,
      ] = yield* Effect.all([
        db.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM hub_inbox_events
          WHERE project_id = ${projectId} AND status IN ('pending', 'processing')
        `,
        sinceIso === null
          ? db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM hub_tasks
              WHERE project_id = ${projectId}
                AND status = 'completed'
                AND completed_at IS NOT NULL
            `
          : db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM hub_tasks
              WHERE project_id = ${projectId}
                AND status = 'completed'
                AND completed_at IS NOT NULL
                AND completed_at > ${sinceIso}
            `,
        // Exclude task_completed (counted via hub_tasks) and dream_completed (prevents self-triggering).
        sinceIso === null
          ? db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM hub_inbox_events
              WHERE project_id = ${projectId}
                AND status = 'completed'
                AND kind NOT IN ('dream_completed', 'task_completed')
            `
          : db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM hub_inbox_events
              WHERE project_id = ${projectId}
                AND status = 'completed'
                AND kind NOT IN ('dream_completed', 'task_completed')
                AND COALESCE(processed_at, created_at) > ${sinceIso}
            `,
        db.sql<{ readonly latest: string | null }>`
          SELECT MAX(updated_at) AS latest FROM hub_tasks WHERE project_id = ${projectId}
        `,
        db.sql<{ readonly latest: string | null }>`
          SELECT MAX(COALESCE(processed_at, created_at)) AS latest FROM hub_inbox_events
          WHERE project_id = ${projectId} AND kind != 'dream_completed'
        `,
        db.sql<{ readonly latest: string | null }>`
          SELECT MAX(updated_at) AS latest FROM hub_memory_files
          WHERE project_id = ${projectId} AND updated_by_actor != 'dream'
        `,
        db.sql<{ readonly latest: string | null }>`
          SELECT MAX(updated_at) AS latest FROM hub_artifacts WHERE project_id = ${projectId}
        `,
        db.sql<{ readonly latest: string | null }>`
          SELECT MAX(created_at) AS latest FROM hub_posts WHERE project_id = ${projectId}
        `,
      ]).pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "dream.evaluateIdle", cause }),
        ),
      );

      const completedEventCount =
        Number(completedTaskRows[0]?.count ?? 0) + Number(completedInboxRows[0]?.count ?? 0);
      const pendingInboxCount = Number(pendingInboxRows[0]?.count ?? 0);

      const lastActivityAt = maxIso(
        latestTaskRows[0]?.latest,
        latestInboxRows[0]?.latest,
        latestMemoryRows[0]?.latest,
        latestArtifactRows[0]?.latest,
        latestPostRows[0]?.latest,
      );
      const lastActivityMs = lastActivityAt === null ? null : parseIsoEpochMs(lastActivityAt);
      const idleMinutesElapsed = lastActivityMs === null ? null : (nowMs - lastActivityMs) / 60_000;

      if (pendingInboxCount > 0) {
        return {
          eligible: false,
          reason: "pending_inbox",
          completedEventCount,
          minEvents: config.dreamConfig.minEvents,
          lastActivityAt,
          idleMinutesElapsed,
        };
      }

      if (completedEventCount < config.dreamConfig.minEvents) {
        return {
          eligible: false,
          reason: "insufficient_events",
          completedEventCount,
          minEvents: config.dreamConfig.minEvents,
          lastActivityAt,
          idleMinutesElapsed,
        };
      }

      if (idleMinutesElapsed === null) {
        return {
          eligible: false,
          reason: "no_activity",
          completedEventCount,
          minEvents: config.dreamConfig.minEvents,
          lastActivityAt,
          idleMinutesElapsed,
        };
      }

      if (idleMinutesElapsed < config.dreamConfig.idleMinutes) {
        return {
          eligible: false,
          reason: "idle_window_not_elapsed",
          completedEventCount,
          minEvents: config.dreamConfig.minEvents,
          lastActivityAt,
          idleMinutesElapsed,
        };
      }

      return {
        eligible: true,
        reason: "eligible",
        completedEventCount,
        minEvents: config.dreamConfig.minEvents,
        lastActivityAt,
        idleMinutesElapsed,
      };
    });

  // Executes a single dream run while the caller already holds the project single-flight slot.
  const executeDreamRunWithSlot = Effect.fn("ProjectDreamService.executeDreamRunWithSlot")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly trigger: ProjectDreamTrigger;
      readonly reason?: string | undefined;
      readonly nowIso?: string | undefined;
      readonly existingQueuedRunId?: string | undefined;
    }) {
      const config = yield* configService.get(input.projectId);
      if (config === null || !config.enabled) {
        if (input.existingQueuedRunId !== undefined) {
          const failedAt = input.nowIso ?? (yield* nowIso);
          yield* db.sql`
            UPDATE hub_dream_runs
            SET
              status = 'failed',
              summary = '',
              error_message = 'Project Hub is not enabled.',
              completed_at = ${failedAt}
            WHERE id = ${input.existingQueuedRunId} AND status = 'queued'
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "dream.failQueued", cause }),
            ),
          );
          yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });
        }
        return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
      }

      const dreamRunId = input.existingQueuedRunId ?? (yield* nextUuid());
      // Capture watermark BEFORE gathering inputs so concurrent activity during generation is never skipped.
      const watermarkAt = input.nowIso ?? (yield* nowIso);
      const startedAt = watermarkAt;
      const modelSelection =
        config.dreamConfig.modelSelection ?? config.coordinatorModelSelection ?? null;

      if (input.existingQueuedRunId !== undefined) {
        const claimed = yield* db.sql<{ readonly id: string }>`
          UPDATE hub_dream_runs
          SET
            status = 'running',
            model_selection_json = ${modelSelection === null ? null : encodeJson(modelSelection)},
            summary = '',
            changed_paths_json = '[]',
            revisions_json = '[]',
            error_message = NULL,
            started_at = ${startedAt},
            completed_at = NULL,
            reverted_at = NULL
          WHERE id = ${dreamRunId} AND status = 'queued'
          RETURNING id
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "dream.claimQueued", cause }),
          ),
        );
        if (claimed.length === 0) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectDreamRun",
            id: dreamRunId,
            reason: "Queued dream run was already claimed.",
          });
        }
      } else {
        yield* db.sql`
          INSERT INTO hub_dream_runs (
            id,
            project_id,
            trigger,
            status,
            model_selection_json,
            summary,
            changed_paths_json,
            revisions_json,
            error_message,
            started_at,
            completed_at,
            reverted_at
          ) VALUES (
            ${dreamRunId},
            ${input.projectId},
            ${input.trigger},
            'running',
            ${modelSelection === null ? null : encodeJson(modelSelection)},
            '',
            '[]',
            '[]',
            NULL,
            ${startedAt},
            NULL,
            NULL
          )
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "dream.insertRunning", cause }),
          ),
        );
      }
      yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });

      const appliedRevisions: ProjectDreamRunRevision[] = [];
      let finalized = false;

      const persistFailure = (errorMessage: string) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            // Read the persisted revisions committed inside the memory write transaction so even a
            // post-commit fs.rename failure is included in rollback without any tracking gap.
            const persistedRevisions = yield* db.sql<{ readonly revisions_json: string }>`
              SELECT revisions_json FROM hub_dream_runs
              WHERE id = ${dreamRunId}
              LIMIT 1
            `.pipe(
              Effect.map((rows) => {
                if (rows[0] === undefined) {
                  return appliedRevisions;
                }
                const parsed = parseDreamRevisions(rows[0].revisions_json);
                if (parsed.invalidReasons.length > 0) {
                  return appliedRevisions;
                }
                const canonical: Array<ProjectDreamRunRevision> = [];
                for (const entry of parsed.entries) {
                  if (entry.kind === "canonical") {
                    canonical.push(entry.revision);
                  }
                }
                return canonical;
              }),
              Effect.orElseSucceed(() => appliedRevisions),
            );
            const remainingRevisions = yield* rollbackPartialDreamWrites(
              input.projectId,
              dreamRunId,
              persistedRevisions,
            );
            yield* memoryService.reconcileProjectDisk(input.projectId).pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  "ProjectDreamService failed to reconcile disk after dream rollback",
                  {
                    projectId: input.projectId,
                    dreamRunId,
                    error: error.message,
                  },
                ),
              ),
            );
            const remainingPaths = remainingRevisions.map((entry) => entry.relPath);
            const failedAt = input.nowIso ?? (yield* nowIso);
            yield* db.sql`
              UPDATE hub_dream_runs
              SET
                status = 'failed',
                summary = '',
                changed_paths_json = ${encodeJson(remainingPaths)},
                revisions_json = ${encodeJson(remainingRevisions)},
                error_message = ${errorMessage},
                completed_at = ${failedAt}
              WHERE id = ${dreamRunId}
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "dream.markFailed", cause }),
              ),
            );
            finalized = true;
            yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });
            return {
              id: dreamRunId,
              projectId: input.projectId,
              trigger: input.trigger,
              status: "failed",
              modelSelection,
              summary: "",
              changedPaths: remainingPaths,
              revisionIds: remainingRevisions.map((entry) => entry.revisionId),
              revisions: remainingRevisions,
              errorMessage,
              startedAt,
              completedAt: failedAt,
              revertedAt: null,
            } satisfies ProjectDreamRun;
          }),
        );

      return yield* Effect.gen(function* () {
        const lastDreamAt = config.dreamConfig.lastDreamAt;
        const [memoryMetas, allCompletedTasks, allArtifacts] = yield* Effect.all([
          memoryService.list(input.projectId),
          boardService.listTasks(input.projectId, { status: "completed" }),
          artifactService.list(input.projectId),
        ]);

        const beforeStateByPath = new Map<
          string,
          {
            readonly revision: number;
            readonly revisionId: string | null;
            readonly sha256: string;
            readonly summary: string;
            readonly pinned: boolean;
          }
        >();
        const currentMemoryFiles: ProjectMemoryFile[] = [];
        for (const meta of memoryMetas) {
          const revisionId = yield* resolveAuthoritativeBeforeRevisionId(input.projectId, meta);
          beforeStateByPath.set(meta.relPath, {
            revision: meta.revision,
            revisionId,
            sha256: meta.sha256,
            summary: meta.summary,
            pinned: meta.pinned,
          });
          const file = yield* memoryService
            .read(input.projectId, meta.relPath)
            .pipe(Effect.orElseSucceed(() => null));
          if (file !== null) {
            currentMemoryFiles.push(file);
          }
        }

        const episodicMemoryFiles = currentMemoryFiles
          .filter(
            (file) =>
              file.relPath.startsWith("episodic/") &&
              file.updatedAt <= watermarkAt &&
              (lastDreamAt === null || file.updatedAt > lastDreamAt),
          )
          .slice(0, MAX_EPISODIC_FILES);

        const completedTasks = allCompletedTasks.filter(
          (task) =>
            task.completedAt !== null &&
            task.completedAt <= watermarkAt &&
            (lastDreamAt === null || task.completedAt > lastDreamAt),
        );

        const recentArtifactMetas = allArtifacts
          .filter(
            (artifact) =>
              artifact.updatedAt <= watermarkAt &&
              (lastDreamAt === null || artifact.updatedAt > lastDreamAt),
          )
          .slice(0, MAX_RECENT_ARTIFACTS);

        const recentArtifacts: Array<{
          readonly meta: ProjectArtifactMeta;
          readonly contentPreview: string;
        }> = [];
        for (const meta of recentArtifactMetas) {
          const readResult = yield* artifactService
            .read(input.projectId, meta.id)
            .pipe(Effect.orElseSucceed(() => null));
          recentArtifacts.push({
            meta,
            contentPreview: (readResult?.content ?? meta.summary).slice(
              0,
              MAX_ARTIFACT_PREVIEW_CHARS,
            ),
          });
        }

        const executionResult = yield* executor
          .consolidate({
            projectId: input.projectId,
            dreamRunId,
            trigger: input.trigger,
            goal: config.goal,
            modelSelection,
            lastDreamAt,
            memoryIndexBudgetChars: MEMORY_INDEX_BUDGET_CHARS,
            currentMemoryFiles,
            episodicMemoryFiles,
            completedTasks,
            recentArtifacts,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          })
          .pipe(
            Effect.map((output) => ({ ok: true as const, output })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

        if (!executionResult.ok) {
          return yield* persistFailure(formatDreamErrorMessage(executionResult.error));
        }

        // Validate and canonicalize every path before mutating any file; protect INSTRUCTIONS.md case-insensitively.
        const existingPathByFolded = new Map(
          memoryMetas.map((meta) => [
            ProjectMemoryService.foldMemoryRelPath(meta.relPath),
            meta.relPath,
          ]),
        );
        const dedupedUpdates = new Map<
          string,
          { readonly relPath: string; readonly update: ProjectDreamMemoryUpdate }
        >();
        for (const update of executionResult.output.updates) {
          const checked = yield* canonicalizeDreamRelPath(update.relPath).pipe(
            Effect.map((ok) => ({ ok: true as const, value: ok })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
          if (!checked.ok) {
            return yield* persistFailure(formatDreamErrorMessage(checked.error));
          }
          if (checked.value.kind === "blocked_instructions") continue;
          const folded = ProjectMemoryService.foldMemoryRelPath(checked.value.relPath);
          const canonicalRelPath = existingPathByFolded.get(folded) ?? checked.value.relPath;
          dedupedUpdates.set(folded, {
            relPath: canonicalRelPath,
            update,
          });
        }

        const currentContentByPath = new Map(
          currentMemoryFiles.map((file) => [file.relPath, file.content]),
        );
        const changedPaths: string[] = [];

        for (const { relPath, update } of dedupedUpdates.values()) {
          const finalContent =
            relPath === "MEMORY.md"
              ? enforceMemoryIndexBudget(update.content, MEMORY_INDEX_BUDGET_CHARS)
              : update.content;

          if (currentContentByPath.get(relPath) === finalContent) {
            continue;
          }

          const beforeState = beforeStateByPath.get(relPath) ?? null;
          const beforeRevision = beforeState?.revision ?? null;
          const beforeRevisionId = beforeState?.revisionId ?? null;
          const beforeSha256 = beforeState?.sha256 ?? null;
          const expectedRevision = beforeRevision ?? 0;

          // Record partial dream progress inside the SAME SQLite transaction as the memory write so
          // a crash or post-commit rename error can never leave an untracked revision.
          let committedEntry: ProjectDreamRunRevision | null = null;
          const writeOutcome = yield* Effect.uninterruptible(
            memoryService
              .write({
                projectId: input.projectId,
                relPath,
                content: finalContent,
                expectedRevision,
                ...(update.summary === undefined ? {} : { summary: update.summary }),
                ...(update.pinned === undefined ? {} : { pinned: update.pinned }),
                reason: update.reason ?? `Dream consolidation (${dreamRunId})`,
                actorKind: "dream",
                onInTransaction: Effect.fn("ProjectDreamService.recordPartialRevision")(
                  function* (written, before) {
                    const nextEntry: ProjectDreamRunRevision = {
                      relPath: written.relPath,
                      revisionId: written.revisionId,
                      beforeRevision,
                      ...(beforeRevisionId === null ? {} : { beforeRevisionId }),
                      ...(beforeSha256 === null ? {} : { beforeSha256 }),
                      ...(before === null
                        ? {}
                        : {
                            beforeSummary: before.summary,
                            beforePinned: Boolean(before.pinned),
                          }),
                      afterRevision: written.revision,
                    };
                    committedEntry = nextEntry;
                    const nextChangedPaths = [...changedPaths, written.relPath];
                    const nextRevisions = [...appliedRevisions, nextEntry];
                    const updated = yield* db.sql<{ readonly id: string }>`
                      UPDATE hub_dream_runs
                      SET
                        changed_paths_json = ${encodeJson(nextChangedPaths)},
                        revisions_json = ${encodeJson(nextRevisions)}
                      WHERE id = ${dreamRunId} AND status = 'running'
                      RETURNING id
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({
                            operation: "dream.recordPartialRevision",
                            cause,
                          }),
                      ),
                    );
                    if (updated.length === 0) {
                      return yield* new ProjectHubStorageError({
                        operation: "dream.recordPartialRevision",
                        cause: new Error(`Dream run '${dreamRunId}' is no longer running`),
                      });
                    }
                  },
                ),
              })
              .pipe(
                Effect.map((written) => ({ ok: true as const, written })),
                Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
              ),
          );

          if (!writeOutcome.ok) {
            return yield* persistFailure(formatDreamErrorMessage(writeOutcome.error));
          }

          const { written } = writeOutcome;
          changedPaths.push(written.relPath);
          appliedRevisions.push(
            committedEntry ?? {
              relPath: written.relPath,
              revisionId: written.revisionId,
              beforeRevision,
              ...(beforeRevisionId === null ? {} : { beforeRevisionId }),
              ...(beforeSha256 === null ? {} : { beforeSha256 }),
              ...(beforeState === null
                ? {}
                : {
                    beforeSummary: beforeState.summary,
                    beforePinned: beforeState.pinned,
                  }),
              afterRevision: written.revision,
            },
          );
        }

        const completedAt = input.nowIso ?? (yield* nowIso);
        const summary = executionResult.output.summary.trim() || "Memory consolidation completed.";
        const revisionIds = appliedRevisions.map((entry) => entry.revisionId);

        yield* Effect.uninterruptible(
          db.sql`
            UPDATE hub_dream_runs
            SET
              status = 'completed',
              summary = ${summary},
              changed_paths_json = ${encodeJson(changedPaths)},
              revisions_json = ${encodeJson(appliedRevisions)},
              completed_at = ${completedAt}
            WHERE id = ${dreamRunId}
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "dream.markCompleted", cause }),
            ),
            Effect.tap(() =>
              Effect.sync(() => {
                finalized = true;
              }),
            ),
          ),
        );

        // Advance lastDreamAt to the input-gather watermark atomically so concurrent config edits stick.
        yield* configService.setDreamLastRunAt(input.projectId, watermarkAt);

        // Audit record only: does not wake the Coordinator, preventing an infinite wake loop.
        yield* inboxService.recordAuditEvent({
          projectId: input.projectId,
          kind: "dream_completed",
          sourceType: "system",
          sourceId: dreamRunId,
          dedupeKey: `dream:${dreamRunId}`,
          priority: 90,
          payload: {
            dreamRunId,
            trigger: input.trigger,
            summary,
            changedPaths,
            revisionIds,
          },
        });

        yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });

        return {
          id: dreamRunId,
          projectId: input.projectId,
          trigger: input.trigger,
          status: "completed",
          modelSelection,
          summary,
          changedPaths,
          revisionIds,
          revisions: appliedRevisions,
          errorMessage: null,
          startedAt,
          completedAt,
          revertedAt: null,
        } satisfies ProjectDreamRun;
      }).pipe(
        Effect.onExit((exit) => {
          if (finalized || !Exit.isFailure(exit)) {
            return Effect.void;
          }
          return persistFailure(formatCauseMessage(exit.cause)).pipe(Effect.ignore);
        }),
      );
    },
  );

  const triggerDream: ProjectDreamService["Service"]["triggerDream"] = Effect.fn(
    "ProjectDreamService.triggerDream",
  )(function* (input) {
    const config = yield* configService.get(input.projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
    }

    yield* acquireProjectSlot(input.projectId, "trigger");

    return yield* executeDreamRunWithSlot(input).pipe(
      Effect.ensuring(releaseProjectSlot(input.projectId)),
    );
  });

  const listProjectsWithQueued: ProjectDreamService["Service"]["listProjectsWithQueued"] =
    Effect.fn("ProjectDreamService.listProjectsWithQueued")(function* () {
      const rows = yield* db.sql<{ readonly project_id: string }>`
        SELECT DISTINCT project_id FROM hub_dream_runs
        WHERE status = 'queued'
        ORDER BY started_at ASC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "dream.listProjectsWithQueued", cause }),
        ),
      );
      return rows.map((row) => row.project_id as ProjectId);
    });

  const processQueuedRows = Effect.fn("ProjectDreamService.processQueuedRows")(function* (
    rows: ReadonlyArray<DreamRunRow>,
    overrideNowIso?: string,
  ) {
    const completed: ProjectDreamRun[] = [];
    for (const row of rows) {
      const projectId = row.project_id as ProjectId;
      const acquired = yield* acquireProjectSlot(projectId, "queued").pipe(
        Effect.as(true),
        Effect.catchTags({
          ProjectHubConflictError: () => Effect.succeed(false),
        }),
      );
      if (!acquired) {
        // Leave row queued so it runs once the active dream releases the project slot.
        continue;
      }
      const runOpt = yield* executeDreamRunWithSlot({
        projectId,
        trigger: Option.getOrElse(
          decodeDreamTriggerOption(row.trigger),
          () => "scheduled" as const,
        ),
        reason: row.summary || undefined,
        ...(overrideNowIso === undefined ? {} : { nowIso: overrideNowIso }),
        existingQueuedRunId: row.id,
      }).pipe(
        Effect.ensuring(releaseProjectSlot(projectId)),
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logWarning("ProjectDreamService queued dream run skipped", {
            projectId,
            dreamRunId: row.id,
            error: error.message,
          }).pipe(Effect.as(Option.none<ProjectDreamRun>())),
        ),
      );
      if (Option.isSome(runOpt)) {
        completed.push(runOpt.value);
      }
    }
    return completed;
  });

  const processQueuedDreamsForProject: ProjectDreamService["Service"]["processQueuedDreamsForProject"] =
    Effect.fn("ProjectDreamService.processQueuedDreamsForProject")(
      function* (projectId, overrideNowIso) {
        const rows = yield* db.sql<DreamRunRow>`
        SELECT * FROM hub_dream_runs
        WHERE project_id = ${projectId} AND status = 'queued'
        ORDER BY started_at ASC
      `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "dream.listQueuedForProject", cause }),
          ),
        );
        return yield* processQueuedRows(rows, overrideNowIso);
      },
    );

  const processQueuedDreams: ProjectDreamService["Service"]["processQueuedDreams"] = Effect.fn(
    "ProjectDreamService.processQueuedDreams",
  )(function* (overrideNowIso) {
    const rows = yield* db.sql<DreamRunRow>`
      SELECT * FROM hub_dream_runs
      WHERE status = 'queued'
      ORDER BY started_at ASC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "dream.listQueued", cause }),
      ),
    );
    return yield* processQueuedRows(rows, overrideNowIso);
  });

  const listRuns: ProjectDreamService["Service"]["listRuns"] = Effect.fn(
    "ProjectDreamService.listRuns",
  )(function* (projectId, limit = DEFAULT_LIST_LIMIT) {
    const safeLimit = Math.max(1, Math.min(limit, MAX_LIST_LIMIT));
    const rows = yield* db.sql<DreamRunRow>`
      SELECT * FROM hub_dream_runs
      WHERE project_id = ${projectId}
      ORDER BY started_at DESC
      LIMIT ${safeLimit}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "dream.listRuns", cause }),
      ),
    );
    const decodedRuns: Array<ProjectDreamRun> = [];
    for (const row of rows) {
      const { run, invalidRevisionReasons } = yield* decodeDreamRunRow(row);
      if (invalidRevisionReasons.length > 0) {
        yield* Effect.logWarning("ProjectDreamService filtered invalid dream run revisions", {
          projectId,
          dreamRunId: row.id,
          reasons: invalidRevisionReasons,
        });
      }
      decodedRuns.push(run);
    }
    return decodedRuns;
  });

  const revertDreamRun: ProjectDreamService["Service"]["revertDreamRun"] = Effect.fn(
    "ProjectDreamService.revertDreamRun",
  )(function* (input) {
    yield* acquireProjectSlot(input.projectId, "revert");

    return yield* memoryService
      .withWriteLock((lockedMemory) =>
        Effect.gen(function* () {
          const rows = yield* db.sql<DreamRunRow>`
            SELECT * FROM hub_dream_runs
            WHERE project_id = ${input.projectId} AND id = ${input.dreamRunId}
            LIMIT 1
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "dream.revert.lookup", cause }),
            ),
          );
          const row = rows[0];
          if (row === undefined) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectDreamRun",
              id: input.dreamRunId,
            });
          }
          const { run, invalidRevisionReasons } = yield* decodeDreamRunRow(row);
          if (invalidRevisionReasons.length > 0) {
            return yield* new ProjectHubValidationError({
              field: "revisions",
              reason: `Cannot safely revert dream run '${input.dreamRunId}': ${invalidRevisionReasons.join("; ")}`,
            });
          }
          if (run.status === "reverted") {
            return yield* new ProjectHubConflictError({
              entity: "ProjectDreamRun",
              id: input.dreamRunId,
              reason: "Dream run has already been reverted.",
            });
          }
          if (run.status !== "completed") {
            return yield* new ProjectHubValidationError({
              field: "dreamRunId",
              reason: `Cannot revert a dream run with status '${run.status}'.`,
            });
          }

          const revertReason = input.reason ?? `Reverted dream run ${input.dreamRunId}`;
          const batchOps: ReadonlyArray<ProjectMemoryService.ProjectMemoryRevertBatchOp> =
            run.revisions.map((entry) =>
              entry.beforeRevision !== null
                ? {
                    kind: "revert",
                    relPath: entry.relPath,
                    targetRevision: entry.beforeRevision,
                    expectedRevision: entry.afterRevision,
                    ...(typeof entry.beforeRevisionId === "string" &&
                    entry.beforeRevisionId.length > 0
                      ? { expectedTargetRevisionId: entry.beforeRevisionId }
                      : {}),
                    ...(typeof entry.beforeSha256 === "string" && entry.beforeSha256.length > 0
                      ? { expectedTargetSha256: entry.beforeSha256 }
                      : {}),
                    ...(entry.beforeSummary !== undefined
                      ? { expectedTargetSummary: entry.beforeSummary }
                      : {}),
                    ...(typeof entry.beforePinned === "boolean"
                      ? { expectedTargetPinned: entry.beforePinned }
                      : {}),
                    reason: revertReason,
                    actorKind: "user",
                  }
                : {
                    kind: "remove",
                    relPath: entry.relPath,
                    expectedRevision: entry.afterRevision,
                  },
            );

          // Pre-flight validate, stage temp files, commit ALL memory updates + hub_dream_runs
          // status transition in ONE atomic SQLite transaction FIRST, then apply live disk swaps.
          const revertedAt = yield* lockedMemory.applyRevertBatch({
            projectId: input.projectId,
            operations: batchOps,
            onInTransaction: Effect.fn("ProjectDreamService.markReverted")(function* () {
              const timestamp = yield* nowIso;
              const updated = yield* db.sql<{ readonly id: string }>`
                  UPDATE hub_dream_runs
                  SET status = 'reverted', reverted_at = ${timestamp}
                  WHERE id = ${input.dreamRunId} AND status = 'completed'
                  RETURNING id
                `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "dream.revert.update", cause }),
                ),
              );
              if (updated.length === 0) {
                return yield* new ProjectHubConflictError({
                  entity: "ProjectDreamRun",
                  id: input.dreamRunId,
                  reason: "Dream run is no longer in completed state.",
                });
              }
              return timestamp;
            }),
          });

          yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });

          return {
            ...run,
            status: "reverted",
            revertedAt,
          } satisfies ProjectDreamRun;
        }),
      )
      .pipe(Effect.ensuring(releaseProjectSlot(input.projectId)));
  });

  const sweepIdleDreams: ProjectDreamService["Service"]["sweepIdleDreams"] = Effect.fn(
    "ProjectDreamService.sweepIdleDreams",
  )(function* (overrideNowIso) {
    const projectIds = yield* configService.listEnabledProjectIds();
    const triggered: ProjectDreamRun[] = [];
    for (const projectId of projectIds) {
      const eligibility = yield* evaluateIdleEligibility(projectId, overrideNowIso);
      if (!eligibility.eligible) continue;
      const result = yield* triggerDream({
        projectId,
        trigger: "idle",
        reason: `Idle window elapsed (${Math.floor(eligibility.idleMinutesElapsed ?? 0)}m idle, ${eligibility.completedEventCount} events since last dream).`,
        ...(overrideNowIso === undefined ? {} : { nowIso: overrideNowIso }),
      }).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logWarning("ProjectDreamService idle sweep skipped project", {
            projectId,
            error: error.message,
          }).pipe(Effect.as(Option.none<ProjectDreamRun>())),
        ),
      );
      if (Option.isSome(result)) {
        triggered.push(result.value);
      }
    }
    return triggered;
  });

  return ProjectDreamService.of({
    evaluateIdleEligibility,
    triggerDream,
    listRuns,
    revertDreamRun,
    sweepIdleDreams,
    recoverStuckRunning,
    listProjectsWithQueued,
    processQueuedDreams,
    processQueuedDreamsForProject,
  });
});

export const layer = Layer.effect(ProjectDreamService, make);
