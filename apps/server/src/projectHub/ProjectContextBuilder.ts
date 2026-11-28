import { type ModelSelection, type ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const CONTEXT_OPEN_TAG = "<t3_project_context>\n";
const CONTEXT_CLOSE_TAG = "\n</t3_project_context>";
const TRUNCATION_SUFFIX = "\n...[truncated]";

const MAX_GOAL_CHARS = 400;
const MAX_WORKER_TARGET_CHARS = 320;
const MAX_INSTRUCTIONS_CHARS = 1_200;
const MAX_MEMORY_INDEX_CHARS = 1_200;
const MAX_BOARD_SECTION_CHARS = 1_100;
const MAX_TASK_TITLE_CHARS = 120;
const MAX_ID_CHARS = 128;
const MAX_LIST_SUMMARY_CHARS = 120;
const MAX_CONTEXT_CHARS = 3_800;
const MAX_BODY_CHARS = MAX_CONTEXT_CHARS - CONTEXT_OPEN_TAG.length - CONTEXT_CLOSE_TAG.length;

const CONTEXT_TAG_PATTERN = /<\s*(\/?)\s*t3_project_context/gi;

const neutralizeContextTags = (text: string): string =>
  text.replace(CONTEXT_TAG_PATTERN, "[$1t3_project_context");

const capInline = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  const cut = maxChars - 1;
  const last = text.charCodeAt(cut - 1);
  const safeCut = last >= 0xd800 && last <= 0xdbff ? cut - 1 : cut;
  return `${text.slice(0, safeCut).trimEnd()}…`;
};

const sanitizeInlineText = (raw: string, maxChars: number): string => {
  const collapsed = neutralizeContextTags(raw)
    .split(/[\r\n\u2028\u2029]+/)
    .map((line) => line.trim().replace(/^#+\s*/, ""))
    .filter((line) => line.length > 0)
    .join(" ")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return capInline(collapsed, maxChars);
};

const sanitizeInlineId = (raw: string): string =>
  sanitizeInlineText(raw.replace(/`/g, ""), MAX_ID_CHARS);

const truncate = (text: string, maxChars: number): string => {
  const trimmed = text.trim();
  if (maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return trimmed.slice(0, maxChars);
  }
  const cut = maxChars - TRUNCATION_SUFFIX.length;
  const last = trimmed.charCodeAt(cut - 1);
  const safeCut = last >= 0xd800 && last <= 0xdbff ? cut - 1 : cut;
  return `${trimmed.slice(0, safeCut).trimEnd()}${TRUNCATION_SUFFIX}`;
};

const appendCompleteRows = (
  header: string,
  rows: ReadonlyArray<string>,
  maxChars: number,
): string => {
  if (header.length > maxChars) return "";
  let out = header;
  let added = 0;
  for (const row of rows) {
    const candidate = `${out}\n${row}`;
    if (candidate.length > maxChars) break;
    out = candidate;
    added += 1;
  }
  const remaining = rows.length - added;
  if (remaining > 0) {
    const omittedLine = `\n- ...(+${remaining} more)`;
    if (out.length + omittedLine.length <= maxChars) {
      out += omittedLine;
    }
  }
  return out;
};

const formatWorkerTarget = (selection: ModelSelection): string => {
  const rawOptions = Array.isArray(selection.options) ? selection.options : [];
  const optionsRecord: Record<string, string | boolean> = {};
  for (const option of rawOptions) {
    if (
      option === null ||
      option === undefined ||
      typeof option !== "object" ||
      typeof option.id !== "string" ||
      option.id.length === 0 ||
      (typeof option.value !== "string" && typeof option.value !== "boolean")
    ) {
      continue;
    }
    optionsRecord[option.id] = option.value;
  }

  const baseTarget = {
    providerInstanceId: selection.instanceId,
    model: selection.model,
  };
  const optionEntries = Object.entries(optionsRecord);
  if (optionEntries.length === 0) {
    return JSON.stringify(baseTarget);
  }

  const fullJson = JSON.stringify({ ...baseTarget, options: optionsRecord });
  if (fullJson.length <= MAX_WORKER_TARGET_CHARS) {
    return fullJson;
  }

  // Fit as many valid option pairs as possible without truncating JSON mid-token.
  const fittedOptions: Record<string, string | boolean> = {};
  for (const [key, value] of optionEntries) {
    const candidate = { ...fittedOptions, [key]: value };
    if (JSON.stringify({ ...baseTarget, options: candidate }).length <= MAX_WORKER_TARGET_CHARS) {
      fittedOptions[key] = value;
    }
  }
  return Object.keys(fittedOptions).length > 0
    ? JSON.stringify({ ...baseTarget, options: fittedOptions })
    : JSON.stringify(baseTarget);
};

export class ProjectContextBuilder extends Context.Service<
  ProjectContextBuilder,
  {
    readonly buildTurnContext: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<string>;
  }
>()("t3/projectHub/ProjectContextBuilder") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
  const artifactService = yield* ProjectArtifactService.ProjectArtifactService;
  const boardService = yield* ProjectBoardService.ProjectBoardService;
  const serverEnvironmentOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);

  const buildTurnContext: ProjectContextBuilder["Service"]["buildTurnContext"] = Effect.fn(
    "ProjectContextBuilder.buildTurnContext",
  )(function* ({ projectId, threadId }) {
    const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
    if (config === null || !config.enabled) return "";

    const isCoordinator = config.coordinatorThreadId === threadId;

    const [instructionsFile, memoryIndexFile, memoryList, pinnedArtifacts, tasks] =
      yield* Effect.all([
        memoryService.read(projectId, "INSTRUCTIONS.md").pipe(Effect.orElseSucceed(() => null)),
        memoryService.read(projectId, "MEMORY.md").pipe(Effect.orElseSucceed(() => null)),
        memoryService.list(projectId).pipe(Effect.orElseSucceed(() => [])),
        artifactService.list(projectId, { pinnedOnly: true }).pipe(Effect.orElseSucceed(() => [])),
        boardService.listTasks(projectId).pipe(Effect.orElseSucceed(() => [])),
      ]);

    const claimedByThisThread = tasks.filter(
      (task) => task.status === "claimed" && task.claimedByThreadId === threadId,
    );
    const readyCount = tasks.filter((t) => t.status === "ready").length;
    const claimedCount = tasks.filter((t) => t.status === "claimed").length;
    const blockedCount = tasks.filter((t) => t.status === "blocked").length;

    const roleLine = isCoordinator
      ? "Role: Project Coordinator (Chief of Staff). Decompose goals, manage Project Board tasks, delegate worktree workers across any provider/model, maintain Memory, publish key Artifacts, and use `project_hub` outbox `notify_user` only when human attention is warranted."
      : claimedByThisThread.length > 0
        ? `Role: Project Worker Thread (claimed ${claimedByThisThread.map((t) => `#${t.seq}`).join(", ")}). Complete your claimed task, publish durable outputs to \`project_artifact\`, update \`project_memory\` with reusable findings, and finish via \`project_board\` \`complete_task\`.`
        : "Role: Project Thread. Shared memory, artifacts, and coordination board are available via `project_memory`, `project_artifact`, and `project_board` MCP tools.";

    const headerLines: string[] = [
      "## T3 Project Hub Context",
      roleLine,
      ...(config.goal.trim().length > 0
        ? [`Project Goal: ${truncate(neutralizeContextTags(config.goal), MAX_GOAL_CHARS)}`]
        : []),
    ];

    const requiredPrefixSections: string[] = [headerLines.join("\n\n")];

    if (isCoordinator) {
      const workerLines: string[] = [];
      if (config.workerModelPreferences.implementation !== null) {
        workerLines.push(
          `- Implementation (\`role: "implementation"\`): \`${neutralizeContextTags(formatWorkerTarget(config.workerModelPreferences.implementation))}\``,
        );
      }
      if (config.workerModelPreferences.review !== null) {
        workerLines.push(
          `- Code Review (\`role: "review"\`): \`${neutralizeContextTags(formatWorkerTarget(config.workerModelPreferences.review))}\``,
        );
      }
      if (workerLines.length > 0) {
        requiredPrefixSections.push(
          `### Preferred Worker Models\nUse these \`delegate_task\` \`target\` settings when dispatching workers:\n${workerLines.join("\n")}`,
        );
      }
    }

    const remoteTargetedTasks = isCoordinator
      ? tasks
          .filter(
            (task) =>
              task.targetEnvironmentId != null &&
              (task.status === "ready" || task.status === "claimed" || task.status === "blocked"),
          )
          .slice(0, 6)
      : [];
    const hubEnvironmentId =
      remoteTargetedTasks.length > 0 && Option.isSome(serverEnvironmentOpt)
        ? yield* serverEnvironmentOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => null))
        : null;

    // Reserve a bounded sub-budget for Board Summary + remote routing coordinates so optional
    // memory/artifact sections never drop or split Hub IDs mid-token.
    const requiredPrefix = requiredPrefixSections.join("\n\n");
    const boardBudget = Math.min(
      MAX_BOARD_SECTION_CHARS,
      Math.max(0, MAX_BODY_CHARS - requiredPrefix.length - 2),
    );
    let boardSection = `### Project Board Summary\nReady: ${readyCount} | Claimed: ${claimedCount} | Blocked: ${blockedCount}`;

    if (claimedByThisThread.length > 0) {
      const claimedBudget =
        remoteTargetedTasks.length > 0 ? Math.max(0, boardBudget - 600) : boardBudget;
      const claimedRows = claimedByThisThread.map((task) => {
        const safeId = sanitizeInlineId(task.id);
        const safeEnv =
          task.targetEnvironmentId != null ? sanitizeInlineId(task.targetEnvironmentId) : null;
        const safeTitle = sanitizeInlineText(task.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
        return `- #${task.seq} (${safeId})${safeEnv !== null ? ` [env: ${safeEnv}]` : ""}: ${safeTitle}`;
      });
      const claimedHeader = `${boardSection}\nYour active claimed tasks:`;
      const withClaimed = appendCompleteRows(claimedHeader, claimedRows, claimedBudget);
      if (withClaimed.length > 0) {
        boardSection = withClaimed;
      }
    }

    if (remoteTargetedTasks.length > 0) {
      const safeProjectId = sanitizeInlineId(projectId);
      const safeHubEnvId = hubEnvironmentId !== null ? sanitizeInlineId(hubEnvironmentId) : null;
      const remoteHeader = `${boardSection}\nRemote-targeted tasks (delegate with \`target.environmentId\`; pass Hub \`projectId: ${safeProjectId}\`${
        safeHubEnvId !== null ? ` and \`environmentId: ${safeHubEnvId}\`` : ""
      } so workers access this Hub):`;
      const remoteRows = remoteTargetedTasks.map((task) => {
        const safeId = sanitizeInlineId(task.id);
        const safeTargetEnv = sanitizeInlineId(task.targetEnvironmentId!);
        const safeTitle = sanitizeInlineText(task.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
        return `- #${task.seq} (${safeId}) [${task.status} → ${safeTargetEnv}]: ${safeTitle}`;
      });
      const withRemote = appendCompleteRows(remoteHeader, remoteRows, boardBudget);
      if (withRemote.length > 0) {
        boardSection = withRemote;
      }
    }

    let remainingOptional = Math.max(
      0,
      MAX_BODY_CHARS - requiredPrefix.length - 2 - boardSection.length,
    );
    const optionalSections: string[] = [];

    const pushTruncatedSection = (heading: string, rawContent: string, capChars: number) => {
      const available = remainingOptional - 2;
      const minUsable = heading.length + 1 + TRUNCATION_SUFFIX.length + 16;
      if (available < minUsable) return;
      const contentBudget = Math.min(capChars, available - heading.length - 1);
      const rendered = `${heading}\n${truncate(neutralizeContextTags(rawContent), contentBudget)}`;
      optionalSections.push(rendered);
      remainingOptional -= 2 + rendered.length;
    };

    const pushListSection = (heading: string, rows: ReadonlyArray<string>) => {
      const available = remainingOptional - 2;
      if (available <= heading.length + 2) return;
      const rendered = appendCompleteRows(heading, rows, available);
      if (rendered.length <= heading.length) return;
      optionalSections.push(rendered);
      remainingOptional -= 2 + rendered.length;
    };

    if (instructionsFile !== null && instructionsFile.content.trim().length > 0) {
      pushTruncatedSection(
        `### Instructions (INSTRUCTIONS.md rev ${instructionsFile.revision})`,
        instructionsFile.content,
        MAX_INSTRUCTIONS_CHARS,
      );
    }

    if (memoryIndexFile !== null && memoryIndexFile.content.trim().length > 0) {
      pushTruncatedSection(
        `### Memory Index (MEMORY.md rev ${memoryIndexFile.revision})`,
        memoryIndexFile.content,
        MAX_MEMORY_INDEX_CHARS,
      );
    }

    const otherMemory = memoryList
      .filter((file) => file.relPath !== "INSTRUCTIONS.md" && file.relPath !== "MEMORY.md")
      .slice(0, 8);
    if (otherMemory.length > 0) {
      pushListSection(
        "### Other Memory Files (read on demand with `project_memory`)",
        otherMemory.map((file) => {
          const safePath = sanitizeInlineId(file.relPath);
          const safeSummary = file.summary
            ? sanitizeInlineText(file.summary, MAX_LIST_SUMMARY_CHARS)
            : "";
          return `- \`${safePath}\` (rev ${file.revision})${safeSummary ? `: ${safeSummary}` : ""}`;
        }),
      );
    }

    if (pinnedArtifacts.length > 0) {
      pushListSection(
        "### Pinned Artifacts (read on demand with `project_artifact`)",
        pinnedArtifacts.slice(0, 8).map((artifact) => {
          const safeSlug = sanitizeInlineId(artifact.slug);
          const safeTitle =
            sanitizeInlineText(artifact.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
          const safeSummary = artifact.summary
            ? sanitizeInlineText(artifact.summary, MAX_LIST_SUMMARY_CHARS)
            : "";
          return `- \`${safeSlug}\` (${artifact.kind}, v${artifact.currentVersion}): ${safeTitle}${safeSummary ? `: ${safeSummary}` : ""}`;
        }),
      );
    }

    const body = neutralizeContextTags(
      [requiredPrefix, ...optionalSections, boardSection].join("\n\n"),
    );
    return `${CONTEXT_OPEN_TAG}${truncate(body, MAX_BODY_CHARS)}${CONTEXT_CLOSE_TAG}`;
  });

  return ProjectContextBuilder.of({ buildTurnContext });
});

export const layer = Layer.effect(ProjectContextBuilder, make);
