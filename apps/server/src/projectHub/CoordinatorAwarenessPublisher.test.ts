import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

const ENVIRONMENT_ID = EnvironmentId.make("hub-environment");
const PROJECT_ID = ProjectId.make("hub-project");
const COORDINATOR = ThreadId.make("coordinator-thread");
const NOW = "2026-11-29T12:00:00.000Z";

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return ProjectHubLayer.layerTest(
        path.join(NodeOS.tmpdir(), `t3-project-hub-coordinator-awareness-${suffix}`),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

function shell(
  id: ThreadId,
  status: OrchestrationV2ThreadShell["status"],
): OrchestrationV2ThreadShell {
  return {
    id,
    projectId: PROJECT_ID,
    title: "Project Coordinator",
    providerInstanceId: ProviderInstanceId.make("claude"),
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "server",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status,
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
  };
}

interface Publication {
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
}

const makeHarness = Effect.fnUntraced(function* () {
  const hub = yield* ProjectHubService.ProjectHubService;
  const config = yield* ProjectHubConfigService.ProjectHubConfigService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [COORDINATOR, shell(COORDINATOR, "running")],
  ]);
  const relay = { linked: true };
  const publications: Publication[] = [];
  const delivered = yield* Queue.unbounded<Publication>();
  const publisher = yield* CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher.pipe(
    Effect.provide(
      CoordinatorAwarenessPublisher.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getAgentAwarenessSnapshot: (threadId) =>
                Effect.sync(() => {
                  const thread = threadId === undefined ? undefined : shells.get(threadId);
                  return { snapshotSequence: 1, threads: thread === undefined ? [] : [thread] };
                }),
              streamDomainEvents: Stream.empty,
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (projectId) =>
                Effect.succeedSome({
                  id: projectId,
                  title: "Hub project",
                  workspaceRoot: "/workspace",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: NOW,
                  updatedAt: NOW,
                  deletedAt: null,
                }),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
            }),
            Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({
              publishState: (threadId, state) =>
                Effect.gen(function* () {
                  // As the relay does: a null hands the row back whether or not it is linked.
                  if (!relay.linked && state !== null) return false;
                  publications.push({ threadId, state });
                  yield* Queue.offer(delivered, { threadId, state });
                  return true;
                }),
            }),
          ),
        ),
      ),
    ),
  );
  yield* hub.enable({ projectId: PROJECT_ID, createCoordinatorThread: false });
  yield* config.updateExisting({ projectId: PROJECT_ID, coordinatorThreadId: COORDINATOR });
  const phases = () =>
    publications.map((publication) =>
      publication.state === null
        ? `${publication.threadId}:released`
        : `${publication.state.phase}:${publication.state.headline}`,
    );
  return { publisher, outbox, config, hub, shells, relay, publications, delivered, phases };
});

const cleanUp = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(db.rootDir, { recursive: true, force: true });
});

it.effect("follows the Coordinator's run and unread Outbox, and clears when read or answered", () =>
  Effect.gen(function* () {
    const { publisher, outbox, shells, publications, phases } = yield* makeHarness();

    assert.isTrue(yield* publisher.reconcile);
    assert.deepEqual(publications[0]?.state, {
      environmentId: ENVIRONMENT_ID,
      threadId: COORDINATOR,
      projectTitle: "Hub project",
      threadTitle: "Coordinator · Hub project",
      phase: "running",
      headline: "Coordinator is working",
      modelTitle: "claude-opus-5-5",
      updatedAt: NOW,
      deepLink: "/project-hub/hub-environment/hub-project/overview",
    });
    // Unchanged state publishes nothing.
    yield* publisher.reconcile;
    assert.equal(publications.length, 1);

    shells.set(COORDINATOR, shell(COORDINATOR, "completed"));
    yield* publisher.reconcile;
    // Digest and silent items never flip the row.
    yield* outbox.publish({ projectId: PROJECT_ID, level: "digest", title: "Synced", body: "" });
    yield* outbox.publish({ projectId: PROJECT_ID, level: "silent", title: "Noted", body: "" });
    yield* publisher.reconcile;
    assert.deepEqual(phases(), ["running:Coordinator is working", "completed:Coordinator is idle"]);

    const notice = yield* outbox.publish({
      projectId: PROJECT_ID,
      level: "attention",
      title: "Review the release notes",
      body: "",
      nowIso: "2026-11-29T12:01:00.000Z",
    });
    const question = yield* outbox.publish({
      projectId: PROJECT_ID,
      level: "urgent",
      title: "Pick a database",
      body: "",
      options: [
        { id: "a", label: "Postgres" },
        { id: "b", label: "SQLite" },
      ],
      nowIso: "2026-11-29T12:02:00.000Z",
    });
    yield* publisher.reconcile;
    yield* outbox.answer({ projectId: PROJECT_ID, messageId: question.id, optionId: "b" });
    yield* publisher.reconcile;
    yield* outbox.markRead(PROJECT_ID, notice.id);
    yield* publisher.reconcile;

    const failure = yield* outbox.publish({
      projectId: PROJECT_ID,
      level: "urgent",
      title: "Coordinator turn failed",
      body: "",
      dedupeKey: "run-1",
      permanentDedupe: { producer: "coordinator-failure" },
      nowIso: "2026-11-29T12:03:00.000Z",
    });
    yield* publisher.reconcile;
    yield* outbox.markRead(PROJECT_ID, failure.id);
    yield* publisher.reconcile;

    assert.deepEqual(phases(), [
      "running:Coordinator is working",
      "completed:Coordinator is idle",
      // A question outranks an older notice, and the oldest remaining item leads after it is answered.
      "waiting_for_input:Pick a database",
      "waiting_for_input:Review the release notes",
      "completed:Coordinator is idle",
      "failed:Coordinator turn failed",
      "completed:Coordinator is idle",
    ]);
    assert.equal(publications[2]?.state?.updatedAt, "2026-11-29T12:02:00.000Z");
    assert.isTrue(publications.every((publication) => publication.threadId === COORDINATOR));
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("phases"))),
);

it.effect("hands a replaced or disabled Coordinator's row back, so it never shows twice", () =>
  Effect.gen(function* () {
    const { publisher, config, shells, phases } = yield* makeHarness();
    const next = ThreadId.make("next-coordinator");
    shells.set(next, shell(next, "completed"));

    yield* publisher.reconcile;
    yield* config.updateExisting({ projectId: PROJECT_ID, coordinatorThreadId: next });
    yield* publisher.reconcile;
    yield* config.updateExisting({ projectId: PROJECT_ID, enabled: false });
    yield* publisher.reconcile;

    assert.deepEqual(phases(), [
      "running:Coordinator is working",
      "coordinator-thread:released",
      "completed:Coordinator is idle",
      "next-coordinator:released",
    ]);
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("handback"))),
);

it.effect("publishes nothing while unlinked and its current row once a relay links", () =>
  Effect.gen(function* () {
    const { publisher, relay, shells, phases } = yield* makeHarness();
    relay.linked = false;

    assert.isFalse(yield* publisher.reconcile);
    shells.set(COORDINATOR, shell(COORDINATOR, "completed"));
    assert.isFalse(yield* publisher.reconcile);
    assert.deepEqual(phases(), []);

    relay.linked = true;
    assert.isTrue(yield* publisher.reconcile);
    yield* publisher.reconcile;
    assert.deepEqual(phases(), ["completed:Coordinator is idle"]);
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("unlinked"))),
);

it.effect("coalesces a burst of Outbox writes into one debounced publish", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { publisher, outbox, delivered, phases } = yield* makeHarness();
      yield* publisher.start();
      assert.equal((yield* Queue.take(delivered)).state?.phase, "running");

      const first = yield* outbox.publish({
        projectId: PROJECT_ID,
        level: "attention",
        title: "One",
        body: "",
      });
      yield* outbox.markRead(PROJECT_ID, first.id);
      yield* outbox.publish({ projectId: PROJECT_ID, level: "attention", title: "Two", body: "" });
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* Queue.take(delivered)).state?.headline, "Two");
      assert.deepEqual(phases(), ["running:Coordinator is working", "waiting_for_input:Two"]);
      yield* cleanUp;
    }),
  ).pipe(Effect.provide(makeTestEnv("debounce"))),
);
