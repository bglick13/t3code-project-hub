import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";

it.effect.each([
  ["owned", null],
  ["copied", EnvironmentId.make("environment:original")],
] as const)("starts the Hub runtime only on state this server owns: %s", ([, copiedFrom]) =>
  Effect.gen(function* () {
    const started: string[] = [];
    const attached: Array<ProjectContextBuilder.ProjectContextBuilderRuntimeDeps> = [];
    yield* Effect.scoped(ProjectHubLayer.startRuntime).pipe(
      Effect.provide(
        Layer.mergeAll(
          StateOwnership.layerCopiedFrom(copiedFrom),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:local")),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(PeerLinks.PeerLinks)({}),
          Layer.mock(PeerMcpClient.PeerMcpClient)({}),
          Layer.mock(ProjectContextBuilder.ProjectContextBuilder)({
            hasEnabledHub: () => false,
            attachRuntimeDeps: (deps) => Effect.sync(() => void attached.push(deps)),
          }),
          Layer.mock(ProjectHubRuntime.ProjectHubRuntime)({
            start: () => Effect.sync(() => started.push("runtime")),
          }),
          Layer.mock(CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher)({
            start: () => Effect.sync(() => started.push("awareness")),
          }),
        ),
      ),
    );
    assert.deepEqual(started, copiedFrom === null ? ["runtime", "awareness"] : []);
    assert.equal(attached.length, 1);
    assert.isDefined(attached[0]?.serverEnvironment);
    assert.isDefined(attached[0]?.threadManagement);
    assert.isDefined(attached[0]?.peerLinks);
    assert.isDefined(attached[0]?.peerMcpClient);
  }),
);
