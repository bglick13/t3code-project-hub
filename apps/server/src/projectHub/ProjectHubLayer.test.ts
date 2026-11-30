import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as StateOwnership from "../environment/StateOwnership.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";

it.effect.each([
  ["owned", null],
  ["copied", EnvironmentId.make("environment:original")],
] as const)("starts the Hub runtime only on state this server owns: %s", ([, copiedFrom]) =>
  Effect.gen(function* () {
    const started: string[] = [];
    yield* Effect.scoped(ProjectHubLayer.startRuntime).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            StateOwnership.StateOwnership,
            StateOwnership.StateOwnership.of({ copiedFrom }),
          ),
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
  }),
);
