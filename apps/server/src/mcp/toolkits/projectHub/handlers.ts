import {
  OrchestratorMcpFailure,
  type ProjectBoardAuthorKind,
  type ProjectId,
  type ProjectMemoryActorKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { type ProjectHubDomainError } from "../../../projectHub/ProjectHubErrors.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, resolveProjectId } from "../../threadAccess.ts";
import {
  PROJECT_ARTIFACT_READ_ACTIONS,
  PROJECT_BOARD_READ_ACTIONS,
  PROJECT_HUB_READ_ACTIONS,
  PROJECT_MEMORY_READ_ACTIONS,
  ProjectHubToolkit,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const TASK_DISCUSSION_POST_LIMIT = 20;

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const mapDomainError = (error: ProjectHubDomainError): OrchestratorMcpFailure => {
  switch (error._tag) {
    case "ProjectHubNotFoundError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "ProjectHubConflictError":
    case "ProjectHubClaimLostError":
    case "ProjectHubValidationError":
    case "ProjectHubNotEnabledError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "ProjectHubStorageError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const isIn = <T extends string>(list: ReadonlyArray<T>, value: string): value is T =>
  (list as ReadonlyArray<string>).includes(value);

const resolveCallerProject = Effect.fn("ProjectHubMcp.resolveCallerProject")(function* (
  projectId: ProjectId | undefined,
  mode: "read" | "write",
) {
  const caller = yield* readCaller();
  // T3-Mode-Limit narrows a full-access peer link downward; block narrowed peer writes.
  if (
    mode === "write" &&
    caller.scope.client?.linked === true &&
    (caller.limits.runtimeMode !== "full-access" || caller.limits.interactionMode !== "default")
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Changing this environment's Project Hub over a linked environment requires full-access/default mode, but this forwarded call is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
    });
  }
  const hub = yield* ProjectHubService.ProjectHubService;
  let targetProjectId: ProjectId;
  let config;
  if (caller.caller !== undefined) {
    const ownProjectId = caller.caller.projectId;
    const ownConfig = yield* hub.getConfig(ownProjectId).pipe(Effect.mapError(mapDomainError));
    if (caller.scope.projectHubRemoteOnly === true || ownConfig === null || !ownConfig.enabled) {
      const remoteHint =
        caller.scope.linkedEnvironments !== false
          ? " Pass a remote linked `environmentId` and `projectId` to access a Project Hub on another environment."
          : "";
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Project Hub is not enabled for this thread's local project '${ownProjectId}', so local Project Hub access is denied.${remoteHint}`,
      });
    }
    if (projectId !== undefined && projectId !== ownProjectId) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `This thread may only access its own local Project Hub ('${ownProjectId}'), not '${projectId}'. To access a Project Hub on a linked environment, pass its \`environmentId\` and \`projectId\`.`,
      });
    }
    targetProjectId = ownProjectId;
    config = ownConfig;
  } else {
    targetProjectId = yield* resolveProjectId(caller, projectId);
    const resolvedConfig = yield* hub
      .getConfig(targetProjectId)
      .pipe(Effect.mapError(mapDomainError));
    if (resolvedConfig === null || !resolvedConfig.enabled) {
      const remoteHint =
        caller.scope.linkedEnvironments !== false && caller.scope.client?.linked !== true
          ? " For a Project Hub on a linked environment, pass its `environmentId` and `projectId`."
          : "";
      return yield* invalid(
        `Project Hub is not enabled for project '${targetProjectId}'.${remoteHint}`,
      );
    }
    config = resolvedConfig;
  }
  const threadId = caller.scope.thread?.threadId ?? null;
  const isPeerLinked =
    caller.scope.client?.linked === true || caller.caller?.linkOrigin !== undefined;
  const linkedSender =
    caller.scope.client?.linked === true ? caller.scope.client.senderThread : undefined;
  const isCoordinator =
    !isPeerLinked && threadId !== null && config.coordinatorThreadId === threadId;
  const memoryActor: ProjectMemoryActorKind = isCoordinator
    ? "coordinator"
    : threadId !== null || linkedSender !== undefined
      ? "worker"
      : "user";
  const boardAuthor: ProjectBoardAuthorKind = isCoordinator
    ? "coordinator"
    : threadId !== null || linkedSender !== undefined
      ? "worker"
      : "user";
  const linkedLabel =
    linkedSender === undefined
      ? caller.scope.client?.label
      : linkedSender.title.trim().length > 0
        ? caller.scope.client?.label
          ? `${linkedSender.title} (${caller.scope.client.label})`
          : linkedSender.title
        : (caller.scope.client?.label ?? `Remote ${linkedSender.threadId.slice(0, 8)}`);
  const authorLabel = isCoordinator
    ? "Coordinator"
    : caller.caller?.title ||
      linkedLabel ||
      (threadId !== null ? `Thread ${threadId.slice(0, 8)}` : "Client");
  return {
    hub,
    projectId: targetProjectId,
    config,
    threadId,
    isCoordinator,
    memoryActor,
    boardAuthor,
    authorLabel,
  };
});

const PROJECT_HUB_WRITE_ACCESS = { what: "change this environment's Project Hub" } as const;

export const layer = McpToolAccess.toLayer(ProjectHubToolkit, {
  project_memory: McpToolAccess.either(
    (input) => isIn(PROJECT_MEMORY_READ_ACTIONS, input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { hub, projectId } = yield* resolveCallerProject(input.projectId, "read");
        if (input.action === "list") {
          return { files: yield* hub.memory.list(projectId).pipe(Effect.mapError(mapDomainError)) };
        }
        if (input.action === "search") {
          const query = yield* required(input.query, "query");
          return {
            hits: yield* hub.memory
              .search(projectId, query, input.limit)
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        const relPath = input.relPath ?? "MEMORY.md";
        if (input.action === "history") {
          return {
            revisions: yield* hub.memory
              .history(projectId, relPath, input.limit)
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        return {
          file: yield* hub.memory.read(projectId, relPath).pipe(Effect.mapError(mapDomainError)),
        };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const { hub, projectId, threadId, memoryActor } = yield* resolveCallerProject(
            input.projectId,
            "write",
          );
          const relPath = yield* required(input.relPath, "relPath");
          if (input.action === "append") {
            const text = yield* required(input.text, "text");
            return {
              file: yield* hub.memory
                .append({
                  projectId,
                  relPath,
                  text,
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                  actorThreadId: threadId,
                  actorKind: memoryActor,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "revert") {
            const targetRevision = yield* required(input.targetRevision, "targetRevision");
            return {
              file: yield* hub.memory
                .revert({
                  projectId,
                  relPath,
                  targetRevision,
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                  actorThreadId: threadId,
                  actorKind: memoryActor,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          const content = yield* required(input.content, "content");
          return {
            file: yield* hub.memory
              .write({
                projectId,
                relPath,
                content,
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                ...(input.expectedRevision === undefined
                  ? {}
                  : { expectedRevision: input.expectedRevision }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
                actorThreadId: threadId,
                actorKind: memoryActor,
              })
              .pipe(Effect.mapError(mapDomainError)),
          };
        }),
      PROJECT_HUB_WRITE_ACCESS,
    ),
  ),

  project_artifact: McpToolAccess.either(
    (input) => isIn(PROJECT_ARTIFACT_READ_ACTIONS, input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { hub, projectId } = yield* resolveCallerProject(input.projectId, "read");
        if (input.action === "list") {
          return {
            artifacts: yield* hub.artifacts
              .list(projectId, {
                ...(input.kind === undefined ? {} : { kind: input.kind }),
                ...(input.tag === undefined ? {} : { tag: input.tag }),
                ...(input.pinnedOnly === undefined ? {} : { pinnedOnly: input.pinnedOnly }),
              })
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        if (input.action === "history") {
          const artifactId = yield* required(
            input.artifactId ?? input.artifactIdOrSlug,
            "artifactId",
          );
          return {
            versions: yield* hub.artifacts
              .history(projectId, artifactId)
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        const key = yield* required(
          input.artifactIdOrSlug ?? input.slug ?? input.artifactId,
          "artifactIdOrSlug",
        );
        return {
          content: yield* hub.artifacts
            .read(projectId, key, input.version)
            .pipe(Effect.mapError(mapDomainError)),
        };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const { hub, projectId, threadId } = yield* resolveCallerProject(
            input.projectId,
            "write",
          );
          if (input.action === "pin") {
            const artifactId = yield* required(
              input.artifactId ?? input.artifactIdOrSlug,
              "artifactId",
            );
            const pinned = yield* required(input.pinned, "pinned");
            return {
              artifact: yield* hub.artifacts
                .pin(projectId, artifactId, pinned)
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "archive") {
            const artifactId = yield* required(
              input.artifactId ?? input.artifactIdOrSlug,
              "artifactId",
            );
            const archived = input.archived ?? true;
            return {
              artifact: yield* hub.artifacts
                .archive(projectId, artifactId, archived)
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          const slug = yield* required(input.slug, "slug");
          const title = yield* required(input.title, "title");
          const kind = yield* required(input.kind, "kind");
          const content = yield* required(input.content, "content");
          return {
            content: yield* hub.artifacts
              .publish({
                projectId,
                slug,
                title,
                kind,
                ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                content,
                ...(input.changeNote === undefined ? {} : { changeNote: input.changeNote }),
                sourceThreadId: threadId,
              })
              .pipe(Effect.mapError(mapDomainError)),
          };
        }),
      PROJECT_HUB_WRITE_ACCESS,
    ),
  ),

  project_board: McpToolAccess.either(
    (input) => isIn(PROJECT_BOARD_READ_ACTIONS, input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { hub, projectId } = yield* resolveCallerProject(input.projectId, "read");
        if (input.action === "channels") {
          return {
            channels: yield* hub.board
              .listChannels(projectId)
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        if (input.action === "read_channel") {
          return {
            posts: yield* hub.board
              .listPosts(projectId, {
                ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
              })
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        if (input.action === "get_task") {
          const taskId = yield* required(input.taskId, "taskId");
          const task = yield* hub.board
            .getTask(projectId, taskId)
            .pipe(Effect.mapError(mapDomainError));
          const posts = yield* hub.board
            .listPosts(projectId, { taskId: task.id, limit: TASK_DISCUSSION_POST_LIMIT })
            .pipe(Effect.mapError(mapDomainError));
          return { task, posts };
        }
        return {
          tasks: yield* hub.board
            .listTasks(projectId, {
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
            })
            .pipe(Effect.mapError(mapDomainError)),
        };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const { hub, projectId, threadId, boardAuthor, authorLabel, isCoordinator } =
            yield* resolveCallerProject(input.projectId, "write");
          if (input.action === "create_channel") {
            const name = yield* required(input.name, "name");
            return {
              channel: yield* hub.board
                .createChannel({
                  projectId,
                  name,
                  ...(input.description === undefined ? {} : { description: input.description }),
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "post") {
            const body = yield* required(input.body, "body");
            return {
              post: yield* hub.board
                .post({
                  projectId,
                  ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                  ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                  ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                  authorKind: boardAuthor,
                  authorThreadId: threadId,
                  authorLabel,
                  ...(input.kind === undefined ? {} : { kind: input.kind }),
                  body,
                  ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
                  ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "create_task") {
            const title = yield* required(input.title, "title");
            return {
              task: yield* hub.board
                .createTask({
                  projectId,
                  ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                  title,
                  ...(input.description === undefined ? {} : { description: input.description }),
                  ...(input.priority === undefined ? {} : { priority: input.priority }),
                  ...(input.labels === undefined ? {} : { labels: input.labels }),
                  ...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
                  ...(input.targetEnvironmentId === undefined
                    ? {}
                    : { targetEnvironmentId: input.targetEnvironmentId }),
                  createdByThreadId: threadId,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "claim_task") {
            const claim = yield* hub.board
              .claimTask({
                projectId,
                ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                ...(input.labels === undefined ? {} : { labels: input.labels }),
                claimedByThreadId: threadId,
                ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
              })
              .pipe(Effect.mapError(mapDomainError));
            if (claim === null) {
              return { claim: null };
            }
            const posts = yield* hub.board
              .listPosts(projectId, { taskId: claim.task.id, limit: TASK_DISCUSSION_POST_LIMIT })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("ProjectHub claim_task discussion read failed", {
                    projectId,
                    taskId: claim.task.id,
                    error: String(error),
                  }).pipe(Effect.as([])),
                ),
              );
            return { claim, posts };
          }
          if (input.action === "renew_lease") {
            const taskId = yield* required(input.taskId, "taskId");
            const leaseToken = yield* required(input.leaseToken, "leaseToken");
            return {
              claim: yield* hub.board
                .renewLease({
                  projectId,
                  taskId,
                  leaseToken,
                  ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "release_lease") {
            const taskId = yield* required(input.taskId, "taskId");
            return {
              task: yield* hub.board
                .releaseLease({
                  projectId,
                  taskId,
                  ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                  force: isCoordinator && input.leaseToken === undefined,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "update_task") {
            const taskId = yield* required(input.taskId, "taskId");
            return {
              task: yield* hub.board
                .updateTask({
                  projectId,
                  taskId,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.description === undefined ? {} : { description: input.description }),
                  ...(input.status === undefined ? {} : { status: input.status }),
                  ...(input.priority === undefined ? {} : { priority: input.priority }),
                  ...(input.labels === undefined ? {} : { labels: input.labels }),
                  ...(input.linkedPrUrl === undefined ? {} : { linkedPrUrl: input.linkedPrUrl }),
                  ...(input.linkedBranch === undefined ? {} : { linkedBranch: input.linkedBranch }),
                  ...(input.targetEnvironmentId === undefined
                    ? {}
                    : { targetEnvironmentId: input.targetEnvironmentId }),
                  ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                  force: isCoordinator && input.leaseToken === undefined,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "complete_task") {
            const taskId = yield* required(input.taskId, "taskId");
            const result = yield* hub.board
              .completeTask({
                projectId,
                taskId,
                ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                force: isCoordinator && input.leaseToken === undefined,
                ...(input.resultSummary === undefined
                  ? {}
                  : { resultSummary: input.resultSummary }),
                ...(input.resultArtifactIds === undefined
                  ? {}
                  : { resultArtifactIds: input.resultArtifactIds }),
                ...(input.linkedPrUrl === undefined ? {} : { linkedPrUrl: input.linkedPrUrl }),
                ...(input.linkedBranch === undefined ? {} : { linkedBranch: input.linkedBranch }),
              })
              .pipe(Effect.mapError(mapDomainError));
            return {
              task: result.task,
              unblockedTasks: result.unblockedTasks,
            };
          }
          const taskId = yield* required(input.taskId, "taskId");
          return {
            task: yield* hub.board
              .failTask({
                projectId,
                taskId,
                ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                force: isCoordinator && input.leaseToken === undefined,
                ...(input.resultSummary === undefined
                  ? {}
                  : { resultSummary: input.resultSummary }),
                ...(input.blocked === undefined ? {} : { blocked: input.blocked }),
              })
              .pipe(Effect.mapError(mapDomainError)),
          };
        }),
      PROJECT_HUB_WRITE_ACCESS,
    ),
  ),

  project_hub: McpToolAccess.either(
    (input) => isIn(PROJECT_HUB_READ_ACTIONS, input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { hub, projectId, config } = yield* resolveCallerProject(input.projectId, "read");
        if (input.action === "list_timers") {
          return {
            timers: yield* hub.timers.list(projectId).pipe(Effect.mapError(mapDomainError)),
          };
        }
        if (input.action === "list_outbox") {
          return {
            outbox: yield* hub.outbox.list(projectId, 30).pipe(Effect.mapError(mapDomainError)),
          };
        }
        if (input.action === "list_dreams") {
          return {
            dreamRuns: yield* hub
              .listDreamRuns(projectId, input.limit)
              .pipe(Effect.mapError(mapDomainError)),
          };
        }
        const [pendingInboxCount, recentInbox, timers] = yield* Effect.all([
          hub.inbox.countPending(projectId),
          hub.inbox.listRecent(projectId, 20),
          hub.timers.list(projectId),
        ]).pipe(Effect.mapError(mapDomainError));
        return {
          config,
          pendingInboxCount,
          recentInbox,
          timers,
        };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const { hub, projectId, threadId, isCoordinator } = yield* resolveCallerProject(
            input.projectId,
            "write",
          );
          if (!isCoordinator) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "Only this project's local Project Hub Coordinator thread may invoke `project_hub` control mutations (`schedule_timer`, `cancel_timer`, `notify_user`).",
            });
          }
          if (input.action === "schedule_timer") {
            const kind = input.kind ?? "followup";
            const title = yield* required(input.title, "title");
            const promptHint = yield* required(input.promptHint, "promptHint");
            const schedule = yield* required(input.schedule, "schedule");
            return {
              timer: yield* hub.timers
                .create({
                  projectId,
                  kind,
                  title,
                  promptHint,
                  schedule,
                  ...(input.cancelOnEventKey === undefined
                    ? {}
                    : { cancelOnEventKey: input.cancelOnEventKey }),
                  createdByThreadId: threadId,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "cancel_timer") {
            const timerId = yield* required(input.timerId, "timerId");
            yield* hub.timers.cancel(projectId, timerId).pipe(Effect.mapError(mapDomainError));
            return {
              timers: yield* hub.timers.list(projectId).pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "trigger_dream") {
            return {
              dreamRun: yield* hub
                .triggerDream({
                  projectId,
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          const level = input.level ?? "attention";
          const title = yield* required(input.title, "title");
          const body = yield* required(input.body, "body");
          return {
            outboxMessage: yield* hub.outbox
              .publish({
                projectId,
                level,
                title,
                body,
                ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
                ...(input.relatedTaskId === undefined
                  ? {}
                  : { relatedTaskId: input.relatedTaskId }),
                ...(input.relatedArtifactId === undefined
                  ? {}
                  : { relatedArtifactId: input.relatedArtifactId }),
              })
              .pipe(Effect.mapError(mapDomainError)),
          };
        }),
      PROJECT_HUB_WRITE_ACCESS,
    ),
  ),
});
