import type { EnvironmentId, ProjectId, ProjectOutboxMessage, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import { isCoordinatorFailureAlert } from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

/** Coalesces a burst of Hub writes and run events into one reconcile. */
const DEBOUNCE = "2 seconds";
/** While unlinked or after a failed publish; matches the relay's own unlinked retry ceiling. */
const RETRY = "60 seconds";
const HEADLINE_MAX_LENGTH = 120;

export class CoordinatorAwarenessPublisher extends Context.Service<
  CoordinatorAwarenessPublisher,
  {
    /** Publishes every Hub project's Coordinator row whose state changed. True when nothing is left to retry. */
    readonly reconcile: Effect.Effect<boolean>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/projectHub/CoordinatorAwarenessPublisher") {}

const clipHeadline = (text: string, fallback: string): string => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.length <= HEADLINE_MAX_LENGTH
    ? trimmed
    : `${trimmed.slice(0, HEADLINE_MAX_LENGTH - 1).trimEnd()}…`;
};

const outboxTime = (message: ProjectOutboxMessage): string =>
  message.deliveredAt ?? message.createdAt;

/**
 * The Coordinator's relay row. Unread failure alerts outrank unread attention and urgent items,
 * which outrank the thread's own run state; digest and silent items are never passed in.
 */
function resolveCoordinatorAwarenessState(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly thread: AgentAwarenessThread;
  readonly unread: ReadonlyArray<ProjectOutboxMessage>;
}): { readonly state: RelayAgentActivityState; readonly identity: string } {
  const { environmentId, projectId, projectTitle, thread, unread } = input;
  const failure = unread.find(isCoordinatorFailureAlert);
  const attention =
    unread.find((message) => (message.options?.length ?? 0) > 0 && message.answer == null) ??
    unread[0];
  const run = projectThreadAwarenessV2({ environmentId, project: { title: projectTitle }, thread });
  const driver = failure ?? attention;
  const [phase, headline]: [RelayAgentActivityState["phase"], string] =
    failure !== undefined
      ? ["failed", clipHeadline(failure.title, "Coordinator failed")]
      : attention !== undefined
        ? ["waiting_for_input", clipHeadline(attention.title, "Coordinator needs you")]
        : run?.phase === "waiting_for_input" || run?.phase === "waiting_for_approval"
          ? [run.phase, run.headline]
          : run?.phase === "starting" || run?.phase === "running"
            ? ["running", "Coordinator is working"]
            : // A failed run is reported by its failure alert, so reading that alert clears it.
              ["completed", "Coordinator is idle"];
  const state: RelayAgentActivityState = {
    environmentId,
    threadId: thread.id,
    projectTitle,
    threadTitle: `Coordinator · ${projectTitle}`,
    phase,
    headline,
    modelTitle: thread.modelSelection.model,
    updatedAt: driver !== undefined ? outboxTime(driver) : DateTime.formatIso(thread.updatedAt),
    deepLink: `/project-hub/${encodeURIComponent(environmentId)}/${encodeURIComponent(projectId)}/overview`,
  };
  const { updatedAt: _updatedAt, ...meaningful } = state;
  return { state, identity: JSON.stringify([meaningful, driver?.id ?? null]) };
}

interface PublishedRow {
  readonly threadId: ThreadId;
  /** Null while the claim has not reached the relay yet. */
  readonly identity: string | null;
}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const relay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
  const rows = new Map<ProjectId, PublishedRow>();
  const wake = yield* Queue.dropping<void>(1);

  const desiredRow = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    const thread = (yield* threads.getAgentAwarenessSnapshot(threadId)).threads[0];
    if (thread === undefined || thread.archivedAt !== null) return null;
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return null;
    return resolveCoordinatorAwarenessState({
      environmentId,
      projectId,
      projectTitle: project.value.title,
      thread,
      unread: yield* outbox.listUnreadAttention(projectId),
    });
  });

  // Serialized by the single loop fiber in `start`; tests call it directly.
  const reconcileRows = Effect.fn("CoordinatorAwarenessPublisher.reconcile")(
    function* () {
      const environmentId = yield* serverEnvironment.getEnvironmentId;
      const configs = yield* configService.listEnabledConfigs();
      let settled = true;
      const desired = new Map<
        ProjectId,
        {
          readonly threadId: ThreadId;
          readonly state: RelayAgentActivityState;
          readonly identity: string;
        }
      >();
      // A project whose read failed keeps its published row until a read succeeds.
      const failedReads = new Set<ProjectId>();
      for (const config of configs) {
        if (config.coordinatorThreadId === null) continue;
        const threadId = config.coordinatorThreadId;
        const row = yield* desiredRow(environmentId, config.projectId, threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("coordinator awareness read failed", {
              projectId: config.projectId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (row === undefined) {
          settled = false;
          failedReads.add(config.projectId);
        } else if (row !== null) {
          desired.set(config.projectId, { threadId, ...row });
        }
      }
      for (const [projectId, current] of rows) {
        if (failedReads.has(projectId)) continue;
        const next = desired.get(projectId);
        if (next !== undefined && next.threadId === current.threadId) continue;
        yield* relay.publishState(current.threadId, null);
        rows.delete(projectId);
      }
      for (const [projectId, next] of desired) {
        if (rows.get(projectId)?.identity === next.identity) continue;
        const delivered = yield* relay.publishState(next.threadId, next.state);
        rows.set(projectId, {
          threadId: next.threadId,
          identity: delivered ? next.identity : null,
        });
        if (!delivered) settled = false;
      }
      return settled;
    },
    Effect.orElseSucceed(() => false),
  );
  const reconcile = reconcileRows();

  const start: CoordinatorAwarenessPublisher["Service"]["start"] = Effect.fn(
    "CoordinatorAwarenessPublisher.start",
  )(function* () {
    const isCoordinator = (threadId: ThreadId) =>
      [...rows.values()].some((row) => row.threadId === threadId);
    const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
    yield* forkParked(
      Stream.runForEach(configService.changes, (change) =>
        change.area === "config" || change.area === "outbox" || change.area === "inbox"
          ? signal
          : Effect.void,
      ),
    );
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        AgentAwarenessRelay.shouldPublishAgentAwarenessEvent(event) && isCoordinator(event.threadId)
          ? signal
          : Effect.void,
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        // The first pass claims each Coordinator before the relay's startup catch-up projects it.
        let settled = yield* reconcile;
        while (true) {
          if (settled) yield* Queue.take(wake);
          else yield* Effect.race(Queue.take(wake), Effect.sleep(RETRY));
          yield* Effect.sleep(DEBOUNCE);
          yield* Queue.poll(wake);
          settled = yield* reconcile;
        }
      }),
    );
  });

  return CoordinatorAwarenessPublisher.of({ reconcile, start });
});

export const layer = Layer.effect(CoordinatorAwarenessPublisher, make);
