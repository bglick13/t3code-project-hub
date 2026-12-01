import {
  type EnvironmentId,
  MAX_CROSS_PROJECT_HOP_COUNT,
  OrchestratorMcpFailure,
  type ProjectBoardAuthorKind,
  type ProjectHubDirectoryEntry,
  type ProjectId,
  type ProjectMemoryActorKind,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Upload from "../../../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectArtifactService from "../../../projectHub/ProjectArtifactService.ts";
import { type ProjectHubDomainError } from "../../../projectHub/ProjectHubErrors.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import { outboxOptionsProblem } from "../../../projectHub/ProjectOutboxService.ts";
import {
  extractBoardMentions,
  hasPotentialPeerMentions,
  type PeerCallerLimits,
  type ResolvedPeerTarget,
  resolvePeerMentionTargets,
} from "../../../projectHub/projectHubPeers.ts";
import { nowEpochMs } from "../../../projectHub/projectHubUtils.ts";
import { runtimeModeRank } from "../../delegatedTaskModes.ts";
import { assertNotLinked, assertSameLink, callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertBroadestAccess,
  assertTargetWithinLimits,
  type Caller,
  readCaller,
  resolveProjectId,
} from "../../threadAccess.ts";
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

const effectiveRuntimeMode = (caller: Caller) =>
  caller.scope.runtimeModeCeiling !== undefined &&
  runtimeModeRank(caller.scope.runtimeModeCeiling) < runtimeModeRank(caller.limits.runtimeMode)
    ? caller.scope.runtimeModeCeiling
    : caller.limits.runtimeMode;

const isUnboundLegacyPeer = (caller: Caller) =>
  caller.scope.client?.linked === true && caller.scope.client.peerEnvironmentId === undefined;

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

const ENABLE_HUB_HINT =
  "A person can turn it on from the project's Project Hub page, or a Coordinator or full-access MCP client can create it with `project_hub bootstrap_project`.";

/** Why a project has no Hub to reach, and how to get one. */
const hubNotEnabled = Effect.fn("ProjectHubMcp.hubNotEnabled")(function* (
  caller: Caller,
  projectId: ProjectId,
) {
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const exists =
    Option.isNone(projectServiceOpt) ||
    (yield* projectServiceOpt.value.getById(projectId).pipe(
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => true),
    ));
  if (!exists) {
    const linkHint =
      caller.scope.linkedEnvironments !== false && caller.scope.client?.linked !== true
        ? " For a project on a linked environment, pass that environment's `environmentId`."
        : "";
    return yield* invalid(`No project '${projectId}' exists on this environment.${linkHint}`);
  }
  return yield* invalid(
    `Project Hub is not enabled for project '${projectId}'. ${ENABLE_HUB_HINT}`,
  );
});

/**
 * Who may reach which Hub (docs/internals/04_environment-auth.md#project-hub-access): a thread
 * reaches its own project's Hub; a Coordinator at full access also reaches other local Hubs;
 * callers from outside a thread (MCP clients, linked environments) act for the user on any Hub.
 */
const resolveCallerProject = Effect.fn("ProjectHubMcp.resolveCallerProject")(function* (
  projectId: ProjectId | undefined,
  mode: "read" | "write",
  options?: { readonly otherHubs?: "refused" },
) {
  const caller = yield* readCaller();
  // T3-Mode-Limit narrows a full-access peer link downward; block narrowed peer writes.
  if (mode === "write") yield* assertPeerWriteCeiling(caller);
  const hub = yield* ProjectHubService.ProjectHubService;
  let targetProjectId: ProjectId;
  let config;
  let reachedFromOtherHub = false;
  if (caller.caller !== undefined) {
    const ownProjectId = caller.caller.projectId;
    const ownConfig = yield* hub.getConfig(ownProjectId).pipe(Effect.mapError(mapDomainError));
    const ownHubOn =
      caller.scope.projectHubRemoteOnly !== true && ownConfig !== null && ownConfig.enabled;
    const isOwnCoordinator =
      ownHubOn &&
      caller.caller.linkOrigin === undefined &&
      ownConfig.coordinatorThreadId === caller.caller.id;
    if (projectId === undefined || projectId === ownProjectId) {
      if (!ownHubOn) {
        const remoteHint =
          caller.scope.projectHubRemoteOnly === true
            ? " To use a Project Hub on a linked environment, pass its `environmentId` and `projectId`."
            : "";
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Project Hub is not enabled for this thread's project '${ownProjectId}'. ${ENABLE_HUB_HINT}${remoteHint}`,
        });
      }
      targetProjectId = ownProjectId;
      config = ownConfig;
    } else {
      if (!isOwnCoordinator) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `This thread may use only its own project's Hub ('${ownProjectId}'), not '${projectId}': only a Coordinator at full access can reach another project's Hub. Ask your Coordinator instead.`,
        });
      }
      if (options?.otherHubs === "refused") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Board changes on another project's Hub go through its Coordinator: use \`project_hub message_project\` with targetProjectId '${projectId}'.`,
        });
      }
      yield* assertBroadestAccess(caller, `reach another project's Hub ('${projectId}')`);
      const otherConfig = yield* hub.getConfig(projectId).pipe(Effect.mapError(mapDomainError));
      if (otherConfig === null || !otherConfig.enabled) {
        return yield* hubNotEnabled(caller, projectId);
      }
      targetProjectId = projectId;
      config = otherConfig;
      reachedFromOtherHub = true;
    }
  } else {
    targetProjectId = yield* resolveProjectId(caller, projectId);
    const resolvedConfig = yield* hub
      .getConfig(targetProjectId)
      .pipe(Effect.mapError(mapDomainError));
    if (resolvedConfig === null || !resolvedConfig.enabled) {
      return yield* hubNotEnabled(caller, targetProjectId);
    }
    config = resolvedConfig;
  }
  const threadId = caller.scope.thread?.threadId ?? null;
  const isPeerLinked =
    caller.scope.client?.linked === true || caller.caller?.linkOrigin !== undefined;
  const linkedSender =
    caller.scope.client?.linked === true ? caller.scope.client.senderThread : undefined;
  const boundLinkedEnvId =
    caller.scope.client?.linked === true ? caller.scope.client.peerEnvironmentId : undefined;
  if (
    caller.scope.client?.linked === true &&
    linkedSender !== undefined &&
    (linkedSender.environmentId === caller.scope.environmentId ||
      boundLinkedEnvId === undefined ||
      linkedSender.environmentId !== boundLinkedEnvId)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        linkedSender.environmentId === caller.scope.environmentId
          ? "Linked sender header cannot claim this environment's local identity."
          : boundLinkedEnvId === undefined
            ? "Linked sender identity cannot be verified without a bound peer link environmentId."
            : "Linked sender environmentId does not match the authenticated peer link.",
    });
  }
  const effectiveLimits: PeerCallerLimits = {
    runtimeMode: effectiveRuntimeMode(caller),
    interactionMode: caller.limits.interactionMode,
  };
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
  const effectiveThreadId = threadId ?? linkedSender?.threadId ?? null;
  const authorEnvironmentId =
    threadId !== null
      ? caller.scope.environmentId
      : (boundLinkedEnvId ?? linkedSender?.environmentId ?? null);
  return {
    caller,
    hub,
    projectId: targetProjectId,
    config,
    threadId,
    effectiveThreadId,
    authorEnvironmentId,
    effectiveLimits,
    isCoordinator,
    reachedFromOtherHub,
    memoryActor,
    boardAuthor,
    authorLabel,
  };
});

const resolveRemotePeerProbe = Effect.gen(function* () {
  const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClientOpt = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  return Option.isSome(peerLinksOpt) && Option.isSome(peerMcpClientOpt)
    ? { peerLinks: peerLinksOpt.value, peerMcpClient: peerMcpClientOpt.value }
    : null;
});

const assertPeerTargetsAuthorized = Effect.fn("ProjectHubMcp.assertPeerTargetsAuthorized")(
  function* (input: {
    readonly caller: Caller;
    readonly effectiveLimits: PeerCallerLimits;
    readonly targets: ReadonlyArray<ResolvedPeerTarget>;
  }) {
    for (const target of input.targets) {
      if (target.shell !== null) {
        yield* assertTargetWithinLimits(input.effectiveLimits, target.shell);
        yield* assertSameLink(input.caller, target.shell);
      } else if (target.remoteThread !== null) {
        yield* assertNotLinked(input.caller, "notify a worker on another linked environment");
        if (target.remoteThread.linkAccess === "read-only") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Linked environment '${target.remoteThread.environmentId}' was linked with read-only access and cannot receive peer worker notifications.`,
          });
        }
        const remoteTargetModes = {
          id: target.remoteThread.threadId,
          runtimeMode: target.remoteThread.runtimeMode,
          interactionMode: target.remoteThread.interactionMode,
        };
        yield* assertTargetWithinLimits(input.effectiveLimits, remoteTargetModes);
        yield* assertTargetWithinLimits(
          { runtimeMode: target.remoteThread.linkAccess, interactionMode: "default" },
          remoteTargetModes,
        );
      } else if (
        target.peer.targetEnvironmentId !== null &&
        target.peer.targetEnvironmentId !== input.caller.scope.environmentId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Remote peer '${target.peer.threadId}' on environment '${target.peer.targetEnvironmentId}' could not be authoritatively verified.`,
        });
      }
    }
  },
);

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

/**
 * A caller with no thread behind it: an MCP client, or a verified linked environment's own request
 * (`T3-Sender-Thread` names a thread when a linked environment calls for one; legacy unbound peer
 * links cannot verify forwarded identities so they never qualify as threadless owner control).
 */
const actsForUser = (caller: Caller) =>
  caller.caller === undefined &&
  caller.scope.client?.senderThread === undefined &&
  !isUnboundLegacyPeer(caller);

/** Who may change a Hub's settings or schedule its Coordinator's work. */
const assertHubControl = Effect.fn("ProjectHubMcp.assertHubControl")(function* (
  access: {
    readonly caller: Caller;
    readonly isCoordinator: boolean;
    readonly reachedFromOtherHub: boolean;
  },
  action: string,
) {
  if (access.isCoordinator || access.reachedFromOtherHub) return;
  if (isUnboundLegacyPeer(access.caller)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `This legacy peer link is not bound to a verified environmentId; re-pair the link before calling \`project_hub ${action}\`.`,
    });
  }
  if (actsForUser(access.caller)) {
    return yield* assertBroadestAccess(access.caller, `call \`project_hub ${action}\``);
  }
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Only this Hub's Coordinator, another Hub's Coordinator at full access, or an MCP client at full access may call \`project_hub ${action}\`. This thread is not this Hub's Coordinator; ask it with \`project_board\` \`post\` and \`@coordinator\`.`,
  });
});

const coordinatorOnly = (action: string, detail = "") =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Only a Project Hub Coordinator thread may call \`project_hub ${action}\`${detail}.`,
  });

const authorizeCrossProjectCaller = Effect.fn("ProjectHubMcp.authorizeCrossProjectCaller")(
  function* (action: "bootstrap_project" | "message_project") {
    const caller = yield* readCaller();
    const hub = yield* ProjectHubService.ProjectHubService;
    if (caller.caller !== undefined) {
      const isPeerLinked =
        caller.scope.client?.linked === true || caller.caller.linkOrigin !== undefined;
      const ownProjectId = caller.caller.projectId;
      const ownConfig = yield* hub.getConfig(ownProjectId).pipe(Effect.mapError(mapDomainError));
      if (
        caller.scope.projectHubRemoteOnly === true ||
        isPeerLinked ||
        ownConfig === null ||
        !ownConfig.enabled ||
        ownConfig.coordinatorThreadId !== caller.caller.id
      ) {
        return yield* coordinatorOnly(
          action,
          action === "bootstrap_project"
            ? " (or an MCP client at full access); this thread is not its project's local Coordinator"
            : "; this thread is not its project's local Coordinator",
        );
      }
      if (caller.limits.interactionMode !== "default") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `\`project_hub ${action}\` requires default interaction mode, but this Coordinator is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
        });
      }
      if (action === "bootstrap_project" && caller.limits.runtimeMode !== "full-access") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `\`project_hub bootstrap_project\` requires full-access/default mode, but this Coordinator is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
        });
      }
      return {
        kind: "local" as const,
        caller,
        hub,
        isPeerLinked: false as const,
        sourceProjectId: ownProjectId,
        sourceThreadId: caller.caller.id,
        activeRunId: caller.caller.activeRunId,
      };
    }

    const linkedClient = caller.scope.client?.linked === true ? caller.scope.client : undefined;
    const boundPeerEnvironmentId = linkedClient?.peerEnvironmentId;
    const federationSource = linkedClient?.federationSource;
    if (
      boundPeerEnvironmentId !== undefined &&
      federationSource !== undefined &&
      federationSource.environmentId === boundPeerEnvironmentId
    ) {
      yield* assertPeerWriteCeiling(caller);
      return {
        kind: "peer" as const,
        caller,
        hub,
        isPeerLinked: true as const,
        federationSource,
        sourceProjectId: federationSource.projectId,
        sourceThreadId: federationSource.coordinatorThreadId,
        activeRunId: null,
      };
    }
    if (action === "message_project") {
      return yield* coordinatorOnly(
        action,
        " (or a verified Coordinator on a linked environment), because the message names its source project",
      );
    }
    if (isUnboundLegacyPeer(caller)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `This legacy peer link is not bound to a verified environmentId; re-pair the link before calling \`project_hub ${action}\`.`,
      });
    }
    if (!actsForUser(caller)) {
      return yield* coordinatorOnly(
        action,
        " (or an MCP client at full access); this thread on a linked environment is neither",
      );
    }
    // An MCP client acts for the user, who may create a Hub; it launches a full-access Coordinator.
    yield* assertPeerWriteCeiling(caller);
    yield* assertBroadestAccess(caller, "call `project_hub bootstrap_project`");
    return {
      kind: "client" as const,
      caller,
      hub,
      isPeerLinked: linkedClient !== undefined,
      sourceProjectId: undefined,
      sourceThreadId: null,
      activeRunId: null,
    };
  },
);

const extractHopCountFromPayload = (payload: unknown): number => {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const candidate = (payload as { readonly hopCount?: unknown }).hopCount;
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1) {
      return candidate;
    }
  }
  return 1;
};

const assertCrossProjectHopLimit = (hopCount: number) => {
  if (!Number.isInteger(hopCount) || hopCount < 1) {
    return Effect.fail(invalid("`hopCount` must be a positive integer."));
  }
  if (hopCount > MAX_CROSS_PROJECT_HOP_COUNT) {
    return Effect.fail(
      invalid(
        `Cross-project message hopCount (${hopCount}) exceeds the maximum hop depth of ${MAX_CROSS_PROJECT_HOP_COUNT}.`,
      ),
    );
  }
  return Effect.succeed(hopCount);
};

const resolveCrossProjectHopCount = Effect.fn("ProjectHubMcp.resolveCrossProjectHopCount")(
  function* (input: {
    readonly auth:
      | {
          readonly kind: "local";
          readonly hub: ProjectHubService.ProjectHubService["Service"];
          readonly sourceProjectId: ProjectId;
          readonly activeRunId: import("@t3tools/contracts").RunId | null;
        }
      | { readonly kind: "peer" | "client" };
    readonly requestedHopCount: number | undefined;
    readonly replyToEventId: string | undefined;
  }) {
    if (
      input.requestedHopCount !== undefined &&
      (!Number.isInteger(input.requestedHopCount) || input.requestedHopCount < 1)
    ) {
      return yield* invalid("`hopCount` must be a positive integer.");
    }

    let parentHopCount: number | null = null;
    if (input.auth.kind === "local") {
      if (input.replyToEventId !== undefined) {
        const referenced = yield* input.auth.hub.inbox
          .getEventById(input.auth.sourceProjectId, input.replyToEventId)
          .pipe(Effect.mapError(mapDomainError));
        if (referenced === null) {
          return yield* invalid(
            `Unknown \`replyToEventId\` '${input.replyToEventId}' for this project's inbox.`,
          );
        }
        if (referenced.kind === "cross_project_message") {
          parentHopCount = extractHopCountFromPayload(referenced.payload);
        }
      }
      const activeTurnMaxHop = yield* input.auth.hub.inbox
        .getMaxActiveCrossProjectHopCount(input.auth.sourceProjectId, input.auth.activeRunId)
        .pipe(Effect.mapError(mapDomainError));
      if (activeTurnMaxHop !== null) {
        parentHopCount =
          parentHopCount === null ? activeTurnMaxHop : Math.max(parentHopCount, activeTurnMaxHop);
      }
    }

    const derivedMinHop = parentHopCount === null ? 1 : parentHopCount + 1;
    const effectiveHop = Math.max(input.requestedHopCount ?? 1, derivedMinHop);
    return yield* assertCrossProjectHopLimit(effectiveHop);
  },
);

const buildLocalFederationSource = Effect.fn("ProjectHubMcp.buildLocalFederationSource")(
  function* (auth: {
    readonly caller: Caller;
    readonly sourceProjectId: ProjectId;
    readonly sourceThreadId: import("@t3tools/contracts").ThreadId;
  }) {
    const projectTitle = yield* resolveProjectTitle(auth.sourceProjectId);
    return {
      environmentId: auth.caller.scope.environmentId,
      projectId: auth.sourceProjectId,
      coordinatorThreadId: auth.sourceThreadId,
      projectTitle,
    } satisfies McpInvocationContext.McpLinkedFederationSource;
  },
);

/** The calling thread as a verified Coordinator source, when it is its local Hub's Coordinator. */
const localCoordinatorSource = Effect.fn("ProjectHubMcp.localCoordinatorSource")(function* (
  caller: Caller,
) {
  if (caller.caller === undefined || caller.caller.linkOrigin !== undefined) return undefined;
  const hub = yield* ProjectHubService.ProjectHubService;
  const config = yield* hub
    .getConfig(caller.caller.projectId)
    .pipe(Effect.orElseSucceed(() => null));
  if (config === null || !config.enabled || config.coordinatorThreadId !== caller.caller.id) {
    return undefined;
  }
  return yield* buildLocalFederationSource({
    caller,
    sourceProjectId: caller.caller.projectId,
    sourceThreadId: caller.caller.id,
  });
});

type ProjectHubToolInput = import("effect/ai").Tool.Parameters<typeof ProjectHubControlTool>;

interface ArtifactFiles {
  readonly attachmentsDir: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}

interface ArtifactSource {
  readonly content?: string | undefined;
  readonly attachmentId?: string | undefined;
  readonly sourcePath?: string | undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const canReadSourcePath = Effect.fn("ProjectHubMcp.canReadSourcePath")(function* (caller: Caller) {
  if (
    caller.caller === undefined ||
    callerLinkOrigin(caller) !== undefined ||
    caller.scope.client?.linked === true ||
    caller.scope.projectHubRemoteOnly === true ||
    effectiveRuntimeMode(caller) !== "full-access" ||
    caller.limits.interactionMode !== "default"
  ) {
    return false;
  }
  const hub = yield* ProjectHubService.ProjectHubService;
  const ownConfig = yield* hub
    .getConfig(caller.caller.projectId)
    .pipe(Effect.mapError(mapDomainError));
  return (
    ownConfig !== null && ownConfig.enabled && ownConfig.coordinatorThreadId === caller.caller.id
  );
});

const readBoundedFile = Effect.fn("ProjectHubMcp.readBoundedFile")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  field: string,
  label: string,
) {
  const maxBytes = ProjectArtifactService.MAX_ARTIFACT_BYTES;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs
        .open(filePath, { flag: "r" })
        .pipe(Effect.mapError(() => invalid(`${field}: cannot read ${label}.`)));
      const info = yield* file.stat.pipe(
        Effect.mapError(() => invalid(`${field}: cannot read ${label}.`)),
      );
      if (info.type !== "File") {
        return yield* invalid(`${field}: ${label} is not a file.`);
      }
      if (Number(info.size) > maxBytes) {
        return yield* invalid(
          `${field}: ${label} is ${info.size} bytes; an artifact holds at most ${maxBytes} bytes.`,
        );
      }
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      while (total <= maxBytes) {
        const remaining = maxBytes + 1 - total;
        const chunk = yield* file
          .readAlloc(Math.min(remaining, 65_536))
          .pipe(Effect.mapError(() => invalid(`${field}: cannot read ${label}.`)));
        if (Option.isNone(chunk) || chunk.value.byteLength === 0) break;
        total += chunk.value.byteLength;
        if (total > maxBytes) {
          return yield* invalid(
            `${field}: ${label} exceeds ${maxBytes} bytes; an artifact holds at most ${maxBytes} bytes.`,
          );
        }
        chunks.push(chunk.value);
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return combined;
    }),
  );
});

const consumePendingUploads = (
  files: ArtifactFiles,
  attachmentIds: ReadonlyArray<string | undefined>,
) => {
  const unique = Array.from(new Set(attachmentIds.filter((id): id is string => id !== undefined)));
  return Effect.forEach(
    unique,
    (attachmentId) =>
      Effect.gen(function* () {
        Upload.deletePendingUploadOwner({
          attachmentsDir: files.attachmentsDir,
          attachmentId,
        });
        if (
          parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT
        ) {
          return;
        }
        const attachmentPath = resolveAttachmentPathById({
          attachmentsDir: files.attachmentsDir,
          attachmentId,
        });
        if (attachmentPath === null) return;
        yield* files.fs.remove(attachmentPath, { force: true }).pipe(Effect.ignore);
        yield* files.fs.remove(`${attachmentPath}.txt`, { force: true }).pipe(Effect.ignore);
      }),
    { discard: true },
  );
};

/** Artifact text from inline `content`, an uploaded attachment, or a file on this machine. */
const resolveArtifactContent = Effect.fn("ProjectHubMcp.resolveArtifactContent")(function* (
  files: ArtifactFiles,
  caller: Caller,
  source: ArtifactSource,
  field: string,
) {
  const given = [source.content, source.attachmentId, source.sourcePath].filter(
    (value) => value !== undefined,
  ).length;
  if (given !== 1) {
    return yield* invalid(
      `${field} needs exactly one of \`content\`, \`attachmentId\` (a finished \`t3_attachment_prepare_upload\` upload), or \`sourcePath\`.`,
    );
  }
  if (source.content !== undefined) return source.content;
  let filePath: string;
  let label: string;
  if (source.attachmentId !== undefined) {
    const nowMs = yield* Clock.currentTimeMillis;
    const owner = McpInvocationContext.pendingUploadOwner(caller.scope);
    if (
      !Upload.isPendingUploadOwnedBy({
        attachmentsDir: files.attachmentsDir,
        attachmentId: source.attachmentId,
        owner,
        nowMs,
      })
    ) {
      return yield* invalid(
        `${field}: no pending upload owned by this caller for attachmentId '${source.attachmentId}'. Get one from \`t3_attachment_prepare_upload\` and POST the file's bytes to its uploadUrl first; uploads expire after 24 hours and are consumed on import.`,
      );
    }
    const attachmentPath =
      parseThreadSegmentFromAttachmentId(source.attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ? resolveAttachmentPathById({
            attachmentsDir: files.attachmentsDir,
            attachmentId: source.attachmentId,
          })
        : null;
    if (attachmentPath === null) {
      return yield* invalid(
        `${field}: no uploaded file for attachmentId '${source.attachmentId}'. Get one from \`t3_attachment_prepare_upload\` and POST the file's bytes to its uploadUrl first; uploads expire after 24 hours.`,
      );
    }
    filePath = attachmentPath;
    label = `attachment '${source.attachmentId}'`;
  } else {
    const sourcePath = source.sourcePath!;
    if (!(yield* canReadSourcePath(caller))) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `${field}: \`sourcePath\` reads a file on this machine, so only a Project Hub Coordinator running here at full-access/default mode may pass it. Upload the file with \`t3_attachment_prepare_upload\` and pass \`attachmentId\` instead.`,
      });
    }
    if (!files.path.isAbsolute(sourcePath)) {
      return yield* invalid(`${field}: \`sourcePath\` must be an absolute path on this machine.`);
    }
    filePath = sourcePath;
    label = `'${sourcePath}'`;
  }
  const bytes = yield* readBoundedFile(files.fs, filePath, field, label);
  return yield* Effect.try({
    try: () => utf8.decode(bytes),
    catch: () =>
      invalid(
        `${field}: ${label} is not UTF-8 text. Artifacts hold text such as Markdown, HTML, JSON or code.`,
      ),
  });
});

const resolveBootstrapArtifacts = Effect.fn("ProjectHubMcp.resolveBootstrapArtifacts")(function* (
  files: ArtifactFiles,
  caller: Caller,
  artifacts: ProjectHubToolInput["artifacts"],
) {
  if (artifacts === undefined) return undefined;
  const seenAttachmentIds = new Set<string>();
  for (const [index, artifact] of artifacts.entries()) {
    if (artifact.attachmentId !== undefined) {
      if (seenAttachmentIds.has(artifact.attachmentId)) {
        return yield* invalid(
          `artifacts[${index}]: duplicate attachmentId '${artifact.attachmentId}'; prepare a separate upload for each artifact.`,
        );
      }
      seenAttachmentIds.add(artifact.attachmentId);
    }
  }
  return yield* Effect.forEach(
    artifacts,
    ({ attachmentId, sourcePath, content, ...artifact }, index) =>
      resolveArtifactContent(
        files,
        caller,
        { content, attachmentId, sourcePath },
        `artifacts[${index}]`,
      ).pipe(Effect.map((resolved) => ({ ...artifact, content: resolved }))),
  );
});

const prepareRemoteFederationCall = Effect.fn("ProjectHubMcp.prepareRemoteFederationCall")(
  function* (files: ArtifactFiles, input: ProjectHubToolInput, targetEnvironmentId: EnvironmentId) {
    if (input.action !== "bootstrap_project" && input.action !== "message_project") {
      return undefined;
    }
    if (
      input.targetEnvironmentId !== undefined &&
      input.targetEnvironmentId !== targetEnvironmentId
    ) {
      return yield* invalid(
        "Conflicting `environmentId` and `targetEnvironmentId` targets; specify one linked environment.",
      );
    }
    const auth = yield* authorizeCrossProjectCaller(input.action);
    if (auth.isPeerLinked) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Linked callers cannot forward \`${input.action}\` to another linked environment.`,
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
        message: `Forwarding \`project_hub ${input.action}\` requires full-access/default mode, but this caller is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
      });
    }

    // An MCP client's bootstrap carries no source project; the remote Hub records it as the user's.
    const federationSource =
      auth.kind === "local" ? yield* buildLocalFederationSource(auth) : undefined;

    if (input.action === "bootstrap_project") {
      const targetProjectId = yield* required(
        input.targetProjectId ?? input.projectId,
        "projectId",
      );
      const hasHandoffPrompt = (input.handoffPrompt?.trim().length ?? 0) > 0;
      const hopCount =
        hasHandoffPrompt && auth.kind === "local"
          ? yield* resolveCrossProjectHopCount({
              auth,
              requestedHopCount: input.hopCount,
              replyToEventId: input.replyToEventId,
            })
          : undefined;
      // Uploads and local files live here, so they travel as content. On a dedupeKey retry after
      // the local upload/file is gone, check if the remote Hub already exists so the remote receipt
      // can replay safely without risking creating a Hub missing its artifacts.
      const hasDedupeKey =
        input.dedupeKey !== undefined &&
        input.dedupeKey !== null &&
        input.dedupeKey.trim().length > 0;
      const artifacts = yield* resolveBootstrapArtifacts(files, auth.caller, input.artifacts).pipe(
        Effect.catchIf(
          (error) => hasDedupeKey && error.code === "invalid_request",
          (error) =>
            Effect.gen(function* () {
              const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
              if (Option.isNone(forwardingOpt)) return yield* error;
              const remoteStatus = yield* forwardingOpt.value
                .call(
                  auth.caller.scope,
                  ProjectHubControlTool,
                  targetEnvironmentId,
                  { action: "status", projectId: targetProjectId },
                  federationSource === undefined ? {} : { federationSource },
                )
                .pipe(Effect.orElseSucceed(() => null));
              if (remoteStatus?.config != null) return undefined;
              return yield* error;
            }),
        ),
      );
      return {
        auth,
        federationSource,
        params: {
          action: "bootstrap_project" as const,
          targetProjectId,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
          ...(input.memory === undefined ? {} : { memory: input.memory }),
          ...(input.allowCrossProjectMessages === undefined
            ? {}
            : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
          ...(input.channels === undefined ? {} : { channels: input.channels }),
          ...(artifacts === undefined ? {} : { artifacts }),
          ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
          ...(input.coordinatorModelSelection === undefined
            ? {}
            : { coordinatorModelSelection: input.coordinatorModelSelection }),
          ...(input.workerModelPreferences === undefined
            ? {}
            : { workerModelPreferences: input.workerModelPreferences }),
          ...(input.dreamConfig === undefined ? {} : { dreamConfig: input.dreamConfig }),
          ...(input.createCoordinatorThread === undefined
            ? {}
            : { createCoordinatorThread: input.createCoordinatorThread }),
          ...(input.handoffPrompt === undefined ? {} : { handoffPrompt: input.handoffPrompt }),
          ...(hopCount === undefined ? {} : { hopCount }),
          ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
        } satisfies ProjectHubToolInput,
      };
    }

    const targetProjectId = yield* required(
      input.targetProjectId ?? input.projectId,
      "targetProjectId",
    );
    const body = yield* required(input.body, "body");
    const hopCount = yield* resolveCrossProjectHopCount({
      auth,
      requestedHopCount: input.hopCount,
      replyToEventId: input.replyToEventId,
    });
    return {
      auth,
      federationSource,
      params: {
        action: "message_project" as const,
        targetProjectId,
        body,
        ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.postKind === undefined ? {} : { postKind: input.postKind }),
        hopCount,
        ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
      } satisfies ProjectHubToolInput,
    };
  },
);

const makeHandlers = (
  files: ArtifactFiles,
): McpToolAccess.Handlers<typeof ProjectHubToolkit.tools> => ({
  project_memory: McpToolAccess.either(
    (input) => isIn(PROJECT_MEMORY_READ_ACTIONS, input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { hub, projectId } = yield* resolveCallerProject(input.projectId, "read");
        if (input.action === "list") {
          return {
            files: yield* hub.memory.list(projectId).pipe(Effect.mapError(mapDomainError)),
          };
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
        if (input.action === "list_comments") {
          const artifactId = yield* required(
            input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
            "artifactId",
          );
          return {
            comments: yield* hub
              .listArtifactComments(projectId, artifactId, {
                includeResolved: input.includeResolved === true,
              })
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
          const {
            caller,
            hub,
            projectId,
            config,
            threadId,
            effectiveThreadId,
            authorEnvironmentId,
            effectiveLimits,
            boardAuthor,
            authorLabel,
          } = yield* resolveCallerProject(input.projectId, "write");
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
          if (input.action === "reply_comment") {
            const anchorId = yield* required(input.anchorId, "anchorId");
            const body = yield* required(input.body, "body");
            const extractedMentions = extractBoardMentions(body, input.mentions);
            if (hasPotentialPeerMentions(extractedMentions)) {
              const [tasks, nowMs, remoteProbe] = yield* Effect.all([
                hub.board.listTasks(projectId).pipe(Effect.mapError(mapDomainError)),
                nowEpochMs,
                resolveRemotePeerProbe,
              ]);
              const resolved = yield* resolvePeerMentionTargets({
                projectId,
                config,
                mentions: extractedMentions,
                tasks,
                nowMs,
                threadManagement: caller.threads,
                localEnvironmentId: caller.scope.environmentId,
                remoteProbe,
                authorThreadId: effectiveThreadId,
                authorEnvironmentId,
              });
              if (resolved.transientErrors.length > 0) {
                yield* assertNotLinked(caller, "notify a worker on another linked environment");
              }
              yield* assertPeerTargetsAuthorized({
                caller,
                effectiveLimits,
                targets: resolved.targets,
              });
            }
            return {
              comment: yield* hub
                .replyArtifactComment({
                  projectId,
                  anchorId,
                  body,
                  ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
                  authorKind: boardAuthor,
                  authorThreadId: effectiveThreadId,
                  authorLabel,
                  peerDeliveryContext: {
                    authorEnvironmentId:
                      authorEnvironmentId === caller.scope.environmentId
                        ? null
                        : authorEnvironmentId,
                    callerLimits: effectiveLimits,
                    enforceCallerLimits: true,
                  },
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "resolve_comment") {
            const anchorId = yield* required(input.anchorId, "anchorId");
            const resolved = input.resolved ?? true;
            return {
              comment: yield* hub
                .resolveArtifactComment({
                  projectId,
                  anchorId,
                  resolved,
                  resolvedBy: resolved ? authorLabel : null,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          const slug = yield* required(input.slug, "slug");
          const title = yield* required(input.title, "title");
          const kind = yield* required(input.kind, "kind");
          const content = yield* resolveArtifactContent(
            files,
            caller,
            {
              content: input.content,
              attachmentId: input.attachmentId,
              sourcePath: input.sourcePath,
            },
            "publish",
          );
          const published = yield* hub.artifacts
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
            .pipe(Effect.mapError(mapDomainError));
          yield* consumePendingUploads(files, [input.attachmentId]);
          return { content: published };
        }),
      PROJECT_HUB_WRITE_ACCESS,
    ),
  ),

  project_board: McpToolAccess.either(
    (input) => isIn(PROJECT_BOARD_READ_ACTIONS, input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { hub, projectId, effectiveThreadId, authorEnvironmentId } =
          yield* resolveCallerProject(input.projectId, "read");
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
        if (input.action === "list_peers") {
          return {
            peers: yield* hub
              .listPeers(projectId, {
                excludeThreadId: effectiveThreadId,
                excludeEnvironmentId: authorEnvironmentId,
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
          const {
            caller,
            hub,
            projectId,
            config,
            threadId,
            effectiveThreadId,
            authorEnvironmentId,
            effectiveLimits,
            boardAuthor,
            authorLabel,
            isCoordinator,
          } = yield* resolveCallerProject(input.projectId, "write", { otherHubs: "refused" });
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
            const extractedMentions = extractBoardMentions(body, input.mentions);
            if (hasPotentialPeerMentions(extractedMentions)) {
              const [tasks, nowMs, remoteProbe] = yield* Effect.all([
                hub.board.listTasks(projectId).pipe(Effect.mapError(mapDomainError)),
                nowEpochMs,
                resolveRemotePeerProbe,
              ]);
              const resolved = yield* resolvePeerMentionTargets({
                projectId,
                config,
                mentions: extractedMentions,
                tasks,
                nowMs,
                threadManagement: caller.threads,
                localEnvironmentId: caller.scope.environmentId,
                remoteProbe,
                authorThreadId: effectiveThreadId,
                authorEnvironmentId,
              });
              if (resolved.transientErrors.length > 0) {
                yield* assertNotLinked(caller, "notify a worker on another linked environment");
              }
              yield* assertPeerTargetsAuthorized({
                caller,
                effectiveLimits,
                targets: resolved.targets,
              });
            }
            return {
              post: yield* hub.board
                .post({
                  projectId,
                  ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                  ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                  ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                  authorKind: boardAuthor,
                  authorThreadId: effectiveThreadId,
                  authorLabel,
                  ...(input.kind === undefined ? {} : { kind: input.kind }),
                  body,
                  ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
                  ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
                  peerDeliveryContext: {
                    authorEnvironmentId:
                      authorEnvironmentId === caller.scope.environmentId
                        ? null
                        : authorEnvironmentId,
                    callerLimits: effectiveLimits,
                    enforceCallerLimits: true,
                  },
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "notify_peer") {
            const body = yield* required(input.body, "body");
            const targetEnvExplicitlyRemote =
              input.targetEnvironmentId != null &&
              input.targetEnvironmentId !== caller.scope.environmentId;
            const targetEnvMatchesAuthor =
              input.targetEnvironmentId !== undefined
                ? (input.targetEnvironmentId ?? caller.scope.environmentId) ===
                  (authorEnvironmentId ?? caller.scope.environmentId)
                : authorEnvironmentId === null ||
                  authorEnvironmentId === caller.scope.environmentId;
            if (
              input.targetThreadId !== undefined &&
              effectiveThreadId !== null &&
              input.targetThreadId === effectiveThreadId &&
              targetEnvMatchesAuthor
            ) {
              return yield* invalid("Cannot notify your own thread.");
            }
            if (
              input.targetThreadId !== undefined &&
              !targetEnvExplicitlyRemote &&
              config.coordinatorThreadId !== null &&
              input.targetThreadId === config.coordinatorThreadId
            ) {
              return yield* invalid(
                "Use `project_board` `post` with `@coordinator` to notify the Coordinator.",
              );
            }
            const rawMentions: string[] = [
              ...(input.mentions ?? []),
              ...(input.targetThreadId !== undefined ? [input.targetThreadId] : []),
              ...(input.targetTaskSeq !== undefined ? [`task:#${input.targetTaskSeq}`] : []),
              ...(input.targetTaskId !== undefined ? [`task:${input.targetTaskId}`] : []),
            ];
            if (!hasPotentialPeerMentions(rawMentions)) {
              return yield* invalid(
                "`notify_peer` requires `targetThreadId`, `targetTaskId`, `targetTaskSeq`, or peer `mentions`.",
              );
            }

            const [tasks, nowMs, remoteProbe] = yield* Effect.all([
              hub.board.listTasks(projectId).pipe(Effect.mapError(mapDomainError)),
              nowEpochMs,
              resolveRemotePeerProbe,
            ]);
            const resolved = yield* resolvePeerMentionTargets({
              projectId,
              config,
              mentions: rawMentions,
              tasks,
              nowMs,
              threadManagement: caller.threads,
              localEnvironmentId: caller.scope.environmentId,
              remoteProbe,
              authorThreadId: effectiveThreadId,
              authorEnvironmentId,
              ...(input.targetEnvironmentId === undefined
                ? {}
                : { targetEnvironmentId: input.targetEnvironmentId }),
            });
            if (resolved.transientErrors.length > 0) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Remote peer environment could not be verified right now (${resolved.transientErrors[0]!.reason}). Retry shortly.`,
              });
            }
            const resolvedTargets = resolved.targets;
            if (resolvedTargets.length === 0) {
              return yield* invalid(
                "No active sibling worker matched the target in this project (target may be self, settled, archived, expired, unverifiable remote, or outside this project).",
              );
            }

            yield* assertPeerTargetsAuthorized({
              caller,
              effectiveLimits,
              targets: resolvedTargets,
            });

            const normalizedAuthorEnvId =
              authorEnvironmentId === caller.scope.environmentId ? null : authorEnvironmentId;
            for (let targetIndex = 0; targetIndex < resolvedTargets.length; targetIndex += 1) {
              const target = resolvedTargets[targetIndex]!;
              if (boardAuthor === "worker" && effectiveThreadId !== null) {
                const guard = yield* hub.inbox
                  .checkPeerDeliveryGuard({
                    projectId,
                    authorThreadId: effectiveThreadId,
                    authorEnvironmentId: normalizedAuthorEnvId,
                    workerThreadId: target.peer.threadId,
                    targetEnvironmentId: target.peer.targetEnvironmentId,
                    additionalOutboundCount: targetIndex,
                    nowMs,
                  })
                  .pipe(Effect.mapError(mapDomainError));
                if (!guard.allowed) {
                  return yield* invalid(guard.reason);
                }
              }
            }

            const preserveCoordinatorMention = rawMentions.some(
              (m) => m.trim().replace(/^@/, "").toLowerCase() === "coordinator",
            );
            const postMentions = [
              ...resolvedTargets.map((target) => target.peer.threadId),
              ...(preserveCoordinatorMention ? ["coordinator"] : []),
            ];
            const explicitTargets = resolvedTargets.map((target) => ({
              threadId: target.peer.threadId,
              environmentId: target.peer.targetEnvironmentId,
              ...(target.task !== null ? { taskId: target.task.id } : {}),
            }));
            const created = yield* hub.board
              .post({
                projectId,
                ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
                authorKind: boardAuthor,
                authorThreadId: effectiveThreadId,
                authorLabel,
                kind: input.kind ?? "handoff",
                body,
                ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
                mentions: postMentions,
                peerDeliveryContext: {
                  authorEnvironmentId: normalizedAuthorEnvId,
                  callerLimits: effectiveLimits,
                  enforceCallerLimits: true,
                  explicitTargets,
                },
              })
              .pipe(Effect.mapError(mapDomainError));
            return {
              post: created,
              peers: resolvedTargets.map((target) => target.peer),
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
                claimedByThreadId: effectiveThreadId,
                claimedByEnvironmentId: authorEnvironmentId,
                localEnvironmentId: caller.scope.environmentId,
                ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
              })
              .pipe(Effect.mapError(mapDomainError));
            if (claim === null) {
              return { claim: null };
            }
            const posts = yield* hub.board
              .listPosts(projectId, {
                taskId: claim.task.id,
                limit: TASK_DISCUSSION_POST_LIMIT,
              })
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
                  ...(input.reviewRound === undefined ? {} : { reviewRound: input.reviewRound }),
                  ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                  force: isCoordinator && input.leaseToken === undefined,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "complete_task") {
            const taskId = yield* required(input.taskId, "taskId");
            if (input.land === true && input.deliveryId === undefined) {
              return yield* invalid(
                "Landing needs the delivery you reviewed: `land: true, deliveryId: <task.review.deliveryId>`.",
              );
            }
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
                ...(input.land === true && input.deliveryId !== undefined
                  ? {
                      land: {
                        deliveryId: input.deliveryId,
                        ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
                      },
                    }
                  : input.headSha === undefined
                    ? {}
                    : { headSha: input.headSha }),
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

  project_hub: McpToolAccess.afterForwarding(
    McpToolAccess.beforeForwarding(
      McpToolAccess.either(
        (input) => isIn(PROJECT_HUB_READ_ACTIONS, input.action),
        McpToolAccess.reads((input) =>
          Effect.gen(function* () {
            if (input.action === "list_hubs") {
              const caller = yield* readCaller();
              const hub = yield* ProjectHubService.ProjectHubService;
              const localHubs = yield* hub
                .listHubs({ environmentId: caller.scope.environmentId })
                .pipe(Effect.mapError(mapDomainError));
              const allHubs: Array<ProjectHubDirectoryEntry> = [...localHubs];
              if (
                input.includeLinkedEnvironments === true &&
                caller.scope.client?.linked !== true &&
                caller.caller?.linkOrigin === undefined &&
                caller.scope.linkedEnvironments !== false
              ) {
                const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                if (Option.isSome(forwardingOpt)) {
                  // Linked environments on older versions list Hubs only for a verified Coordinator.
                  const coordinatorSource = yield* localCoordinatorSource(caller);
                  const linksResult = yield* forwardingOpt.value
                    .links(caller.scope)
                    .pipe(Effect.orElseSucceed(() => null));
                  for (const link of linksResult?.links ?? []) {
                    if (link.status !== "reachable") continue;
                    const remote = yield* forwardingOpt.value
                      .call(
                        caller.scope,
                        ProjectHubControlTool,
                        link.environmentId,
                        { action: "list_hubs" },
                        coordinatorSource === undefined
                          ? {}
                          : { federationSource: coordinatorSource },
                      )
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
              const [timers, nightlyDreamTimerId] = yield* Effect.all([
                hub.timers.list(projectId),
                hub.timers.nightlyDreamTimerId(projectId),
              ]).pipe(Effect.mapError(mapDomainError));
              return { timers, nightlyDreamTimerId };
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
            const [pendingInboxCount, recentInbox, timers, nightlyDreamTimerId] = yield* Effect.all(
              [
                hub.inbox.countPending(projectId),
                hub.inbox.listRecent(projectId, 20),
                hub.timers.list(projectId),
                hub.timers.nightlyDreamTimerId(projectId),
              ],
            ).pipe(Effect.mapError(mapDomainError));
            return {
              config,
              pendingInboxCount,
              recentInbox,
              timers,
              nightlyDreamTimerId,
            };
          }),
        ),
        McpToolAccess.writes(
          (input) =>
            Effect.gen(function* () {
              if (input.action === "bootstrap_project") {
                const auth = yield* authorizeCrossProjectCaller("bootstrap_project");
                const remoteEnvId = PeerForwarding.remoteTarget(
                  auth.caller.scope,
                  input.targetEnvironmentId,
                );
                if (remoteEnvId !== undefined) {
                  const prepared = yield* prepareRemoteFederationCall(files, input, remoteEnvId);
                  const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                  if (Option.isNone(forwardingOpt)) {
                    return yield* new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "This environment cannot reach linked environments.",
                    });
                  }
                  const remoteResult = yield* forwardingOpt.value.call(
                    auth.caller.scope,
                    ProjectHubControlTool,
                    remoteEnvId,
                    prepared!.params,
                    prepared!.federationSource === undefined
                      ? {}
                      : { federationSource: prepared!.federationSource },
                  );
                  yield* consumePendingUploads(
                    files,
                    (input.artifacts ?? []).map((artifact) => artifact.attachmentId),
                  );
                  return remoteResult;
                }

                const targetProjectId = yield* required(
                  input.targetProjectId ?? input.projectId,
                  "projectId",
                );
                // An MCP client acts for the user: its handoff is the user's, not another project's.
                const source =
                  auth.kind === "client"
                    ? {}
                    : {
                        sourceProjectId: auth.sourceProjectId,
                        sourceProjectTitle:
                          auth.kind === "peer"
                            ? auth.federationSource.projectTitle
                            : yield* resolveProjectTitle(auth.sourceProjectId),
                        sourceEnvironmentId:
                          auth.kind === "peer"
                            ? auth.federationSource.environmentId
                            : auth.caller.scope.environmentId,
                        sourceThreadId: auth.sourceThreadId,
                      };
                const bootstrapKey =
                  input.dedupeKey !== undefined &&
                  input.dedupeKey !== null &&
                  input.dedupeKey.trim().length > 0
                    ? input.dedupeKey.trim()
                    : undefined;
                if (bootstrapKey !== undefined) {
                  const replayed = yield* auth.hub
                    .replayBootstrapReceipt({
                      projectId: targetProjectId,
                      bootstrapKey,
                      ...(input.coordinatorModelSelection === undefined
                        ? {}
                        : { coordinatorModelSelection: input.coordinatorModelSelection }),
                      ...(input.createCoordinatorThread === undefined
                        ? {}
                        : { createCoordinatorThread: input.createCoordinatorThread }),
                      ...(source.sourceProjectId === undefined
                        ? {}
                        : { sourceProjectId: source.sourceProjectId }),
                      ...(source.sourceEnvironmentId === undefined
                        ? {}
                        : { sourceEnvironmentId: source.sourceEnvironmentId }),
                    })
                    .pipe(Effect.mapError(mapDomainError));
                  if (replayed !== null) {
                    return { bootstrap: replayed };
                  }
                }
                const hasHandoffPrompt = (input.handoffPrompt?.trim().length ?? 0) > 0;
                const hopCount =
                  hasHandoffPrompt && auth.kind !== "client"
                    ? yield* resolveCrossProjectHopCount({
                        auth,
                        requestedHopCount: input.hopCount,
                        replyToEventId: input.replyToEventId,
                      })
                    : undefined;
                const artifacts = yield* resolveBootstrapArtifacts(
                  files,
                  auth.caller,
                  input.artifacts,
                );
                const bootstrap = yield* auth.hub
                  .bootstrapProject({
                    projectId: targetProjectId,
                    ...(input.goal === undefined ? {} : { goal: input.goal }),
                    ...(input.instructions === undefined
                      ? {}
                      : { instructions: input.instructions }),
                    ...(input.memory === undefined ? {} : { memory: input.memory }),
                    ...(input.allowCrossProjectMessages === undefined
                      ? {}
                      : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
                    ...(input.channels === undefined ? {} : { channels: input.channels }),
                    ...(artifacts === undefined ? {} : { artifacts }),
                    ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
                    ...(input.coordinatorModelSelection === undefined
                      ? {}
                      : { coordinatorModelSelection: input.coordinatorModelSelection }),
                    ...(input.workerModelPreferences === undefined
                      ? {}
                      : { workerModelPreferences: input.workerModelPreferences }),
                    ...(input.dreamConfig === undefined ? {} : { dreamConfig: input.dreamConfig }),
                    ...(input.createCoordinatorThread === undefined
                      ? {}
                      : { createCoordinatorThread: input.createCoordinatorThread }),
                    ...(input.handoffPrompt === undefined
                      ? {}
                      : { handoffPrompt: input.handoffPrompt }),
                    ...(hopCount === undefined ? {} : { hopCount }),
                    dispatchModeLimit: {
                      maxRuntimeMode: auth.caller.limits.runtimeMode,
                      maxInteractionMode: auth.caller.limits.interactionMode,
                    },
                    ...(bootstrapKey === undefined ? {} : { bootstrapKey }),
                    ...source,
                  })
                  .pipe(Effect.mapError(mapDomainError));
                yield* consumePendingUploads(
                  files,
                  (input.artifacts ?? []).map((artifact) => artifact.attachmentId),
                );
                return { bootstrap };
              }

              if (input.action === "message_project") {
                const auth = yield* authorizeCrossProjectCaller("message_project");
                const remoteEnvId = PeerForwarding.remoteTarget(
                  auth.caller.scope,
                  input.targetEnvironmentId,
                );
                if (remoteEnvId !== undefined) {
                  const prepared = yield* prepareRemoteFederationCall(files, input, remoteEnvId);
                  const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                  if (Option.isNone(forwardingOpt)) {
                    return yield* new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "This environment cannot reach linked environments.",
                    });
                  }
                  return yield* forwardingOpt.value.call(
                    auth.caller.scope,
                    ProjectHubControlTool,
                    remoteEnvId,
                    prepared!.params,
                    prepared!.federationSource === undefined
                      ? {}
                      : { federationSource: prepared!.federationSource },
                  );
                }

                const targetProjectId = yield* required(
                  input.targetProjectId ?? input.projectId,
                  "targetProjectId",
                );
                const body = yield* required(input.body, "body");
                const hopCount = yield* resolveCrossProjectHopCount({
                  auth,
                  requestedHopCount: input.hopCount,
                  replyToEventId: input.replyToEventId,
                });
                if (auth.kind === "client") return yield* coordinatorOnly("message_project");
                const sourceProjectId = auth.sourceProjectId;
                const sourceEnvironmentId =
                  auth.kind === "peer"
                    ? auth.federationSource.environmentId
                    : auth.caller.scope.environmentId;
                if (
                  targetProjectId === sourceProjectId &&
                  sourceEnvironmentId === auth.caller.scope.environmentId
                ) {
                  return yield* invalid(
                    "Cannot send a cross-project message to the same project; use `project_board` directly.",
                  );
                }

                // Prevent a narrowed local Coordinator from waking a broader destination Coordinator.
                if (auth.kind === "local") {
                  const targetConfig = yield* auth.hub
                    .getConfig(targetProjectId)
                    .pipe(Effect.mapError(mapDomainError));
                  if (targetConfig !== null && targetConfig.enabled) {
                    const targetShell =
                      targetConfig.coordinatorThreadId === null
                        ? null
                        : yield* auth.caller.threads
                            .getThreadShell(targetConfig.coordinatorThreadId)
                            .pipe(Effect.orElseSucceed(() => null));
                    if (targetShell !== null && targetShell.deletedAt !== null) {
                      return yield* invalid(
                        `Target project '${targetProjectId}' has no live Coordinator thread.`,
                      );
                    }
                    if (targetShell !== null) {
                      yield* assertTargetWithinLimits(auth.caller.limits, targetShell);
                    } else if (auth.caller.limits.runtimeMode !== "full-access") {
                      return yield* new OrchestratorMcpFailure({
                        code: "capability_denied",
                        message: `\`project_hub message_project\` requires full-access/default mode when the target Coordinator's runtime mode cannot be verified, but this Coordinator is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
                      });
                    }
                  }
                }

                const sourceProjectTitle =
                  auth.kind === "peer"
                    ? auth.federationSource.projectTitle
                    : yield* resolveProjectTitle(auth.sourceProjectId);
                const crossProjectMessage = yield* auth.hub
                  .sendCrossProjectMessage({
                    targetProjectId,
                    sourceProjectId,
                    sourceProjectTitle,
                    sourceThreadId: auth.sourceThreadId,
                    sourceEnvironmentId,
                    ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                    ...(input.subject === undefined ? {} : { subject: input.subject }),
                    body,
                    ...(input.postKind === undefined ? {} : { kind: input.postKind }),
                    hopCount,
                    dispatchModeLimit: {
                      maxRuntimeMode: auth.caller.limits.runtimeMode,
                      maxInteractionMode: auth.caller.limits.interactionMode,
                    },
                    ...(input.dedupeKey === undefined || input.dedupeKey === null
                      ? {}
                      : { dedupeKey: input.dedupeKey }),
                  })
                  .pipe(Effect.mapError(mapDomainError));
                return { crossProjectMessage };
              }

              const access = yield* resolveCallerProject(input.projectId, "write");
              yield* assertHubControl(access, input.action);
              const { hub, projectId, threadId } = access;
              if (input.action === "start_coordinator") {
                return {
                  config: yield* hub
                    .startCoordinator({ projectId })
                    .pipe(Effect.mapError(mapDomainError)),
                };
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
              if (input.action === "update_timer") {
                const timerId = yield* required(input.timerId, "timerId");
                return {
                  timer: yield* hub.timers
                    .update({
                      projectId,
                      timerId,
                      title: input.title,
                      promptHint: input.promptHint,
                      schedule: input.schedule,
                      cancelOnEventKey: input.cancelOnEventKey,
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
              if (input.action === "update_config") {
                const patch = {
                  ...(input.coordinatorModelSelection === undefined
                    ? {}
                    : { coordinatorModelSelection: input.coordinatorModelSelection }),
                  ...(input.workerModelPreferences === undefined
                    ? {}
                    : { workerModelPreferences: input.workerModelPreferences }),
                  ...(input.dreamConfig === undefined ? {} : { dreamConfig: input.dreamConfig }),
                  ...(input.nightlyDreamTime === undefined
                    ? {}
                    : { nightlyDreamTime: input.nightlyDreamTime }),
                  ...(input.attentionPolicy === undefined
                    ? {}
                    : { attentionPolicy: input.attentionPolicy }),
                };
                if (Object.keys(patch).length === 0) {
                  return yield* invalid(
                    "`update_config` needs at least one of coordinatorModelSelection, workerModelPreferences, dreamConfig, nightlyDreamTime, attentionPolicy.",
                  );
                }
                return {
                  config: yield* hub
                    .updateConfig({ projectId, ...patch })
                    .pipe(Effect.mapError(mapDomainError)),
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
              const options = input.options ?? [];
              if (input.options !== undefined) {
                const problem = outboxOptionsProblem(options);
                if (problem !== null) return yield* invalid(`\`options\`: ${problem}.`);
                if (level !== "attention" && level !== "urgent") {
                  return yield* invalid(
                    "`options` need level `attention` or `urgent`; digest and silent messages are not shown as questions.",
                  );
                }
              }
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
                    ...(options.length > 0 ? { options } : {}),
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }),
          PROJECT_HUB_WRITE_ACCESS,
        ),
      ),
      (input, target) =>
        Effect.gen(function* () {
          const prepared = yield* prepareRemoteFederationCall(files, input, target);
          if (prepared === undefined) return;
          return McpToolAccess.forwardWith({
            params: prepared.params,
            ...(prepared.federationSource === undefined
              ? {}
              : { federationSource: prepared.federationSource }),
          });
        }),
    ),
    (input, _target, result) =>
      input.action === "bootstrap_project"
        ? consumePendingUploads(
            files,
            (input.artifacts ?? []).map((artifact) => artifact.attachmentId),
          ).pipe(Effect.as(result))
        : Effect.succeed(result),
  ),
});

export const layer = McpToolAccess.toLayer(
  ProjectHubToolkit,
  Effect.gen(function* () {
    return makeHandlers({
      attachmentsDir: (yield* ServerConfig.ServerConfig).attachmentsDir,
      fs: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
    });
  }),
);
