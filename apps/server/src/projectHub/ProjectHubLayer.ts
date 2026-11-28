import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeServicesLayer = <E, R, DE = never, DR = never>(
  dbLayer: Layer.Layer<ProjectHubDb.ProjectHubDb, E, R>,
  dispatcherLayer: Layer.Layer<ProjectHubRuntime.ProjectHubCoordinatorDispatcher, DE, DR>,
) => {
  const base = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inbox = ProjectInboxService.layer.pipe(Layer.provideMerge(base));
  const core = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectArtifactService.layer,
    ProjectBoardService.layer,
    ProjectTimerService.layer,
    ProjectOutboxService.layer,
  ).pipe(Layer.provideMerge(inbox));

  const contextBuilder = ProjectContextBuilder.layer.pipe(Layer.provideMerge(core));
  const facade = ProjectHubService.layer.pipe(Layer.provideMerge(contextBuilder));
  const runtime = ProjectHubRuntime.layer.pipe(
    Layer.provide(dispatcherLayer),
    Layer.provideMerge(facade),
    Layer.provide(NodeCrypto.layer),
  );
  return runtime;
};

export const layer = makeServicesLayer(
  ProjectHubDb.layer,
  ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
);

export const layerTest = (
  rootDir: string,
  dispatcherLayer?: Layer.Layer<ProjectHubRuntime.ProjectHubCoordinatorDispatcher>,
) =>
  dispatcherLayer === undefined
    ? makeServicesLayer(
        ProjectHubDb.layerMemory(rootDir),
        ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
      )
    : makeServicesLayer(ProjectHubDb.layerMemory(rootDir), dispatcherLayer);
