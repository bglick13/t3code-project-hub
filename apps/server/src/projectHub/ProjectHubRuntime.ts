import {
  CommandId,
  MessageId,
  type ProjectId,
  type ProjectInboxEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { encodeJson, makeUuidGenerator, nowEpochMs, nowIso } from "./projectHubUtils.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";

const MAX_WAKES_PER_HOUR = 20;
const WAKE_WINDOW_MS = 60 * 60_000;
const TIMER_POLL_INTERVAL = Duration.seconds(15);
const LEASE_SWEEP_INTERVAL = Duration.seconds(30);
const OUTBOX_FLUSH_INTERVAL = Duration.seconds(30);

export interface CoordinatorDispatchPort {
  readonly wakeCoordinator: (input: {
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly prompt: string;
  }) => Effect.Effect<{ readonly runId: RunId | null }, ProjectHubStorageError>;
}

export class ProjectHubCoordinatorDispatcher extends Context.Service<
  ProjectHubCoordinatorDispatcher,
  CoordinatorDispatchPort
>()("t3/projectHub/ProjectHubRuntime/ProjectHubCoordinatorDispatcher") {}

export const layerDefaultCoordinatorDispatcher = Layer.effect(
  ProjectHubCoordinatorDispatcher,
  Effect.gen(function* () {
    const threadManagementOpt = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const nextUuid = yield* makeUuidGenerator;
    return ProjectHubCoordinatorDispatcher.of({
      wakeCoordinator: Effect.fn("ProjectHubCoordinatorDispatcher.wakeCoordinator")(
        function* (input) {
          if (Option.isNone(threadManagementOpt)) {
            return { runId: null };
          }
          const sent = yield* threadManagementOpt.value
            .sendToThread({
              projectId: input.projectId,
              commandId: CommandId.make(yield* nextUuid()),
              threadId: input.coordinatorThreadId,
              messageId: MessageId.make(yield* nextUuid()),
              text: input.prompt,
              attachments: [],
              mode: "auto",
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "coordinator.wake", cause }),
              ),
            );
          return { runId: sent.run.id };
        },
      ),
    });
  }),
);

function formatInboxBatchPrompt(events: ReadonlyArray<ProjectInboxEvent>): string {
  const lines = [
    "<project_inbox_batch>",
    `You have ${events.length} coalesced project event${events.length === 1 ? "" : "s"} to process:`,
    "",
  ];
  for (const event of events) {
    lines.push(
      `- [${event.kind}] (source=${event.sourceType}${event.sourceId ? `:${event.sourceId}` : ""}, at=${event.createdAt}): ${encodeJson(event.payload)}`,
    );
  }
  lines.push(
    "",
    "Review these updates, update Project Memory / Board / Artifacts as appropriate, dispatch or follow up with worker threads if needed, and call `project_hub` `notify_user` only if the user needs an update (stay silent if nothing needs attention).",
    "</project_inbox_batch>",
  );
  return lines.join("\n");
}

export class ProjectHubRuntime extends Context.Service<
  ProjectHubRuntime,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drainProjectNow: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly sweepOnce: (nowIso?: string) => Effect.Effect<{
      readonly firedTimers: number;
      readonly expiredLeases: number;
      readonly flushedOutboxMessages: number;
    }>;
  }
>()("t3/projectHub/ProjectHubRuntime") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const boardService = yield* ProjectBoardService.ProjectBoardService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const timerService = yield* ProjectTimerService.ProjectTimerService;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const dispatcher = yield* ProjectHubCoordinatorDispatcher;

  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);

  // One lock per project guarantees single-writer coordinator wakeups.
  const projectLocks = new Map<ProjectId, Semaphore.Semaphore>();
  const wakeTimestamps = new Map<ProjectId, number[]>();

  const getLock = (projectId: ProjectId): Semaphore.Semaphore => {
    let lock = projectLocks.get(projectId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      projectLocks.set(projectId, lock);
    }
    return lock;
  };

  const checkCircuitBreaker = (projectId: ProjectId, nowMs: number): boolean => {
    const history = (wakeTimestamps.get(projectId) ?? []).filter(
      (ts) => nowMs - ts < WAKE_WINDOW_MS,
    );
    wakeTimestamps.set(projectId, history);
    return history.length < MAX_WAKES_PER_HOUR;
  };

  const recordWake = (projectId: ProjectId, nowMs: number): void => {
    const history = (wakeTimestamps.get(projectId) ?? []).filter(
      (ts) => nowMs - ts < WAKE_WINDOW_MS,
    );
    history.push(nowMs);
    wakeTimestamps.set(projectId, history);
  };

  const drainProjectNow: ProjectHubRuntime["Service"]["drainProjectNow"] = Effect.fn(
    "ProjectHubRuntime.drainProjectNow",
  )(function* (projectId) {
    const lock = getLock(projectId);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
        if (config === null || !config.enabled || config.coordinatorThreadId === null) {
          return false;
        }
        const nowMs = yield* nowEpochMs;
        if (!checkCircuitBreaker(projectId, nowMs)) {
          yield* outboxService
            .publish({
              projectId,
              level: "urgent",
              title: "Project Coordinator paused by circuit breaker",
              body: `Reached ${MAX_WAKES_PER_HOUR} autonomous coordinator wakeups in the last hour. Review pending inbox events before resuming.`,
              dedupeKey: `circuit-breaker:${projectId}:${Math.floor(nowMs / WAKE_WINDOW_MS)}`,
            })
            .pipe(Effect.ignore);
          return false;
        }

        const batch = yield* inboxService
          .claimPendingBatch(projectId)
          .pipe(Effect.orElseSucceed(() => null));
        if (batch === null || batch.events.length === 0) {
          return false;
        }

        const prompt = formatInboxBatchPrompt(batch.events);
        const result = yield* dispatcher
          .wakeCoordinator({
            projectId,
            coordinatorThreadId: config.coordinatorThreadId,
            prompt,
          })
          .pipe(
            Effect.map((ok) => ({ ok: true as const, runId: ok.runId })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

        if (result.ok) {
          recordWake(projectId, yield* nowEpochMs);
          yield* inboxService
            .completeBatch(projectId, batch.batchId, result.runId)
            .pipe(Effect.ignore);
          return true;
        }

        yield* Effect.logWarning("ProjectHub coordinator wake failed", {
          projectId,
          batchId: batch.batchId,
          error: String(result.error),
        });
        yield* inboxService.failBatch(projectId, batch.batchId, false).pipe(Effect.ignore);
        return false;
      }),
    );
  });

  const sweepOnce: ProjectHubRuntime["Service"]["sweepOnce"] = Effect.fn(
    "ProjectHubRuntime.sweepOnce",
  )(function* (overrideNowIso) {
    const currentIso = overrideNowIso ?? (yield* nowIso);
    const fired = yield* timerService
      .fireDueTimers(currentIso)
      .pipe(Effect.orElseSucceed(() => []));
    const expired = yield* boardService
      .sweepExpiredLeases(currentIso)
      .pipe(Effect.orElseSucceed(() => []));
    const flushed = yield* outboxService.flushPendingDigests(currentIso).pipe(
      Effect.orElseSucceed(() => ({
        deliveredMessages: [],
        deliveredAttentionCount: 0,
        deliveredDigestBatches: 0,
        rolledUpDigestItems: 0,
      })),
    );
    return {
      firedTimers: fired.length,
      expiredLeases: expired.length,
      flushedOutboxMessages: flushed.deliveredMessages.length,
    };
  });

  const handleBoardEvent = Effect.fn("ProjectHubRuntime.handleBoardEvent")(function* (
    event: ProjectBoardService.ProjectBoardDomainEvent,
  ) {
    switch (event.type) {
      case "task_completed": {
        yield* timerService
          .cancelByEventKey(event.projectId, `task:${event.task.id}:completed`)
          .pipe(Effect.ignore);
        yield* inboxService
          .enqueue({
            projectId: event.projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: event.task.id,
            dedupeKey: `task-completed:${event.task.id}`,
            priority: 30,
            payload: {
              taskId: event.task.id,
              seq: event.task.seq,
              title: event.task.title,
              resultSummary: event.task.resultSummary,
              unblockedTaskSeqs: event.unblockedTasks.map((t) => t.seq),
            },
          })
          .pipe(Effect.ignore);
        break;
      }
      case "task_failed":
      case "task_blocked": {
        yield* inboxService
          .enqueue({
            projectId: event.projectId,
            kind: event.type,
            sourceType: "board",
            sourceId: event.task.id,
            dedupeKey: `${event.type}:${event.task.id}`,
            priority: 20,
            payload: {
              taskId: event.task.id,
              seq: event.task.seq,
              title: event.task.title,
              resultSummary: event.task.resultSummary,
            },
          })
          .pipe(Effect.ignore);
        break;
      }
      case "lease_expired": {
        yield* inboxService
          .enqueue({
            projectId: event.projectId,
            kind: "lease_expired",
            sourceType: "board",
            sourceId: event.task.id,
            dedupeKey: `lease-expired:${event.task.id}`,
            priority: 25,
            payload: {
              taskId: event.task.id,
              seq: event.task.seq,
              title: event.task.title,
              previousThreadId: event.previousThreadId,
            },
          })
          .pipe(Effect.ignore);
        break;
      }
      case "post_created": {
        if (
          event.post.authorKind !== "coordinator" &&
          event.post.mentions.some((m) => m.toLowerCase() === "coordinator")
        ) {
          yield* inboxService
            .enqueue({
              projectId: event.projectId,
              kind: "board_mention",
              sourceType: "board",
              sourceId: event.post.id,
              dedupeKey: `mention:${event.post.id}`,
              priority: event.post.authorKind === "user" ? 10 : 35,
              payload: {
                postId: event.post.id,
                channelId: event.post.channelId,
                taskId: event.post.taskId,
                authorLabel: event.post.authorLabel,
                body: event.post.body.slice(0, 800),
              },
            })
            .pipe(Effect.ignore);
        }
        break;
      }
      case "task_ready":
        break;
    }
  });

  const start: ProjectHubRuntime["Service"]["start"] = Effect.fn("ProjectHubRuntime.start")(
    function* () {
      // Crash recovery: return any orphaned processing events back to pending.
      yield* inboxService.recoverStuckProcessing().pipe(Effect.ignore);

      const scheduledDrains = yield* FiberMap.make<ProjectId>();

      const scheduleDrain = Effect.fn("ProjectHubRuntime.scheduleDrain")(function* (
        projectId: ProjectId,
        priority: number,
      ) {
        const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
        if (config === null || !config.enabled || config.coordinatorThreadId === null) return;
        const delayMs = priority <= 10 ? 0 : config.inboxCoalesceMs;
        yield* FiberMap.run(scheduledDrains, projectId, { onlyIfMissing: priority > 10 })(
          Effect.gen(function* () {
            if (delayMs > 0) {
              yield* Effect.sleep(Duration.millis(delayMs));
            }
            yield* drainProjectNow(projectId);
          }),
        );
      });

      // Kick off any pending events recovered on startup.
      const pendingProjects = yield* inboxService
        .listProjectsWithPending()
        .pipe(Effect.orElseSucceed(() => []));
      for (const projectId of pendingProjects) {
        yield* scheduleDrain(projectId, 50);
      }

      // 1. Inbox enqueued -> coalesced single-writer wakeup.
      yield* forkParked(
        Stream.runForEach(inboxService.enqueued, ({ projectId, priority }) =>
          scheduleDrain(projectId, priority),
        ).pipe(Effect.ignoreCause),
      );

      // 2. Board events -> Event Inbox.
      yield* forkParked(
        Stream.runForEach(boardService.events, handleBoardEvent).pipe(Effect.ignoreCause),
      );

      // 3. Read-only Orchestrator V2 reactor: worker thread terminal runs -> Event Inbox.
      if (Option.isSome(orchestratorOpt) && Option.isSome(projectionStoreOpt)) {
        const engine = orchestratorOpt.value;
        const projectionStore = projectionStoreOpt.value;
        yield* forkParked(
          Stream.runForEach(engine.streamDomainEvents, (event) => {
            if (event.type !== "run.updated") return Effect.void;
            const status = event.payload.status;
            if (status !== "completed" && status !== "failed") return Effect.void;
            return Effect.gen(function* () {
              const shell = yield* projectionStore
                .getThreadShell(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (shell === null || shell.deletedAt !== null) return;
              const config = yield* configService
                .get(shell.projectId)
                .pipe(Effect.orElseSucceed(() => null));
              if (config === null || !config.enabled) return;
              // Never self-trigger on the Coordinator's own turns.
              if (config.coordinatorThreadId === event.threadId) return;
              yield* inboxService
                .enqueue({
                  projectId: shell.projectId,
                  kind: status === "completed" ? "thread_completed" : "thread_failed",
                  sourceType: "thread",
                  sourceId: event.threadId,
                  dedupeKey: `thread-run:${event.threadId}:${event.payload.id}`,
                  priority: status === "failed" ? 20 : 40,
                  payload: {
                    threadId: event.threadId,
                    threadTitle: shell.title,
                    runId: event.payload.id,
                    status,
                  },
                })
                .pipe(Effect.ignore);
            });
          }).pipe(Effect.ignoreCause),
        );
      }

      // 4. Periodic Timer ticker, Lease expiry sweeper & Outbox digest/quiet-hours flusher.
      yield* forkParked(
        timerService
          .fireDueTimers()
          .pipe(Effect.ignore, Effect.repeat(Schedule.spaced(TIMER_POLL_INTERVAL)), Effect.asVoid),
      );
      yield* forkParked(
        boardService
          .sweepExpiredLeases()
          .pipe(Effect.ignore, Effect.repeat(Schedule.spaced(LEASE_SWEEP_INTERVAL)), Effect.asVoid),
      );
      yield* forkParked(
        outboxService
          .flushPendingDigests()
          .pipe(
            Effect.ignore,
            Effect.repeat(Schedule.spaced(OUTBOX_FLUSH_INTERVAL)),
            Effect.asVoid,
          ),
      );
    },
  );

  return ProjectHubRuntime.of({
    start,
    drainProjectNow,
    sweepOnce,
  });
});

export const layer = Layer.effect(ProjectHubRuntime, make);
