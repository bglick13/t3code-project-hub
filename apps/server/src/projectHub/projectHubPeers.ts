import {
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpThreadReadResult,
  type PeerLink,
  type ProjectBoardPeer,
  type ProjectBoardPeerStatus,
  type ProjectBoardTask,
  type ProjectHubConfig,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { parseIsoEpochMs } from "./projectHubUtils.ts";

const MAX_PEER_MENTIONS_PER_POST = 8;
export const MAX_PEER_HOP_DEPTH = 4;
export const MAX_PEER_PAIR_EXCHANGES = 4;
export const MAX_PEER_OUTBOUND_PER_WINDOW = 12;
export const PEER_LOOP_WINDOW_MS = 10 * 60_000;
export const PEER_DELIVERY_COMMAND_PREFIX = "project-hub:peer-mention:";
export const PEER_DELIVERY_MESSAGE_PREFIX = "project-hub:peer-mention-msg:";
const DEFAULT_LIST_PEERS_LIMIT = 25;
const MAX_LIST_PEERS_LIMIT = 50;
const MAX_UNCLAIMED_THREAD_SCAN = 20;

export type ThreadManagementPort = ThreadManagementService.ThreadManagementService["Service"];

export interface PeerCallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface RemotePeerProbe {
  readonly peerLinks: PeerLinks.PeerLinks["Service"];
  readonly peerMcpClient: PeerMcpClient.PeerMcpClient["Service"];
}

export interface VerifiedRemotePeerThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly status: ProjectBoardPeerStatus;
  readonly delegatedFromEnvironmentId: EnvironmentId | null;
  readonly linkAccess: PeerLink["access"];
}

export const extractBoardMentions = (
  body: string,
  explicit?: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const found = new Set<string>(
    (explicit ?? []).map((m) => m.trim().replace(/^@/, "")).filter(Boolean),
  );
  const pattern = /(?:^|[\s(])@([a-zA-Z0-9._:#%-]+)/g;
  for (const match of body.matchAll(pattern)) {
    const token = match[1]?.replace(/[.:]+$/, "");
    if (token !== undefined && token.length > 0) found.add(token);
  }
  return Array.from(found);
};

const peerMemberKey = (
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId,
  localEnvironmentId: EnvironmentId | null,
): string => `${environmentId ?? localEnvironmentId ?? "local"}\0${threadId}`;

const isSamePeerMember = (
  candidateEnvId: EnvironmentId | null | undefined,
  candidateThreadId: ThreadId,
  otherEnvId: EnvironmentId | null | undefined,
  otherThreadId: ThreadId | null | undefined,
  localEnvironmentId: EnvironmentId | null,
): boolean => {
  if (otherThreadId == null || candidateThreadId !== otherThreadId) return false;
  if (otherEnvId == null) return true;
  const normalizedCandidateEnv = candidateEnvId ?? localEnvironmentId;
  return normalizedCandidateEnv === null || normalizedCandidateEnv === otherEnvId;
};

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

/**
 * Authoritatively checks remote thread state on its owning environment so an active lease alone
 * never exposes or wakes a settled, archived, missing, or cross-project remote thread.
 */
export const verifyRemotePeerThread = Effect.fn("projectHubPeers.verifyRemotePeerThread")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly targetEnvironmentId: EnvironmentId;
    readonly workerThreadId: ThreadId;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly remoteProbe: RemotePeerProbe | null;
    readonly nowMs: number;
  }): Effect.fn.Return<VerifiedRemotePeerThread | null> {
    if (input.remoteProbe === null) {
      return null;
    }
    const linksEnabled = yield* input.remoteProbe.peerLinks.enabled.pipe(
      Effect.catchCause(() => Effect.succeed(false)),
    );
    if (!linksEnabled) {
      return null;
    }
    const linkOpt = yield* input.remoteProbe.peerLinks
      .get(input.targetEnvironmentId)
      .pipe(Effect.catchCause(() => Effect.succeed(Option.none<PeerLink>())));
    if (Option.isNone(linkOpt)) {
      return null;
    }
    const link = linkOpt.value;
    if (DateTime.toEpochMillis(link.expiresAt) <= input.nowMs) {
      return null;
    }

    const readResult = yield* input.remoteProbe.peerMcpClient
      .call({
        environmentId: input.targetEnvironmentId,
        tool: "t3_thread_read",
        arguments: {
          threadId: input.workerThreadId,
          limit: 1,
          runLimit: 1,
        },
        limits: {
          runtimeMode: link.access === "read-only" ? "approval-required" : link.access,
          interactionMode: "default",
        },
        success: OrchestratorMcpThreadReadResult,
      })
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (readResult === null || readResult.thread === undefined) {
      return null;
    }

    const thread = readResult.thread;
    if (
      thread.threadId !== input.workerThreadId ||
      thread.archived ||
      thread.settled ||
      thread.settledAt !== null
    ) {
      return null;
    }
    const delegatedFromEnv = thread.delegatedFrom?.environmentId ?? null;
    const belongsToExpectedProjectOrHub =
      thread.projectId === input.projectId ||
      (input.localEnvironmentId !== null && delegatedFromEnv === input.localEnvironmentId);
    if (!belongsToExpectedProjectOrHub) {
      return null;
    }

    return {
      environmentId: input.targetEnvironmentId,
      threadId: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      branch: thread.branch,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      status: "remote",
      delegatedFromEnvironmentId: delegatedFromEnv,
      linkAccess: link.access,
    };
  },
);

export interface ResolvedPeerTarget {
  readonly peer: ProjectBoardPeer;
  readonly task: ProjectBoardTask | null;
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly remoteThread: VerifiedRemotePeerThread | null;
}

const buildClaimedTaskIndex = (
  tasks: ReadonlyArray<ProjectBoardTask>,
  coordinatorThreadId: ThreadId | null,
  localEnvironmentId: EnvironmentId | null,
  nowMs: number,
): {
  readonly byMember: Map<string, ProjectBoardTask>;
  readonly byThreadId: Map<ThreadId, Array<ProjectBoardTask>>;
} => {
  const byMember = new Map<string, ProjectBoardTask>();
  const byThreadId = new Map<ThreadId, Array<ProjectBoardTask>>();
  for (const task of tasks) {
    if (!isTaskLeaseActive(task, nowMs)) continue;
    const owner = task.claimedByThreadId;
    if (owner === null) continue;
    const remote = isRemoteEnvironment(task.targetEnvironmentId, localEnvironmentId);
    if (!remote && owner === coordinatorThreadId) continue;
    const memberKey = peerMemberKey(task.targetEnvironmentId, owner, localEnvironmentId);
    if (!byMember.has(memberKey)) {
      byMember.set(memberKey, task);
      const list = byThreadId.get(owner);
      if (list === undefined) {
        byThreadId.set(owner, [task]);
      } else {
        list.push(task);
      }
    }
  }
  return { byMember, byThreadId };
};

export const listActiveProjectPeers = Effect.fn("projectHubPeers.listActiveProjectPeers")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly config: ProjectHubConfig | null;
    readonly tasks: ReadonlyArray<ProjectBoardTask>;
    readonly nowMs: number;
    readonly threadManagement: ThreadManagementPort | null;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly remoteProbe?: RemotePeerProbe | null | undefined;
    readonly excludeThreadId?: ThreadId | null | undefined;
    readonly excludeEnvironmentId?: EnvironmentId | null | undefined;
    readonly limit?: number | undefined;
  }): Effect.fn.Return<ReadonlyArray<ProjectBoardPeer>> {
    const coordinatorThreadId = input.config?.coordinatorThreadId ?? null;
    const excludeThreadId = input.excludeThreadId ?? null;
    const excludeEnvironmentId = input.excludeEnvironmentId ?? null;
    const remoteProbe = input.remoteProbe ?? null;
    const limit = Math.max(
      1,
      Math.min(input.limit ?? DEFAULT_LIST_PEERS_LIMIT, MAX_LIST_PEERS_LIMIT),
    );
    const { byMember } = buildClaimedTaskIndex(
      input.tasks,
      coordinatorThreadId,
      input.localEnvironmentId,
      input.nowMs,
    );

    const peers: Array<ProjectBoardPeer> = [];
    const seen = new Set<string>();

    for (const [memberKey, task] of byMember) {
      const workerThreadId = task.claimedByThreadId!;
      const targetEnvId = task.targetEnvironmentId ?? null;
      if (
        isSamePeerMember(
          targetEnvId,
          workerThreadId,
          excludeEnvironmentId,
          excludeThreadId,
          input.localEnvironmentId,
        )
      ) {
        continue;
      }
      const remote = isRemoteEnvironment(targetEnvId, input.localEnvironmentId);
      if (remote) {
        const verified = yield* verifyRemotePeerThread({
          projectId: input.projectId,
          targetEnvironmentId: targetEnvId,
          workerThreadId,
          localEnvironmentId: input.localEnvironmentId,
          remoteProbe,
          nowMs: input.nowMs,
        });
        if (verified === null) {
          continue;
        }
        seen.add(memberKey);
        peers.push({
          threadId: workerThreadId,
          title: verified.title || fallbackPeerTitle(workerThreadId),
          taskId: task.id,
          taskSeq: task.seq,
          taskTitle: task.title,
          linkedBranch: task.linkedBranch ?? verified.branch ?? null,
          targetEnvironmentId: targetEnvId,
          status: "remote",
          leaseExpiresAt: task.leaseExpiresAt,
        });
        continue;
      }

      const shell = yield* safeGetThreadShell(input.threadManagement, workerThreadId);
      if (input.threadManagement !== null && !isActiveLocalThreadShell(shell, input.projectId)) {
        continue;
      }

      seen.add(memberKey);
      peers.push({
        threadId: workerThreadId,
        title: shell?.title || fallbackPeerTitle(workerThreadId),
        taskId: task.id,
        taskSeq: task.seq,
        taskTitle: task.title,
        linkedBranch: task.linkedBranch ?? shell?.branch ?? null,
        targetEnvironmentId: targetEnvId,
        status: shell !== null ? shellPeerStatus(shell) : "active",
        leaseExpiresAt: task.leaseExpiresAt,
      });
    }

    if (input.threadManagement !== null && peers.length < limit) {
      const listed = yield* safeListProjectThreads(input.threadManagement, input.projectId);
      let scanned = 0;
      for (const entry of listed) {
        if (peers.length >= limit || scanned >= MAX_UNCLAIMED_THREAD_SCAN) break;
        if (entry.projectId !== input.projectId) continue;
        const localMemberKey = peerMemberKey(null, entry.id, input.localEnvironmentId);
        if (
          entry.id === coordinatorThreadId ||
          isSamePeerMember(
            null,
            entry.id,
            excludeEnvironmentId,
            excludeThreadId,
            input.localEnvironmentId,
          ) ||
          seen.has(localMemberKey)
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
        seen.add(localMemberKey);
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
    readonly remoteProbe?: RemotePeerProbe | null | undefined;
    readonly authorThreadId?: ThreadId | null | undefined;
    readonly authorEnvironmentId?: EnvironmentId | null | undefined;
    readonly excludeThreadIds?: ReadonlySet<ThreadId> | undefined;
    readonly maxTargets?: number | undefined;
  }): Effect.fn.Return<ReadonlyArray<ResolvedPeerTarget>> {
    const coordinatorThreadId = input.config?.coordinatorThreadId ?? null;
    const authorThreadId = input.authorThreadId ?? null;
    const authorEnvironmentId = input.authorEnvironmentId ?? null;
    const remoteProbe = input.remoteProbe ?? null;
    const maxTargets = Math.max(1, input.maxTargets ?? MAX_PEER_MENTIONS_PER_POST);
    const { byThreadId: claimedByThreadId } = buildClaimedTaskIndex(
      input.tasks,
      coordinatorThreadId,
      input.localEnvironmentId,
      input.nowMs,
    );
    const taskBySeq = new Map<number, ProjectBoardTask>();
    const taskById = new Map<string, ProjectBoardTask>();
    for (const task of input.tasks) {
      taskBySeq.set(task.seq, task);
      taskById.set(task.id, task);
    }

    const targets: Array<ResolvedPeerTarget> = [];
    const seen = new Set<string>();

    const tryPushClaimedTaskTarget = Effect.fn(
      "projectHubPeers.resolvePeerMentionTargets.tryPushClaimedTaskTarget",
    )(function* (task: ProjectBoardTask) {
      const workerThreadId = task.claimedByThreadId;
      if (workerThreadId === null) return false;
      const targetEnvId = task.targetEnvironmentId ?? null;
      const remote = isRemoteEnvironment(targetEnvId, input.localEnvironmentId);
      const memberKey = peerMemberKey(targetEnvId, workerThreadId, input.localEnvironmentId);
      if (
        (!remote && workerThreadId === coordinatorThreadId) ||
        isSamePeerMember(
          targetEnvId,
          workerThreadId,
          authorEnvironmentId,
          authorThreadId,
          input.localEnvironmentId,
        ) ||
        input.excludeThreadIds?.has(workerThreadId) ||
        seen.has(memberKey)
      ) {
        return false;
      }

      if (remote) {
        const verified = yield* verifyRemotePeerThread({
          projectId: input.projectId,
          targetEnvironmentId: targetEnvId,
          workerThreadId,
          localEnvironmentId: input.localEnvironmentId,
          remoteProbe,
          nowMs: input.nowMs,
        });
        if (verified === null) {
          return false;
        }
        seen.add(memberKey);
        targets.push({
          peer: {
            threadId: workerThreadId,
            title: verified.title || fallbackPeerTitle(workerThreadId),
            taskId: task.id,
            taskSeq: task.seq,
            taskTitle: task.title,
            linkedBranch: task.linkedBranch ?? verified.branch ?? null,
            targetEnvironmentId: targetEnvId,
            status: "remote",
            leaseExpiresAt: task.leaseExpiresAt,
          },
          task,
          shell: null,
          remoteThread: verified,
        });
        return true;
      }

      const shell = yield* safeGetThreadShell(input.threadManagement, workerThreadId);
      if (input.threadManagement !== null && !isActiveLocalThreadShell(shell, input.projectId)) {
        return false;
      }
      seen.add(memberKey);
      targets.push({
        peer: {
          threadId: workerThreadId,
          title: shell?.title || fallbackPeerTitle(workerThreadId),
          taskId: task.id,
          taskSeq: task.seq,
          taskTitle: task.title,
          linkedBranch: task.linkedBranch ?? shell?.branch ?? null,
          targetEnvironmentId: targetEnvId,
          status: shell !== null ? shellPeerStatus(shell) : "active",
          leaseExpiresAt: task.leaseExpiresAt,
        },
        task,
        shell,
        remoteThread: null,
      });
      return true;
    });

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
        yield* tryPushClaimedTaskTarget(task);
        continue;
      }

      const candidateThreadId = token as ThreadId;
      const claimedTasks = claimedByThreadId.get(candidateThreadId);
      if (claimedTasks !== undefined && claimedTasks.length > 0) {
        for (const claimedTask of claimedTasks) {
          if (targets.length >= maxTargets) break;
          yield* tryPushClaimedTaskTarget(claimedTask);
        }
        continue;
      }

      const localMemberKey = peerMemberKey(null, candidateThreadId, input.localEnvironmentId);
      if (
        candidateThreadId === coordinatorThreadId ||
        isSamePeerMember(
          null,
          candidateThreadId,
          authorEnvironmentId,
          authorThreadId,
          input.localEnvironmentId,
        ) ||
        input.excludeThreadIds?.has(candidateThreadId) ||
        seen.has(localMemberKey)
      ) {
        continue;
      }

      if (input.threadManagement !== null) {
        const shell = yield* safeGetThreadShell(input.threadManagement, candidateThreadId);
        if (!isActiveLocalThreadShell(shell, input.projectId)) {
          continue;
        }
        seen.add(localMemberKey);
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
          remoteThread: null,
        });
      }
    }

    return targets;
  },
);
