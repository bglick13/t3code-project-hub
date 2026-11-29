import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import type { WorkflowEngine } from "effect/workflow";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCircuitBreakerService from "./ProjectCircuitBreakerService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubDevOpsLoops from "./ProjectHubDevOpsLoops.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectHubWorkflowBridge from "./ProjectHubWorkflowBridge.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeFeedersLayer = <E, R>(dbLayer: Layer.Layer<ProjectHubDb.ProjectHubDb, E, R>) => {
  const base = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inbox = ProjectInboxService.layer.pipe(Layer.provideMerge(base));
  return ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inbox),
    Layer.provide(NodeCrypto.layer),
  );
};

const makeBridgeCoreLayer = <E, R>(
  feedersLayer: Layer.Layer<
    | ProjectHubDb.ProjectHubDb
    | ProjectHubConfigService.ProjectHubConfigService
    | ProjectInboxService.ProjectInboxService
    | ProjectHubEventFeeders.ProjectHubEventFeeders,
    E,
    R
  >,
) => {
  const bridgeDeps = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectArtifactService.layer,
    ProjectBoardService.layer,
  ).pipe(Layer.provideMerge(feedersLayer), Layer.provide(NodeCrypto.layer));

  return ProjectHubWorkflowBridge.layer.pipe(
    Layer.provideMerge(bridgeDeps),
    Layer.provide(NodeCrypto.layer),
  );
};

const makeServicesLayer = <
  E,
  R,
  DE = never,
  DR = never,
  RE = never,
  RR = never,
  ME = never,
  MR = never,
  UE = never,
  UR = never,
  WE = never,
  WR = never,
  SE = never,
  SR = never,
  VE = never,
  VR = never,
>(
  bridgeLayer: Layer.Layer<
    | ProjectHubDb.ProjectHubDb
    | ProjectHubConfigService.ProjectHubConfigService
    | ProjectInboxService.ProjectInboxService
    | ProjectHubEventFeeders.ProjectHubEventFeeders
    | ProjectMemoryService.ProjectMemoryService
    | ProjectArtifactService.ProjectArtifactService
    | ProjectBoardService.ProjectBoardService
    | ProjectHubWorkflowBridge.ProjectHubWorkflowBridge,
    E,
    R
  >,
  dispatcherLayer: Layer.Layer<ProjectHubRuntime.ProjectHubCoordinatorDispatcher, DE, DR>,
  rotationPortLayer: Layer.Layer<
    ProjectCoordinatorRotationService.CoordinatorSessionRotationPort,
    RE,
    RR
  >,
  dreamExecutorLayer: Layer.Layer<ProjectDreamService.ProjectDreamExecutor, ME, MR>,
  upstreamSyncExecutorLayer: Layer.Layer<ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, UE, UR>,
  devOpsWorkflowRuntimeLayer: Layer.Layer<WorkflowEngine.WorkflowEngine, WE, WR>,
  devOpsStageDispatcherLayer: Layer.Layer<ProjectHubDevOpsLoops.DevOpsStageDispatcher, SE, SR>,
  candidateFixVerifierLayer: Layer.Layer<ProjectHubDevOpsLoops.CandidateFixVerifier, VE, VR>,
) => {
  const core = Layer.mergeAll(
    ProjectCircuitBreakerService.layer,
    ProjectTimerService.layer,
    ProjectOutboxService.layer,
    ProjectHubTransferService.layer,
  ).pipe(Layer.provideMerge(bridgeLayer));

  const devOpsDeps = Layer.mergeAll(devOpsStageDispatcherLayer, candidateFixVerifierLayer).pipe(
    Layer.provideMerge(core),
  );

  const devOpsWorkflows = devOpsWorkflowRuntimeLayer.pipe(Layer.provideMerge(devOpsDeps));
  const devOpsLoops = ProjectHubDevOpsLoops.layer.pipe(
    Layer.provide(upstreamSyncExecutorLayer),
    Layer.provideMerge(devOpsWorkflows),
    Layer.provide(NodeCrypto.layer),
  );

  const dream = ProjectDreamService.layer.pipe(
    Layer.provide(dreamExecutorLayer),
    Layer.provideMerge(devOpsLoops),
  );
  const contextAndRotation = Layer.mergeAll(
    ProjectContextBuilder.layer,
    ProjectCoordinatorRotationService.layer.pipe(Layer.provide(rotationPortLayer)),
  ).pipe(Layer.provideMerge(dream));

  const facade = ProjectHubService.layer.pipe(Layer.provideMerge(contextAndRotation));
  const runtime = ProjectHubRuntime.layer.pipe(
    Layer.provide(dispatcherLayer),
    Layer.provideMerge(facade),
    Layer.provide(NodeCrypto.layer),
  );
  return runtime;
};

const layerFeeders = makeFeedersLayer(ProjectHubDb.layer);

/** Shared by runtime feeders (PR watch, webhooks), WorkflowRuntime, and ProjectHubLayer via Effect layer memoization. */
export const layerWorkflowBridge = makeBridgeCoreLayer(layerFeeders);

export const layer = makeServicesLayer(
  layerWorkflowBridge,
  ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
  ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
  ProjectDreamService.layerDefaultDreamExecutor,
  ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor,
  ProjectHubDevOpsLoops.layerPersistentWorkflowRuntime(),
  ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher,
  ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier,
);

export const layerTest = (
  rootDir: string,
  dispatcherLayer?: Layer.Layer<ProjectHubRuntime.ProjectHubCoordinatorDispatcher>,
  rotationPortLayer?: Layer.Layer<ProjectCoordinatorRotationService.CoordinatorSessionRotationPort>,
  dreamExecutorLayer?: Layer.Layer<ProjectDreamService.ProjectDreamExecutor>,
  upstreamSyncExecutorLayer?: Layer.Layer<ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor>,
  devOpsStageDispatcherLayer?: Layer.Layer<ProjectHubDevOpsLoops.DevOpsStageDispatcher>,
  candidateFixVerifierLayer?: Layer.Layer<ProjectHubDevOpsLoops.CandidateFixVerifier>,
) =>
  makeServicesLayer(
    makeBridgeCoreLayer(makeFeedersLayer(ProjectHubDb.layerMemory(rootDir))),
    dispatcherLayer ?? ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
    rotationPortLayer ??
      ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
    dreamExecutorLayer ?? ProjectDreamService.layerDefaultDreamExecutor,
    upstreamSyncExecutorLayer ?? ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor,
    ProjectHubDevOpsLoops.layerMemoryWorkflowRuntime,
    devOpsStageDispatcherLayer ?? ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher,
    candidateFixVerifierLayer ?? ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier,
  );
