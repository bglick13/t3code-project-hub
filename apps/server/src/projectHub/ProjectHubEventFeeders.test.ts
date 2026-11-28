// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  RunId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  SecretRequestError,
  ThreadId,
  type PullRequestCheck,
  type PullRequestComment,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const makeTestEnv = (
  suffix: string,
  dispatchedPrompts?: Array<{ projectId: string; prompt: string }>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(
        NodeOS.tmpdir(),
        `t3-project-hub-feeders-${suffix}-${NodeCrypto.randomUUID()}`,
      );
      const dispatcher =
        dispatchedPrompts === undefined
          ? undefined
          : Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
              wakeCoordinator: ({ projectId, prompt }) =>
                Effect.sync(() => {
                  dispatchedPrompts.push({ projectId, prompt });
                  return { runId: RunId.make(`run-${dispatchedPrompts.length}`) };
                }),
            });
      return ProjectHubLayer.layerTest(rootDir, dispatcher);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const SAMPLE_LINK = {
  host: "github.com",
  repository: "acme/t3code",
  number: 42,
  url: "https://github.com/acme/t3code/pull/42",
} as const;

const SAMPLE_DETAIL = {
  title: "Add Project Hub feeders",
  state: "open" as const,
  baseBranch: "main",
  headBranch: "feat/feeders",
  headSha: "abc1234567890",
  isDraft: false,
  mergeability: "mergeable" as const,
  rebaseRequired: false,
};

const failedCheck = (name: string): PullRequestCheck => ({
  name,
  status: "failure",
  description: "Test suite failed",
  url: `https://github.com/acme/t3code/actions/runs/100/job/${name}`,
  required: true,
});

const reviewComment = (input: {
  readonly id: string;
  readonly author: string;
  readonly reviewState: string | null;
  readonly body: string;
}): PullRequestComment => ({
  id: input.id,
  kind: "review",
  author: { login: input.author, name: null, avatarUrl: null },
  body: input.body,
  createdAt: "2026-11-27T12:00:00.000Z",
  url: `https://github.com/acme/t3code/pull/42#pullrequestreview-${input.id}`,
  path: "apps/server/src/projectHub/ProjectHubEventFeeders.ts",
  reviewState: input.reviewState,
});

it.effect("PR watch transitions: enqueues checks/review/merge events and deduplicates polls", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;
    const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
    const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

    const projectId = ProjectId.make("proj-pr-feed");
    const threadId = ThreadId.make("thread-worker-1");
    const coordinatorThreadId = ThreadId.make("thread-coord-pr");
    yield* hub.enable({ projectId, goal: "Ship PR feeders", createCoordinatorThread: false });
    yield* config.updateExisting({ projectId, coordinatorThreadId });

    // 1. Failed checks transition enqueues one high-priority event.
    const firstFail = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: SAMPLE_DETAIL,
      changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
      nextWatch: {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(firstFail.enqueued).toBe(true);
    expect(firstFail.reason).toBe("enqueued");

    // Identical poll while still pending is deduplicated.
    const dupFailPending = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: SAMPLE_DETAIL,
      changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
      nextWatch: {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(dupFailPending.enqueued).toBe(false);
    expect(dupFailPending.reason).toBe("deduplicated");
    expect(yield* inbox.countPending(projectId)).toBe(1);

    // Drain batch -> status becomes 'completed'. Re-polling the SAME failure must NOT re-enqueue!
    expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
    expect(yield* inbox.countPending(projectId)).toBe(0);

    const dupFailAfterDrain = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: SAMPLE_DETAIL,
      changes: [{ kind: "checks-failed", failed: [failedCheck("unit-tests")] }],
      nextWatch: {
        headSha: "abc1234567890",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(dupFailAfterDrain.enqueued).toBe(false);
    expect(dupFailAfterDrain.reason).toBe("deduplicated");
    expect(yield* inbox.countPending(projectId)).toBe(0);

    // 2. New commit pushes and checks pass + reviewer requests changes -> new dedupe keys enqueue.
    const checksPassed = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: { ...SAMPLE_DETAIL, headSha: "def9876543210" },
      changes: [{ kind: "checks-passed", count: 4, required: true }],
      nextWatch: {
        headSha: "def9876543210",
        remarksThrough: "2026-11-27T12:00:00.000Z",
        remarkIds: [],
      },
    });
    expect(checksPassed.enqueued).toBe(true);

    const reviewFeedback = yield* feeders.onPullRequestWatchTransition({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: { ...SAMPLE_DETAIL, headSha: "def9876543210" },
      changes: [
        {
          kind: "remarks",
          remarks: [
            reviewComment({
              id: "rev-1",
              author: "alice",
              reviewState: "CHANGES_REQUESTED",
              body: "Please strip Bearer ghp_123456789012345678901234567890123456 before enqueue.",
            }),
          ],
        },
      ],
      nextWatch: {
        headSha: "def9876543210",
        remarksThrough: "2026-11-27T12:05:00.000Z",
        remarkIds: ["rev-1"],
      },
    });
    expect(reviewFeedback.enqueued).toBe(true);

    // 3. Snapshot sync reports approved + merge-ready on watched PR.
    const syncedLink: ThreadPullRequestLink = {
      ...SAMPLE_LINK,
      source: "created",
      linkedAt: "2026-11-27T11:00:00.000Z",
      stack: null,
      watch: {
        startedAt: "2026-11-27T11:00:00.000Z",
        headSha: "def9876543210",
        failedChecks: [],
        passed: true,
        passedChecks: ["unit-tests"],
        remarksThrough: "2026-11-27T12:05:00.000Z",
        remarkIds: ["rev-1"],
        conflicting: false,
        wakes: 0,
      },
      snapshot: {
        state: "open",
        title: SAMPLE_DETAIL.title,
        headBranch: SAMPLE_DETAIL.headBranch,
        baseBranch: SAMPLE_DETAIL.baseBranch,
        isDraft: false,
        updatedAt: "2026-11-27T12:10:00.000Z",
        syncedAt: "2026-11-27T12:10:00.000Z",
        reviewDecision: "approved",
        checksState: "passing",
        mergeability: "mergeable",
        rebaseRequired: false,
      },
    };
    const syncedResults = yield* feeders.onThreadPullRequestsSynced({
      projectId,
      threadId,
      pullRequests: [syncedLink],
    });
    expect(syncedResults).toHaveLength(1);
    expect(syncedResults[0]?.enqueued).toBe(true);

    // Repeating identical sync produces deduplicated result.
    const syncedDup = yield* feeders.onThreadPullRequestsSynced({
      projectId,
      threadId,
      pullRequests: [syncedLink],
    });
    expect(syncedDup[0]?.enqueued).toBe(false);
    expect(syncedDup[0]?.reason).toBe("deduplicated");

    // 4. PR merged reported by PullRequestWatchReactor AND PullRequestSyncReactor deduplicates to ONE.
    const mergedFromWatch = yield* feeders.onPullRequestEnded({
      projectId,
      threadId,
      link: SAMPLE_LINK,
      detail: {
        state: "merged",
        baseBranch: "main",
        mergeCommitSha: "999aaa888bbb",
        mergedBy: { login: "alice", name: null, avatarUrl: null },
      },
    });
    expect(mergedFromWatch.enqueued).toBe(true);

    const mergedFromSync = yield* feeders.onThreadPullRequestsSynced({
      projectId,
      threadId,
      pullRequests: [
        {
          ...syncedLink,
          snapshot: { ...syncedLink.snapshot!, state: "merged" },
        },
      ],
    });
    expect(mergedFromSync[0]?.enqueued).toBe(false);
    expect(mergedFromSync[0]?.reason).toBe("deduplicated");

    const recent = yield* inbox.listRecent(projectId, 20);
    expect(recent.every((event) => event.kind === "pr_status_changed")).toBe(true);
    const reviewEvent = recent.find((event) =>
      JSON.stringify(event.payload).includes("changes_requested"),
    );
    expect(reviewEvent).toBeDefined();
    // Inline token in PR remark snippet was scrubbed.
    expect(JSON.stringify(reviewEvent!.payload)).not.toContain(
      "ghp_123456789012345678901234567890123456",
    );

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("pr-transitions"))),
);

it.effect("webhook feeder: enqueues verified deliveries, deduplicates, and strips secrets", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;
    const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

    const projectId = ProjectId.make("proj-webhook");
    const taskId = ScheduledTaskId.make("scheduled-task:gh-ci");
    yield* hub.enable({ projectId, goal: "React to webhooks", createCoordinatorThread: false });

    const secretToken = "ghp_SuperSecretTokenValue1234567890abcdef";
    const hmacSig = "sha256=deadbeefcafebabe1234567890";
    const apiKey = "sk-ant-secret-key-9876543210abcdef";

    const first = yield* feeders.onWebhookDelivery({
      projectId,
      taskId,
      taskTitle: "GitHub CI Hook",
      deliveryId: "delivery:1",
      receivedAt: "2026-11-27T12:00:00.000Z",
      signatureVerified: true,
      request: {
        method: "POST",
        path: `/api/hooks/${taskId}/url-secret-token-should-strip`,
        query: "env=prod&api_key=query-secret-123&token=query-token-456",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "gh-deliv-999",
          "x-hub-signature-256": hmacSig,
          authorization: `Bearer ${secretToken}`,
          "x-t3-relay-signature": "relay-sig-secret",
          cookie: "session=super-secret-cookie",
        },
        bodyText: JSON.stringify({
          action: "completed",
          workflow_run: {
            id: 555,
            conclusion: "failure",
            head_branch: "feat/project-hub",
          },
          api_key: apiKey,
          nested: {
            client_secret: "nested-secret-xyz",
            note: `Authorization Bearer ${secretToken} failed`,
          },
        }),
      },
    });
    expect(first.enqueued).toBe(true);
    expect(first.dedupeKey).toBe(`webhook:${taskId}:event:gh-deliv-999`);

    // Replay with the same GitHub delivery header (even with a new internal deliveryId) is deduplicated.
    const replay = yield* feeders.onWebhookDelivery({
      projectId,
      taskId,
      taskTitle: "GitHub CI Hook",
      deliveryId: "delivery:2",
      receivedAt: "2026-11-27T12:00:05.000Z",
      signatureVerified: true,
      request: {
        method: "POST",
        path: `/api/hooks/${taskId}`,
        query: "",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "gh-deliv-999",
        },
        bodyText: JSON.stringify({ action: "completed" }),
      },
    });
    expect(replay.enqueued).toBe(false);
    expect(replay.reason).toBe("deduplicated");

    // Relay delivery uses relayDeliveryId for dedupe.
    const relayFirst = yield* feeders.onWebhookDelivery({
      projectId,
      taskId,
      taskTitle: "GitHub CI Hook",
      deliveryId: "delivery:relay:r-100",
      relayDeliveryId: "r-100",
      receivedAt: "2026-11-27T12:01:00.000Z",
      signatureVerified: true,
      request: {
        method: "POST",
        path: `/api/hooks/${taskId}`,
        query: "",
        headers: { "content-type": "application/json", "x-github-event": "push" },
        bodyText: JSON.stringify({ ref: "refs/heads/main" }),
      },
    });
    expect(relayFirst.enqueued).toBe(true);
    expect(relayFirst.dedupeKey).toBe(`webhook:${taskId}:relay:r-100`);

    const relayDup = yield* feeders.onWebhookDelivery({
      projectId,
      taskId,
      taskTitle: "GitHub CI Hook",
      deliveryId: "delivery:relay:r-100",
      relayDeliveryId: "r-100",
      receivedAt: "2026-11-27T12:01:02.000Z",
      signatureVerified: true,
      request: {
        method: "POST",
        path: `/api/hooks/${taskId}`,
        query: "",
        headers: { "content-type": "application/json", "x-github-event": "push" },
        bodyText: JSON.stringify({ ref: "refs/heads/main" }),
      },
    });
    expect(relayDup.enqueued).toBe(false);
    expect(relayDup.reason).toBe("deduplicated");

    const recent = yield* inbox.listRecent(projectId, 10);
    expect(recent).toHaveLength(2);
    const firstEvent = recent.find((e) => e.sourceId === "delivery:1")!;
    expect(firstEvent.kind).toBe("webhook_received");
    expect(firstEvent.sourceType).toBe("webhook");

    const serialized = JSON.stringify(firstEvent.payload);
    // Verify ZERO raw secrets leaked anywhere in the payload!
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain(hmacSig);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain("url-secret-token-should-strip");
    expect(serialized).not.toContain("query-secret-123");
    expect(serialized).not.toContain("query-token-456");
    expect(serialized).not.toContain("relay-sig-secret");
    expect(serialized).not.toContain("super-secret-cookie");
    expect(serialized).not.toContain("nested-secret-xyz");
    // Useful non-secret metadata IS preserved!
    expect(serialized).toContain("workflow_run.completed");
    expect(serialized).toContain("feat/project-hub");
    expect(serialized).toContain("env=prod");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("webhook-secrets"))),
);

it.effect(
  "non-Hub project isolation: zero events enqueued for unconfigured or disabled projects",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;

      const unconfiguredId = ProjectId.make("proj-no-hub");
      const disabledId = ProjectId.make("proj-disabled-hub");
      yield* hub.enable({ projectId: disabledId, createCoordinatorThread: false });
      yield* config.updateExisting({ projectId: disabledId, enabled: false });

      for (const projectId of [unconfiguredId, disabledId]) {
        const prWatch = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("thread-1"),
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("lint")] }],
          nextWatch: {
            headSha: "abc1234",
            remarksThrough: "2026-11-27T12:00:00.000Z",
            remarkIds: [],
          },
        });
        expect(prWatch).toEqual({ enqueued: false, reason: "not_enabled" });

        const prEnded = yield* feeders.onPullRequestEnded({
          projectId,
          threadId: ThreadId.make("thread-1"),
          link: SAMPLE_LINK,
          detail: { state: "merged", baseBranch: "main" },
        });
        expect(prEnded).toEqual({ enqueued: false, reason: "not_enabled" });

        const webhook = yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:1"),
          taskTitle: "Hook",
          deliveryId: "delivery:1",
          receivedAt: "2026-11-27T12:00:00.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/scheduled-task:1",
            query: "",
            headers: {},
            bodyText: "{}",
          },
        });
        expect(webhook).toEqual({ enqueued: false, reason: "not_enabled" });

        const scheduled = yield* feeders.onScheduledTaskCompleted({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:2"),
          taskTitle: "Nightly check",
          trigger: "scheduled",
          startedAt: "2026-11-27T00:00:00.000Z",
          status: "succeeded",
          threadId: ThreadId.make("thread-2"),
        });
        expect(scheduled).toEqual({ enqueued: false, reason: "not_enabled" });

        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(yield* inbox.listRecent(projectId, 10)).toHaveLength(0);
      }

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("non-hub-isolation"))),
);

it.effect(
  "end-to-end coalesced Coordinator wakeup across PR, webhook, and scheduled task feeders",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const env = makeTestEnv("coalesced-wakeup", dispatched);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-e2e");
        const coordinatorThreadId = ThreadId.make("thread-coord-e2e");
        yield* hub.enable({
          projectId,
          goal: "Ship cleanly with automated feeders",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({ projectId, coordinatorThreadId });

        // Enqueue PR failure, verified webhook, and scheduled task completion.
        yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("worker-pr"),
          link: SAMPLE_LINK,
          detail: SAMPLE_DETAIL,
          changes: [{ kind: "checks-failed", failed: [failedCheck("typecheck")] }],
          nextWatch: {
            headSha: "111222333",
            remarksThrough: "2026-11-27T12:00:00.000Z",
            remarkIds: [],
          },
        });
        yield* feeders.onWebhookDelivery({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:deploy"),
          taskTitle: "Deploy notifier",
          deliveryId: "delivery:deploy-1",
          receivedAt: "2026-11-27T12:00:01.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/scheduled-task:deploy",
            query: "",
            headers: { "content-type": "application/json", "x-event-type": "deployment" },
            bodyText: JSON.stringify({ status: "failed", release: "v1.2.3" }),
          },
        });
        yield* feeders.onScheduledTaskCompleted({
          projectId,
          taskId: ScheduledTaskId.make("scheduled-task:nightly"),
          taskTitle: "Nightly audit",
          trigger: "scheduled",
          startedAt: "2026-11-27T12:00:02.000Z",
          status: "succeeded",
          threadId: ThreadId.make("worker-nightly"),
        });

        expect(yield* inbox.countPending(projectId)).toBe(3);

        // Single-writer drain coalesces all 3 events into ONE Coordinator wakeup.
        const drained = yield* runtime.drainProjectNow(projectId);
        expect(drained).toBe(true);
        expect(dispatched).toHaveLength(1);
        const prompt = dispatched[0]!.prompt;
        expect(prompt).toContain("3 coalesced project events");
        expect(prompt).toContain("[pr_status_changed]");
        expect(prompt).toContain("typecheck");
        expect(prompt).toContain("[webhook_received]");
        expect(prompt).toContain("v1.2.3");
        expect(prompt).toContain("[timer_fired]");
        expect(prompt).toContain("Nightly audit");
        expect(yield* inbox.countPending(projectId)).toBe(0);

        // Re-draining with nothing pending does not wake Coordinator again.
        expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
        expect(dispatched).toHaveLength(1);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect(
  "ScheduledTaskService bridge: feeds verified HMAC relay webhooks to Hub inbox and skips invalid/non-Hub",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<{ projectId: string; prompt: string }> = [];
      const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
      const hubLayer = makeTestEnv("scheduled-task-bridge", dispatched);
      const scheduledTaskDeps = Layer.mergeAll(
        SqlitePersistence.layerMemory,
        NodePlatformCrypto.layer,
        NodePlatformCrypto.layerDigest,
        NodePlatformCrypto.layerMac,
        Scheduler.layer,
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Queue.offer(launches, input).pipe(
              Effect.as({ threadId: ThreadId.make("thread-hook-1"), resumed: false } as never),
            ),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        }),
        Layer.mock(SecretRequests.SecretRequests)({
          consume: () => Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
        }),
        Layer.succeed(
          ScheduledTaskService.ScheduledTaskWebhookOrigin,
          Effect.succeed({ relayHookBaseUrl: null }),
        ),
        ManagedPolicy.layerTest(),
      );
      const fullLayer = Layer.fresh(
        ScheduledTaskService.layer.pipe(
          Layer.provide(scheduledTaskDeps),
          Layer.provideMerge(hubLayer),
        ),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

        const hubProjectId = ProjectId.make("proj-hub-hmac");
        const nonHubProjectId = ProjectId.make("proj-non-hub-hmac");
        yield* hub.enable({
          projectId: hubProjectId,
          goal: "Process signed webhooks",
          createCoordinatorThread: false,
        });
        yield* config.updateExisting({
          projectId: hubProjectId,
          coordinatorThreadId: ThreadId.make("thread-coord-hmac"),
        });

        const hmacSecret = "super-secret-signing-key-for-hmac-test";
        const { task: hubTask } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:hub-hmac-hook",
            title: "Hub Signed Webhook",
            prompt: "Handle {{body.action}}",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "sha256=",
                secret: hmacSecret,
              },
            },
            projectId: hubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const { task: nonHubTask } = yield* scheduledTasks.upsert(
          yield* decodeUpsertInput({
            id: "scheduled-task:non-hub-hook",
            title: "Non-Hub Webhook",
            prompt: "Handle {{body.action}}",
            enabled: true,
            schedule: { type: "webhook" },
            projectId: nonHubProjectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        const bodyText = JSON.stringify({
          action: "opened",
          api_key: "sk-live-secret-should-not-leak-1234567890",
        });
        const bodyBytes = new TextEncoder().encode(bodyText);
        const token = hubTask.webhook!.path.split("/").at(-1)!;
        const validSig = `sha256=${NodeCrypto.createHmac("sha256", hmacSecret).update(bodyBytes).digest("hex")}`;

        // 1. Invalid HMAC signature -> rejected, zero inbox events.
        const rejected = yield* scheduledTasks.triggerWebhook({
          hookId: hubTask.id,
          token,
          method: "POST",
          path: `/api/hooks/${hubTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": "sha256=0000",
          },
          body: bodyBytes,
          bodyText,
          relayDeliveryId: "relay-invalid-1",
        });
        expect(rejected._tag).toBe("rejected_signature");
        expect(yield* inbox.countPending(hubProjectId)).toBe(0);

        // 2. Valid HMAC signature via T3 Connect relay -> accepted, enqueued once with secrets stripped.
        const accepted = yield* scheduledTasks.triggerWebhook({
          hookId: hubTask.id,
          token,
          method: "POST",
          path: `/api/hooks/${hubTask.id}`,
          query: "token=query-secret-val",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": validSig,
            authorization: "Bearer secret-header-bearer-value",
          },
          body: bodyBytes,
          bodyText,
          relayDeliveryId: "relay-valid-1",
        });
        expect(accepted._tag).toBe("accepted");
        yield* Queue.take(launches);
        expect(yield* inbox.countPending(hubProjectId)).toBe(1);

        // 3. Duplicate relay delivery -> deduplicated by ScheduledTaskService + ProjectInboxService.
        const duplicate = yield* scheduledTasks.triggerWebhook({
          hookId: hubTask.id,
          token,
          method: "POST",
          path: `/api/hooks/${hubTask.id}`,
          query: "",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": validSig,
          },
          body: bodyBytes,
          bodyText,
          relayDeliveryId: "relay-valid-1",
        });
        expect(duplicate._tag === "accepted" && duplicate.outcome).toBe("duplicate");
        expect(yield* inbox.countPending(hubProjectId)).toBe(1);

        // 4. Non-Hub project webhook -> accepted, zero Project Hub inbox events.
        const nonHubToken = nonHubTask.webhook!.path.split("/").at(-1)!;
        const nonHubAccepted = yield* scheduledTasks.triggerWebhook({
          hookId: nonHubTask.id,
          token: nonHubToken,
          method: "POST",
          path: `/api/hooks/${nonHubTask.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: bodyBytes,
          bodyText,
        });
        expect(nonHubAccepted._tag).toBe("accepted");
        yield* Queue.take(launches);
        expect(yield* inbox.countPending(nonHubProjectId)).toBe(0);

        // 5. Coordinator drain receives sanitized event with zero raw secrets.
        expect(yield* runtime.drainProjectNow(hubProjectId)).toBe(true);
        expect(dispatched).toHaveLength(1);
        const prompt = dispatched[0]!.prompt;
        expect(prompt).toContain("[webhook_received]");
        expect(prompt).toContain("issues.opened");
        expect(prompt).not.toContain(hmacSecret);
        expect(prompt).not.toContain(validSig);
        expect(prompt).not.toContain("secret-header-bearer-value");
        expect(prompt).not.toContain("sk-live-secret-should-not-leak-1234567890");
        expect(prompt).not.toContain("query-secret-val");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(fullLayer));
    }),
);
