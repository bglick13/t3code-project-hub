import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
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
import { idleThreadProjection } from "../mcp/McpToolAccess.testkit.ts";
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

type Publication =
  | {
      readonly kind: "claim";
      readonly threadId: ThreadId;
      readonly state: RelayAgentActivityState | null;
    }
  | { readonly kind: "release"; readonly threadId: ThreadId };

const makeHarness = Effect.fnUntraced(function* () {
  const hub = yield* ProjectHubService.ProjectHubService;
  const config = yield* ProjectHubConfigService.ProjectHubConfigService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const db = yield* ProjectHubDb.ProjectHubDb;
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [COORDINATOR, shell(COORDINATOR, "running")],
  ]);
  const relay = { linked: true };
  const publications: Publication[] = [];
  const delivered = yield* Queue.unbounded<Publication>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  // As the relay does: a claim's unchanged state is skipped, and a hand-back lands only while linked.
  const shown = new Map<ThreadId, string>();
  const record = (publication: Publication) =>
    Effect.sync(() => publications.push(publication)).pipe(
      Effect.andThen(Queue.offer(delivered, publication)),
    );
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
              streamDomainEvents: Stream.fromQueue(events),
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
                Effect.suspend(() => {
                  const { updatedAt: _updatedAt, ...meaningful } = state ?? {};
                  const identity = JSON.stringify(meaningful);
                  if (shown.get(threadId) === identity) return Effect.void;
                  shown.set(threadId, identity);
                  return record({ kind: "claim", threadId, state });
                }),
              releaseState: (threadId) =>
                Effect.suspend(() => {
                  if (!relay.linked) return Effect.succeed(false);
                  shown.delete(threadId);
                  return record({ kind: "release", threadId }).pipe(Effect.as(true));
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
      publication.kind === "release"
        ? `${publication.threadId}:released`
        : publication.state === null
          ? `${publication.threadId}:cleared`
          : `${publication.state.phase}:${publication.state.headline}`,
    );
  const claims = () =>
    db.sql<{ readonly thread_id: string }>`SELECT thread_id FROM hub_relay_claims`.pipe(
      Effect.map((rows) => rows.map((row) => row.thread_id)),
    );
  return {
    publisher,
    outbox,
    config,
    hub,
    db,
    shells,
    relay,
    publications,
    delivered,
    events,
    phases,
    claims,
  };
});

const threadEvent = (
  type: "thread.archived" | "thread.unarchived",
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${type}`),
  type,
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: idleThreadProjection(thread).thread,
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
    assert.deepEqual(publications[0], {
      kind: "claim",
      threadId: COORDINATOR,
      state: {
        environmentId: ENVIRONMENT_ID,
        threadId: COORDINATOR,
        projectTitle: "Hub project",
        threadTitle: "Coordinator · Hub project",
        phase: "running",
        headline: "Coordinator is working",
        modelTitle: "claude-opus-5-5",
        updatedAt: NOW,
        deepLink: "/project-hub/hub-environment/hub-project/overview",
      },
    });

    // Idle clears the row but keeps the claim, so no completion alerts.
    shells.set(COORDINATOR, shell(COORDINATOR, "completed"));
    yield* publisher.reconcile;
    // Digest and silent items never flip the row.
    yield* outbox.publish({ projectId: PROJECT_ID, level: "digest", title: "Synced", body: "" });
    yield* outbox.publish({ projectId: PROJECT_ID, level: "silent", title: "Noted", body: "" });
    yield* publisher.reconcile;
    assert.deepEqual(phases(), ["running:Coordinator is working", "coordinator-thread:cleared"]);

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
      "coordinator-thread:cleared",
      // A question outranks an older notice, and the oldest remaining item leads after it is answered.
      "waiting_for_input:Pick a database",
      "waiting_for_input:Review the release notes",
      "coordinator-thread:cleared",
      "failed:Coordinator turn failed",
      "coordinator-thread:cleared",
    ]);
    const asked = publications[2];
    assert.equal(
      asked?.kind === "claim" ? asked.state?.updatedAt : null,
      "2026-11-29T12:02:00.000Z",
    );
    assert.isTrue(publications.every((publication) => publication.threadId === COORDINATOR));
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("phases"))),
);

it.effect("a failure alert and a question still lead behind a backlog of older notices", () =>
  Effect.gen(function* () {
    const { publisher, outbox, db, phases } = yield* makeHarness();
    yield* db.sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
      INSERT INTO hub_outbox_messages
        (id, project_id, level, title, body, status, created_at, delivered_at)
      SELECT 'notice-' || i, ${PROJECT_ID}, 'attention', 'Old notice ' || i, '', 'delivered',
        '2026-11-29T11:00:00.000Z', '2026-11-29T11:00:00.000Z'
      FROM n
    `;
    yield* outbox.publish({
      projectId: PROJECT_ID,
      level: "urgent",
      title: "Pick a database",
      body: "",
      options: [{ id: "a", label: "Postgres" }],
      nowIso: "2026-11-29T12:01:00.000Z",
    });
    yield* publisher.reconcile;
    yield* outbox.publish({
      projectId: PROJECT_ID,
      level: "urgent",
      title: "Coordinator turn failed",
      body: "",
      dedupeKey: "run-1",
      permanentDedupe: { producer: "coordinator-failure" },
      nowIso: "2026-11-29T12:02:00.000Z",
    });
    yield* publisher.reconcile;
    assert.deepEqual(phases(), [
      "waiting_for_input:Pick a database",
      "failed:Coordinator turn failed",
    ]);
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("backlog"))),
);

it.effect("hands a replaced or disabled Coordinator's row back, so it never shows twice", () =>
  Effect.gen(function* () {
    const { publisher, config, shells, phases, claims } = yield* makeHarness();
    const next = ThreadId.make("next-coordinator");
    shells.set(next, shell(next, "running"));

    yield* publisher.reconcile;
    yield* config.updateExisting({ projectId: PROJECT_ID, coordinatorThreadId: next });
    yield* publisher.reconcile;
    assert.deepEqual(yield* claims(), [next]);
    yield* config.updateExisting({ projectId: PROJECT_ID, enabled: false });
    yield* publisher.reconcile;

    assert.deepEqual(phases(), [
      "running:Coordinator is working",
      "coordinator-thread:released",
      "running:Coordinator is working",
      "next-coordinator:released",
    ]);
    assert.deepEqual(yield* claims(), []);
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("handback"))),
);

it.effect("a restart hands back a Coordinator the previous process replaced", () =>
  Effect.gen(function* () {
    const { publisher, db, shells, phases, claims } = yield* makeHarness();
    // The previous process claimed this thread, then went down before reconciling a reassignment.
    const previous = ThreadId.make("previous-coordinator");
    yield* db.sql`
      INSERT INTO hub_relay_claims (thread_id, project_id, claimed_at)
      VALUES (${previous}, ${PROJECT_ID}, ${NOW})
    `;
    shells.set(previous, shell(previous, "completed"));

    assert.isTrue(yield* publisher.reconcile);
    assert.deepEqual(phases(), ["previous-coordinator:released", "running:Coordinator is working"]);
    assert.deepEqual(yield* claims(), [COORDINATOR]);
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("restart"))),
);

it.effect("keeps a hand-back made while unlinked until it reaches a relay", () =>
  Effect.gen(function* () {
    const { publisher, config, relay, phases, claims } = yield* makeHarness();
    yield* publisher.reconcile;
    relay.linked = false;
    yield* config.updateExisting({ projectId: PROJECT_ID, enabled: false });
    assert.isFalse(yield* publisher.reconcile);
    assert.deepEqual(yield* claims(), [COORDINATOR]);

    relay.linked = true;
    assert.isTrue(yield* publisher.reconcile);
    assert.deepEqual(phases(), ["running:Coordinator is working", "coordinator-thread:released"]);
    assert.deepEqual(yield* claims(), []);
    yield* cleanUp;
  }).pipe(Effect.provide(makeTestEnv("unlinked"))),
);

it.effect("an unarchived Coordinator is claimed again without another Hub write", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { publisher, shells, events, delivered, phases } = yield* makeHarness();
      yield* publisher.start();
      assert.equal((yield* Queue.take(delivered)).kind, "claim");

      const archived = { ...shell(COORDINATOR, "completed"), archivedAt: DateTime.makeUnsafe(NOW) };
      shells.set(COORDINATOR, archived);
      yield* Queue.offer(events, threadEvent("thread.archived", archived));
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* Queue.take(delivered)).kind, "release");

      const restored = shell(COORDINATOR, "running");
      shells.set(COORDINATOR, restored);
      yield* Queue.offer(events, threadEvent("thread.unarchived", restored));
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(delivered);
      assert.deepEqual(phases(), [
        "running:Coordinator is working",
        "coordinator-thread:released",
        "running:Coordinator is working",
      ]);
      yield* cleanUp;
    }),
  ).pipe(Effect.provide(makeTestEnv("unarchive"))),
);

it.effect("coalesces a burst of Outbox writes into one debounced publish", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { publisher, outbox, delivered, phases } = yield* makeHarness();
      yield* publisher.start();
      yield* Queue.take(delivered);

      const first = yield* outbox.publish({
        projectId: PROJECT_ID,
        level: "attention",
        title: "One",
        body: "",
      });
      yield* outbox.markRead(PROJECT_ID, first.id);
      yield* outbox.publish({ projectId: PROJECT_ID, level: "attention", title: "Two", body: "" });
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(delivered);
      assert.deepEqual(phases(), ["running:Coordinator is working", "waiting_for_input:Two"]);
      yield* cleanUp;
    }),
  ).pipe(Effect.provide(makeTestEnv("debounce"))),
);
