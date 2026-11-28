import {
  MAX_CROSS_PROJECT_HOP_COUNT,
  OrchestratorMcpFailure,
  type ProjectBoardAuthorKind,
  type ProjectHubDirectoryEntry,
  ProjectId,
  type ProjectMemoryActorKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { type ProjectHubDomainError } from "../../../projectHub/ProjectHubErrors.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, readCaller, resolveProjectId } from "../../threadAccess.ts";
import {
  PROJECT_ARTIFACT_READ_ACTIONS,
  PROJECT_BOARD_READ_ACTIONS,
  PROJECT_HUB_READ_ACTIONS,
  PROJECT_MEMORY_READ_ACTIONS,
  ProjectHubControlTool,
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
    case "ProjectHubCrossProjectDeniedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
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

const assertPeerWriteCeiling = (caller: Caller) =>
  caller.scope.client?.linked === true &&
  (caller.limits.runtimeMode !== "full-access" || caller.limits.interactionMode !== "default")
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Changing this environment's Project Hub over a linked environment requires full-access/default mode, but this forwarded call is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
        }),
      )
    : Effect.void;

const resolveProjectTitle = Effect.fn("ProjectHubMcp.resolveProjectTitle")(function* (
  projectId: ProjectId,
) {
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projectServiceOpt)) {
    return projectId as string;
  }
  const projectOpt = yield* projectServiceOpt.value
    .getById(projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.isSome(projectOpt) ? projectOpt.value.title : (projectId as string);
});

const authorizeCrossProjectCaller = Effect.fn("ProjectHubMcp.authorizeCrossProjectCaller")(
  function* (
    mode: "read" | "write",
    action: "list_hubs" | "bootstrap_project" | "message_project",
  ) {
    const caller = yield* readCaller();
    if (mode === "write") {
      yield* assertPeerWriteCeiling(caller);
      if (
        caller.caller === undefined &&
        (caller.limits.runtimeMode !== "full-access" || caller.limits.interactionMode !== "default")
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `\`project_hub ${action}\` requires full-access/default mode, but this client is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
        });
      }
    }
    const hub = yield* ProjectHubService.ProjectHubService;
    if (caller.caller !== undefined) {
      const isPeerLinked =
        caller.scope.client?.linked === true || caller.caller.linkOrigin !== undefined;
      if (caller.scope.projectHubRemoteOnly === true || isPeerLinked) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Only a local Project Hub Coordinator thread may invoke \`project_hub ${action}\`.`,
        });
      }
      const ownProjectId = caller.caller.projectId;
      const ownConfig = yield* hub.getConfig(ownProjectId).pipe(Effect.mapError(mapDomainError));
      if (
        ownConfig === null ||
        !ownConfig.enabled ||
        ownConfig.coordinatorThreadId !== caller.caller.id
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Only a local Project Hub Coordinator thread may invoke \`project_hub ${action}\`.`,
        });
      }
      return {
        caller,
        hub,
        isPeerLinked: false,
        sourceProjectId: ownProjectId,
        sourceThreadId: caller.caller.id,
      };
    }
    return {
      caller,
      hub,
      isPeerLinked: caller.scope.client?.linked === true,
      sourceProjectId: null,
      sourceThreadId: caller.scope.client?.senderThread?.threadId ?? null,
    };
  },
);

const assertCrossProjectHopLimit = (hopCount: number | undefined) => {
  const effectiveHop = hopCount ?? 1;
  if (!Number.isInteger(effectiveHop) || effectiveHop < 1) {
    return Effect.fail(invalid("`hopCount` must be a positive integer."));
  }
  if (effectiveHop > MAX_CROSS_PROJECT_HOP_COUNT) {
    return Effect.fail(
      invalid(
        `Cross-project message hopCount (${effectiveHop}) exceeds the maximum hop depth of ${MAX_CROSS_PROJECT_HOP_COUNT}.`,
      ),
    );
  }
  return Effect.succeed(effectiveHop);
};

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

  project_hub: McpToolAccess.beforeForwarding(
    McpToolAccess.either(
      (input) => isIn(PROJECT_HUB_READ_ACTIONS, input.action),
      McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          if (input.action === "list_hubs") {
            const auth = yield* authorizeCrossProjectCaller("read", "list_hubs");
            const localHubs = yield* auth.hub
              .listHubs({ environmentId: auth.caller.scope.environmentId })
              .pipe(Effect.mapError(mapDomainError));
            const allHubs: Array<ProjectHubDirectoryEntry> = [...localHubs];
            if (
              input.includeLinkedEnvironments === true &&
              !auth.isPeerLinked &&
              auth.caller.scope.linkedEnvironments !== false
            ) {
              const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
              if (Option.isSome(forwardingOpt)) {
                const linksResult = yield* forwardingOpt.value
                  .links(auth.caller.scope)
                  .pipe(Effect.orElseSucceed(() => null));
                for (const link of linksResult?.links ?? []) {
                  if (link.status !== "reachable") continue;
                  const remote = yield* forwardingOpt.value
                    .call(auth.caller.scope, ProjectHubControlTool, link.environmentId, {
                      action: "list_hubs",
                    })
                    .pipe(Effect.orElseSucceed(() => null));
                  for (const entry of remote?.hubs ?? []) {
                    allHubs.push({
                      ...entry,
                      environmentId: link.environmentId,
                      environmentLabel: link.label,
                    });
                  }
                }
              }
            }
            return { hubs: allHubs };
          }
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
            if (input.action === "bootstrap_project") {
              const auth = yield* authorizeCrossProjectCaller("write", "bootstrap_project");
              const targetProjectId = yield* required(
                input.targetProjectId ?? input.projectId,
                "projectId",
              );
              const remoteEnvId = PeerForwarding.remoteTarget(
                auth.caller.scope,
                input.targetEnvironmentId,
              );
              if (remoteEnvId !== undefined) {
                if (auth.isPeerLinked) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message:
                      "Linked callers cannot forward `bootstrap_project` to another linked environment.",
                  });
                }
                if (auth.caller.scope.linkedEnvironments === false) {
                  return yield* PeerForwarding.linkedEnvironmentsOff;
                }
                if (
                  auth.caller.limits.runtimeMode !== "full-access" ||
                  auth.caller.limits.interactionMode !== "default"
                ) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: `Forwarding \`project_hub bootstrap_project\` requires full-access/default mode, but this caller is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
                  });
                }
                const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                if (Option.isNone(forwardingOpt)) {
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "This environment cannot reach linked environments.",
                  });
                }
                const sourceProjectTitle =
                  auth.sourceProjectId !== null
                    ? yield* resolveProjectTitle(auth.sourceProjectId)
                    : (auth.caller.scope.client?.label ?? "Client");
                return yield* forwardingOpt.value.call(
                  auth.caller.scope,
                  ProjectHubControlTool,
                  remoteEnvId,
                  {
                    action: "bootstrap_project",
                    targetProjectId,
                    ...(input.goal === undefined ? {} : { goal: input.goal }),
                    ...(input.instructions === undefined
                      ? {}
                      : { instructions: input.instructions }),
                    ...(input.memory === undefined ? {} : { memory: input.memory }),
                    ...(input.allowCrossProjectMessages === undefined
                      ? {}
                      : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
                    ...(input.channels === undefined ? {} : { channels: input.channels }),
                    ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
                    ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
                    ...(input.createCoordinatorThread === undefined
                      ? {}
                      : { createCoordinatorThread: input.createCoordinatorThread }),
                    ...(input.handoffPrompt === undefined
                      ? {}
                      : { handoffPrompt: input.handoffPrompt }),
                    ...(auth.sourceProjectId === null
                      ? {}
                      : { sourceProjectId: auth.sourceProjectId }),
                    sourceProjectTitle,
                  },
                );
              }

              const sourceProjectId = auth.sourceProjectId ?? input.sourceProjectId;
              const sourceProjectTitle =
                auth.sourceProjectId !== null
                  ? yield* resolveProjectTitle(auth.sourceProjectId)
                  : (input.sourceProjectTitle ?? auth.caller.scope.client?.label);
              const bootstrap = yield* auth.hub
                .bootstrapProject({
                  projectId: targetProjectId,
                  ...(input.goal === undefined ? {} : { goal: input.goal }),
                  ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
                  ...(input.memory === undefined ? {} : { memory: input.memory }),
                  ...(input.allowCrossProjectMessages === undefined
                    ? {}
                    : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
                  ...(input.channels === undefined ? {} : { channels: input.channels }),
                  ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
                  ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
                  ...(input.createCoordinatorThread === undefined
                    ? {}
                    : { createCoordinatorThread: input.createCoordinatorThread }),
                  ...(input.handoffPrompt === undefined
                    ? {}
                    : { handoffPrompt: input.handoffPrompt }),
                  ...(sourceProjectId === undefined ? {} : { sourceProjectId }),
                  ...(sourceProjectTitle === undefined ? {} : { sourceProjectTitle }),
                  sourceThreadId: auth.sourceThreadId,
                })
                .pipe(Effect.mapError(mapDomainError));
              return { bootstrap };
            }

            if (input.action === "message_project") {
              const auth = yield* authorizeCrossProjectCaller("write", "message_project");
              const targetProjectId = yield* required(
                input.targetProjectId ?? input.projectId,
                "targetProjectId",
              );
              const body = yield* required(input.body, "body");
              const hopCount = yield* assertCrossProjectHopLimit(input.hopCount);
              const remoteEnvId = PeerForwarding.remoteTarget(
                auth.caller.scope,
                input.targetEnvironmentId,
              );
              if (remoteEnvId !== undefined) {
                if (auth.isPeerLinked) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message:
                      "Linked callers cannot forward `message_project` to another linked environment.",
                  });
                }
                if (auth.caller.scope.linkedEnvironments === false) {
                  return yield* PeerForwarding.linkedEnvironmentsOff;
                }
                if (
                  auth.caller.limits.runtimeMode !== "full-access" ||
                  auth.caller.limits.interactionMode !== "default"
                ) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: `Forwarding \`project_hub message_project\` requires full-access/default mode, but this caller is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
                  });
                }
                const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                if (Option.isNone(forwardingOpt)) {
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "This environment cannot reach linked environments.",
                  });
                }
                const sourceProjectId = auth.sourceProjectId ?? ProjectId.make("client");
                const sourceProjectTitle =
                  auth.sourceProjectId !== null
                    ? yield* resolveProjectTitle(auth.sourceProjectId)
                    : (auth.caller.scope.client?.label ?? "Client");
                return yield* forwardingOpt.value.call(
                  auth.caller.scope,
                  ProjectHubControlTool,
                  remoteEnvId,
                  {
                    action: "message_project",
                    targetProjectId,
                    body,
                    ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                    ...(input.subject === undefined ? {} : { subject: input.subject }),
                    ...(input.postKind === undefined ? {} : { postKind: input.postKind }),
                    hopCount,
                    ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
                    sourceProjectId,
                    sourceProjectTitle,
                    sourceEnvironmentId: auth.caller.scope.environmentId,
                  },
                );
              }

              if (auth.sourceProjectId !== null && targetProjectId === auth.sourceProjectId) {
                return yield* invalid(
                  "Cannot send a cross-project message to the same project; use `project_board` directly.",
                );
              }
              const sourceProjectId =
                auth.sourceProjectId ??
                input.sourceProjectId ??
                ProjectId.make(
                  `remote:${auth.caller.scope.client?.senderThread?.environmentId ?? auth.caller.scope.client?.sessionId ?? "client"}`,
                );
              const sourceProjectTitle =
                auth.sourceProjectId !== null
                  ? yield* resolveProjectTitle(auth.sourceProjectId)
                  : (input.sourceProjectTitle ??
                    auth.caller.scope.client?.senderThread?.title ??
                    auth.caller.scope.client?.label ??
                    "Remote Coordinator");
              const sourceEnvironmentId =
                auth.sourceProjectId !== null
                  ? auth.caller.scope.environmentId
                  : (input.sourceEnvironmentId ??
                    auth.caller.scope.client?.senderThread?.environmentId);
              const crossProjectMessage = yield* auth.hub
                .sendCrossProjectMessage({
                  targetProjectId,
                  sourceProjectId,
                  sourceProjectTitle,
                  sourceThreadId: auth.sourceThreadId,
                  ...(sourceEnvironmentId === undefined ? {} : { sourceEnvironmentId }),
                  ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                  ...(input.subject === undefined ? {} : { subject: input.subject }),
                  body,
                  ...(input.postKind === undefined ? {} : { kind: input.postKind }),
                  hopCount,
                  ...(input.dedupeKey === undefined || input.dedupeKey === null
                    ? {}
                    : { dedupeKey: input.dedupeKey }),
                })
                .pipe(Effect.mapError(mapDomainError));
              return { crossProjectMessage };
            }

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
    (input) =>
      Effect.gen(function* () {
        if (input.action === "list_hubs") {
          yield* authorizeCrossProjectCaller("read", "list_hubs");
          return;
        }
        if (input.action === "bootstrap_project" || input.action === "message_project") {
          const auth = yield* authorizeCrossProjectCaller("write", input.action);
          if (
            auth.caller.limits.runtimeMode !== "full-access" ||
            auth.caller.limits.interactionMode !== "default"
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `Forwarding \`project_hub ${input.action}\` requires full-access/default mode, but this caller is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
            });
          }
          if (input.action === "message_project") {
            yield* assertCrossProjectHopLimit(input.hopCount);
          }
        }
      }),
  ),
});
