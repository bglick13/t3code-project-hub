import {
  CommandId,
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  type EnvironmentId,
  type ModelSelection,
  type ProjectArtifactContent,
  type ProjectArtifactKind,
  type ProjectArtifactMeta,
  type ProjectArtifactVersion,
  type ProjectBoardAuthorKind,
  type ProjectBoardChannel,
  type ProjectBoardClaimResult,
  type ProjectBoardPost,
  type ProjectBoardPostKind,
  type ProjectBoardTask,
  type ProjectBoardTaskStatus,
  type ProjectDreamRun,
  type ProjectHubConfig,
  type ProjectHubResetCircuitBreakerResult,
  type ProjectHubRotateCoordinatorResult,
  type ProjectHubSnapshot,
  type ProjectHubSummary,
  type ProjectHubTimer,
  type ProjectHubTimerKind,
  type ProjectHubTimerSchedule,
  type ProjectHubWorkerModelPreferencesPatch,
  type ProjectId,
  type ProjectInboxEvent,
  type ProjectMemoryActorKind,
  type ProjectMemoryFile,
  type ProjectMemoryRevision,
  type ProjectMemorySearchHit,
  type ProjectOutboxLevel,
  type ProjectOutboxMessage,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCircuitBreakerService from "./ProjectCircuitBreakerService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import {
  type ProjectHubDomainError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
} from "./ProjectHubErrors.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { makeUuidGenerator } from "./projectHubUtils.ts";

export class ProjectHubService extends Context.Service<
  ProjectHubService,
  {
    readonly isEnabled: (projectId: ProjectId) => Effect.Effect<boolean, ProjectHubStorageError>;
    readonly getConfig: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubConfig | null, ProjectHubStorageError>;
    readonly enable: (input: {
      readonly projectId: ProjectId;
      readonly goal?: string | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly createCoordinatorThread?: boolean | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly updateConfig: (input: {
      readonly projectId: ProjectId;
      readonly enabled?: boolean | undefined;
      readonly goal?: string | undefined;
      readonly coordinatorThreadId?: ThreadId | null | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly attentionPolicy?: ProjectHubConfig["attentionPolicy"] | undefined;
      readonly dreamConfig?: ProjectHubConfig["dreamConfig"] | undefined;
      readonly rotationConfig?: ProjectHubConfig["rotationConfig"] | undefined;
      readonly inboxCoalesceMs?: number | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly wake: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectInboxEvent, ProjectHubDomainError>;
    readonly resetCircuitBreaker: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectHubResetCircuitBreakerResult, ProjectHubDomainError>;
    readonly rotateCoordinator: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectHubRotateCoordinatorResult, ProjectHubDomainError>;
    readonly getSnapshot: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubSnapshot, ProjectHubStorageError>;
    readonly watchSnapshot: (
      projectId: ProjectId,
    ) => Stream.Stream<ProjectHubSnapshot, ProjectHubStorageError>;
    readonly listSummaries: () => Effect.Effect<
      ReadonlyArray<ProjectHubSummary>,
      ProjectHubStorageError
    >;
    readonly watchSummaries: Stream.Stream<
      { readonly summaries: ReadonlyArray<ProjectHubSummary> },
      ProjectHubStorageError
    >;
    readonly memory: ProjectMemoryService.ProjectMemoryService["Service"];
    readonly artifacts: ProjectArtifactService.ProjectArtifactService["Service"];
    readonly board: ProjectBoardService.ProjectBoardService["Service"];
    readonly inbox: ProjectInboxService.ProjectInboxService["Service"];
    readonly timers: ProjectTimerService.ProjectTimerService["Service"];
    readonly outbox: ProjectOutboxService.ProjectOutboxService["Service"];
    readonly transfer: ProjectHubTransferService.ProjectHubTransferService["Service"];
    readonly exportBundle: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubTransferService.ProjectHubTransferBundle, ProjectHubDomainError>;
    readonly importBundle: (
      targetProjectId: ProjectId,
      bundle: unknown,
      options?: ProjectHubTransferService.ProjectHubImportOptions,
    ) => Effect.Effect<ProjectHubTransferService.ProjectHubImportSummary, ProjectHubDomainError>;
    readonly dreams: ProjectDreamService.ProjectDreamService["Service"];
    readonly writeMemoryAsUser: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly content: string;
      readonly summary?: string | undefined;
      readonly pinned?: boolean | undefined;
      readonly expectedRevision?: number | undefined;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectMemoryFile, ProjectHubDomainError>;
    readonly revertMemoryAsUser: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly targetRevision: number;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectMemoryFile, ProjectHubDomainError>;
    readonly readMemory: (
      projectId: ProjectId,
      relPath: string,
    ) => Effect.Effect<ProjectMemoryFile, ProjectHubDomainError>;
    readonly memoryHistory: (
      projectId: ProjectId,
      relPath: string,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectMemoryRevision>, ProjectHubDomainError>;
    readonly memorySearch: (
      projectId: ProjectId,
      query: string,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectMemorySearchHit>, ProjectHubStorageError>;
    readonly readArtifact: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      version?: number | undefined,
    ) => Effect.Effect<ProjectArtifactContent, ProjectHubDomainError>;
    readonly publishArtifact: (input: {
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
    }) => Effect.Effect<ProjectArtifactContent, ProjectHubDomainError>;
    readonly pinArtifact: (
      projectId: ProjectId,
      artifactId: string,
      pinned: boolean,
    ) => Effect.Effect<ProjectArtifactMeta, ProjectHubDomainError>;
    readonly artifactHistory: (
      projectId: ProjectId,
      artifactId: string,
    ) => Effect.Effect<ReadonlyArray<ProjectArtifactVersion>, ProjectHubDomainError>;
    readonly createChannel: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
      readonly description?: string | undefined;
    }) => Effect.Effect<ProjectBoardChannel, ProjectHubDomainError>;
    readonly createPost: (input: {
      readonly projectId: ProjectId;
      readonly channelId?: string | undefined;
      readonly channelName?: string | undefined;
      readonly taskId?: string | null | undefined;
      readonly authorKind: ProjectBoardAuthorKind;
      readonly authorThreadId?: ThreadId | null | undefined;
      readonly authorLabel: string;
      readonly kind?: ProjectBoardPostKind | undefined;
      readonly body: string;
      readonly artifactIds?: ReadonlyArray<string> | undefined;
      readonly mentions?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<ProjectBoardPost, ProjectHubDomainError>;
    readonly listPosts: (
      projectId: ProjectId,
      options?: {
        readonly postId?: string | undefined;
        readonly channelId?: string | undefined;
        readonly taskId?: string | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectBoardPost>, ProjectHubStorageError>;
    readonly createTask: (input: {
      readonly projectId: ProjectId;
      readonly channelName?: string | undefined;
      readonly title: string;
      readonly description?: string | undefined;
      readonly priority?: number | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly dependsOn?: ReadonlyArray<string> | undefined;
      readonly targetEnvironmentId?: EnvironmentId | null | undefined;
      readonly createdByThreadId?: ThreadId | null | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly updateTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly title?: string | undefined;
      readonly description?: string | undefined;
      readonly status?: ProjectBoardTaskStatus | undefined;
      readonly priority?: number | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly linkedPrUrl?: string | null | undefined;
      readonly linkedBranch?: string | null | undefined;
      readonly targetEnvironmentId?: EnvironmentId | null | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly claimTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId?: string | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly claimedByThreadId?: ThreadId | null | undefined;
      readonly leaseMs?: number | undefined;
    }) => Effect.Effect<ProjectBoardClaimResult | null, ProjectHubDomainError>;
    readonly completeTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly force?: boolean | undefined;
      readonly resultSummary?: string | undefined;
      readonly resultArtifactIds?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly failTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly force?: boolean | undefined;
      readonly resultSummary?: string | undefined;
      readonly blocked?: boolean | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly releaseLease: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly createTimer: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectHubTimerKind;
      readonly title: string;
      readonly promptHint: string;
      readonly schedule: ProjectHubTimerSchedule;
      readonly cancelOnEventKey?: string | null | undefined;
      readonly createdByThreadId?: ThreadId | null | undefined;
    }) => Effect.Effect<ProjectHubTimer, ProjectHubDomainError>;
    readonly cancelTimer: (
      projectId: ProjectId,
      timerId: string,
    ) => Effect.Effect<void, ProjectHubDomainError>;
    readonly publishOutbox: (input: {
      readonly projectId: ProjectId;
      readonly level: ProjectOutboxLevel;
      readonly title: string;
      readonly body: string;
      readonly dedupeKey?: string | null | undefined;
      readonly sourceRunId?: RunId | null | undefined;
      readonly relatedTaskId?: string | null | undefined;
      readonly relatedArtifactId?: string | null | undefined;
    }) => Effect.Effect<ProjectOutboxMessage, ProjectHubStorageError>;
    readonly markOutboxRead: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubDomainError>;
    readonly dismissOutbox: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubDomainError>;
    readonly triggerDream: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectDreamRun, ProjectHubDomainError>;
    readonly listDreamRuns: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectDreamRun>, ProjectHubStorageError>;
    readonly revertDreamRun: (input: {
      readonly projectId: ProjectId;
      readonly dreamRunId: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectDreamRun, ProjectHubDomainError>;
  }
>()("t3/projectHub/ProjectHubService") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const memory = yield* ProjectMemoryService.ProjectMemoryService;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const board = yield* ProjectBoardService.ProjectBoardService;
  const inbox = yield* ProjectInboxService.ProjectInboxService;
  const timers = yield* ProjectTimerService.ProjectTimerService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
  const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
  const dreams = yield* ProjectDreamService.ProjectDreamService;

  // Optional so isolated ProjectHub unit tests run without full Orchestrator V2 layers.
  const circuitBreakerOpt = yield* Effect.serviceOption(
    ProjectCircuitBreakerService.ProjectCircuitBreakerService,
  );
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const nextUuid = yield* makeUuidGenerator;

  const snapshotRevisionRef = yield* Ref.make(0);

  const pickDefaultModelSelection = Effect.fn("ProjectHubService.pickDefaultModelSelection")(
    function* (projectId: ProjectId, explicit?: ModelSelection | null) {
      if (explicit != null) return explicit;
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
          (p) => p.enabled && p.status === "ready" && p.models.length > 0,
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
    },
  );

  const enable: ProjectHubService["Service"]["enable"] = Effect.fn("ProjectHubService.enable")(
    function* (input) {
      const saved = yield* rotation.withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          const existing = yield* configService.get(input.projectId);
          const modelSelection = yield* pickDefaultModelSelection(
            input.projectId,
            input.coordinatorModelSelection ?? existing?.coordinatorModelSelection,
          );

          let coordinatorThreadId = existing?.coordinatorThreadId ?? null;
          if (
            coordinatorThreadId === null &&
            input.createCoordinatorThread !== false &&
            Option.isSome(threadLaunchOpt) &&
            modelSelection !== null
          ) {
            const commandId = CommandId.make(yield* nextUuid());
            const launched = yield* threadLaunchOpt.value
              .launch({
                commandId,
                projectId: input.projectId,
                title: "Project Coordinator",
                titleRenamed: true,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (launched !== null) {
              coordinatorThreadId = launched.threadId;
            }
          }

          const upserted = yield* configService.upsert({
            projectId: input.projectId,
            enabled: true,
            ...(input.goal === undefined ? {} : { goal: input.goal }),
            coordinatorThreadId,
            coordinatorModelSelection: modelSelection,
            ...(input.workerModelPreferences === undefined
              ? {}
              : { workerModelPreferences: input.workerModelPreferences }),
          });
          if (existing !== null && existing.coordinatorThreadId !== upserted.coordinatorThreadId) {
            rotation.clearDeferredRotation(input.projectId);
          }
          return upserted;
        }),
      );

      yield* memory.seedDefaults(input.projectId, saved.goal);
      yield* board.seedDefaultChannels(input.projectId);

      return saved;
    },
  );

  const updateConfig: ProjectHubService["Service"]["updateConfig"] = Effect.fn(
    "ProjectHubService.updateConfig",
  )(function* (input) {
    if (input.coordinatorThreadId !== undefined) {
      return yield* rotation.withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          const existing = yield* configService.get(input.projectId);
          const updated = yield* configService.updateExisting(input);
          if (existing !== null && existing.coordinatorThreadId !== updated.coordinatorThreadId) {
            rotation.clearDeferredRotation(input.projectId);
          }
          return updated;
        }),
      );
    }
    return yield* configService.updateExisting(input);
  });

  const wake: ProjectHubService["Service"]["wake"] = Effect.fn("ProjectHubService.wake")(
    function* (input) {
      return yield* inbox.enqueue({
        projectId: input.projectId,
        kind: "manual_wake",
        sourceType: "user",
        priority: 0,
        payload: { reason: input.reason ?? "Manual coordinator wake requested by user." },
      });
    },
  );

  const resetCircuitBreaker: ProjectHubService["Service"]["resetCircuitBreaker"] = Effect.fn(
    "ProjectHubService.resetCircuitBreaker",
  )(function* (input) {
    const config = yield* configService.get(input.projectId);
    if (config === null) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectHubConfig",
        id: input.projectId,
      });
    }
    if (!config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
    }
    if (Option.isNone(circuitBreakerOpt)) {
      return {
        circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
        resumedDrain: false,
      };
    }
    return yield* circuitBreakerOpt.value.reset(input.projectId);
  });

  const rotateCoordinator: ProjectHubService["Service"]["rotateCoordinator"] = Effect.fn(
    "ProjectHubService.rotateCoordinator",
  )(function* (input) {
    return yield* rotation.rotateCoordinator(input);
  });

  const getSnapshot: ProjectHubService["Service"]["getSnapshot"] = Effect.fn(
    "ProjectHubService.getSnapshot",
  )(function* (projectId) {
    const config = yield* configService.get(projectId);
    const revision = yield* Ref.updateAndGet(snapshotRevisionRef, (n) => n + 1);
    const circuitBreaker = Option.isSome(circuitBreakerOpt)
      ? yield* circuitBreakerOpt.value.getState(projectId)
      : DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE;
    if (config === null) {
      return {
        projectId,
        config: null,
        channels: [],
        tasks: [],
        recentPosts: [],
        memoryFiles: [],
        artifacts: [],
        timers: [],
        outbox: [],
        recentInbox: [],
        inboxCounts: DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
        recentDreamRuns: [],
        circuitBreaker,
        revision,
      };
    }

    const [
      channels,
      tasks,
      recentPosts,
      memoryFiles,
      artifactList,
      timerList,
      outboxList,
      recentInbox,
      inboxCounts,
      recentDreamRuns,
    ] = yield* Effect.all([
      board.listChannels(projectId),
      board.listTasks(projectId),
      board.listPosts(projectId, { limit: 100 }),
      memory.list(projectId),
      artifacts.list(projectId),
      timers.list(projectId),
      outbox.listForSnapshot(projectId, 50),
      inbox.listForSnapshot(projectId, 40),
      inbox.countByStatus(projectId),
      dreams.listRuns(projectId, 20),
    ]);

    return {
      projectId,
      config,
      channels,
      tasks,
      recentPosts,
      memoryFiles,
      artifacts: artifactList,
      timers: timerList,
      outbox: outboxList,
      recentInbox,
      inboxCounts,
      recentDreamRuns,
      circuitBreaker,
      revision,
    };
  });

  const watchSnapshot: ProjectHubService["Service"]["watchSnapshot"] = (projectId) =>
    Stream.concat(
      Stream.fromEffect(getSnapshot(projectId)),
      configService.changes.pipe(
        Stream.filter((signal) => signal.projectId === projectId),
        Stream.mapEffect(() => getSnapshot(projectId)),
      ),
    );

  const listSummaries: ProjectHubService["Service"]["listSummaries"] = Effect.fn(
    "ProjectHubService.listSummaries",
  )(function* () {
    return yield* configService.listSummaries();
  });

  const watchSummaries: ProjectHubService["Service"]["watchSummaries"] = Stream.concat(
    Stream.fromEffect(listSummaries().pipe(Effect.map((summaries) => ({ summaries })))),
    configService.changes.pipe(
      Stream.mapEffect(() => listSummaries().pipe(Effect.map((summaries) => ({ summaries })))),
    ),
  );

  return ProjectHubService.of({
    isEnabled: configService.isEnabled,
    getConfig: configService.get,
    enable,
    updateConfig,
    wake,
    resetCircuitBreaker,
    rotateCoordinator,
    getSnapshot,
    watchSnapshot,
    listSummaries,
    watchSummaries,
    memory,
    artifacts,
    board,
    inbox,
    timers,
    outbox,
    transfer,
    exportBundle: transfer.exportProjectHubBundle,
    importBundle: transfer.importProjectHubBundle,
    dreams,
    writeMemoryAsUser: Effect.fn("ProjectHubService.writeMemoryAsUser")(function* (input) {
      const { revisionId: _revisionId, ...file } = yield* memory.write({
        ...input,
        actorKind: "user" satisfies ProjectMemoryActorKind,
      });
      return file;
    }),
    revertMemoryAsUser: Effect.fn("ProjectHubService.revertMemoryAsUser")(function* (input) {
      const { revisionId: _revisionId, ...file } = yield* memory.revert({
        ...input,
        actorKind: "user" satisfies ProjectMemoryActorKind,
      });
      return file;
    }),
    readMemory: memory.read,
    memoryHistory: memory.history,
    memorySearch: memory.search,
    readArtifact: artifacts.read,
    publishArtifact: artifacts.publish,
    pinArtifact: artifacts.pin,
    artifactHistory: artifacts.history,
    createChannel: board.createChannel,
    createPost: board.post,
    listPosts: board.listPosts,
    createTask: board.createTask,
    updateTask: Effect.fn("ProjectHubService.updateTask")(function* (input) {
      return yield* board.updateTask({ ...input, force: input.force ?? true });
    }),
    claimTask: board.claimTask,
    completeTask: Effect.fn("ProjectHubService.completeTask")(function* (input) {
      const result = yield* board.completeTask({ ...input, force: input.force ?? true });
      return result.task;
    }),
    failTask: Effect.fn("ProjectHubService.failTask")(function* (input) {
      return yield* board.failTask({ ...input, force: input.force ?? true });
    }),
    releaseLease: Effect.fn("ProjectHubService.releaseLease")(function* (input) {
      return yield* board.releaseLease({ ...input, force: input.force ?? true });
    }),
    createTimer: timers.create,
    cancelTimer: timers.cancel,
    publishOutbox: outbox.publish,
    markOutboxRead: outbox.markRead,
    dismissOutbox: outbox.dismiss,
    triggerDream: Effect.fn("ProjectHubService.triggerDream")(function* (input) {
      return yield* dreams.triggerDream({
        projectId: input.projectId,
        trigger: "manual",
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
    }),
    listDreamRuns: dreams.listRuns,
    revertDreamRun: dreams.revertDreamRun,
  });
});

export const layer = Layer.effect(ProjectHubService, make);

const disabledFail = Effect.fn("ProjectHubService.disabled")(function* () {
  return yield* Effect.die("ProjectHubService is disabled");
});

const emptySnapshot = (projectId: ProjectId): ProjectHubSnapshot => ({
  projectId,
  config: null,
  channels: [],
  tasks: [],
  recentPosts: [],
  memoryFiles: [],
  artifacts: [],
  timers: [],
  outbox: [],
  recentInbox: [],
  inboxCounts: DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  recentDreamRuns: [],
  circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  revision: 0,
});

export const layerDisabled = Layer.succeed(
  ProjectHubService,
  ProjectHubService.of({
    isEnabled: Effect.fn("ProjectHubService.disabled.isEnabled")(function* () {
      return yield* Effect.succeed(false);
    }),
    getConfig: Effect.fn("ProjectHubService.disabled.getConfig")(function* () {
      return yield* Effect.succeed(null);
    }),
    enable: disabledFail,
    updateConfig: disabledFail,
    wake: disabledFail,
    resetCircuitBreaker: disabledFail,
    rotateCoordinator: disabledFail,
    getSnapshot: Effect.fn("ProjectHubService.disabled.getSnapshot")(function* (projectId) {
      return yield* Effect.succeed(emptySnapshot(projectId));
    }),
    watchSnapshot: (projectId) => Stream.make(emptySnapshot(projectId)),
    listSummaries: Effect.fn("ProjectHubService.disabled.listSummaries")(function* () {
      return yield* Effect.succeed([]);
    }),
    watchSummaries: Stream.make({ summaries: [] }),
    memory: {} as ProjectMemoryService.ProjectMemoryService["Service"],
    artifacts: {} as ProjectArtifactService.ProjectArtifactService["Service"],
    board: {} as ProjectBoardService.ProjectBoardService["Service"],
    inbox: {} as ProjectInboxService.ProjectInboxService["Service"],
    timers: {} as ProjectTimerService.ProjectTimerService["Service"],
    outbox: {} as ProjectOutboxService.ProjectOutboxService["Service"],
    transfer: {} as ProjectHubTransferService.ProjectHubTransferService["Service"],
    exportBundle: disabledFail,
    importBundle: disabledFail,
    dreams: {} as ProjectDreamService.ProjectDreamService["Service"],
    writeMemoryAsUser: disabledFail,
    revertMemoryAsUser: disabledFail,
    readMemory: disabledFail,
    memoryHistory: Effect.fn("ProjectHubService.disabled.memoryHistory")(function* () {
      return yield* Effect.succeed([]);
    }),
    memorySearch: Effect.fn("ProjectHubService.disabled.memorySearch")(function* () {
      return yield* Effect.succeed([]);
    }),
    readArtifact: disabledFail,
    publishArtifact: disabledFail,
    pinArtifact: disabledFail,
    artifactHistory: Effect.fn("ProjectHubService.disabled.artifactHistory")(function* () {
      return yield* Effect.succeed([]);
    }),
    createChannel: disabledFail,
    createPost: disabledFail,
    listPosts: Effect.fn("ProjectHubService.disabled.listPosts")(function* () {
      return yield* Effect.succeed([]);
    }),
    createTask: disabledFail,
    updateTask: disabledFail,
    claimTask: Effect.fn("ProjectHubService.disabled.claimTask")(function* () {
      return yield* Effect.succeed(null);
    }),
    completeTask: disabledFail,
    failTask: disabledFail,
    releaseLease: disabledFail,
    createTimer: disabledFail,
    cancelTimer: Effect.fn("ProjectHubService.disabled.cancelTimer")(function* () {
      yield* Effect.void;
    }),
    publishOutbox: disabledFail,
    markOutboxRead: disabledFail,
    dismissOutbox: disabledFail,
    triggerDream: disabledFail,
    listDreamRuns: Effect.fn("ProjectHubService.disabled.listDreamRuns")(function* () {
      return yield* Effect.succeed([]);
    }),
    revertDreamRun: disabledFail,
  }),
);
