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

const MAX_GOAL_CHARS = 400;
const MAX_WORKER_TARGET_CHARS = 320;
const MAX_INSTRUCTIONS_CHARS = 1_200;
const MAX_MEMORY_INDEX_CHARS = 1_200;
const MAX_CONTEXT_CHARS = 3_800;

const truncate = (text: string, maxChars: number): string => {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 16).trimEnd()}\n...[truncated]`;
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

    const sections: string[] = [
      "## T3 Project Hub Context",
      roleLine,
      ...(config.goal.trim().length > 0
        ? [`Project Goal: ${truncate(config.goal, MAX_GOAL_CHARS)}`]
        : []),
    ];

    if (isCoordinator) {
      const workerLines: string[] = [];
      if (config.workerModelPreferences.implementation !== null) {
        workerLines.push(
          `- Implementation (\`role: "implementation"\`): \`${formatWorkerTarget(config.workerModelPreferences.implementation)}\``,
        );
      }
      if (config.workerModelPreferences.review !== null) {
        workerLines.push(
          `- Code Review (\`role: "review"\`): \`${formatWorkerTarget(config.workerModelPreferences.review)}\``,
        );
      }
      if (workerLines.length > 0) {
        sections.push(
          `### Preferred Worker Models\nUse these \`delegate_task\` \`target\` settings when dispatching workers:\n${workerLines.join("\n")}`,
        );
      }
    }

    if (instructionsFile !== null && instructionsFile.content.trim().length > 0) {
      sections.push(
        `### Instructions (INSTRUCTIONS.md rev ${instructionsFile.revision})\n${truncate(instructionsFile.content, MAX_INSTRUCTIONS_CHARS)}`,
      );
    }

    if (memoryIndexFile !== null && memoryIndexFile.content.trim().length > 0) {
      sections.push(
        `### Memory Index (MEMORY.md rev ${memoryIndexFile.revision})\n${truncate(memoryIndexFile.content, MAX_MEMORY_INDEX_CHARS)}`,
      );
    }

    const otherMemory = memoryList
      .filter((file) => file.relPath !== "INSTRUCTIONS.md" && file.relPath !== "MEMORY.md")
      .slice(0, 8);
    if (otherMemory.length > 0) {
      sections.push(
        `### Other Memory Files (read on demand with \`project_memory\`)\n${otherMemory
          .map(
            (file) =>
              `- \`${file.relPath}\` (rev ${file.revision})${file.summary ? `: ${file.summary}` : ""}`,
          )
          .join("\n")}`,
      );
    }

    if (pinnedArtifacts.length > 0) {
      sections.push(
        `### Pinned Artifacts (read on demand with \`project_artifact\`)\n${pinnedArtifacts
          .slice(0, 8)
          .map(
            (artifact) =>
              `- \`${artifact.slug}\` (${artifact.kind}, v${artifact.currentVersion}): ${artifact.title}${artifact.summary ? `: ${artifact.summary}` : ""}`,
          )
          .join("\n")}`,
      );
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

    sections.push(
      `### Project Board Summary\nReady: ${readyCount} | Claimed: ${claimedCount} | Blocked: ${blockedCount}${
        claimedByThisThread.length > 0
          ? `\nYour active claimed tasks:\n${claimedByThisThread
              .map(
                (task) =>
                  `- #${task.seq} (${task.id})${
                    task.targetEnvironmentId != null ? ` [env: ${task.targetEnvironmentId}]` : ""
                  }: ${task.title}`,
              )
              .join("\n")}`
          : ""
      }${
        remoteTargetedTasks.length > 0
          ? `\nRemote-targeted tasks (delegate with \`target.environmentId\`; pass Hub \`projectId: ${projectId}\`${
              hubEnvironmentId !== null ? ` and \`environmentId: ${hubEnvironmentId}\`` : ""
            } so workers access this Hub):\n${remoteTargetedTasks
              .map(
                (task) =>
                  `- #${task.seq} (${task.id}) [${task.status} → ${task.targetEnvironmentId}]: ${task.title}`,
              )
              .join("\n")}`
          : ""
      }`,
    );

    const body = truncate(sections.join("\n\n"), MAX_CONTEXT_CHARS);
    return `<t3_project_context>\n${body}\n</t3_project_context>`;
  });

  return ProjectContextBuilder.of({ buildTurnContext });
});

export const layer = Layer.effect(ProjectContextBuilder, make);
