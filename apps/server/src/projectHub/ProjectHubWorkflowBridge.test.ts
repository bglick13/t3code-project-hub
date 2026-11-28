import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubWorkflowBridge from "./ProjectHubWorkflowBridge.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const makePersistentProjectHubLayer = (hubDir: string) => {
  const dbLayer = ProjectHubDb.layerAtDir(hubDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const coreLayer = Layer.mergeAll(
    ProjectBoardService.layer,
    ProjectArtifactService.layer,
    ProjectMemoryService.layer,
    ProjectInboxService.layer,
  ).pipe(Layer.provideMerge(configLayer), Layer.provide(NodeCrypto.layer));
  return ProjectHubWorkflowBridge.layer.pipe(
    Layer.provideMerge(coreLayer),
    Layer.provide(NodeCrypto.layer),
  );
};

const makePersistentWorkflowEngineLayer = (workflowDbPath: string) => {
  const sqlLayer = NodeSqliteClient.layer({ filename: workflowDbPath });
  return ClusterWorkflowEngine.layer.pipe(
    Layer.provide(SingleRunner.layer({ runnerStorage: "sql" })),
    Layer.provide(Layer.succeed(SqlClient.SafeIntegers, true)),
    Layer.provide(sqlLayer),
    Layer.provide(NodeCrypto.layer),
  );
};

// ClusterWorkflowEngine polls storage and bounds shutdown on TestClock, matching Workflows.test.ts.
const runWithClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, Effect.forever(TestClock.adjust("50 millis")));

const DeliverySummary = Schema.Struct({
  taskId: Schema.String,
  taskStatus: Schema.Literals(["completed", "failed", "canceled"]),
  reason: Schema.NullOr(Schema.String),
  specContent: Schema.NullOr(Schema.String),
  summaryArtifactId: Schema.NullOr(Schema.String),
  summaryArtifactVersion: Schema.NullOr(Schema.Number),
  episodicRelPath: Schema.NullOr(Schema.String),
  inboxEventId: Schema.NullOr(Schema.String),
});

const ReleasePipelineWorkflow = Workflow.make("ProjectHubReleasePipeline", {
  payload: {
    projectId: ProjectId,
    releaseId: Schema.String,
    specSlug: Schema.optional(Schema.String),
  },
  idempotencyKey: ({ projectId, releaseId }) => `${projectId}:${releaseId}`,
  success: DeliverySummary,
  error: ProjectHubWorkflowBridge.ProjectHubWorkflowError,
});

const makeReleasePipelineLayer = (counters: {
  readonly bodyReplays: Ref.Ref<number>;
  readonly publishCalls: Ref.Ref<number>;
}) =>
  ReleasePipelineWorkflow.toLayer((payload) =>
    Effect.gen(function* () {
      const created = yield* ProjectHubWorkflowBridge.createBoardTask({
        name: "spawn-release-task",
        projectId: payload.projectId,
        title: `Execute release ${payload.releaseId}`,
        description: `Automated release pipeline for ${payload.releaseId}`,
        labels: ["workflow=release"],
      }).pipe(Effect.tap(() => Ref.update(counters.bodyReplays, (n) => n + 1)));

      const outcome = yield* ProjectHubWorkflowBridge.awaitBoardTask({
        name: "await-release-task",
        projectId: payload.projectId,
        taskId: created.task.id,
      });

      if (outcome.status !== "completed") {
        const failedEvent = yield* ProjectHubWorkflowBridge.enqueueInboxEvent({
          name: "notify-terminal-failure",
          projectId: payload.projectId,
          kind: "task_failed",
          sourceType: "system",
          sourceId: outcome.task.id,
          payload: {
            releaseId: payload.releaseId,
            taskId: outcome.task.id,
            status: outcome.status,
            reason: outcome.reason,
          },
        });
        return {
          taskId: outcome.task.id,
          taskStatus: outcome.status,
          reason: outcome.reason,
          specContent: null,
          summaryArtifactId: null,
          summaryArtifactVersion: null,
          episodicRelPath: null,
          inboxEventId: failedEvent.event.id,
        };
      }

      const spec =
        payload.specSlug === undefined
          ? null
          : yield* ProjectHubWorkflowBridge.readArtifact({
              name: "read-spec",
              projectId: payload.projectId,
              artifactIdOrSlug: payload.specSlug,
            });

      const published = yield* ProjectHubWorkflowBridge.publishArtifact({
        name: "publish-summary",
        projectId: payload.projectId,
        slug: `release-${payload.releaseId}`,
        title: `Release ${payload.releaseId} Summary`,
        kind: "markdown",
        summary: `Summary for ${payload.releaseId}`,
        content: [
          `# Release ${payload.releaseId}`,
          `Task #${outcome.task.seq}: ${outcome.task.resultSummary ?? "done"}`,
          ...(spec === null ? [] : [`Spec: ${spec.content}`]),
        ].join("\n"),
      }).pipe(Effect.tap(() => Ref.update(counters.publishCalls, (n) => n + 1)));

      const memoryResult = yield* ProjectHubWorkflowBridge.appendEpisodicMemory({
        name: "record-episode",
        projectId: payload.projectId,
        relPath: "episodic/workflow-releases.md",
        text: `## Release ${payload.releaseId}\nCompleted task #${outcome.task.seq} (${outcome.task.resultSummary ?? "ok"}).`,
      });

      const inboxResult = yield* ProjectHubWorkflowBridge.enqueueInboxEvent({
        name: "notify-coordinator",
        projectId: payload.projectId,
        kind: "artifact_published",
        sourceType: "system",
        sourceId: published.content.artifact.id,
        payload: {
          releaseId: payload.releaseId,
          taskId: outcome.task.id,
          artifactId: published.content.artifact.id,
          episodicRelPath: memoryResult.file.relPath,
        },
      });

      return {
        taskId: outcome.task.id,
        taskStatus: outcome.status,
        reason: null,
        specContent: spec?.content ?? null,
        summaryArtifactId: published.content.artifact.id,
        summaryArtifactVersion: published.content.version.version,
        episodicRelPath: memoryResult.file.relPath,
        inboxEventId: inboxResult.event.id,
      };
    }),
  );

const RetryIdempotencyWorkflow = Workflow.make("ProjectHubRetryIdempotency", {
  payload: { projectId: ProjectId, runTag: Schema.String },
  idempotencyKey: ({ projectId, runTag }) => `${projectId}:${runTag}`,
  success: Schema.Struct({
    taskId: Schema.String,
    artifactId: Schema.String,
    memoryPath: Schema.String,
    inboxEventId: Schema.String,
    attempts: Schema.Number,
  }),
  error: ProjectHubWorkflowBridge.ProjectHubWorkflowError,
});

it.effect("service helpers enforce idempotency, crash recovery, and domain validation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-wf-unit-" });
    const hubLayer = ProjectHubLayer.layerTest(tmpDir);

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const db = yield* ProjectHubDb.ProjectHubDb;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;

      const disabledProject = ProjectId.make("proj-disabled");
      const notEnabledErr = yield* bridge
        .createBoardTask({
          projectId: disabledProject,
          idempotencyKey: "k-disabled",
          title: "Should fail",
        })
        .pipe(Effect.flip);
      assert.equal(notEnabledErr._tag, "ProjectHubNotEnabledError");

      const projectId = ProjectId.make("proj-bridge-unit");
      yield* config.upsert({ projectId, enabled: true, goal: "Workflow bridge unit test" });

      const emptyKeyErr = yield* bridge
        .createBoardTask({ projectId, idempotencyKey: "   ", title: "Valid" })
        .pipe(Effect.flip);
      assert.equal(emptyKeyErr._tag, "ProjectHubValidationError");

      const badEpisodicPath = yield* bridge
        .appendEpisodicMemory({
          projectId,
          idempotencyKey: "mem-bad-path",
          relPath: "MEMORY.md",
          text: "not episodic",
        })
        .pipe(Effect.flip);
      assert.equal(badEpisodicPath._tag, "ProjectHubValidationError");

      assert.isTrue(ProjectHubWorkflowBridge.isTerminalBoardTaskStatus("completed"));
      assert.isTrue(ProjectHubWorkflowBridge.isTerminalBoardTaskStatus("failed"));
      assert.isTrue(ProjectHubWorkflowBridge.isTerminalBoardTaskStatus("canceled"));
      assert.isFalse(ProjectHubWorkflowBridge.isTerminalBoardTaskStatus("blocked"));
      assert.isFalse(ProjectHubWorkflowBridge.isTerminalBoardTaskStatus("claimed"));

      const task1 = yield* bridge.createBoardTask({
        projectId,
        idempotencyKey: "wf:run-1:task",
        title: "Build release bundle",
        labels: ["area=server"],
      });
      assert.isTrue(task1.created);

      const task1Replay = yield* bridge.createBoardTask({
        projectId,
        idempotencyKey: "wf:run-1:task",
        title: "Build release bundle",
      });
      assert.isFalse(task1Replay.created);
      assert.equal(task1Replay.task.id, task1.task.id);

      // Simulate crash between board.createTask and idempotency row persistence
      yield* db.sql`DELETE FROM project_hub_workflow_idempotency WHERE operation = 'create_board_task'`;
      const task1Recovered = yield* bridge.createBoardTask({
        projectId,
        idempotencyKey: "wf:run-1:task",
        title: "Build release bundle",
      });
      assert.isFalse(task1Recovered.created);
      assert.equal(task1Recovered.task.id, task1.task.id);
      assert.equal((yield* board.listTasks(projectId)).length, 1);

      const art1 = yield* bridge.publishArtifact({
        projectId,
        idempotencyKey: "wf:run-1:summary",
        slug: "weekly-summary",
        title: "Weekly Summary",
        kind: "markdown",
        content: "# Week 1",
      });
      assert.isTrue(art1.created);
      assert.equal(art1.content.version.version, 1);

      const art1Replay = yield* bridge.publishArtifact({
        projectId,
        idempotencyKey: "wf:run-1:summary",
        slug: "weekly-summary",
        title: "Weekly Summary",
        kind: "markdown",
        content: "# Week 1",
      });
      assert.isFalse(art1Replay.created);
      assert.equal(art1Replay.content.version.version, 1);

      const art2 = yield* bridge.publishArtifact({
        projectId,
        idempotencyKey: "wf:run-2:summary",
        slug: "weekly-summary",
        title: "Weekly Summary",
        kind: "markdown",
        content: "# Week 2",
      });
      assert.isTrue(art2.created);
      assert.equal(art2.content.version.version, 2);

      const history = yield* artifacts.history(projectId, "weekly-summary");
      assert.deepStrictEqual(
        history.map((v) => v.version),
        [2, 1],
      );

      const readV1 = yield* bridge.readArtifact({
        projectId,
        artifactIdOrSlug: "weekly-summary",
        version: 1,
      });
      assert.equal(readV1.content, "# Week 1");

      const mem1 = yield* bridge.appendEpisodicMemory({
        projectId,
        idempotencyKey: "wf:run-1:episode",
        text: "Shipped release v1 cleanly.",
      });
      assert.isTrue(mem1.appended);
      assert.isTrue(mem1.file.relPath.startsWith("episodic/"));

      const mem1Replay = yield* bridge.appendEpisodicMemory({
        projectId,
        idempotencyKey: "wf:run-1:episode",
        text: "Shipped release v1 cleanly.",
      });
      assert.isFalse(mem1Replay.appended);
      assert.equal(mem1Replay.file.revision, mem1.file.revision);

      // Simulate crash between memory write and idempotency row persistence
      yield* db.sql`DELETE FROM project_hub_workflow_idempotency WHERE operation = 'append_episodic_memory'`;
      const mem1Recovered = yield* bridge.appendEpisodicMemory({
        projectId,
        idempotencyKey: "wf:run-1:episode",
        relPath: mem1.file.relPath,
        text: "Shipped release v1 cleanly.",
      });
      assert.isFalse(mem1Recovered.appended);
      const memOnDisk = yield* memory.read(projectId, mem1.file.relPath);
      assert.equal(memOnDisk.content.split("Shipped release v1 cleanly.").length - 1, 1);

      const wakeQueue = yield* Queue.unbounded<ProjectInboxService.InboxEnqueuedSignal>();
      const wakeFiber = yield* inbox.enqueued.pipe(
        Stream.runForEach((signal) => Queue.offer(wakeQueue, signal)),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      const evt1 = yield* bridge.enqueueInboxEvent({
        projectId,
        kind: "artifact_published",
        dedupeKey: "wf:run-1:notify",
        payload: { artifactId: art1.content.artifact.id },
      });
      assert.isTrue(evt1.enqueued);

      const evt1PendingReplay = yield* bridge.enqueueInboxEvent({
        projectId,
        kind: "artifact_published",
        dedupeKey: "wf:run-1:notify",
        payload: { artifactId: art1.content.artifact.id },
      });
      assert.isFalse(evt1PendingReplay.enqueued);
      assert.equal(evt1PendingReplay.event.id, evt1.event.id);

      const batch = yield* inbox.claimPendingBatch(projectId);
      assert.isNotNull(batch);
      yield* inbox.completeBatch(projectId, batch.batchId);

      const evt1CompletedReplay = yield* bridge.enqueueInboxEvent({
        projectId,
        kind: "artifact_published",
        dedupeKey: "wf:run-1:notify",
        payload: { artifactId: art1.content.artifact.id },
      });
      assert.isFalse(evt1CompletedReplay.enqueued);
      assert.equal(evt1CompletedReplay.event.id, evt1.event.id);
      assert.equal(evt1CompletedReplay.event.status, "completed");

      yield* Effect.yieldNow;
      const wakes = yield* Queue.takeAll(wakeQueue);
      assert.equal(wakes.length, 1);
      yield* Fiber.interrupt(wakeFiber);
    }).pipe(Effect.provide(hubLayer));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "durable workflow spawns Board task, survives simulated restart, wakes on completion, and publishes Artifact + Memory + Inbox once",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-wf-restart-" });
      const hubDir = path.join(tmpDir, "hub");
      const workflowDbPath = path.join(tmpDir, "workflows.sqlite");
      const projectId = ProjectId.make("proj-wf-restart");

      const bodyReplays = yield* Ref.make(0);
      const publishCalls = yield* Ref.make(0);

      const bootLayer = () => {
        const hubLayer = makePersistentProjectHubLayer(hubDir);
        const engineLayer = makePersistentWorkflowEngineLayer(workflowDbPath);
        const workflowLayer = makeReleasePipelineLayer({ bodyReplays, publishCalls }).pipe(
          Layer.provide(hubLayer),
          Layer.provide(engineLayer),
        );
        const watcherLayer = ProjectHubWorkflowBridge.layerWatcher.pipe(
          Layer.provide(hubLayer),
          Layer.provide(engineLayer),
        );
        return Layer.mergeAll(hubLayer, engineLayer, workflowLayer, watcherLayer);
      };

      const payload = { projectId, releaseId: "v2.0.0", specSlug: "release-spec" } as const;

      // Boot 1: enable Project Hub, seed input artifact, start durable workflow, wait for waiter registration
      const { executionId, taskId } = yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;

            yield* config.upsert({ projectId, enabled: true, goal: "Release pipeline durability" });
            yield* artifacts.publish({
              projectId,
              slug: "release-spec",
              title: "Release Spec",
              kind: "markdown",
              content: "Deploy v2.0.0 with zero downtime",
            });

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const executionId = yield* ReleasePipelineWorkflow.execute(payload, { discard: true });
            const registered = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            const tasks = yield* board.listTasks(projectId);
            assert.equal(tasks.length, 1);
            assert.equal(tasks[0]!.id, registered.taskId);
            assert.equal(tasks[0]!.status, "ready");
            assert.equal(tasks[0]!.title, "Execute release v2.0.0");

            return { executionId, taskId: registered.taskId };
          }).pipe(Effect.provide(bootLayer())),
        ),
      );

      // Boot 2 (simulated server restart against the same SQLite files): complete the Board task -> workflow wakes and finishes
      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const board = yield* ProjectBoardService.ProjectBoardService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const memory = yield* ProjectMemoryService.ProjectMemoryService;
            const inbox = yield* ProjectInboxService.ProjectInboxService;

            const beforeComplete = yield* ReleasePipelineWorkflow.poll(executionId);
            if (Option.isNone(beforeComplete)) {
              assert.fail("expected workflow execution to be persisted across restart");
            }
            assert.equal(beforeComplete.value._tag, "Suspended");

            const wakeQueue = yield* Queue.unbounded<ProjectInboxService.InboxEnqueuedSignal>();
            const wakeFiber = yield* inbox.enqueued.pipe(
              Stream.runForEach((signal) => Queue.offer(wakeQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            yield* board.completeTask({
              projectId,
              taskId,
              force: true,
              resultSummary: "All checks green on staging",
              linkedBranch: "t3/release-v2.0.0",
            });

            const summary = yield* ReleasePipelineWorkflow.execute(payload);
            assert.equal(summary.taskId, taskId);
            assert.equal(summary.taskStatus, "completed");
            assert.equal(summary.specContent, "Deploy v2.0.0 with zero downtime");
            assert.equal(summary.summaryArtifactVersion, 1);
            assert.equal(summary.episodicRelPath, "episodic/workflow-releases.md");
            assert.isNotNull(summary.summaryArtifactId);
            assert.isNotNull(summary.inboxEventId);

            // Re-executing with the same idempotency key returns the cached outcome without duplicate side effects
            const replaySummary = yield* ReleasePipelineWorkflow.execute(payload);
            assert.deepStrictEqual(replaySummary, summary);

            assert.equal((yield* board.listTasks(projectId)).length, 1);
            const published = yield* artifacts.read(projectId, "release-v2.0.0");
            assert.include(published.content, "All checks green on staging");
            assert.include(published.content, "Deploy v2.0.0 with zero downtime");
            assert.equal((yield* artifacts.history(projectId, "release-v2.0.0")).length, 1);

            const episodic = yield* memory.read(projectId, "episodic/workflow-releases.md");
            assert.include(episodic.content, "Release v2.0.0");
            assert.equal(episodic.content.split("## Release v2.0.0").length - 1, 1);

            const recentInbox = yield* inbox.listRecent(projectId, 20);
            const workflowEvents = recentInbox.filter((e) => e.kind === "artifact_published");
            assert.equal(workflowEvents.length, 1);

            yield* Effect.yieldNow;
            const wakes = yield* Queue.takeAll(wakeQueue);
            assert.equal(wakes.length, 1);
            yield* Fiber.interrupt(wakeFiber);
          }).pipe(Effect.provide(bootLayer())),
        ),
      );

      // Boot 1 ran the body until suspension, and Boot 2 replayed it once after wake; publish ran once.
      assert.equal(yield* Ref.get(bodyReplays), 2);
      assert.equal(yield* Ref.get(publishCalls), 1);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "startup reconciliation wakes workflows whose Board task completed while the workflow engine was offline",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-wf-offline-" });
      const hubDir = path.join(tmpDir, "hub");
      const workflowDbPath = path.join(tmpDir, "workflows.sqlite");
      const projectId = ProjectId.make("proj-wf-offline");

      const bodyReplays = yield* Ref.make(0);
      const publishCalls = yield* Ref.make(0);

      const bootLayer = () => {
        const hubLayer = makePersistentProjectHubLayer(hubDir);
        const engineLayer = makePersistentWorkflowEngineLayer(workflowDbPath);
        const workflowLayer = makeReleasePipelineLayer({ bodyReplays, publishCalls }).pipe(
          Layer.provide(hubLayer),
          Layer.provide(engineLayer),
        );
        const watcherLayer = ProjectHubWorkflowBridge.layerWatcher.pipe(
          Layer.provide(hubLayer),
          Layer.provide(engineLayer),
        );
        return Layer.mergeAll(hubLayer, engineLayer, workflowLayer, watcherLayer);
      };

      const payload = { projectId, releaseId: "v2.1.0" } as const;

      // Boot 1: start workflow and suspend on Board task
      const taskId = yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            yield* config.upsert({ projectId, enabled: true });

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            yield* ReleasePipelineWorkflow.execute(payload, { discard: true });
            const registered = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);
            return registered.taskId;
          }).pipe(Effect.provide(bootLayer())),
        ),
      );

      // Offline window: complete the Board task while NO workflow engine is running
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* ProjectBoardService.ProjectBoardService;
          yield* board.completeTask({
            projectId,
            taskId,
            force: true,
            resultSummary: "Finished while engine offline",
          });
        }).pipe(Effect.provide(makePersistentProjectHubLayer(hubDir))),
      );

      // Boot 2: startup watcher reconciles persisted waiters immediately and completes the workflow
      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const summary = yield* ReleasePipelineWorkflow.execute(payload);
            assert.equal(summary.taskId, taskId);
            assert.equal(summary.taskStatus, "completed");
            assert.equal(summary.summaryArtifactVersion, 1);
          }).pipe(Effect.provide(bootLayer())),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "terminal failure (failed and canceled) propagates typed outcomes cleanly while blocked stays suspended",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-wf-terminal-" });
      const hubLayer = ProjectHubLayer.layerTest(tmpDir);
      const engineLayer = WorkflowEngine.layerMemory;
      const projectId = ProjectId.make("proj-wf-terminal");

      const bodyReplays = yield* Ref.make(0);
      const publishCalls = yield* Ref.make(0);

      const workflowLayer = makeReleasePipelineLayer({ bodyReplays, publishCalls }).pipe(
        Layer.provide(hubLayer),
        Layer.provide(engineLayer),
      );
      const testLayer = Layer.mergeAll(hubLayer, engineLayer, workflowLayer);

      yield* runWithClock(
        Effect.gen(function* () {
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
          yield* config.upsert({ projectId, enabled: true });

          const waiterQueue =
            yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
          const waiterFiber = yield* bridge.waiterRegistered.pipe(
            Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;

          // 1. Failed task path (after passing through non-terminal 'blocked')
          const failPayload = { projectId, releaseId: "fail-run" } as const;
          const failExecId = yield* ReleasePipelineWorkflow.execute(failPayload, { discard: true });
          const failWaiter = yield* Queue.take(waiterQueue);

          // Non-terminal 'blocked' must NOT wake the workflow
          yield* board.failTask({
            projectId,
            taskId: failWaiter.taskId,
            force: true,
            blocked: true,
            resultSummary: "Waiting on credentials",
          });
          yield* Effect.yieldNow;
          const stillSuspended = yield* ReleasePipelineWorkflow.poll(failExecId);
          if (Option.isNone(stillSuspended)) {
            assert.fail("expected failed-path workflow to remain suspended while blocked");
          }
          assert.equal(stillSuspended.value._tag, "Suspended");

          // Terminal 'failed' wakes workflow with typed failed outcome
          yield* board.failTask({
            projectId,
            taskId: failWaiter.taskId,
            force: true,
            blocked: false,
            resultSummary: "Integration suite failed",
          });
          const failSummary = yield* ReleasePipelineWorkflow.execute(failPayload);
          assert.equal(failSummary.taskStatus, "failed");
          assert.equal(failSummary.reason, "Integration suite failed");
          assert.isNull(failSummary.summaryArtifactId);
          assert.isNotNull(failSummary.inboxEventId);

          // 2. Canceled task path (via updateTask status = 'canceled')
          const cancelPayload = { projectId, releaseId: "cancel-run" } as const;
          yield* ReleasePipelineWorkflow.execute(cancelPayload, { discard: true });
          const cancelWaiter = yield* Queue.take(waiterQueue);

          yield* board.updateTask({
            projectId,
            taskId: cancelWaiter.taskId,
            status: "canceled",
            force: true,
          });
          const cancelSummary = yield* ReleasePipelineWorkflow.execute(cancelPayload);
          assert.equal(cancelSummary.taskStatus, "canceled");
          assert.equal(cancelSummary.reason, null);
          assert.isNull(cancelSummary.summaryArtifactId);
          assert.isNotNull(cancelSummary.inboxEventId);

          yield* Fiber.interrupt(waiterFiber);
        }).pipe(Effect.provide(testLayer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "activity retry after partial post-write crash produces zero duplicate Board tasks, Artifact versions, Memory entries, or Inbox wakes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-wf-retry-" });
      const hubLayer = ProjectHubLayer.layerTest(tmpDir);
      const engineLayer = WorkflowEngine.layerMemory;
      const projectId = ProjectId.make("proj-wf-retry");
      const attemptsRef = yield* Ref.make(0);

      const retryWorkflowLayer = RetryIdempotencyWorkflow.toLayer((payload) =>
        Activity.make({
          name: "project-hub/atomic-write-bundle",
          success: Schema.Struct({
            taskId: Schema.String,
            artifactId: Schema.String,
            memoryPath: Schema.String,
            inboxEventId: Schema.String,
            attempts: Schema.Number,
          }),
          error: ProjectHubWorkflowBridge.ProjectHubWorkflowError,
          execute: Effect.gen(function* () {
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            const keyBase = yield* Activity.idempotencyKey("project-hub/atomic-write-bundle");
            const attempt = yield* Ref.updateAndGet(attemptsRef, (n) => n + 1);

            const taskRes = yield* bridge.createBoardTask({
              projectId: payload.projectId,
              idempotencyKey: `${keyBase}:task`,
              title: `Retry safe task ${payload.runTag}`,
            });
            const artifactRes = yield* bridge.publishArtifact({
              projectId: payload.projectId,
              idempotencyKey: `${keyBase}:artifact`,
              slug: `retry-${payload.runTag}`,
              title: `Retry Artifact ${payload.runTag}`,
              kind: "markdown",
              content: "Idempotent output",
            });
            const memoryRes = yield* bridge.appendEpisodicMemory({
              projectId: payload.projectId,
              idempotencyKey: `${keyBase}:memory`,
              relPath: "episodic/retry-test.md",
              text: `Recorded ${payload.runTag} once`,
            });
            const inboxRes = yield* bridge.enqueueInboxEvent({
              projectId: payload.projectId,
              kind: "artifact_published",
              dedupeKey: `${keyBase}:inbox`,
              payload: { runTag: payload.runTag },
            });

            // Simulate transient failure AFTER all Hub writes committed, before the engine journals the activity exit
            if (attempt === 1) {
              assert.isTrue(taskRes.created);
              assert.isTrue(artifactRes.created);
              assert.isTrue(memoryRes.appended);
              assert.isTrue(inboxRes.enqueued);
              return yield* new ProjectHubStorageError({
                operation: "simulated-crash-after-commit",
                cause: new Error("transient failure"),
              });
            }

            assert.isFalse(taskRes.created);
            assert.isFalse(artifactRes.created);
            assert.isFalse(memoryRes.appended);
            assert.isFalse(inboxRes.enqueued);

            return {
              taskId: taskRes.task.id,
              artifactId: artifactRes.content.artifact.id,
              memoryPath: memoryRes.file.relPath,
              inboxEventId: inboxRes.event.id,
              attempts: attempt,
            };
          }),
        }).pipe(Activity.retry({ times: 1 })),
      ).pipe(Layer.provide(hubLayer), Layer.provide(engineLayer));

      const testLayer = Layer.mergeAll(hubLayer, engineLayer, retryWorkflowLayer);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;

        yield* config.upsert({ projectId, enabled: true });

        const wakeQueue = yield* Queue.unbounded<ProjectInboxService.InboxEnqueuedSignal>();
        const wakeFiber = yield* inbox.enqueued.pipe(
          Stream.runForEach((signal) => Queue.offer(wakeQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const result = yield* RetryIdempotencyWorkflow.execute({
          projectId,
          runTag: "r1",
        });

        assert.equal(result.attempts, 2);
        assert.equal((yield* board.listTasks(projectId)).length, 1);
        assert.equal((yield* artifacts.history(projectId, "retry-r1")).length, 1);

        const memFile = yield* memory.read(projectId, "episodic/retry-test.md");
        assert.equal(memFile.content.split("Recorded r1 once").length - 1, 1);

        const events = yield* inbox.listRecent(projectId, 10);
        assert.equal(events.filter((e) => e.kind === "artifact_published").length, 1);

        yield* Effect.yieldNow;
        const wakes = yield* Queue.takeAll(wakeQueue);
        assert.equal(wakes.length, 1);
        yield* Fiber.interrupt(wakeFiber);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
