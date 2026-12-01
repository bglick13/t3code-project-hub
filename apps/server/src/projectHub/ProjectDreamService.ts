import {
  isLiveSubagentShell,
  ModelSelection,
  NonNegativeInt,
  PositiveInt,
  type ProjectArtifactMeta,
  type ProjectBoardTask,
  type ProjectDreamCodeDriftFinding,
  type ProjectDreamErrorCategory,
  type ProjectDreamErrorDiagnostic,
  type ProjectDreamRun,
  ProjectDreamRunDiagnostics,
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
import { parseGfmMarkdown } from "@t3tools/shared/markdownTaskList";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectDreamCodeDrift from "./ProjectDreamCodeDrift.ts";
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
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import {
  encodeJson,
  makeSha256Hasher,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

export const MEMORY_INDEX_BUDGET_CHARS = 1_200;
const MAX_PROPOSED_TASKS_PER_RUN = 3;
export const DREAM_PROPOSED_TASK_LABEL = "proposed-by=dream";
export const DREAM_PROPOSED_TASK_PRIORITY = 900;
const WEEKLY_ROLLUP_MIN_AGE_MS = 7 * 86_400_000;
const MAX_WEEKLY_ROLLUPS_PER_RUN = 4;
const MAX_WEEKLY_DAY_EXCERPT_CHARS = 500;
const MAX_DREAM_BRIEF_BODY_CHARS = 900;
const DREAM_BRIEF_DEDUPE_WINDOW_MINUTES = 24 * 60;
const MAX_PROPOSED_TASK_TITLE_CHARS = 160;
const MAX_PROPOSED_TASK_DESCRIPTION_CHARS = 1_200;
const MAX_EPISODIC_FILES = 20;
const MAX_RECENT_ARTIFACTS = 15;
const MAX_ARTIFACT_PREVIEW_CHARS = 1_000;
// Dense memory has measured close to one token per UTF-8 byte, so count bytes as tokens.
const DREAM_BYTES_PER_TOKEN = 1;
// Our prompt's share, leaving room for the provider's system prompt and output in a 200K window.
export const DREAM_PROMPT_MAX_TOKENS = 120_000;
// A MEMORY.md within this share is shown whole and may be rewritten; past it, the dream leaves
// it out and reports that it needs manual or agentic consolidation.
const DREAM_MEMORY_INDEX_MAX_TOKENS = 90_000;
const MAX_EPISODIC_PROMPT_TOKENS = 2_500;
const MEMORY_OVER_BUDGET_NOTICE =
  "MEMORY.md exceeds the dream budget; needs manual or agentic consolidation.";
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

export interface ProjectDreamProposedTask {
  readonly title: string;
  readonly description?: string | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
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
  readonly codeDriftFindings?: ReadonlyArray<ProjectDreamCodeDriftFinding> | undefined;
  readonly reason?: string | undefined;
}

export interface ProjectDreamOutput {
  readonly summary: string;
  readonly updates: ReadonlyArray<ProjectDreamMemoryUpdate>;
  readonly proposedTasks?: ReadonlyArray<ProjectDreamProposedTask> | undefined;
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
  proposedTasks: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        title: Schema.String,
        description: Schema.String,
        labels: Schema.NullOr(Schema.Array(Schema.String)),
      }),
    ),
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

const normalizeDreamConsolidationProposedTasks = (
  proposedTasks:
    | Schema.Schema.Type<typeof DreamConsolidationOutputSchema>["proposedTasks"]
    | undefined,
): ReadonlyArray<ProjectDreamProposedTask> =>
  Array.isArray(proposedTasks)
    ? proposedTasks.map((task) => ({
        title: task.title,
        description: task.description,
        ...(Array.isArray(task.labels) ? { labels: task.labels } : {}),
      }))
    : [];

const LegacyDreamRunRevisionSchema = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  fromRevision: Schema.NullOr(NonNegativeInt),
  toRevision: PositiveInt,
});

const decodeDreamTriggerOption = Schema.decodeUnknownOption(ProjectDreamTrigger);
const decodeDreamRunStatusOption = Schema.decodeUnknownOption(ProjectDreamRunStatus);
const decodeDreamRunDiagnosticsOption = Schema.decodeUnknownOption(ProjectDreamRunDiagnostics);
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

export interface OpenUserRequestsBlock {
  readonly body: string;
  readonly fullSection: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly endsInOpenBlock: boolean;
}

const OPEN_USER_REQUESTS_HEADING_PATTERN =
  /^open\s+user\s+requests(?:\s*\(pinned\s+across\s+rotations\))?$/i;
const TRUNCATION_MARKER_PATTERN =
  /\.\.\.\[capped to index budget\]|\.\.\.\[truncated\]|^\s*(?:\.\.\.|…)\s*$/im;
// The line endings micromark recognizes, so line indexes agree with parser positions.
const MARKDOWN_LINE_BREAK = /\r\n|\r|\n/;

type MarkdownNode = ReturnType<typeof parseGfmMarkdown>["children"][number];

const markdownNodeText = (node: MarkdownNode): string => {
  if ("value" in node) return node.value;
  if (!("children" in node)) return "";
  let text = "";
  for (const child of node.children) text += markdownNodeText(child);
  return text;
};

const APPEND_PROBE = "t3-append-probe";

// Only a trailing unclosed fence or raw HTML block survives the blank line before appended content.
const swallowsAppendedContent = (markdown: string): boolean => {
  if (markdown.trim().length === 0) return false;
  const last = parseGfmMarkdown(`${markdown}\n\n# ${APPEND_PROBE}`).children.at(-1);
  return last === undefined || last.type !== "heading" || markdownNodeText(last) !== APPEND_PROBE;
};

/** Closes a trailing unclosed fence, or drops a trailing raw HTML block, so appended content renders. */
const closeSwallowingTail = (markdown: string): string => {
  const trimmed = markdown.trimEnd();
  if (!swallowsAppendedContent(trimmed)) return trimmed;
  const start = parseGfmMarkdown(trimmed).children.at(-1)?.position?.start.offset ?? 0;
  const fence = /^(`{3,}|~{3,})/.exec(trimmed.slice(start))?.[1];
  if (fence !== undefined && !swallowsAppendedContent(`${trimmed}\n${fence}`)) {
    return `${trimmed}\n${fence}`;
  }
  return trimmed.slice(0, start).trimEnd();
};

export const extractOpenUserRequestsBlock = (
  markdown: string | null | undefined,
): OpenUserRequestsBlock | null => {
  if (markdown == null || markdown.trim().length === 0) return null;
  const blocks = parseGfmMarkdown(markdown).children;
  const headingIndex = blocks.findIndex(
    (block) =>
      block.type === "heading" &&
      OPEN_USER_REQUESTS_HEADING_PATTERN.test(markdownNodeText(block).trim()),
  );
  const heading = blocks[headingIndex];
  if (heading === undefined || heading.type !== "heading" || heading.position === undefined) {
    return null;
  }
  const nextHeading = blocks
    .slice(headingIndex + 1)
    .find((block) => block.type === "heading" && block.depth <= heading.depth);

  const lines = markdown.split(MARKDOWN_LINE_BREAK);
  const isBlank = (index: number) => (lines[index] ?? "").trim().length === 0;
  const startLine = heading.position.start.line - 1;
  let bodyStart = heading.position.end.line;
  let endLine =
    nextHeading?.position === undefined ? lines.length : nextHeading.position.start.line - 1;
  while (endLine > bodyStart && isBlank(endLine - 1)) endLine -= 1;
  while (bodyStart < endLine && isBlank(bodyStart)) bodyStart += 1;
  // An indented heading would join a list item that precedes it wherever the section is restored.
  const fullSection = lines.slice(startLine, endLine).join("\n").trim();
  return {
    body: lines.slice(bodyStart, endLine).join("\n"),
    fullSection,
    startLine,
    endLine,
    endsInOpenBlock: swallowsAppendedContent(fullSection),
  };
};

interface MarkdownSection {
  readonly heading: string;
  readonly depth: number;
  readonly startLine: number;
  /** First line after the heading (setext headings span two lines). */
  readonly bodyLine: number;
  /** Exclusive: the next heading of the same or a higher level, or the end. */
  readonly endLine: number;
}

/** Top-level heading sections; the GFM parser keeps headings inside fences out of it. */
const listMarkdownSections = (markdown: string): ReadonlyArray<MarkdownSection> => {
  const lineCount = markdown.split(MARKDOWN_LINE_BREAK).length;
  const headings = parseGfmMarkdown(markdown).children.flatMap((block) =>
    block.type === "heading" && block.position !== undefined
      ? [
          {
            heading: markdownNodeText(block).trim(),
            depth: block.depth,
            startLine: block.position.start.line - 1,
            bodyLine: block.position.end.line,
          },
        ]
      : [],
  );
  return headings.map((heading, index) => ({
    ...heading,
    endLine:
      headings.slice(index + 1).find((next) => next.depth <= heading.depth)?.startLine ?? lineCount,
  }));
};

const isOpenUserRequestsSection = (section: MarkdownSection): boolean =>
  OPEN_USER_REQUESTS_HEADING_PATTERN.test(section.heading);

// Each Open User Requests section on its own: Markdown context (lists, code) ends at a heading.
const openUserRequestsEntries = (
  markdown: string | null | undefined,
): ReadonlyArray<PinnedBodyLineEntry> => {
  if (markdown == null || markdown.trim().length === 0) return [];
  const lines = markdown.split(MARKDOWN_LINE_BREAK);
  const entries: Array<PinnedBodyLineEntry> = [];
  let coveredUntil = -1;
  for (const section of listMarkdownSections(markdown)) {
    if (!isOpenUserRequestsSection(section) || section.startLine < coveredUntil) continue;
    coveredUntil = section.endLine;
    // Drop only blank edge lines: leading spaces decide whether a bullet renders as code.
    const body = lines.slice(section.bodyLine, section.endLine);
    while (body.length > 0 && body[0]!.trim().length === 0) body.shift();
    entries.push(...extractPinnedBodyEntries(body.join("\n")));
  }
  return entries;
};

/** True when every Open User Requests entry in `previous` (any matching section) is still in `next`. */
export const keepsAllOpenUserRequests = (
  previous: string | null | undefined,
  next: string,
): boolean => {
  const candidates = openUserRequestsEntries(next);
  const used = new Set<number>();
  return openUserRequestsEntries(previous).every((entry) => {
    const match = candidates.findIndex(
      (candidate, index) =>
        !used.has(index) &&
        candidate.role === entry.role &&
        candidate.blockquoteDepth === entry.blockquoteDepth &&
        isPinnedLinePreserved(entry.text, candidate.text),
    );
    if (match === -1) return false;
    used.add(match);
    return true;
  });
};

type PinnedLineRole = "literal" | "task" | "item" | "text";

interface PinnedBodyLineEntry {
  readonly text: string;
  readonly role: PinnedLineRole;
  readonly blockquoteDepth: number;
}

// One entry per rendered line, tagged with the block context the GFM parser gives it, so a request
// moved into code, raw HTML, a blockquote, or out of its task item no longer counts as preserved.
const extractPinnedBodyEntries = (body: string): ReadonlyArray<PinnedBodyLineEntry> => {
  const lines = body.split(MARKDOWN_LINE_BREAK);
  const roles: Array<PinnedLineRole | null> = lines.map(() => "text");
  const depths = lines.map(() => 0);
  const entries: Array<PinnedBodyLineEntry> = [];
  const visit = (node: MarkdownNode, depth: number) => {
    if (node.position === undefined) return;
    const first = node.position.start.line - 1;
    const last = node.position.end.line - 1;
    if (node.type === "code") {
      roles.fill(null, first, last + 1);
      for (const line of node.value.split(MARKDOWN_LINE_BREAK)) {
        if (line.trim().length > 0) {
          entries.push({ text: line.trim(), role: "literal", blockquoteDepth: depth });
        }
      }
    } else if (node.type === "html") {
      roles.fill("literal", first, last + 1);
    } else if (node.type === "blockquote") {
      depths.fill(depth + 1, first, last + 1);
      for (const child of node.children) visit(child, depth + 1);
    } else if (node.type === "list" || node.type === "listItem") {
      if (node.type === "listItem")
        roles[first] = typeof node.checked === "boolean" ? "task" : "item";
      for (const child of node.children) visit(child, depth);
    }
  };
  for (const block of parseGfmMarkdown(body).children) visit(block, 0);
  for (let index = 0; index < lines.length; index += 1) {
    const role = roles[index] ?? null;
    const depth = depths[index] ?? 0;
    const line = lines[index] ?? "";
    const text = (depth > 0 ? line.replace(/^(?:[ \t]*>)+/, "") : line).trim();
    if (role !== null && text.length > 0) entries.push({ text, role, blockquoteDepth: depth });
  }
  return entries;
};

const isPinnedLinePreserved = (previousLine: string, candidateLine: string): boolean => {
  if (candidateLine === previousLine) return true;
  if (!candidateLine.startsWith(previousLine)) return false;
  const nextChar = candidateLine.charAt(previousLine.length);
  return /^[\s([-–—:;,.]/.test(nextChar);
};

const areAllPinnedLinesPreserved = (
  previous: OpenUserRequestsBlock,
  candidate: OpenUserRequestsBlock | null,
): boolean => {
  if (candidate === null || candidate.body.length === 0) return false;
  if (candidate.endsInOpenBlock && !previous.endsInOpenBlock) return false;
  const prevEntries = extractPinnedBodyEntries(previous.body);
  if (prevEntries.length === 0) return true;
  const candidateEntries = extractPinnedBodyEntries(candidate.body);
  const used = new Set<number>();
  for (const prevEntry of prevEntries) {
    const matchIdx = candidateEntries.findIndex(
      (entry, idx) =>
        !used.has(idx) &&
        entry.role === prevEntry.role &&
        entry.blockquoteDepth === prevEntry.blockquoteDepth &&
        isPinnedLinePreserved(prevEntry.text, entry.text),
    );
    if (matchIdx === -1) return false;
    used.add(matchIdx);
  }
  return true;
};

const capOtherContentSafeForPinnedAppend = (otherContent: string, budget: number): string => {
  if (otherContent.trim().length === 0) return "";
  let reserve = 0;
  for (let attempt = 0; attempt < 3 && budget - reserve > 0; attempt += 1) {
    const safe = closeSwallowingTail(enforceMemoryIndexBudget(otherContent, budget - reserve));
    if (safe.length <= budget) return safe;
    reserve += safe.length - budget;
  }
  return "";
};

const isOpenUserRequestsTruncated = (
  previous: OpenUserRequestsBlock,
  next: OpenUserRequestsBlock,
): boolean => {
  if (next.body.length === 0) return true;
  if (next.endsInOpenBlock && !previous.endsInOpenBlock) return true;
  if (TRUNCATION_MARKER_PATTERN.test(next.body) && !TRUNCATION_MARKER_PATTERN.test(previous.body)) {
    return true;
  }
  if (next.body.length < previous.body.length && previous.body.startsWith(next.body)) {
    return true;
  }
  if (!areAllPinnedLinesPreserved(previous, next)) {
    return true;
  }
  return false;
};

export const preserveOpenUserRequestsInMemory = (
  previousMemory: string | null | undefined,
  nextMemory: string,
): { readonly content: string; readonly preserved: boolean } => {
  const previousBlock = extractOpenUserRequestsBlock(previousMemory);
  if (previousBlock === null || previousBlock.body.length === 0) {
    return { content: nextMemory, preserved: false };
  }

  const nextBlock = extractOpenUserRequestsBlock(nextMemory);
  if (nextBlock === null) {
    const closedNext = closeSwallowingTail(nextMemory);
    const merged =
      closedNext.length === 0
        ? `${previousBlock.fullSection}\n`
        : `${closedNext}\n\n${previousBlock.fullSection}\n`;
    const verified = areAllPinnedLinesPreserved(
      previousBlock,
      extractOpenUserRequestsBlock(merged),
    );
    return { content: merged, preserved: verified };
  }

  if (isOpenUserRequestsTruncated(previousBlock, nextBlock)) {
    const lines = nextMemory.split(MARKDOWN_LINE_BREAK);
    const before = lines.slice(0, nextBlock.startLine);
    const after = lines.slice(nextBlock.endLine);
    const rebuilt = [...before, ...previousBlock.fullSection.split("\n"), ...after]
      .join("\n")
      .trimEnd();
    const candidate = `${rebuilt}\n`;
    const verified = areAllPinnedLinesPreserved(
      previousBlock,
      extractOpenUserRequestsBlock(candidate),
    );
    return { content: candidate, preserved: verified };
  }

  return { content: nextMemory, preserved: false };
};

export const enforceMemoryIndexBudgetPreservingOpenRequests = (
  previousMemory: string | null | undefined,
  nextMemory: string,
  maxChars: number,
): { readonly content: string; readonly preserved: boolean } => {
  const previousBlock = extractOpenUserRequestsBlock(previousMemory);
  const hasPreviousPinned = previousBlock !== null && previousBlock.body.length > 0;
  const { content: protectedContent, preserved: restoredSection } =
    preserveOpenUserRequestsInMemory(previousMemory, nextMemory);
  const trimmed = protectedContent.trim();
  if (trimmed.length === 0) {
    return { content: "", preserved: false };
  }

  let finalContent: string;
  let preserved = restoredSection;

  if (trimmed.length + 1 <= maxChars) {
    finalContent = `${trimmed}\n`;
  } else {
    const activeBlock = extractOpenUserRequestsBlock(protectedContent);
    if (activeBlock === null || activeBlock.body.length === 0) {
      finalContent = enforceMemoryIndexBudget(protectedContent, maxChars);
    } else {
      const lines = protectedContent.split(MARKDOWN_LINE_BREAK);
      const otherLines = [
        ...lines.slice(0, activeBlock.startLine),
        ...lines.slice(activeBlock.endLine),
      ];
      const otherContent = otherLines.join("\n").trim();
      const pinnedSection = activeBlock.fullSection;
      const remainingForOther = maxChars - pinnedSection.length - 3;

      if (remainingForOther <= 0 || otherContent.length === 0) {
        finalContent = `${pinnedSection}\n`;
        preserved = true;
      } else {
        const cappedOther = capOtherContentSafeForPinnedAppend(otherContent, remainingForOther);
        finalContent =
          cappedOther.length === 0 ? `${pinnedSection}\n` : `${cappedOther}\n\n${pinnedSection}\n`;
        preserved = true;
      }
    }
  }

  if (hasPreviousPinned) {
    let finalBlock = extractOpenUserRequestsBlock(finalContent);
    if (!areAllPinnedLinesPreserved(previousBlock, finalBlock)) {
      const pinnedSection = previousBlock.fullSection;
      const remainingForOther = maxChars - pinnedSection.length - 3;
      const strippedOther = closeSwallowingTail(finalContent);
      const cappedOther =
        remainingForOther > 0
          ? capOtherContentSafeForPinnedAppend(strippedOther, remainingForOther)
          : "";
      finalContent =
        cappedOther.length === 0 ? `${pinnedSection}\n` : `${cappedOther}\n\n${pinnedSection}\n`;
      finalBlock = extractOpenUserRequestsBlock(finalContent);
      preserved = true;
    }
    const verified = areAllPinnedLinesPreserved(previousBlock, finalBlock);
    return {
      content: finalContent,
      preserved: preserved && verified,
    };
  }

  return { content: finalContent, preserved };
};

const DAILY_EPISODIC_PATH_PATTERN = /^episodic\/(\d{4})-(\d{2})-(\d{2})\.md$/i;

const isoWeekKeyFromUtc = (utc: DateTime.Utc): string => {
  const parts = DateTime.toPartsUtc(utc);
  const dayNum = parts.weekDay === 0 ? 7 : parts.weekDay;
  const thursday = DateTime.add(utc, { days: 4 - dayNum });
  const isoYear = DateTime.toPartsUtc(thursday).year;
  const yearStart = DateTime.makeUnsafe({ year: isoYear, month: 1, day: 1 });
  const diffDays = Math.floor(
    (DateTime.toEpochMillis(thursday) - DateTime.toEpochMillis(yearStart)) / 86_400_000,
  );
  const weekNo = Math.floor(diffDays / 7) + 1;
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
};

const parseDailyEpisodicDate = (
  relPath: string,
): { readonly dateStr: string; readonly epochMs: number; readonly weekKey: string } | null => {
  const match = DAILY_EPISODIC_PATH_PATTERN.exec(relPath.trim());
  if (match === null) return null;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const dtOpt = DateTime.make({ year, month, day });
  if (Option.isNone(dtOpt)) return null;
  const parts = DateTime.toPartsUtc(dtOpt.value);
  if (parts.year !== year || parts.month !== month || parts.day !== day) {
    return null;
  }
  return {
    dateStr: `${match[1]}-${match[2]}-${match[3]}`,
    epochMs: DateTime.toEpochMillis(dtOpt.value),
    weekKey: isoWeekKeyFromUtc(dtOpt.value),
  };
};

const condenseDailyEpisodicBody = (content: string): string => {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("# "));
  const picked: Array<string> = [];
  let chars = 0;
  for (const line of lines) {
    if (picked.length >= 6) break;
    const bullet = /^[-*]\s+/.test(line) ? line : `- ${line}`;
    const addition = picked.length === 0 ? bullet.length : bullet.length + 1;
    if (chars + addition > MAX_WEEKLY_DAY_EXCERPT_CHARS) {
      if (picked.length === 0) {
        picked.push(
          `${bullet.slice(0, Math.max(1, MAX_WEEKLY_DAY_EXCERPT_CHARS - 3)).trimEnd()}...`,
        );
      }
      break;
    }
    picked.push(bullet);
    chars += addition;
  }
  return picked.length > 0 ? picked.join("\n") : "- (no summary lines)";
};

const buildWeeklyEpisodicRollupUpdates = (input: {
  readonly currentMemoryFiles: ReadonlyArray<ProjectMemoryFile>;
  readonly watermarkAt: string;
}): ReadonlyArray<ProjectDreamMemoryUpdate> => {
  const watermarkMs = parseIsoEpochMs(input.watermarkAt);
  if (watermarkMs === null) return [];

  const existingByFolded = new Map(
    input.currentMemoryFiles.map((file) => [
      ProjectMemoryService.foldMemoryRelPath(file.relPath),
      file,
    ]),
  );

  const groupedByWeek = new Map<
    string,
    Array<{ readonly dateStr: string; readonly file: ProjectMemoryFile }>
  >();

  for (const file of input.currentMemoryFiles) {
    const parsed = parseDailyEpisodicDate(file.relPath);
    if (parsed === null) continue;
    if (watermarkMs - parsed.epochMs < WEEKLY_ROLLUP_MIN_AGE_MS) continue;
    const entries = groupedByWeek.get(parsed.weekKey) ?? [];
    entries.push({ dateStr: parsed.dateStr, file });
    groupedByWeek.set(parsed.weekKey, entries);
  }

  if (groupedByWeek.size === 0) return [];

  const sortedWeeks = Array.from(groupedByWeek.keys()).toSorted().reverse();
  const updates: Array<ProjectDreamMemoryUpdate> = [];

  for (const weekKey of sortedWeeks) {
    if (updates.length >= MAX_WEEKLY_ROLLUPS_PER_RUN) break;
    const targetRelPath = `episodic/weekly/${weekKey}.md`;
    const foldedTarget = ProjectMemoryService.foldMemoryRelPath(targetRelPath);

    const entries = (groupedByWeek.get(weekKey) ?? []).toSorted((a, b) =>
      a.dateStr.localeCompare(b.dateStr),
    );
    const sections: Array<string> = [
      `# Weekly Episodic Rollup (${weekKey})`,
      "",
      "Condensed from daily episodic logs older than 7 days. Raw daily history remains preserved in `episodic/`.",
    ];
    for (const entry of entries) {
      sections.push(
        "",
        `## ${entry.dateStr} (\`${entry.file.relPath}\`, r${entry.file.revision})`,
        condenseDailyEpisodicBody(entry.file.content),
      );
    }
    const content = `${sections.join("\n").trimEnd()}\n`;
    const existing = existingByFolded.get(foldedTarget);
    if (existing !== undefined && existing.content === content) {
      continue;
    }

    updates.push({
      relPath: existing?.relPath ?? targetRelPath,
      content,
      summary: `Weekly episodic rollup for ${weekKey} (${entries.length} daily log${entries.length === 1 ? "" : "s"})`,
      reason: `Weekly episodic rollup (${weekKey})`,
    });
  }

  return updates;
};

const normalizeProposedTaskSlug = (title: string): string =>
  title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const buildCodeDriftProposedTask = (
  driftFindings: ReadonlyArray<ProjectDreamCodeDriftFinding>,
): ProjectDreamProposedTask | null => {
  if (driftFindings.length === 0) return null;
  const lines = driftFindings
    .slice(0, 8)
    .map(
      (finding) =>
        `- \`${finding.citedPath}\` (cited in ${finding.memoryRelPaths.map((p) => `\`${p}\``).join(", ")})`,
    );
  const overflow = driftFindings.length - Math.min(driftFindings.length, 8);
  if (overflow > 0) {
    lines.push(`- (+${overflow} more stale path(s))`);
  }
  return {
    title: "Update stale code paths in project memory",
    description: [
      "Read-only Dream code-drift check found memory citations whose paths no longer exist in the workspace:",
      ...lines,
      "",
      "Review and update or prune these references in Project Memory.",
    ].join("\n"),
    labels: [DREAM_PROPOSED_TASK_LABEL, "area=memory", "code-drift"],
  };
};

const formatDreamBriefOutbox = (input: {
  readonly trigger: ProjectDreamTrigger;
  readonly summary: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly weeklyRollupPaths: ReadonlyArray<string>;
  readonly preDrift: ReadonlyArray<ProjectDreamCodeDriftFinding>;
  readonly postDrift: ReadonlyArray<ProjectDreamCodeDriftFinding>;
  readonly proposedTasks: ReadonlyArray<ProjectBoardTask>;
}): { readonly title: string; readonly body: string } => {
  const title = input.trigger === "scheduled" ? "Nightly Dream Brief" : "Dream Brief";
  const lines: Array<string> = [input.summary.trim()];

  if (input.changedPaths.length > 0) {
    const shown = input.changedPaths.slice(0, 6).join(", ");
    const extra = input.changedPaths.length > 6 ? ` (+${input.changedPaths.length - 6} more)` : "";
    lines.push(`Memory updated (${input.changedPaths.length}): ${shown}${extra}`);
  }
  if (input.weeklyRollupPaths.length > 0) {
    lines.push(`Weekly rollups: ${input.weeklyRollupPaths.slice(0, 4).join(", ")}`);
  }
  if (input.postDrift.length > 0) {
    const shown = input.postDrift
      .slice(0, 5)
      .map((f) => f.citedPath)
      .join(", ");
    const extra = input.postDrift.length > 5 ? ` (+${input.postDrift.length - 5} more)` : "";
    lines.push(`Code drift (${input.postDrift.length} stale): ${shown}${extra}`);
  } else if (input.preDrift.length > 0) {
    lines.push(`Code drift resolved: ${input.preDrift.length} stale path(s) cleaned up.`);
  }
  if (input.proposedTasks.length > 0) {
    const shown = input.proposedTasks
      .slice(0, MAX_PROPOSED_TASKS_PER_RUN)
      .map((task) => `#${task.seq} ${task.title}`)
      .join("; ");
    lines.push(`Proposed follow-up tasks (waiting): ${shown}`);
  }

  const rawBody = lines.filter((line) => line.length > 0).join("\n");
  const body =
    rawBody.length <= MAX_DREAM_BRIEF_BODY_CHARS
      ? rawBody
      : `${rawBody.slice(0, MAX_DREAM_BRIEF_BODY_CHARS - 3).trimEnd()}...`;
  return { title, body };
};

const isInstructionsRelPath = (rawPath: string): boolean => {
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+$/, "");
  return ProjectMemoryService.foldMemoryRelPath(cleaned) === "instructions.md";
};

const isWeeklyEpisodicRelPath = (foldedRelPath: string): boolean =>
  foldedRelPath === "episodic/weekly" || foldedRelPath.startsWith("episodic/weekly/");

const canonicalizeDreamRelPath = (
  rawPath: string,
): Effect.Effect<
  | { readonly kind: "blocked_instructions" }
  | { readonly kind: "blocked_weekly_rollup" }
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
      if (isWeeklyEpisodicRelPath(folded)) {
        return { kind: "blocked_weekly_rollup" } as const;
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

const DREAM_PROMPT_TRUNCATION_MARKER = "[truncated for the dream prompt";

export const estimateDreamTokens = (text: string): number =>
  Math.ceil(Buffer.byteLength(text, "utf8") / DREAM_BYTES_PER_TOKEN);

const sliceToTokens = (text: string, tokens: number): string =>
  Buffer.from(text, "utf8")
    .subarray(0, Math.max(0, Math.floor(tokens * DREAM_BYTES_PER_TOKEN)))
    .toString("utf8")
    .replace(/�+$/, "");

const clipToTokens = (
  content: string,
  tokens: number,
): { readonly body: string; readonly whole: boolean } => {
  if (estimateDreamTokens(content) <= tokens) return { body: content, whole: true };
  const shown = sliceToTokens(content, tokens - 40);
  return {
    body: `${shown}\n...${DREAM_PROMPT_TRUNCATION_MARKER}: showing ${shown.length} of ${content.length} characters]`,
    whole: false,
  };
};

export interface DreamPromptPlan {
  readonly prompt: string;
  /** Existing files the model saw whole; it may rewrite only these. */
  readonly fullyShownRelPaths: ReadonlySet<string>;
  /** MEMORY.md was left out: it alone exceeds its share of the budget. */
  readonly memoryIndexOverBudget: boolean;
}

/**
 * Builds the dream prompt inside a token budget: rules, then MEMORY.md (never cut), then pinned
 * and other memory files, episodic notes, tasks and artifacts while the budget lasts.
 */
export const planDreamPrompt = (
  input: ProjectDreamInput,
  maxTokens: number = DREAM_PROMPT_MAX_TOKENS,
): DreamPromptPlan => {
  const fullyShownRelPaths = new Set<string>();
  const head: string[] = [
    "You are the Project Hub Sleep-Time Memory Consolidator ('Dreaming').",
    "Distill recent episodic logs, completed Board tasks, and published Artifacts into concise, durable project memory updates.",
    "",
    "Strict rules:",
    `- Keep \`MEMORY.md\` strictly under ${input.memoryIndexBudgetChars} characters. It is a lean pointer index linking to \`decisions.md\` and \`topics/*.md\`.`,
    "- NEVER modify `INSTRUCTIONS.md` or write under `episodic/weekly/` (weekly rollups are managed automatically).",
    "- NEVER drop or truncate any `## Open User Requests` (or `## Open User Requests (Pinned Across Rotations)`) section in any file. Writes that drop one are rejected.",
    `- Only rewrite an existing file that is shown in full below. Files marked \`${DREAM_PROMPT_TRUNCATION_MARKER}\` or not shown are partial to you; updates to them are dropped.`,
    "- Record durable architectural/product decisions in `decisions.md` and deeper subject notes in `topics/*.md`.",
    "- If stale workspace paths are listed under Detected Code Drift, update or prune those pointers cleanly.",
    "- Only emit updates for files that actually need changes. Return an empty `updates` array if nothing meaningful changed.",
    `- Optionally propose up to ${MAX_PROPOSED_TASKS_PER_RUN} concrete follow-up Board tasks in \`proposedTasks\` (or \`null\` when none are needed).`,
    '- Reply ONLY with valid JSON matching: {"summary": string, "updates": [{"relPath": string, "content": string, "summary": string | null, "reason": string | null}], "proposedTasks": [{"title": string, "description": string, "labels": string[] | null}] | null}. Use `null` for optional fields when unchanged or omitted.',
  ];

  const index = input.currentMemoryFiles.find((f) => f.relPath === "MEMORY.md");
  const memoryIndexOverBudget =
    index !== undefined && estimateDreamTokens(index.content) > DREAM_MEMORY_INDEX_MAX_TOKENS;
  if (index !== undefined && memoryIndexOverBudget) {
    head.push(
      "",
      `## \`MEMORY.md\` is not shown (${Buffer.byteLength(index.content, "utf8")} bytes, over the dream budget)`,
      "Do not write `MEMORY.md` this run; updates to it are dropped. Consolidate the other files as usual.",
    );
  } else if (index !== undefined) {
    fullyShownRelPaths.add("MEMORY.md");
    if (index.content.length > input.memoryIndexBudgetChars) {
      head.push(
        "",
        `## Priority: \`MEMORY.md\` is ${index.content.length} characters, over its ${input.memoryIndexBudgetChars}-character budget`,
        "Your main job this run is to split it. You have its full text below. Move its detail into `topics/*.md` (and decisions into `decisions.md`), then rewrite `MEMORY.md` as a lean index that links to them. Copy the `## Open User Requests` section verbatim. Do not skip this because the file is long.",
      );
    }
    head.push("", `## MEMORY.md (rev ${index.revision})`, index.content);
  }

  // Reserve room for the omission notes the tail may add.
  let remaining = maxTokens - estimateDreamTokens(head.join("\n")) - 200;
  const tail: string[] = [];
  const add = (text: string): boolean => {
    const cost = estimateDreamTokens(text) + 1;
    if (cost > remaining) return false;
    tail.push(text);
    remaining -= cost;
    return true;
  };
  const addFile = (header: string, content: string, relPath: string, capTokens: number) => {
    const headerCost = estimateDreamTokens(header) + 2;
    if (remaining - headerCost < 64) return false;
    const { body, whole } = clipToTokens(content, Math.min(capTokens, remaining - headerCost));
    tail.push(`${header}\n${body}`);
    remaining -= headerCost + estimateDreamTokens(body);
    if (whole) fullyShownRelPaths.add(relPath);
    return true;
  };
  const addLines = (title: string, lines: ReadonlyArray<string>) => {
    if (lines.length === 0 || !add(`\n${title}`)) return;
    const shown = lines.findIndex((line) => !add(line));
    if (shown !== -1)
      tail.push(`- ...[${lines.length - shown} more omitted for the prompt budget]`);
  };

  add("");
  add(`Project Goal: ${clipToTokens(input.goal || "(not set)", 2_000).body}`);
  add(`Last Dream At: ${input.lastDreamAt ?? "never"}`);
  if (input.reason) add(`Trigger Reason: ${clipToTokens(input.reason, 1_000).body}`);
  addLines(
    "## Detected Code Drift (Missing Workspace Paths)",
    (input.codeDriftFindings ?? []).map(
      (finding) =>
        `- \`${finding.citedPath}\` (cited in ${finding.memoryRelPaths.map((p) => `\`${p}\``).join(", ")})`,
    ),
  );

  const others = input.currentMemoryFiles
    .filter((f) => f.relPath !== "MEMORY.md" && !f.relPath.startsWith("episodic/"))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  if (others.length > 0 && add("\n## Other Memory Files")) {
    const omitted = others.filter(
      (f) =>
        !addFile(
          `### ${f.relPath} (rev ${f.revision}${f.pinned ? ", pinned" : ""})`,
          f.content,
          f.relPath,
          Number.POSITIVE_INFINITY,
        ),
    );
    if (omitted.length > 0) {
      tail.push(`- ...[${omitted.length} more files not shown for the prompt budget]`);
    }
  }

  if (
    input.episodicMemoryFiles.length > 0 &&
    add("\n## Recent Episodic Memory (`episodic/*.md`)")
  ) {
    const omitted = input.episodicMemoryFiles.filter(
      (f) =>
        !addFile(
          `### ${f.relPath} (updated ${f.updatedAt})`,
          f.content,
          f.relPath,
          MAX_EPISODIC_PROMPT_TOKENS,
        ),
    );
    if (omitted.length > 0) {
      tail.push(`- ...[${omitted.length} more episodic notes not shown for the prompt budget]`);
    }
  }

  addLines(
    "## Completed Tasks Since Last Dream",
    input.completedTasks.map(
      (t) =>
        `- #${t.seq} ${t.title} (completed ${t.completedAt ?? t.updatedAt})${t.resultSummary ? `: ${t.resultSummary}` : ""}`,
    ),
  );
  addLines(
    "## New/Updated Artifacts Since Last Dream",
    input.recentArtifacts.map(
      ({ meta, contentPreview }) =>
        `- \`${meta.slug}\` (${meta.kind}, v${meta.currentVersion}): ${meta.title}${meta.summary ? `: ${meta.summary}` : ""}\n  Preview: ${contentPreview.slice(0, 400)}`,
    ),
  );

  return {
    prompt: [...head, ...tail].join("\n"),
    fullyShownRelPaths,
    memoryIndexOverBudget,
  };
};

const buildDreamConsolidationPrompt = (input: ProjectDreamInput): string =>
  planDreamPrompt(input).prompt;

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
  const driftFindings = input.codeDriftFindings ?? [];
  const driftProposal = buildCodeDriftProposedTask(driftFindings);

  if (!hasEpisodic && !hasTasks && !hasArtifacts) {
    if (driftFindings.length > 0) {
      return {
        summary: `Checked project memory and detected ${driftFindings.length} stale workspace path(s).`,
        updates: [],
        ...(driftProposal !== null ? { proposedTasks: [driftProposal] } : {}),
      };
    }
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

  const currentMemory = existingByPath.get("MEMORY.md")?.content;
  const { content: nextMemoryIndex } = enforceMemoryIndexBudgetPreservingOpenRequests(
    currentMemory,
    memoryLines.join("\n"),
    input.memoryIndexBudgetChars,
  );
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
    ...(driftProposal !== null ? { proposedTasks: [driftProposal] } : {}),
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
            const proposedTasks = normalizeDreamConsolidationProposedTasks(generated.proposedTasks);
            return {
              summary: generated.summary.trim() || "Consolidated project memory.",
              updates: normalizeDreamConsolidationUpdates(generated.updates),
              ...(proposedTasks.length > 0 ? { proposedTasks } : {}),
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
            const proposedTasks = normalizeDreamConsolidationProposedTasks(
              outcome.generated.proposedTasks,
            );
            return {
              summary: outcome.generated.summary.trim() || "Consolidated project memory.",
              updates: normalizeDreamConsolidationUpdates(outcome.generated.updates),
              ...(proposedTasks.length > 0 ? { proposedTasks } : {}),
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

const BEARER_SECRET_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_SECRET_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const API_KEY_PREFIX_RE = /\b(?:sk|pk|rk)-(?:proj-|ant-|api\d*-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const AWS_ACCESS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const URL_CREDENTIAL_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/g;

const SECRET_KEY_NAMES =
  "(?:x[-_])?api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|bearer[-_]?token|x[-_](?:auth|session|csrf|xsrf)[-_]?token|csrf[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|session[-_]?id|session|credentials?|token|secret|password|passwd|passphrase|proxy[-_]?authorization|authorization|set[-_]?cookies?|cookies?";

const HTTP_HEADER_SECRET_NAMES =
  "set-cookie|cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-session-token|x-csrf-token|x-xsrf-token";

const HTTP_HEADER_LINE_SECRET_RE = new RegExp(
  `^([ \\t]*(?:${HTTP_HEADER_SECRET_NAMES})[ \\t]*:)([ \\t]*)([^\\r\\n]+)`,
  "gim",
);

const INLINE_HTTP_HEADER_SECRET_RE = new RegExp(
  `(^|[\\s;,({\\["']|\\\\[nrt])((?:${HTTP_HEADER_SECRET_NAMES})[ \\t]*:)`,
  "gi",
);

const NEXT_HTTP_HEADER_SECRET_RE = new RegExp(
  `[ \\t]+(?:${HTTP_HEADER_SECRET_NAMES})[ \\t]*:`,
  "gi",
);

// Fail closed: a credential header's value runs to the line break or the next credential header
// (itself redacted the same way), whatever quotes, escapes, or brackets it contains. Losing the rest
// of a log line is acceptable; parsing quotes to keep it has leaked Digest parameters.
const scanInlineHttpHeaderValueEnd = (text: string, start: number): number => {
  const lineEnd = /[\r\n]/.exec(text.slice(start))?.index;
  const end = lineEnd === undefined ? text.length : start + lineEnd;
  const nextHeader = new RegExp(
    NEXT_HTTP_HEADER_SECRET_RE.source,
    NEXT_HTTP_HEADER_SECRET_RE.flags,
  );
  nextHeader.lastIndex = start;
  const next = nextHeader.exec(text);
  return next !== null && next.index < end ? next.index : end;
};

const redactInlineHttpHeaderSecrets = (raw: string): string => {
  const regex = new RegExp(INLINE_HTTP_HEADER_SECRET_RE.source, INLINE_HTTP_HEADER_SECRET_RE.flags);
  let output = "";
  let cursor = 0;
  while (true) {
    const match = regex.exec(raw);
    if (match === null) break;
    const nameEnd = match.index + match[0].length;
    const valueStart = nameEnd + (/^[ \t]*/.exec(raw.slice(nameEnd))?.[0].length ?? 0);
    const valueEnd = scanInlineHttpHeaderValueEnd(raw, valueStart);
    const value = raw.slice(valueStart, valueEnd).trim();
    regex.lastIndex = Math.max(valueEnd, nameEnd);
    if (value.length === 0 || value === "[REDACTED]") continue;
    output += `${raw.slice(cursor, nameEnd)}${valueStart > nameEnd ? raw.slice(nameEnd, valueStart) : " "}[REDACTED]`;
    cursor = valueEnd;
  }
  return output + raw.slice(cursor);
};

const STRUCTURED_SECRET_KEY_RE = new RegExp(
  `(?:(\\\\(?:["']))(${SECRET_KEY_NAMES})\\1(\\s*:\\s*)|(["'])(${SECRET_KEY_NAMES})\\4(\\s*:\\s*)|(?<![A-Za-z0-9_-])(${SECRET_KEY_NAMES})(\\s*[:=]\\s*)(?=[\\[{"']))`,
  "gi",
);

const UNQUOTED_KEY_VALUE_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEY_NAMES})(\\s*[=:]\\s*)(?:\\[REDACTED\\]|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|(?:Bearer|Basic|Token)\\s+[^\\s,;})&]+|[^\\s,;})\\]&]+)`,
  "gi",
);

const countPrecedingBackslashes = (text: string, index: number): number => {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count;
};

const scanStructuredValueEnd = (
  text: string,
  start: number,
  options: {
    readonly escaped: boolean;
    readonly outerQuote?: '"' | "'";
    readonly allowPrimitive: boolean;
  },
): number => {
  if (start >= text.length) return start;
  const first = text[start]!;

  if (options.escaped) {
    const outerQuote = options.outerQuote ?? '"';
    if (first === "\\" && (text[start + 1] === '"' || text[start + 1] === "'")) {
      const quote = text[start + 1]!;
      for (let i = start + 2; i < text.length; i += 1) {
        const ch = text[i]!;
        if (ch === quote) {
          const bsCount = countPrecedingBackslashes(text, i);
          if (bsCount % 4 === 1) {
            return i + 1;
          }
          if (ch === outerQuote && bsCount % 2 === 0) {
            return i;
          }
        } else if (ch === outerQuote && countPrecedingBackslashes(text, i) % 2 === 0) {
          return i;
        }
      }
      return text.length;
    }

    if (first === "[" || first === "{") {
      const stack: Array<"]" | "}"> = [first === "[" ? "]" : "}"];
      let inString: '"' | "'" | null = null;
      for (let i = start + 1; i < text.length; i += 1) {
        const ch = text[i]!;
        if (ch === '"' || ch === "'") {
          const bsCount = countPrecedingBackslashes(text, i);
          if (ch === outerQuote && bsCount % 2 === 0) {
            return i;
          }
          if (bsCount % 4 === 1) {
            if (inString === null) {
              inString = ch;
            } else if (inString === ch) {
              inString = null;
            }
          }
          continue;
        }
        if (inString !== null) continue;
        if (ch === "[") {
          stack.push("]");
        } else if (ch === "{") {
          stack.push("}");
        } else if (ch === "]" || ch === "}") {
          if (stack[stack.length - 1] === ch) {
            stack.pop();
            if (stack.length === 0) {
              return i + 1;
            }
          }
        }
      }
      return text.length;
    }

    if (!options.allowPrimitive) return start;
    let i = start;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === outerQuote && countPrecedingBackslashes(text, i) % 2 === 0) break;
      if (/[\s,;})\]\r\n]/.test(ch)) break;
      i += 1;
    }
    return i;
  }

  if (first === '"' || first === "'") {
    for (let i = start + 1; i < text.length; i += 1) {
      if (text[i] === first && countPrecedingBackslashes(text, i) % 2 === 0) {
        return i + 1;
      }
    }
    return text.length;
  }

  if (first === "[" || first === "{") {
    const stack: Array<"]" | "}"> = [first === "[" ? "]" : "}"];
    let inString: '"' | "'" | null = null;
    for (let i = start + 1; i < text.length; i += 1) {
      const ch = text[i]!;
      if (ch === '"' || ch === "'") {
        if (countPrecedingBackslashes(text, i) % 2 === 0) {
          if (inString === null) {
            inString = ch;
          } else if (inString === ch) {
            inString = null;
          }
        }
        continue;
      }
      if (inString !== null) continue;
      if (ch === "[") {
        stack.push("]");
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "]" || ch === "}") {
        if (stack[stack.length - 1] === ch) {
          stack.pop();
          if (stack.length === 0) {
            return i + 1;
          }
        }
      }
    }
    return text.length;
  }

  if (!options.allowPrimitive) return start;
  let i = start;
  while (i < text.length && !/[\s,;})\]\r\n]/.test(text[i]!)) {
    i += 1;
  }
  return i;
};

const redactStructuredSensitiveValues = (raw: string): string => {
  const regex = new RegExp(STRUCTURED_SECRET_KEY_RE.source, STRUCTURED_SECRET_KEY_RE.flags);
  let output = "";
  let cursor = 0;

  while (true) {
    const match = regex.exec(raw);
    if (match === null) break;
    const valueStart = match.index + match[0].length;
    const escapedQuote = match[1];
    const quotedQuote = match[4];

    if (
      escapedQuote === undefined &&
      quotedQuote === undefined &&
      raw.startsWith("[REDACTED]", valueStart)
    ) {
      regex.lastIndex = valueStart + "[REDACTED]".length;
      continue;
    }

    const valueEnd =
      escapedQuote !== undefined
        ? scanStructuredValueEnd(raw, valueStart, {
            escaped: true,
            outerQuote: escapedQuote[1] as '"' | "'",
            allowPrimitive: true,
          })
        : quotedQuote !== undefined
          ? scanStructuredValueEnd(raw, valueStart, {
              escaped: false,
              allowPrimitive: true,
            })
          : scanStructuredValueEnd(raw, valueStart, {
              escaped: false,
              allowPrimitive: false,
            });

    if (valueEnd <= valueStart) {
      regex.lastIndex = valueStart;
      continue;
    }

    const replacement =
      escapedQuote !== undefined
        ? `${escapedQuote}[REDACTED]${escapedQuote}`
        : quotedQuote !== undefined
          ? '"[REDACTED]"'
          : "[REDACTED]";

    output += raw.slice(cursor, valueStart) + replacement;
    cursor = valueEnd;
    regex.lastIndex = valueEnd;
  }

  return cursor === 0 ? raw : output + raw.slice(cursor);
};

export const redactSecretsFromErrorText = (raw: string): string =>
  redactInlineHttpHeaderSecrets(
    redactStructuredSensitiveValues(raw).replace(
      HTTP_HEADER_LINE_SECRET_RE,
      (full, prefix: string, space: string, value: string) =>
        value.trim() === "[REDACTED]"
          ? full
          : `${prefix}${space.length > 0 ? space : " "}[REDACTED]`,
    ),
  )
    .replace(UNQUOTED_KEY_VALUE_SECRET_RE, "$1$2[REDACTED]")
    .replace(BEARER_SECRET_RE, "$1 [REDACTED]")
    .replace(JWT_SECRET_RE, "[REDACTED]")
    .replace(API_KEY_PREFIX_RE, "[REDACTED]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED]")
    .replace(SLACK_TOKEN_RE, "[REDACTED]")
    .replace(GOOGLE_API_KEY_RE, "[REDACTED]")
    .replace(AWS_ACCESS_KEY_RE, "[REDACTED]")
    .replace(URL_CREDENTIAL_RE, "$1[REDACTED]@");

const sanitizeErrorText = (raw: string): string =>
  redactSecretsFromErrorText(raw.replace(ANSI_ESCAPE_RE, "")).replace(/\s+/g, " ").trim();

const truncateErrorMessage = (message: string, maxChars = MAX_ERROR_MESSAGE_CHARS): string => {
  const sanitized = sanitizeErrorText(message);
  if (sanitized.length <= maxChars) {
    return sanitized;
  }
  const suffix = "...";
  const end = Math.max(0, maxChars - suffix.length);
  return `${sanitized.slice(0, end).trimEnd()}${suffix}`;
};

const inferDreamErrorStage = (message: string): string => {
  const lower = message.toLowerCase();
  if (lower.startsWith("dream.executor.")) return "llm_generation";
  if (lower.startsWith("dream.recordpartialrevision") || lower.startsWith("memory.")) {
    return "memory_write";
  }
  if (lower.includes("relpath") || lower.includes("relative path")) return "path_validation";
  if (lower.includes("interrupted") || lower.includes("server restart")) return "interrupted";
  return "consolidation";
};

export const classifyDreamErrorDiagnostic = (
  errorMessage: string | null | undefined,
  modelSelection: ModelSelection | null,
): ProjectDreamErrorDiagnostic | null => {
  if (errorMessage == null || errorMessage.trim().length === 0) return null;
  const sanitized = sanitizeErrorText(errorMessage);
  const lower = sanitized.toLowerCase();
  const stage = inferDreamErrorStage(sanitized);

  let category: ProjectDreamErrorCategory = "unknown";
  let hint =
    "Consolidation failed before committing. Inspect the error detail or switch to Deterministic mode.";

  if (
    /\b401\b|\b403\b|unauthoriz|forbidden|invalid.{0,20}api.?key|authentication|not logged in|login required|expired.{0,20}token|invalid.{0,20}credentials/.test(
      lower,
    )
  ) {
    category = "auth";
    hint =
      "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.";
  } else if (
    /invalid schema|response_format|json_schema|structured output|json reply|failed to decode|expected json|additionalproperties|must include every key in properties/.test(
      lower,
    )
  ) {
    category = "schema";
    hint =
      "Model output failed the strict consolidation JSON schema. Try a model with structured output support or switch to Deterministic mode.";
  } else if (
    /timed?\s*out|etimedout|deadline exceeded|abort(?:ed|error)|request timeout/.test(lower)
  ) {
    category = "timeout";
    hint = "Provider request timed out. Retry manually or choose a faster consolidation model.";
  } else if (/\b429\b|rate.?limit|quota|too many requests|usage.?limit|exhausted/.test(lower)) {
    category = "rate_limit";
    hint =
      "Provider rate limit or quota reached. Wait for the window to reset or pick another model.";
  } else if (
    /model.{0,25}(?:not found|does not exist|unavailable|unsupported|deprecated|invalid)|unknown model|\b404\b/.test(
      lower,
    )
  ) {
    category = "model_unavailable";
    hint =
      "Selected model is unavailable for this provider. Pick an active model in Dreaming settings.";
  } else if (
    /no provider instance|provider.{0,20}(?:disabled|off|unavailable|not installed)|is off\. turn it on|cli.{0,20}not found|enoent/.test(
      lower,
    )
  ) {
    category = "provider_unavailable";
    hint =
      "Configured provider is unavailable or turned off. Enable it in Settings -> Providers or clear the Dream model override.";
  } else if (
    /econnrefused|econnreset|enotfound|fetch failed|network|socket hang up|\b502\b|\b503\b|\b504\b/.test(
      lower,
    )
  ) {
    category = "network";
    hint = "Network or upstream provider outage. Retry when connectivity recovers.";
  } else if (/expected revision|conflict|already in progress|claim/.test(lower)) {
    category = "write_conflict";
    hint =
      "Memory changed concurrently during consolidation. Retry Dream Now to apply against the latest revision.";
  } else if (/relpath|validation|must be a clean relative path|dot segments/.test(lower)) {
    category = "validation";
    hint = "Dream proposed an invalid memory path and rolled back safely.";
  } else if (/interrupted|server restart/.test(lower)) {
    category = "interrupted";
    hint =
      "Run was interrupted before completion and partial writes were rolled back. Trigger Dream Now to rerun.";
  }

  return {
    provider: modelSelection?.instanceId ?? null,
    model: modelSelection?.model ?? null,
    stage,
    category,
    hint,
  };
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
    readonly cancelActiveDream: (projectId: ProjectId) => Effect.Effect<void>;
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
  const outboxServiceOpt = yield* Effect.serviceOption(ProjectOutboxService.ProjectOutboxService);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;

  const resolveProjectWorkspaceRoot = Effect.fn("ProjectDreamService.resolveProjectWorkspaceRoot")(
    function* (projectId: ProjectId) {
      if (Option.isSome(projectServiceOpt)) {
        const projectOpt = yield* projectServiceOpt.value
          .getById(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const project = Option.getOrNull(projectOpt);
        if (project?.workspaceRoot && project.workspaceRoot.trim().length > 0) {
          return project.workspaceRoot.trim();
        }
      }
      return null;
    },
  );

  const detectCodeDriftSafe = Effect.fn("ProjectDreamService.detectCodeDriftSafe")(function* (
    workspaceRoot: string | null,
    memoryFiles: ReadonlyArray<Pick<ProjectMemoryFile, "relPath" | "content">>,
  ) {
    if (workspaceRoot === null || Option.isNone(fsOpt) || Option.isNone(pathOpt)) {
      return [] as ReadonlyArray<ProjectDreamCodeDriftFinding>;
    }
    const baseEffect = ProjectDreamCodeDrift.detectProjectMemoryCodeDrift({
      workspaceRoot,
      memoryFiles,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fsOpt.value),
      Effect.provideService(Path.Path, pathOpt.value),
    );
    return yield* (
      Option.isSome(spawnerOpt)
        ? baseEffect.pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerOpt.value),
          )
        : baseEffect
    ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectDreamCodeDriftFinding>));
  });

  const parseAuditDiagnostics = (payloadJson: string): ProjectDreamRunDiagnostics | null => {
    const parsedOpt = parseJsonUnknownSafe(payloadJson);
    if (
      Option.isNone(parsedOpt) ||
      typeof parsedOpt.value !== "object" ||
      parsedOpt.value === null
    ) {
      return null;
    }
    const record = parsedOpt.value as Record<string, unknown>;
    if (
      !("diagnostics" in record) ||
      record.diagnostics === null ||
      record.diagnostics === undefined
    ) {
      return null;
    }
    const decoded = decodeDreamRunDiagnosticsOption(record.diagnostics);
    return Option.isSome(decoded) ? decoded.value : null;
  };

  const decodeDreamRunRow = Effect.fn("ProjectDreamService.decodeDreamRunRow")(function* (
    row: DreamRunRow,
    persistedDiagnostics?: ProjectDreamRunDiagnostics | null,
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
    const status = Option.isSome(statusOpt) ? statusOpt.value : "failed";
    const modelSelection = parseDreamModelSelection(row.model_selection_json);
    const sanitizedErrorMessage =
      row.error_message === null ? null : truncateErrorMessage(row.error_message);
    const derivedDiagnostics: ProjectDreamRunDiagnostics | undefined =
      persistedDiagnostics != null
        ? persistedDiagnostics
        : status === "failed" && sanitizedErrorMessage !== null
          ? {
              codeDriftCount: 0,
              codeDriftPaths: [],
              weeklyRollupPaths: [],
              proposedTaskCount: 0,
              preservedOpenUserRequests: false,
              briefOutboxMessageId: null,
              error: classifyDreamErrorDiagnostic(sanitizedErrorMessage, modelSelection),
            }
          : undefined;
    const run: ProjectDreamRun = {
      id: row.id,
      projectId,
      trigger: Option.isSome(triggerOpt) ? triggerOpt.value : "manual",
      status,
      modelSelection,
      summary: row.summary,
      changedPaths: parseDreamChangedPaths(row.changed_paths_json),
      revisionIds: revisions.map((entry) => entry.revisionId),
      revisions,
      errorMessage: sanitizedErrorMessage,
      ...(derivedDiagnostics !== undefined ? { diagnostics: derivedDiagnostics } : {}),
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
  interface ActiveDreamCancellation {
    readonly dreamRunId: string;
    readonly cancelDeferred: Deferred.Deferred<void>;
    cancelled: boolean;
  }
  const activeProjectDreams = new Map<ProjectId, ActiveDreamCancellation>();

  const cancelActiveDream: ProjectDreamService["Service"]["cancelActiveDream"] = Effect.fn(
    "ProjectDreamService.cancelActiveDream",
  )(function* (projectId) {
    const active = activeProjectDreams.get(projectId);
    if (active !== undefined) {
      active.cancelled = true;
      yield* Deferred.succeed(active.cancelDeferred, undefined).pipe(Effect.ignore);
    }
  });

  const isHubActive = (projectId: ProjectId) =>
    configService
      .get(projectId)
      .pipe(Effect.map((cfg) => cfg !== null && cfg.enabled && cfg.handoffTombstone === null));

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
        Effect.suspend(() =>
          configService.isEnabledSync(projectId)
            ? db.sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count FROM hub_dream_runs
                WHERE project_id = ${projectId} AND status = 'queued'
              `.pipe(
                Effect.flatMap((rows) =>
                  Number(rows[0]?.count ?? 0) > 0
                    ? configService.notifyChange({ projectId, area: "dreams" })
                    : Effect.void,
                ),
                Effect.ignore,
              )
            : Effect.void,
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
      const recoveredErrorMessage =
        row.error_message === null
          ? "Interrupted by server restart"
          : truncateErrorMessage(row.error_message);
      const updated = yield* db.sql<{ readonly id: string }>`
        UPDATE hub_dream_runs
        SET
          status = 'failed',
          changed_paths_json = ${encodeJson(remainingPaths)},
          revisions_json = ${encodeJson(remainingRevisions)},
          error_message = ${recoveredErrorMessage},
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
      const dreamRunId = input.existingQueuedRunId ?? (yield* nextUuid());
      // Capture watermark BEFORE gathering inputs so concurrent activity during generation is never skipped.
      const watermarkAt = input.nowIso ?? (yield* nowIso);
      const startedAt = watermarkAt;
      const cancelDeferred = yield* Deferred.make<void>();
      const activeCancellation: ActiveDreamCancellation = {
        dreamRunId,
        cancelDeferred,
        cancelled: false,
      };

      const appliedRevisions: ProjectDreamRunRevision[] = [];
      let preDreamCodeDrift: ReadonlyArray<ProjectDreamCodeDriftFinding> = [];
      let modelSelection: ModelSelection | null = null;
      let claimedRow = false;
      let finalized = false;

      const rollbackAndReconcile = Effect.fn("ProjectDreamService.rollbackAndReconcile")(
        function* () {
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
          return remainingRevisions;
        },
      );

      const abortForDisabled = () =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const remainingRevisions = yield* rollbackAndReconcile();
            if (input.existingQueuedRunId !== undefined && remainingRevisions.length === 0) {
              yield* db.sql`
                UPDATE hub_dream_runs
                SET
                  status = 'queued',
                  summary = ${input.reason ?? ""},
                  changed_paths_json = '[]',
                  revisions_json = '[]',
                  error_message = NULL,
                  completed_at = NULL,
                  reverted_at = NULL
                WHERE id = ${dreamRunId} AND status = 'running'
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "dream.requeueDisabled", cause }),
                ),
              );
            } else {
              const abortedAt = input.nowIso ?? (yield* nowIso);
              const remainingPaths = remainingRevisions.map((entry) => entry.relPath);
              yield* db.sql`
                UPDATE hub_dream_runs
                SET
                  status = 'failed',
                  summary = '',
                  changed_paths_json = ${encodeJson(remainingPaths)},
                  revisions_json = ${encodeJson(remainingRevisions)},
                  error_message = 'Cancelled because Project Hub was turned off.',
                  completed_at = ${abortedAt}
                WHERE id = ${dreamRunId}
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "dream.cancelDisabled", cause }),
                ),
              );
            }
            finalized = true;
            yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });
            return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
          }),
        );

      const persistFailure = (errorMessage: string) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const remainingRevisions = yield* rollbackAndReconcile();
            const remainingPaths = remainingRevisions.map((entry) => entry.relPath);
            const failedAt = input.nowIso ?? (yield* nowIso);
            const sanitizedErrorMessage = truncateErrorMessage(errorMessage);
            const failureDiagnostics: ProjectDreamRunDiagnostics = {
              codeDriftCount: preDreamCodeDrift.length,
              codeDriftPaths: preDreamCodeDrift.map((finding) => finding.citedPath),
              weeklyRollupPaths: [],
              proposedTaskCount: 0,
              preservedOpenUserRequests: false,
              briefOutboxMessageId: null,
              error: classifyDreamErrorDiagnostic(sanitizedErrorMessage, modelSelection),
            };
            yield* db.sql`
              UPDATE hub_dream_runs
              SET
                status = 'failed',
                summary = '',
                changed_paths_json = ${encodeJson(remainingPaths)},
                revisions_json = ${encodeJson(remainingRevisions)},
                error_message = ${sanitizedErrorMessage},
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
              errorMessage: sanitizedErrorMessage,
              diagnostics: failureDiagnostics,
              startedAt,
              completedAt: failedAt,
              revertedAt: null,
            } satisfies ProjectDreamRun;
          }),
        );

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Register run-scoped cancellation and claim the SQL row uninterruptibly so worker
          // interruption can never leave a claimed row stuck in `running` without cleanup.
          activeProjectDreams.set(input.projectId, activeCancellation);

          const config = yield* configService.get(input.projectId);
          if (
            activeCancellation.cancelled ||
            config === null ||
            !config.enabled ||
            config.handoffTombstone !== null
          ) {
            // Leave any queued dream untouched while the Hub is disabled so re-enabling resumes it.
            return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
          }

          modelSelection =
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
                AND EXISTS (
                  SELECT 1 FROM hub_projects p
                  WHERE p.project_id = hub_dream_runs.project_id
                    AND p.enabled = 1
                    AND p.handoff_tombstone_json IS NULL
                )
              RETURNING id
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "dream.claimQueued", cause }),
              ),
            );
            if (claimed.length === 0) {
              if (activeCancellation.cancelled || !(yield* isHubActive(input.projectId))) {
                return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
              }
              return yield* new ProjectHubConflictError({
                entity: "ProjectDreamRun",
                id: dreamRunId,
                reason: "Queued dream run was already claimed.",
              });
            }
          } else {
            const inserted = yield* db.sql<{ readonly id: string }>`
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
              )
              SELECT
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
              WHERE EXISTS (
                SELECT 1 FROM hub_projects p
                WHERE p.project_id = ${input.projectId}
                  AND p.enabled = 1
                  AND p.handoff_tombstone_json IS NULL
              )
              RETURNING id
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "dream.insertRunning", cause }),
              ),
            );
            if (inserted.length === 0) {
              return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
            }
          }
          claimedRow = true;

          if (activeCancellation.cancelled) {
            return yield* abortForDisabled();
          }

          return yield* restore(
            Effect.gen(function* () {
              yield* configService.notifyChange({ projectId: input.projectId, area: "dreams" });

              const lastDreamAt = config.dreamConfig.lastDreamAt;
              const [memoryMetas, allCompletedTasks, allArtifacts, workspaceRoot] =
                yield* Effect.all([
                  memoryService.list(input.projectId),
                  boardService.listTasks(input.projectId, { status: "completed" }),
                  artifactService.list(input.projectId),
                  resolveProjectWorkspaceRoot(input.projectId),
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
                const revisionId = yield* resolveAuthoritativeBeforeRevisionId(
                  input.projectId,
                  meta,
                );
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

              preDreamCodeDrift = yield* detectCodeDriftSafe(workspaceRoot, currentMemoryFiles);

              const episodicMemoryFiles = currentMemoryFiles
                .filter(
                  (file) =>
                    file.relPath.startsWith("episodic/") &&
                    !file.relPath.startsWith("episodic/weekly/") &&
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

              if (activeCancellation.cancelled || !(yield* isHubActive(input.projectId))) {
                return yield* abortForDisabled();
              }

              const dreamInput: ProjectDreamInput = {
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
                ...(preDreamCodeDrift.length > 0 ? { codeDriftFindings: preDreamCodeDrift } : {}),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
              };
              // The same plan the executor's prompt is built from: what the model saw whole.
              const promptPlan = planDreamPrompt(dreamInput);
              const executionResult = yield* Effect.raceFirst(
                executor.consolidate(dreamInput).pipe(
                  Effect.map((output) => ({ kind: "ok" as const, output })),
                  Effect.catch((error) => Effect.succeed({ kind: "error" as const, error })),
                ),
                Deferred.await(activeCancellation.cancelDeferred).pipe(
                  Effect.as({ kind: "cancelled" as const }),
                ),
              );

              if (
                activeCancellation.cancelled ||
                executionResult.kind === "cancelled" ||
                !(yield* isHubActive(input.projectId))
              ) {
                return yield* abortForDisabled();
              }
              if (executionResult.kind === "error") {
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
              // An existing file the model did not see whole can't be rewritten without losing what it
              // never read, and an oversized MEMORY.md is not shown at all.
              const fullyShownFolded = new Set(
                [...promptPlan.fullyShownRelPaths].map(ProjectMemoryService.foldMemoryRelPath),
              );
              for (const update of executionResult.output.updates) {
                const checked = yield* canonicalizeDreamRelPath(update.relPath).pipe(
                  Effect.map((ok) => ({ ok: true as const, value: ok })),
                  Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
                );
                if (!checked.ok) {
                  return yield* persistFailure(formatDreamErrorMessage(checked.error));
                }
                if (
                  checked.value.kind === "blocked_instructions" ||
                  checked.value.kind === "blocked_weekly_rollup"
                ) {
                  continue;
                }
                const folded = ProjectMemoryService.foldMemoryRelPath(checked.value.relPath);
                if (existingPathByFolded.has(folded) && !fullyShownFolded.has(folded)) {
                  yield* Effect.logWarning(
                    "Dream update to a partially shown memory file dropped",
                    {
                      projectId: input.projectId,
                      relPath: checked.value.relPath,
                    },
                  );
                  continue;
                }
                const canonicalRelPath = existingPathByFolded.get(folded) ?? checked.value.relPath;
                dedupedUpdates.set(folded, {
                  relPath: canonicalRelPath,
                  update,
                });
              }

              const weeklyRollupUpdates = buildWeeklyEpisodicRollupUpdates({
                currentMemoryFiles,
                watermarkAt,
              });
              const plannedWeeklyFoldedPaths = new Set<string>();
              for (const rollupUpdate of weeklyRollupUpdates) {
                const folded = ProjectMemoryService.foldMemoryRelPath(rollupUpdate.relPath);
                const canonicalRelPath = existingPathByFolded.get(folded) ?? rollupUpdate.relPath;
                plannedWeeklyFoldedPaths.add(folded);
                dedupedUpdates.set(folded, {
                  relPath: canonicalRelPath,
                  update: rollupUpdate,
                });
              }

              const currentContentByPath = new Map(
                currentMemoryFiles.map((file) => [file.relPath, file.content]),
              );
              const updatedContentByPath = new Map(currentContentByPath);
              const changedPaths: string[] = [];
              const weeklyRollupPaths: string[] = [];
              let preservedOpenUserRequests = false;

              for (const { relPath, update } of dedupedUpdates.values()) {
                let finalContent = update.content;
                if (relPath === "MEMORY.md") {
                  const previousMemory = currentContentByPath.get("MEMORY.md");
                  const previousOpenRequests = extractOpenUserRequestsBlock(previousMemory);
                  const protectedMemory = enforceMemoryIndexBudgetPreservingOpenRequests(
                    previousMemory,
                    update.content,
                    MEMORY_INDEX_BUDGET_CHARS,
                  );
                  finalContent = protectedMemory.content;
                  if (previousOpenRequests !== null && previousOpenRequests.body.length > 0) {
                    const finalOpenRequests = extractOpenUserRequestsBlock(finalContent);
                    if (!areAllPinnedLinesPreserved(previousOpenRequests, finalOpenRequests)) {
                      return yield* persistFailure(
                        "memory.write: Failed to preserve pinned Open User Requests section in MEMORY.md",
                      );
                    }
                    preservedOpenUserRequests = true;
                  } else if (protectedMemory.preserved) {
                    preservedOpenUserRequests = true;
                  }
                }

                // Every Open User Requests entry, in any matching section, must survive the write.
                if (!keepsAllOpenUserRequests(currentContentByPath.get(relPath), finalContent)) {
                  if (relPath === "MEMORY.md") {
                    return yield* persistFailure(
                      "memory.write: Failed to preserve pinned Open User Requests section in MEMORY.md",
                    );
                  }
                  yield* Effect.logWarning("Dream update dropping Open User Requests rejected", {
                    projectId: input.projectId,
                    relPath,
                  });
                  continue;
                }

                if (currentContentByPath.get(relPath) === finalContent) {
                  continue;
                }

                const beforeState = beforeStateByPath.get(relPath) ?? null;
                const beforeRevision = beforeState?.revision ?? null;
                const beforeRevisionId = beforeState?.revisionId ?? null;
                const beforeSha256 = beforeState?.sha256 ?? null;
                const expectedRevision = beforeRevision ?? 0;

                if (activeCancellation.cancelled || !configService.isEnabledSync(input.projectId)) {
                  return yield* abortForDisabled();
                }

                // Record partial dream progress inside the SAME SQLite transaction as the memory write so
                // a crash, disable race, or post-commit rename error can never leave an untracked write.
                let committedEntry: ProjectDreamRunRevision | null = null;
                let disabledDuringWrite = false;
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
                          if (activeCancellation.cancelled) {
                            disabledDuringWrite = true;
                            return yield* new ProjectHubStorageError({
                              operation: "dream.recordPartialRevision",
                              cause: new Error(
                                `Dream run '${dreamRunId}' was cancelled because Project Hub '${input.projectId}' was turned off`,
                              ),
                            });
                          }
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
                              AND EXISTS (
                                SELECT 1 FROM hub_projects p
                                WHERE p.project_id = hub_dream_runs.project_id
                                  AND p.enabled = 1
                                  AND p.handoff_tombstone_json IS NULL
                              )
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
                            disabledDuringWrite =
                              activeCancellation.cancelled ||
                              !configService.isEnabledSync(input.projectId);
                            return yield* new ProjectHubStorageError({
                              operation: "dream.recordPartialRevision",
                              cause: new Error(
                                disabledDuringWrite
                                  ? `Project Hub '${input.projectId}' was disabled during dream write`
                                  : `Dream run '${dreamRunId}' is no longer running`,
                              ),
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
                  if (
                    disabledDuringWrite ||
                    activeCancellation.cancelled ||
                    !(yield* isHubActive(input.projectId))
                  ) {
                    return yield* abortForDisabled();
                  }
                  return yield* persistFailure(formatDreamErrorMessage(writeOutcome.error));
                }

                const { written } = writeOutcome;
                changedPaths.push(written.relPath);
                updatedContentByPath.set(written.relPath, finalContent);
                if (
                  plannedWeeklyFoldedPaths.has(
                    ProjectMemoryService.foldMemoryRelPath(written.relPath),
                  )
                ) {
                  weeklyRollupPaths.push(written.relPath);
                }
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

              const postDreamMemoryFiles = Array.from(updatedContentByPath.entries()).map(
                ([relPath, content]) => ({ relPath, content }),
              );
              const postDreamCodeDrift =
                changedPaths.length > 0
                  ? yield* detectCodeDriftSafe(workspaceRoot, postDreamMemoryFiles)
                  : preDreamCodeDrift;

              const completedAt = input.nowIso ?? (yield* nowIso);
              const summaryParts: Array<string> = [
                executionResult.output.summary.trim() || "Memory consolidation completed.",
              ];
              if (
                weeklyRollupPaths.length > 0 &&
                !summaryParts[0]!.toLowerCase().includes("rollup")
              ) {
                summaryParts.push(
                  `Rolled up ${weeklyRollupPaths.length} weekly episodic log(s): ${weeklyRollupPaths.slice(0, 4).join(", ")}.`,
                );
              }
              if (postDreamCodeDrift.length > 0) {
                const driftPreview = postDreamCodeDrift
                  .slice(0, 5)
                  .map((finding) => finding.citedPath)
                  .join(", ");
                const driftExtra =
                  postDreamCodeDrift.length > 5 ? ` (+${postDreamCodeDrift.length - 5} more)` : "";
                if (!summaryParts[0]!.includes(postDreamCodeDrift[0]!.citedPath)) {
                  summaryParts.push(
                    `Code drift (${postDreamCodeDrift.length} stale path(s)): ${driftPreview}${driftExtra}.`,
                  );
                }
              }
              if (promptPlan.memoryIndexOverBudget) {
                summaryParts.push(MEMORY_OVER_BUDGET_NOTICE);
              }
              let summary = summaryParts.join(" ");
              const revisionIds = appliedRevisions.map((entry) => entry.revisionId);

              // Commit the Dream run completion record durably BEFORE emitting notices or Board
              // proposals so a cancelled or failed Dream rollback leaves zero orphaned side effects.
              // Serialize with memoryService.withWriteLock so disable quiescence never races completion.
              const completedRows = yield* Effect.uninterruptible(
                memoryService.withWriteLock(() =>
                  Effect.gen(function* () {
                    if (activeCancellation.cancelled) {
                      return [] as ReadonlyArray<{ readonly id: string }>;
                    }
                    return yield* db.sql<{ readonly id: string }>`
                      UPDATE hub_dream_runs
                      SET
                        status = 'completed',
                        summary = ${summary},
                        changed_paths_json = ${encodeJson(changedPaths)},
                        revisions_json = ${encodeJson(appliedRevisions)},
                        completed_at = ${completedAt}
                      WHERE id = ${dreamRunId} AND status = 'running'
                        AND EXISTS (
                          SELECT 1 FROM hub_projects p
                          WHERE p.project_id = hub_dream_runs.project_id
                            AND p.enabled = 1
                            AND p.handoff_tombstone_json IS NULL
                        )
                      RETURNING id
                    `.pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProjectHubStorageError({ operation: "dream.markCompleted", cause }),
                      ),
                      Effect.tap((rows) =>
                        Effect.sync(() => {
                          if (rows.length > 0) {
                            finalized = true;
                          }
                        }),
                      ),
                    );
                  }),
                ),
              );
              if (completedRows.length === 0) {
                return yield* abortForDisabled();
              }

              if (promptPlan.memoryIndexOverBudget) {
                // Once a day, even after the first notice is handled: it needs manual or agentic work.
                yield* inboxService
                  .enqueueIfUnseen({
                    projectId: input.projectId,
                    kind: "dream_completed",
                    sourceType: "system",
                    sourceId: dreamRunId,
                    dedupeKey: `dream:memory-over-budget:${watermarkAt.slice(0, 10)}`,
                    priority: 40,
                    payload: { dreamRunId, notice: MEMORY_OVER_BUDGET_NOTICE },
                  })
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "ProjectDreamService failed to report an over-budget MEMORY.md",
                        {
                          projectId: input.projectId,
                          error: error.message,
                        },
                      ),
                    ),
                  );
              }

              // Advance lastDreamAt to the input-gather watermark atomically so concurrent config edits stick.
              yield* configService.setDreamLastRunAt(input.projectId, watermarkAt);

              // Create bounded, strictly deduplicated zero-nag proposed tasks in `waiting` status
              // so workers never auto-claim them and Coordinator is never woken.
              // Fail closed when listing existing Board tasks fails so dedupe is never bypassed.
              const candidateProposals: Array<ProjectDreamProposedTask> = [
                ...(executionResult.output.proposedTasks ?? []),
              ];
              if (postDreamCodeDrift.length > 0) {
                const alreadyHasDriftProposal = candidateProposals.some((candidate) => {
                  const slug = normalizeProposedTaskSlug(candidate.title);
                  const hasDriftLabel = (candidate.labels ?? []).some(
                    (label) => label.trim().toLowerCase() === "code-drift",
                  );
                  return hasDriftLabel || slug.includes("stale") || slug.includes("drift");
                });
                if (!alreadyHasDriftProposal) {
                  const driftTask = buildCodeDriftProposedTask(postDreamCodeDrift);
                  if (driftTask !== null) {
                    candidateProposals.push(driftTask);
                  }
                }
              }

              const createdProposedTasks: Array<ProjectBoardTask> = [];
              if (candidateProposals.length > 0) {
                const existingTasksOpt = yield* boardService.listTasks(input.projectId).pipe(
                  Effect.asSome,
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "ProjectDreamService skipped proposed task creation because board task lookup failed",
                      {
                        projectId: input.projectId,
                        dreamRunId,
                        error: error.message,
                      },
                    ).pipe(Effect.as(Option.none<ReadonlyArray<ProjectBoardTask>>())),
                  ),
                );
                if (Option.isSome(existingTasksOpt)) {
                  const blockedSlugs = new Set<string>();
                  for (const task of existingTasksOpt.value) {
                    const isOpen =
                      task.status === "waiting" ||
                      task.status === "ready" ||
                      task.status === "claimed" ||
                      task.status === "blocked";
                    const isDreamProposed = task.labels.includes(DREAM_PROPOSED_TASK_LABEL);
                    if (isOpen || isDreamProposed) {
                      const slug = normalizeProposedTaskSlug(task.title);
                      if (slug.length > 0) {
                        blockedSlugs.add(slug);
                      }
                    }
                  }

                  for (const proposal of candidateProposals) {
                    if (createdProposedTasks.length >= MAX_PROPOSED_TASKS_PER_RUN) break;
                    const title = proposal.title.trim().slice(0, MAX_PROPOSED_TASK_TITLE_CHARS);
                    const slug = normalizeProposedTaskSlug(title);
                    if (title.length === 0 || slug.length === 0 || blockedSlugs.has(slug)) {
                      continue;
                    }
                    blockedSlugs.add(slug);
                    const labels = Array.from(
                      new Set([
                        DREAM_PROPOSED_TASK_LABEL,
                        ...(proposal.labels ?? [])
                          .map((label) => label.trim())
                          .filter((label) => label.length > 0 && label.length <= 48),
                      ]),
                    ).slice(0, 6);
                    const description = (proposal.description ?? "")
                      .trim()
                      .slice(0, MAX_PROPOSED_TASK_DESCRIPTION_CHARS);

                    const created = yield* boardService
                      .createTask({
                        projectId: input.projectId,
                        title,
                        description,
                        priority: DREAM_PROPOSED_TASK_PRIORITY,
                        labels,
                        initialStatus: "waiting",
                      })
                      .pipe(
                        Effect.asSome,
                        Effect.catch((error) =>
                          Effect.logWarning("ProjectDreamService skipped proposed task creation", {
                            projectId: input.projectId,
                            dreamRunId,
                            title,
                            error: error.message,
                          }).pipe(Effect.as(Option.none<ProjectBoardTask>())),
                        ),
                      );
                    if (Option.isSome(created)) {
                      createdProposedTasks.push(created.value);
                    }
                  }
                }
              }

              if (createdProposedTasks.length > 0) {
                summaryParts.push(
                  `Proposed ${createdProposedTasks.length} follow-up task(s) (${createdProposedTasks.map((t) => `#${t.seq}`).join(", ")}).`,
                );
                summary = summaryParts.join(" ");
                yield* db.sql`
                  UPDATE hub_dream_runs
                  SET summary = ${summary}
                  WHERE id = ${dreamRunId} AND status = 'completed'
                `.pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "ProjectDreamService failed to append proposed task summary to completed run",
                      {
                        projectId: input.projectId,
                        dreamRunId,
                        error: String(error),
                      },
                    ),
                  ),
                );
              }

              // Emit a bounded `digest` Morning/Nightly Brief only when meaningful findings occurred.
              // Quiet runs stay completely silent; Quiet Hours / DND suppression is enforced by ProjectOutboxService.
              let briefOutboxMessageId: string | null = null;
              const hasMeaningfulFindings =
                changedPaths.length > 0 ||
                postDreamCodeDrift.length > 0 ||
                preDreamCodeDrift.length > 0 ||
                weeklyRollupPaths.length > 0 ||
                createdProposedTasks.length > 0;
              if (hasMeaningfulFindings && Option.isSome(outboxServiceOpt)) {
                const brief = formatDreamBriefOutbox({
                  trigger: input.trigger,
                  summary,
                  changedPaths,
                  weeklyRollupPaths,
                  preDrift: preDreamCodeDrift,
                  postDrift: postDreamCodeDrift,
                  proposedTasks: createdProposedTasks,
                });
                const dayKey = completedAt.slice(0, 10);
                const publishedOpt = yield* outboxServiceOpt.value
                  .publish({
                    projectId: input.projectId,
                    level: "digest",
                    title: brief.title,
                    body: brief.body,
                    dedupeKey: `dream:brief:${dayKey}`,
                    dedupeWindowMinutes: DREAM_BRIEF_DEDUPE_WINDOW_MINUTES,
                    coalescePending: true,
                    coalesceBodyMaxChars: MAX_DREAM_BRIEF_BODY_CHARS,
                    nowIso: completedAt,
                  })
                  .pipe(
                    Effect.asSome,
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "ProjectDreamService failed to publish dream digest brief",
                        {
                          projectId: input.projectId,
                          dreamRunId,
                          error: error.message,
                        },
                      ).pipe(Effect.as(Option.none())),
                    ),
                  );
                if (Option.isSome(publishedOpt) && publishedOpt.value.status !== "suppressed") {
                  briefOutboxMessageId = publishedOpt.value.id;
                }
              }

              const diagnostics: ProjectDreamRunDiagnostics = {
                codeDriftCount: postDreamCodeDrift.length,
                codeDriftPaths: postDreamCodeDrift.map((finding) => finding.citedPath),
                weeklyRollupPaths,
                proposedTaskCount: createdProposedTasks.length,
                preservedOpenUserRequests,
                briefOutboxMessageId,
                error: null,
              };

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
                  diagnostics,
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
                diagnostics,
                startedAt,
                completedAt,
                revertedAt: null,
              } satisfies ProjectDreamRun;
            }),
          );
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeProjectDreams.get(input.projectId) === activeCancellation) {
              activeProjectDreams.delete(input.projectId);
            }
          }),
        ),
        Effect.onExit((exit) => {
          if (!claimedRow || finalized || !Exit.isFailure(exit)) {
            return Effect.void;
          }
          if (activeCancellation.cancelled) {
            return abortForDisabled().pipe(Effect.ignore);
          }
          return isHubActive(input.projectId).pipe(
            Effect.orElseSucceed(() => true),
            Effect.flatMap((active) =>
              active
                ? persistFailure(formatCauseMessage(exit.cause)).pipe(Effect.ignore)
                : abortForDisabled().pipe(Effect.ignore),
            ),
          );
        }),
      );
    },
  );

  const triggerDream: ProjectDreamService["Service"]["triggerDream"] = Effect.fn(
    "ProjectDreamService.triggerDream",
  )(function* (input) {
    const config = yield* configService.get(input.projectId);
    if (config === null || !config.enabled || config.handoffTombstone !== null) {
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
        SELECT DISTINCT r.project_id FROM hub_dream_runs r
        INNER JOIN hub_projects p ON p.project_id = r.project_id
        WHERE r.status = 'queued'
          AND p.enabled = 1
          AND p.handoff_tombstone_json IS NULL
        ORDER BY r.started_at ASC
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
      const config = yield* configService.get(projectId);
      if (config === null || !config.enabled || config.handoffTombstone !== null) {
        // Keep queued dreams intact while the Hub is disabled; they resume immediately on re-enable.
        continue;
      }
      // Dreaming switched off after a timer fired: drop the queued scheduled run, keep manual ones.
      if (row.trigger === "scheduled" && !config.dreamConfig.enabled) {
        yield* db.sql`
          DELETE FROM hub_dream_runs WHERE id = ${row.id} AND status = 'queued'
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "dream.dropQueued", cause }),
          ),
        );
        yield* configService.notifyChange({ projectId, area: "dreams" });
        continue;
      }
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
    const diagnosticsByRunId = new Map<string, ProjectDreamRunDiagnostics>();
    if (rows.length > 0) {
      const runIdSet = new Set(rows.map((row) => row.id));
      const auditLimit = Math.max(safeLimit * 2, 100);
      const auditRows = yield* db.sql<{
        readonly source_id: string | null;
        readonly payload_json: string;
      }>`
        SELECT source_id, payload_json
        FROM hub_inbox_events
        WHERE project_id = ${projectId}
          AND kind = 'dream_completed'
          AND source_id IS NOT NULL
        ORDER BY created_at DESC, rowid DESC
        LIMIT ${auditLimit}
      `.pipe(Effect.orElseSucceed(() => []));
      for (const auditRow of auditRows) {
        if (
          auditRow.source_id === null ||
          !runIdSet.has(auditRow.source_id) ||
          diagnosticsByRunId.has(auditRow.source_id)
        ) {
          continue;
        }
        const parsed = parseAuditDiagnostics(auditRow.payload_json);
        if (parsed !== null) {
          diagnosticsByRunId.set(auditRow.source_id, parsed);
        }
      }
    }
    const decodedRuns: Array<ProjectDreamRun> = [];
    for (const row of rows) {
      const { run, invalidRevisionReasons } = yield* decodeDreamRunRow(
        row,
        diagnosticsByRunId.get(row.id) ?? null,
      );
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
    cancelActiveDream,
  });
});

export const layer = Layer.effect(ProjectDreamService, make);
