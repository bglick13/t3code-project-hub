import {
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ProjectBoardPeer,
  type ProjectBoardPeerStatus,
  type ProjectBoardTask,
  type ProjectHubConfig,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { parseIsoEpochMs } from "./projectHubUtils.ts";

const MAX_PEER_MENTIONS_PER_POST = 8;
export const MAX_PEER_HOP_DEPTH = 4;
export const MAX_PEER_PAIR_EXCHANGES = 4;
export const MAX_PEER_OUTBOUND_PER_WINDOW = 12;
export const PEER_LOOP_WINDOW_MS = 10 * 60_000;
const DEFAULT_LIST_PEERS_LIMIT = 25;
const MAX_LIST_PEERS_LIMIT = 50;
const MAX_UNCLAIMED_THREAD_SCAN = 20;

export type ThreadManagementPort = ThreadManagementService.ThreadManagementService["Service"];

const isActiveLocalThreadShell = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "projectId" | "deletedAt" | "archivedAt" | "settledOverride" | "settledAt"
  > | null,
  projectId: ProjectId,
): shell is OrchestrationV2ThreadShell =>
  shell !== null &&
  shell.projectId === projectId &&
  shell.deletedAt === null &&
  shell.archivedAt === null &&
  shell.settledOverride !== "settled" &&
  shell.settledAt === null;

const isTaskLeaseActive = (task: ProjectBoardTask, nowMs: number): boolean => {
  if (task.status !== "claimed") return false;
  if (task.leaseExpiresAt === null) return true;
  const expiresMs = parseIsoEpochMs(task.leaseExpiresAt);
  return expiresMs === null || expiresMs > nowMs;
};

export const hasPotentialPeerMentions = (mentions: ReadonlyArray<string>): boolean =>
  mentions.some((token) => {
    const trimmed = token.trim();
    return trimmed.length > 0 && trimmed.toLowerCase() !== "coordinator";
  });

type ParsedTaskMention =
  | { readonly kind: "seq"; readonly seq: number }
  | { readonly kind: "id"; readonly taskId: string };

const parseTaskMentionToken = (rawToken: string): ParsedTaskMention | null => {
  const token = rawToken.trim().replace(/^@/, "");
  if (!token.toLowerCase().startsWith("task:")) return null;
  const rest = token.slice(5).trim();
  if (rest.length === 0) return null;
  const seqMatch = /^#?(\d+)$/.exec(rest);
  if (seqMatch !== null) {
    const seq = Number(seqMatch[1]);
    return Number.isSafeInteger(seq) && seq > 0 ? { kind: "seq", seq } : null;
  }
  return { kind: "id", taskId: rest };
};

const safeGetThreadShell = (
  threadManagement: ThreadManagementPort | null,
  threadId: ThreadId,
): Effect.Effect<OrchestrationV2ThreadShell | null> =>
  threadManagement === null
    ? Effect.succeed(null)
    : Effect.suspend(() => threadManagement.getThreadShell(threadId)).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );

const safeListProjectThreads = (
  threadManagement: ThreadManagementPort | null,
  projectId: ProjectId,
) =>
  threadManagement === null
    ? Effect.succeed(
        [] as ReadonlyArray<{
          readonly id: ThreadId;
          readonly projectId: ProjectId;
          readonly title: string;
          readonly settledOverride: "settled" | "unsettled" | null;
          readonly settledAt: unknown;
        }>,
      )
    : Effect.suspend(() =>
        threadManagement.listProjectThreads({ projectId, includeSubagents: true }),
      ).pipe(Effect.catchCause(() => Effect.succeed([])));

const shellPeerStatus = (shell: OrchestrationV2ThreadShell): ProjectBoardPeerStatus =>
  shell.activeRunId !== null ||
  shell.status === "preparing" ||
  shell.status === "starting" ||
  shell.status === "running" ||
  shell.status === "waiting" ||
  shell.status === "queued"
    ? "active"
    : "idle";

const fallbackPeerTitle = (threadId: ThreadId): string => `Worker ${threadId.slice(0, 8)}`;

const isRemoteEnvironment = (
  targetEnvironmentId: EnvironmentId | null | undefined,
  localEnvironmentId: EnvironmentId | null,
): targetEnvironmentId is EnvironmentId =>
  targetEnvironmentId != null &&
  (localEnvironmentId === null || targetEnvironmentId !== localEnvironmentId);

export interface ResolvedPeerTarget {
  readonly peer: ProjectBoardPeer;
  readonly task: ProjectBoardTask | null;
  readonly shell: OrchestrationV2ThreadShell | null;
}

const buildClaimedTaskMap = (
  tasks: ReadonlyArray<ProjectBoardTask>,
  coordinatorThreadId: ThreadId | null,
  nowMs: number,
): Map<ThreadId, ProjectBoardTask> => {
  const byThread = new Map<ThreadId, ProjectBoardTask>();
  for (const task of tasks) {
    if (!isTaskLeaseActive(task, nowMs)) continue;
    const owner = task.claimedByThreadId;
    if (owner === null || owner === coordinatorThreadId) continue;
    if (!byThread.has(owner)) {
      byThread.set(owner, task);
    }
  }
  return byThread;
};

export const listActiveProjectPeers = Effect.fn("projectHubPeers.listActiveProjectPeers")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly config: ProjectHubConfig | null;
    readonly tasks: ReadonlyArray<ProjectBoardTask>;
    readonly nowMs: number;
    readonly threadManagement: ThreadManagementPort | null;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly excludeThreadId?: ThreadId | null | undefined;
    readonly limit?: number | undefined;
  }): Effect.fn.Return<ReadonlyArray<ProjectBoardPeer>> {
    const coordinatorThreadId = input.config?.coordinatorThreadId ?? null;
    const excludeThreadId = input.excludeThreadId ?? null;
    const limit = Math.max(
      1,
      Math.min(input.limit ?? DEFAULT_LIST_PEERS_LIMIT, MAX_LIST_PEERS_LIMIT),
    );
    const claimedByThread = buildClaimedTaskMap(input.tasks, coordinatorThreadId, input.nowMs);

    const peers: Array<ProjectBoardPeer> = [];
    const seen = new Set<ThreadId>();

    for (const [workerThreadId, task] of claimedByThread) {
      if (workerThreadId === excludeThreadId) continue;
      const targetEnvId = task.targetEnvironmentId ?? null;
      const remote = isRemoteEnvironment(targetEnvId, input.localEnvironmentId);
      const shell = remote
        ? null
        : yield* safeGetThreadShell(input.threadManagement, workerThreadId);

      if (!remote && input.threadManagement !== null) {
        if (!isActiveLocalThreadShell(shell, input.projectId)) {
          continue;
        }
      }

      seen.add(workerThreadId);
      peers.push({
        threadId: workerThreadId,
        title: shell?.title || fallbackPeerTitle(workerThreadId),
        taskId: task.id,
        taskSeq: task.seq,
        taskTitle: task.title,
        linkedBranch: task.linkedBranch ?? shell?.branch ?? null,
        targetEnvironmentId: targetEnvId,
        status: remote ? "remote" : shell !== null ? shellPeerStatus(shell) : "active",
        leaseExpiresAt: task.leaseExpiresAt,
      });
    }

    if (input.threadManagement !== null && peers.length < limit) {
      const listed = yield* safeListProjectThreads(input.threadManagement, input.projectId);
      let scanned = 0;
      for (const entry of listed) {
        if (peers.length >= limit || scanned >= MAX_UNCLAIMED_THREAD_SCAN) break;
        if (entry.projectId !== input.projectId) continue;
        if (
          entry.id === coordinatorThreadId ||
          entry.id === excludeThreadId ||
          seen.has(entry.id)
        ) {
          continue;
        }
        if (entry.settledOverride === "settled" || entry.settledAt !== null) {
          continue;
        }
        scanned += 1;
        const shell = yield* safeGetThreadShell(input.threadManagement, entry.id);
        if (!isActiveLocalThreadShell(shell, input.projectId)) {
          continue;
        }
        seen.add(entry.id);
        peers.push({
          threadId: entry.id,
          title: shell.title || entry.title || fallbackPeerTitle(entry.id),
          taskId: null,
          taskSeq: null,
          taskTitle: null,
          linkedBranch: shell.branch ?? null,
          targetEnvironmentId: null,
          status: shellPeerStatus(shell),
          leaseExpiresAt: null,
        });
      }
    }

    return peers.slice(0, limit);
  },
);

export const resolvePeerMentionTargets = Effect.fn("projectHubPeers.resolvePeerMentionTargets")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly config: ProjectHubConfig | null;
    readonly mentions: ReadonlyArray<string>;
    readonly tasks: ReadonlyArray<ProjectBoardTask>;
    readonly nowMs: number;
    readonly threadManagement: ThreadManagementPort | null;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly authorThreadId?: ThreadId | null | undefined;
    readonly excludeThreadIds?: ReadonlySet<ThreadId> | undefined;
    readonly maxTargets?: number | undefined;
  }): Effect.fn.Return<ReadonlyArray<ResolvedPeerTarget>> {
    const coordinatorThreadId = input.config?.coordinatorThreadId ?? null;
    const authorThreadId = input.authorThreadId ?? null;
    const maxTargets = Math.max(1, input.maxTargets ?? MAX_PEER_MENTIONS_PER_POST);
    const claimedByThread = buildClaimedTaskMap(input.tasks, coordinatorThreadId, input.nowMs);
    const taskBySeq = new Map<number, ProjectBoardTask>();
    const taskById = new Map<string, ProjectBoardTask>();
    for (const task of input.tasks) {
      taskBySeq.set(task.seq, task);
      taskById.set(task.id, task);
    }

    const targets: Array<ResolvedPeerTarget> = [];
    const seen = new Set<ThreadId>();

    for (const raw of input.mentions) {
      if (targets.length >= maxTargets) break;
      const token = raw.trim().replace(/^@/, "");
      if (token.length === 0 || token.toLowerCase() === "coordinator") {
        continue;
      }

      const taskRef = parseTaskMentionToken(token);
      if (taskRef !== null) {
        const task =
          taskRef.kind === "seq" ? taskBySeq.get(taskRef.seq) : taskById.get(taskRef.taskId);
        if (task === undefined || !isTaskLeaseActive(task, input.nowMs)) {
          continue;
        }
        const workerThreadId = task.claimedByThreadId;
        if (
          workerThreadId === null ||
          workerThreadId === coordinatorThreadId ||
          workerThreadId === authorThreadId ||
          input.excludeThreadIds?.has(workerThreadId) ||
          seen.has(workerThreadId)
        ) {
          continue;
        }
        const targetEnvId = task.targetEnvironmentId ?? null;
        const remote = isRemoteEnvironment(targetEnvId, input.localEnvironmentId);
        const shell = remote
          ? null
          : yield* safeGetThreadShell(input.threadManagement, workerThreadId);
        if (
          !remote &&
          input.threadManagement !== null &&
          !isActiveLocalThreadShell(shell, input.projectId)
        ) {
          continue;
        }
        seen.add(workerThreadId);
        targets.push({
          peer: {
            threadId: workerThreadId,
            title: shell?.title || fallbackPeerTitle(workerThreadId),
            taskId: task.id,
            taskSeq: task.seq,
            taskTitle: task.title,
            linkedBranch: task.linkedBranch ?? shell?.branch ?? null,
            targetEnvironmentId: targetEnvId,
            status: remote ? "remote" : shell !== null ? shellPeerStatus(shell) : "active",
            leaseExpiresAt: task.leaseExpiresAt,
          },
          task,
          shell,
        });
        continue;
      }

      const candidateThreadId = token as ThreadId;
      if (
        candidateThreadId === coordinatorThreadId ||
        candidateThreadId === authorThreadId ||
        input.excludeThreadIds?.has(candidateThreadId) ||
        seen.has(candidateThreadId)
      ) {
        continue;
      }

      const claimedTask = claimedByThread.get(candidateThreadId) ?? null;
      const targetEnvId = claimedTask?.targetEnvironmentId ?? null;
      const remote = isRemoteEnvironment(targetEnvId, input.localEnvironmentId);
      if (claimedTask !== null) {
        const shell = remote
          ? null
          : yield* safeGetThreadShell(input.threadManagement, candidateThreadId);
        if (
          !remote &&
          input.threadManagement !== null &&
          !isActiveLocalThreadShell(shell, input.projectId)
        ) {
          continue;
        }
        seen.add(candidateThreadId);
        targets.push({
          peer: {
            threadId: candidateThreadId,
            title: shell?.title || fallbackPeerTitle(candidateThreadId),
            taskId: claimedTask.id,
            taskSeq: claimedTask.seq,
            taskTitle: claimedTask.title,
            linkedBranch: claimedTask.linkedBranch ?? shell?.branch ?? null,
            targetEnvironmentId: targetEnvId,
            status: remote ? "remote" : shell !== null ? shellPeerStatus(shell) : "active",
            leaseExpiresAt: claimedTask.leaseExpiresAt,
          },
          task: claimedTask,
          shell,
        });
        continue;
      }

      if (input.threadManagement !== null) {
        const shell = yield* safeGetThreadShell(input.threadManagement, candidateThreadId);
        if (!isActiveLocalThreadShell(shell, input.projectId)) {
          continue;
        }
        seen.add(candidateThreadId);
        targets.push({
          peer: {
            threadId: candidateThreadId,
            title: shell.title || fallbackPeerTitle(candidateThreadId),
            taskId: null,
            taskSeq: null,
            taskTitle: null,
            linkedBranch: shell.branch ?? null,
            targetEnvironmentId: null,
            status: shellPeerStatus(shell),
            leaseExpiresAt: null,
          },
          task: null,
          shell,
        });
      }
    }

    return targets;
  },
);
