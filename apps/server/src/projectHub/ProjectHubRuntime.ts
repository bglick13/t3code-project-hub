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
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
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
const ROTATION_SWEEP_INTERVAL = Duration.minutes(5);
const ROTATION_RETRY_BASE_MS = 1_000;
const ROTATION_RETRY_MAX_MS = 30_000;
const MAX_BATCH_PROMPT_CHARS = 24_000;
const MAX_BATCH_EVENT_PAYLOAD_CHARS = 1_500;
const MAX_BATCH_SOURCE_ID_CHARS = 120;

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

function formatInboxBatchPrompt(events: ReadonlyArray<ProjectInboxEvent>): {
  readonly prompt: string;
  readonly includedEventIds: ReadonlyArray<string>;
  readonly omittedEventIds: ReadonlyArray<string>;
} {
  const headerLines = [
    "<project_inbox_batch>",
    `You have ${events.length} coalesced project event${events.length === 1 ? "" : "s"} to process:`,
    "",
  ];
  const footerLines = [
    "",
    "Review these updates, update Project Memory / Board / Artifacts as appropriate, dispatch or follow up with worker threads if needed, and call `project_hub` `notify_user` only if the user needs an update (stay silent if nothing needs attention).",
    "</project_inbox_batch>",
  ];
  const header = headerLines.join("\n");
  const footer = footerLines.join("\n");
  const omissionReserveChars = 160;
  const maxBodyChars = Math.max(
    0,
    MAX_BATCH_PROMPT_CHARS - header.length - footer.length - 2 - omissionReserveChars,
  );

  const eventLines: Array<string> = [];
  const includedEventIds: Array<string> = [];
  const omittedEventIds: Array<string> = [];
  let usedChars = 0;

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const safeSourceId =
      event.sourceId && event.sourceId.length > MAX_BATCH_SOURCE_ID_CHARS
        ? `${event.sourceId.slice(0, MAX_BATCH_SOURCE_ID_CHARS - 3)}...`
        : event.sourceId;
    const rawPayload = encodeJson(event.payload);
    const boundedPayload =
      rawPayload.length <= MAX_BATCH_EVENT_PAYLOAD_CHARS
        ? rawPayload
        : `${rawPayload.slice(0, MAX_BATCH_EVENT_PAYLOAD_CHARS - 14)}...[truncated]`;
    const line = `- [${event.kind}] (source=${event.sourceType}${safeSourceId ? `:${safeSourceId}` : ""}, at=${event.createdAt}): ${boundedPayload}`;
    const lineCost = (eventLines.length > 0 ? 1 : 0) + line.length;

    if (usedChars + lineCost <= maxBodyChars) {
      eventLines.push(line);
      usedChars += lineCost;
      includedEventIds.push(event.id);
      continue;
    }

    if (eventLines.length === 0 && maxBodyChars > 20) {
      const clipped = `${line.slice(0, maxBodyChars - 14)}...[truncated]`;
      eventLines.push(clipped);
      includedEventIds.push(event.id);
      for (let j = i + 1; j < events.length; j += 1) {
        omittedEventIds.push(events[j]!.id);
      }
    } else {
      for (let j = i; j < events.length; j += 1) {
        omittedEventIds.push(events[j]!.id);
      }
    }
    break;
  }

  if (omittedEventIds.length > 0) {
    eventLines.push(
      `- ... (${omittedEventIds.length} more lower-priority event${omittedEventIds.length === 1 ? "" : "s"} omitted to stay within batch prompt budget; deferred to next batch)`,
    );
  }

  return {
    prompt: `${header}\n${eventLines.join("\n")}\n${footer}`,
    includedEventIds,
    omittedEventIds,
  };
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
      readonly rotatedProjects: number;
    }>;
  }
>()("t3/projectHub/ProjectHubRuntime") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const boardService = yield* ProjectBoardService.ProjectBoardService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const eventFeeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
  const timerService = yield* ProjectTimerService.ProjectTimerService;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const rotationService =
    yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
  const dispatcher = yield* ProjectHubCoordinatorDispatcher;

  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);

  const wakeTimestamps = new Map<ProjectId, number[]>();
  const rotationRetryAttempts = new Map<ProjectId, number>();
  let activeScheduleDrain:
    | ((
        projectId: ProjectId,
        delayMs: number,
        options?: { readonly onlyIfMissing?: boolean },
      ) => Effect.Effect<void>)
    | null = null;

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

  const scheduleProjectDrain = Effect.fn("ProjectHubRuntime.scheduleProjectDrain")(function* (
    projectId: ProjectId,
    delayMs: number,
    options?: { readonly onlyIfMissing?: boolean },
  ) {
    if (activeScheduleDrain !== null) {
      yield* activeScheduleDrain(projectId, delayMs, options);
    }
  });

  const drainProjectNowInternal = Effect.fn("ProjectHubRuntime.drainProjectNowInternal")(function* (
    projectId: ProjectId,
  ) {
    return yield* rotationService.withProjectLock(
      projectId,
      Effect.gen(function* () {
        const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
        if (config === null || !config.enabled || config.coordinatorThreadId === null) {
          rotationRetryAttempts.delete(projectId);
          return { drained: false, retryDelayMs: null as number | null };
        }
        const pendingCount = yield* inboxService
          .countPending(projectId)
          .pipe(Effect.orElseSucceed(() => 0));
        if (pendingCount === 0) {
          rotationRetryAttempts.delete(projectId);
          return { drained: false, retryDelayMs: null as number | null };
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
          return { drained: false, retryDelayMs: null as number | null };
        }

        // Rotate before claiming pending inbox rows so queued events remain intact and drain into the fresh session.
        const rotationOutcome = yield* rotationService.maybeRotateUnlocked(projectId).pipe(
          Effect.map((result) => ({ ok: true as const, result })),
          Effect.catch((error) =>
            Effect.logWarning("ProjectHub pre-dispatch coordinator rotation failed", {
              projectId,
              error: String(error),
            }).pipe(Effect.as({ ok: false as const })),
          ),
        );
        if (!rotationOutcome.ok) {
          const attempt = (rotationRetryAttempts.get(projectId) ?? 0) + 1;
          rotationRetryAttempts.set(projectId, attempt);
          const retryDelayMs = Math.min(
            ROTATION_RETRY_BASE_MS * 2 ** (attempt - 1),
            ROTATION_RETRY_MAX_MS,
          );
          return { drained: false, retryDelayMs };
        }
        rotationRetryAttempts.delete(projectId);
        if (rotationOutcome.result?.deferred === true) {
          return { drained: false, retryDelayMs: null as number | null };
        }

        const latestConfig = yield* configService
          .get(projectId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          latestConfig === null ||
          !latestConfig.enabled ||
          latestConfig.coordinatorThreadId === null
        ) {
          return { drained: false, retryDelayMs: null as number | null };
        }

        const batch = yield* inboxService
          .claimPendingBatch(projectId)
          .pipe(Effect.orElseSucceed(() => null));
        if (batch === null || batch.events.length === 0) {
          return { drained: false, retryDelayMs: null as number | null };
        }

        const { prompt, includedEventIds, omittedEventIds } = formatInboxBatchPrompt(batch.events);
        const result = yield* dispatcher
          .wakeCoordinator({
            projectId,
            coordinatorThreadId: latestConfig.coordinatorThreadId,
            prompt,
          })
          .pipe(
            Effect.map((ok) => ({ ok: true as const, runId: ok.runId })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

        if (result.ok) {
          recordWake(projectId, yield* nowEpochMs);
          yield* inboxService
            .completeBatch(projectId, batch.batchId, result.runId, {
              includedEventIds,
              omittedEventIds,
            })
            .pipe(Effect.ignore);
          return { drained: true, retryDelayMs: null as number | null };
        }

        yield* Effect.logWarning("ProjectHub coordinator wake failed", {
          projectId,
          batchId: batch.batchId,
          error: String(result.error),
        });
        yield* inboxService.failBatch(projectId, batch.batchId, false).pipe(Effect.ignore);
        return { drained: false, retryDelayMs: null as number | null };
      }),
    );
  });

  const drainProjectNow: ProjectHubRuntime["Service"]["drainProjectNow"] = Effect.fn(
    "ProjectHubRuntime.drainProjectNow",
  )(function* (projectId) {
    const outcome = yield* drainProjectNowInternal(projectId);
    if (outcome.retryDelayMs !== null) {
      yield* scheduleProjectDrain(projectId, outcome.retryDelayMs);
    }
    return outcome.drained;
  });

  const sweepRotationsAndScheduleDrains = Effect.fn(
    "ProjectHubRuntime.sweepRotationsAndScheduleDrains",
  )(function* (overrideNowIso?: string) {
    const rotated = yield* rotationService
      .sweepDueRotations(overrideNowIso)
      .pipe(Effect.orElseSucceed(() => []));
    const pendingProjects = yield* inboxService
      .listProjectsWithPending()
      .pipe(Effect.orElseSucceed(() => []));
    const projectsToCheck = new Set<ProjectId>(pendingProjects);
    for (const entry of rotated) {
      projectsToCheck.add(entry.projectId);
    }
    for (const projectId of projectsToCheck) {
      const pendingCount = yield* inboxService
        .countPending(projectId)
        .pipe(Effect.orElseSucceed(() => 0));
      if (pendingCount > 0) {
        yield* scheduleProjectDrain(projectId, 0);
      }
    }
    return rotated;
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
    const rotated = yield* sweepRotationsAndScheduleDrains(currentIso);
    return {
      firedTimers: fired.length,
      expiredLeases: expired.length,
      flushedOutboxMessages: flushed.deliveredMessages.length,
      rotatedProjects: rotated.length,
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
      const runningDrains = new Set<ProjectId>();
      const pendingFollowUpDelays = new Map<ProjectId, number>();

      const scheduleDrainDelay = Effect.fn("ProjectHubRuntime.scheduleDrainDelay")(function* (
        projectId: ProjectId,
        delayMs: number,
        options?: { readonly onlyIfMissing?: boolean },
      ) {
        const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
        if (config === null || !config.enabled || config.coordinatorThreadId === null) return;
        const clampedDelayMs = Math.max(0, Math.floor(delayMs));
        if (runningDrains.has(projectId)) {
          const existing = pendingFollowUpDelays.get(projectId);
          if (existing === undefined || clampedDelayMs < existing) {
            pendingFollowUpDelays.set(projectId, clampedDelayMs);
          }
          return;
        }
        yield* FiberMap.run(scheduledDrains, projectId, {
          onlyIfMissing: options?.onlyIfMissing === true,
        })(
          Effect.gen(function* () {
            let nextDelayMs: number | null = clampedDelayMs;
            while (nextDelayMs !== null) {
              if (nextDelayMs > 0) {
                yield* Effect.sleep(Duration.millis(nextDelayMs));
              }
              runningDrains.add(projectId);
              const outcome = yield* drainProjectNowInternal(projectId).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    runningDrains.delete(projectId);
                  }),
                ),
              );
              const queuedDelay = pendingFollowUpDelays.get(projectId) ?? null;
              pendingFollowUpDelays.delete(projectId);
              let followUpDelay: number | null = null;
              if (outcome.retryDelayMs !== null && queuedDelay !== null) {
                followUpDelay = Math.min(outcome.retryDelayMs, queuedDelay);
              } else {
                followUpDelay = outcome.retryDelayMs ?? queuedDelay;
              }
              if (outcome.drained) {
                const remaining = yield* inboxService
                  .countPending(projectId)
                  .pipe(Effect.orElseSucceed(() => 0));
                if (remaining > 0) {
                  const latestConfig = yield* configService
                    .get(projectId)
                    .pipe(Effect.orElseSucceed(() => null));
                  if (
                    latestConfig !== null &&
                    latestConfig.enabled &&
                    latestConfig.coordinatorThreadId !== null
                  ) {
                    followUpDelay =
                      followUpDelay === null
                        ? latestConfig.inboxCoalesceMs
                        : Math.min(followUpDelay, latestConfig.inboxCoalesceMs);
                  }
                }
              }
              nextDelayMs = followUpDelay;
            }
          }),
        );
      });

      const scheduleDrainForPriority = Effect.fn("ProjectHubRuntime.scheduleDrainForPriority")(
        function* (projectId: ProjectId, priority: number) {
          const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
          if (config === null || !config.enabled || config.coordinatorThreadId === null) return;
          const delayMs = priority <= 10 ? 0 : config.inboxCoalesceMs;
          yield* scheduleDrainDelay(projectId, delayMs, { onlyIfMissing: priority > 10 });
        },
      );

      activeScheduleDrain = scheduleDrainDelay;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (activeScheduleDrain === scheduleDrainDelay) {
            activeScheduleDrain = null;
          }
        }),
      );

      // Manual coordinator rotations -> drain any held pending inbox events immediately.
      yield* rotationService.onRotationCompleted(({ projectId }) =>
        Effect.gen(function* () {
          const pendingCount = yield* inboxService
            .countPending(projectId)
            .pipe(Effect.orElseSucceed(() => 0));
          if (pendingCount > 0) {
            yield* scheduleDrainDelay(projectId, 0);
          }
        }),
      );

      // Kick off any pending events recovered on startup.
      const pendingProjects = yield* inboxService
        .listProjectsWithPending()
        .pipe(Effect.orElseSucceed(() => []));
      for (const projectId of pendingProjects) {
        yield* scheduleDrainForPriority(projectId, 50);
      }

      // 1. Inbox enqueued -> coalesced single-writer wakeup.
      yield* forkParked(
        Stream.runForEach(inboxService.enqueued, ({ projectId, priority }) =>
          scheduleDrainForPriority(projectId, priority),
        ).pipe(Effect.ignoreCause),
      );

      // 2. Board events -> Event Inbox.
      yield* forkParked(
        Stream.runForEach(boardService.events, handleBoardEvent).pipe(Effect.ignoreCause),
      );

      // 3. Read-only Orchestrator V2 reactor: worker thread terminal runs & PR syncs -> Event Inbox.
      if (Option.isSome(orchestratorOpt) && Option.isSome(projectionStoreOpt)) {
        const engine = orchestratorOpt.value;
        const projectionStore = projectionStoreOpt.value;
        yield* forkParked(
          Stream.runForEach(engine.streamDomainEvents, (event) => {
            if (event.type === "thread.pull-request-synced") {
              return eventFeeders
                .onThreadPullRequestsSynced({
                  projectId: event.payload.projectId,
                  threadId: event.threadId,
                  pullRequests: event.payload.pullRequests ?? [],
                })
                .pipe(Effect.asVoid);
            }
            if (event.type !== "run.updated") return Effect.void;
            const status = event.payload.status;
            if (
              status !== "completed" &&
              status !== "failed" &&
              status !== "cancelled" &&
              status !== "interrupted"
            ) {
              return Effect.void;
            }
            return Effect.gen(function* () {
              const shell = yield* projectionStore
                .getThreadShell(event.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (shell === null || shell.deletedAt !== null) return;
              const config = yield* configService
                .get(shell.projectId)
                .pipe(Effect.orElseSucceed(() => null));
              if (config === null || !config.enabled) return;
              // Never self-trigger on the Coordinator's own turns, but flush deferred/threshold rotations
              // and schedule any pending inbox rows once a turn settles.
              if (config.coordinatorThreadId === event.threadId) {
                const rotated = yield* rotationService
                  .maybeRotateProject(shell.projectId)
                  .pipe(Effect.orElseSucceed(() => null));
                if (rotated?.deferred !== true) {
                  const pendingCount = yield* inboxService
                    .countPending(shell.projectId)
                    .pipe(Effect.orElseSucceed(() => 0));
                  if (pendingCount > 0) {
                    yield* scheduleDrainDelay(shell.projectId, 0);
                  }
                }
                return;
              }
              if (status !== "completed" && status !== "failed") return;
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

      // 4. Periodic Timer ticker, Lease expiry sweeper, Outbox digest/quiet-hours flusher, and Coordinator session rotation check.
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
      yield* forkParked(
        sweepRotationsAndScheduleDrains().pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced(ROTATION_SWEEP_INTERVAL)),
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
