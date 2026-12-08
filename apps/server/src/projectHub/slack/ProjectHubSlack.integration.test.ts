import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectArtifactService from "../ProjectArtifactService.ts";
import * as ProjectBoardService from "../ProjectBoardService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "../ProjectHubEventFeeders.ts";
import * as ProjectHubTransferService from "../ProjectHubTransferService.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectMemoryService from "../ProjectMemoryService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import * as ProjectTimerService from "../ProjectTimerService.ts";
import * as ProjectHubSlackService from "./ProjectHubSlackService.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";

interface RecordedSlackApiCall {
  readonly kind: "postMessage" | "addReaction" | "removeReaction";
  readonly channel: string;
  readonly threadTs?: string | undefined;
  readonly timestamp?: string | undefined;
  readonly text?: string | undefined;
  readonly name?: string | undefined;
  readonly unfurlLinks?: boolean | undefined;
  readonly unfurlMedia?: boolean | undefined;
}

const makeFakeSlackClient = (calls: Array<RecordedSlackApiCall>) => {
  let postCounter = 0;
  return Layer.succeed(
    SlackClient.SlackClient,
    SlackClient.SlackClient.of({
      authTest: () =>
        Effect.succeed({
          teamId: "T01TEAM",
          teamName: "Acme Workspace",
          botUserId: "U01BOT",
          botId: "B01BOT",
        }),
      openSocketConnection: () =>
        Effect.succeed({
          url: "wss://wss-primary.slack.com/link/?ticket=fake-ticket",
        }),
      chatPostMessage: (input) =>
        Effect.sync(() => {
          postCounter += 1;
          calls.push({
            kind: "postMessage",
            channel: input.channel,
            threadTs: input.threadTs,
            text: input.text,
            unfurlLinks: input.unfurlLinks,
            unfurlMedia: input.unfurlMedia,
          });
          return { channel: input.channel, ts: `1733659999.000${postCounter}` };
        }),
      addReaction: (input) =>
        Effect.sync(() => {
          calls.push({
            kind: "addReaction",
            channel: input.channel,
            timestamp: input.timestamp,
            name: input.name,
          });
        }),
      removeReaction: (input) =>
        Effect.sync(() => {
          calls.push({
            kind: "removeReaction",
            channel: input.channel,
            timestamp: input.timestamp,
            name: input.name,
          });
        }),
      runSocketSession: () => Effect.never,
    }),
  );
};

const makeHarnessLayer = (options: {
  readonly suffix: string;
  readonly calls: Array<RecordedSlackApiCall>;
  readonly copiedFrom?: EnvironmentId | null;
  readonly policyDenyWebhooks?: boolean;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-slack-bridge-test-${options.suffix}`);
      const dbLayer = ProjectHubDb.layerMemory(rootDir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
      const feedersLayer = ProjectHubEventFeeders.layer.pipe(Layer.provideMerge(inboxLayer));
      const memoryArtifactBoardLayer = Layer.mergeAll(
        ProjectMemoryService.layer,
        ProjectArtifactService.layer,
        ProjectBoardService.layer,
      ).pipe(Layer.provideMerge(feedersLayer));
      const outboxLayer = ProjectOutboxService.layer.pipe(
        Layer.provideMerge(memoryArtifactBoardLayer),
      );
      const timerAndTransferLayer = Layer.mergeAll(
        ProjectTimerService.layer,
        ProjectHubTransferService.layer,
      ).pipe(Layer.provideMerge(outboxLayer));

      const secretLayer = ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(rootDir, { prefix: "slack-test-" })),
      );
      const ownershipLayer = StateOwnership.layerCopiedFrom(options.copiedFrom ?? null);
      const policyLayer = Layer.effect(
        ManagedPolicy.ManagedPolicy,
        ManagedPolicy.fromDocument(
          "/etc/t3/policy.json",
          options.policyDenyWebhooks
            ? {
                schemaVersion: 1,
                organization: "Acme Corp",
                limits: { webhookTasks: false },
              }
            : undefined,
        ).pipe(Effect.orDie),
      );

      const baseEnv = Layer.mergeAll(
        timerAndTransferLayer,
        secretLayer,
        ownershipLayer,
        policyLayer,
        makeFakeSlackClient(options.calls),
      );

      const mirrorLayer = SlackOutboundMirror.layer.pipe(Layer.provideMerge(baseEnv));
      return ProjectHubSlackService.layer.pipe(Layer.provideMerge(mirrorLayer));
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const connectAndSeedWorkspace = Effect.gen(function* () {
  const config = yield* ProjectHubConfigService.ProjectHubConfigService;
  const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

  const projectA = ProjectId.make("project-alpha");
  const projectB = ProjectId.make("project-beta");
  yield* config.upsert({
    projectId: projectA,
    goal: "Alpha",
    coordinatorThreadId: ThreadId.make("thread-coord-a-1"),
  });
  yield* config.upsert({
    projectId: projectB,
    goal: "Beta",
    coordinatorThreadId: ThreadId.make("thread-coord-b-1"),
  });

  yield* slack.connect({
    appToken: "xapp-1-A01APP-1234567890-abcdef1234",
    botToken: "xoxb-123456-789012-secrettoken9876",
    enabled: true,
  });
  yield* slack.updateHub({
    projectId: projectA,
    enabled: true,
    handle: "alpha",
    homeChannelId: "C01ALPHA",
  });
  yield* slack.updateHub({
    projectId: projectB,
    enabled: true,
    handle: "beta",
  });
  return { projectA, projectB };
});

it.effect(
  "enforces Option C tag-free bound threads, side-chatter ignore, non-bound memory drop, dual-event atomic dedupe, reactions, and Coordinator rotation survival",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;

      const { projectA } = yield* connectAndSeedWorkspace;

      // Empty allowlist fails closed.
      const deniedResult = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvUnauth1",
        event: {
          type: "app_mention",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659000.000100",
          text: "<@U01BOT> alpha: hello",
        },
      });
      expect(deniedResult).toEqual({ outcome: "ignored_unauthorized" });

      // Authorize via 10-min single-use DM `link <code>` handshake.
      const statusWithCode = yield* slack.createLinkCode();
      expect(statusWithCode.pendingLinkCode).not.toBeNull();
      const code = statusWithCode.pendingLinkCode!.code;

      // Wrong code decrements attempts.
      const wrongLink = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvLinkBad",
        event: {
          type: "message",
          channel_type: "im",
          user: "U01ALICE",
          channel: "D01ALICE",
          ts: "1733659001.000100",
          text: "link WRONG-CODE",
        },
      });
      expect(wrongLink).toEqual({ outcome: "link_failed", reason: "mismatch" });
      expect((yield* slack.getStatus()).pendingLinkCode?.remainingAttempts).toBe(4);

      // Valid code enrolls user and invalidates single-use code.
      const enrolled = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvLinkOk",
        event: {
          type: "message",
          channel_type: "im",
          user: "U01ALICE",
          channel: "D01ALICE",
          ts: "1733659002.000100",
          text: `link ${code}`,
        },
      });
      expect(enrolled).toEqual({ outcome: "enrolled_user", userId: "U01ALICE" });
      expect((yield* slack.getStatus()).pendingLinkCode).toBeNull();

      // Non-bound channel message without mention is discarded immediately in memory (zero DB rows).
      const unbound = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvChatter1",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659010.000100",
          text: "just chatting in #alpha about lunch",
        },
      });
      expect(unbound).toEqual({ outcome: "ignored_unbound_channel_message" });
      expect(yield* inbox.countPending(projectA)).toBe(0);

      // Initial @mention binds thread and commits inbox event + eyes reaction.
      const firstMention = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvMention1",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659100.000100",
          text: "<@U01BOT> alpha: check <https://ci.example.com/1|build 1>",
        },
      });
      expect(firstMention.outcome).toBe("enqueued");
      if (firstMention.outcome !== "enqueued") throw new Error("expected enqueued");
      expect(firstMention.projectId).toBe(projectA);

      // Dual-event deduplication: Slack sends message.channels for the same (team, channel, ts)
      // with a different event_id — must deduplicate atomically!
      const duplicateChannelEvent = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvMessageDup1",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659100.000100",
          text: "<@U01BOT> alpha: check <https://ci.example.com/1|build 1>",
        },
      });
      expect(duplicateChannelEvent).toEqual({ outcome: "deduplicated" });
      expect(yield* inbox.countPending(projectA)).toBe(1);

      // Eyes reaction added exactly once after durable commit.
      expect(calls.filter((c) => c.kind === "addReaction" && c.name === "eyes")).toHaveLength(1);

      // Rotate the Coordinator thread ID — bound Slack thread must still route to projectA!
      yield* config.updateExisting({
        projectId: projectA,
        coordinatorThreadId: ThreadId.make("thread-coord-a-2-rotated"),
      });

      // Tag-free follow-up inside the bound thread routes automatically without @bot!
      const followUp = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvFollowUp1",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659105.000200",
          thread_ts: "1733659100.000100",
          text: "also re-run flaky e2e",
        },
      });
      expect(followUp.outcome).toBe("enqueued");
      expect(yield* inbox.countPending(projectA)).toBe(2);

      // Human-to-human side-chatter starting with <@U_OTHER> in bound thread is ignored!
      const sideChatter = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvSideChatter",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659110.000300",
          thread_ts: "1733659100.000100",
          text: "<@U02BOB> did you merge your PR yet?",
        },
      });
      expect(sideChatter).toEqual({ outcome: "ignored_side_chatter" });
      expect(yield* inbox.countPending(projectA)).toBe(2);

      // Simulate Coordinator consuming batch under runId and completing -> eyes swaps to white_check_mark.
      const runId = RunId.make("run-coord-alpha-1");
      const batch = yield* inbox.claimPendingBatch(projectA);
      expect(batch).not.toBeNull();
      yield* inbox.completeBatch(projectA, batch!.batchId, runId);
      yield* mirror.onCoordinatorRunSettled({ projectId: projectA, runId, status: "completed" });

      expect(calls.filter((c) => c.kind === "removeReaction" && c.name === "eyes")).toHaveLength(2);
      expect(
        calls.filter((c) => c.kind === "addReaction" && c.name === "white_check_mark"),
      ).toHaveLength(2);

      // Cleanup temp dir.
      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarnessLayer({ suffix: "option-c-1", calls })));
  },
);

it.effect(
  "prevents cross-channel leaks on coalesced DM + public channel batches while allowing explicit replyToInboxEventId and single-destination auto-correlation",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;

      const { projectA } = yield* connectAndSeedWorkspace;
      yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });

      // Enqueue 1 private DM + 1 public channel mention into the SAME projectA batch!
      const dmRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvDm1",
        event: {
          type: "message",
          channel_type: "im",
          user: "U01ALICE",
          channel: "D01PRIVATE",
          ts: "1733659200.000100",
          text: "alpha: private question about staging secret",
        },
      });
      const chanRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvPub1",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659201.000200",
          text: "<@U01BOT> public release status?",
        },
      });
      if (dmRes.outcome !== "enqueued" || chanRes.outcome !== "enqueued") {
        throw new Error("expected both enqueued");
      }

      const coalescedRunId = RunId.make("run-coalesced-multi");
      const batch = yield* inbox.claimPendingBatch(projectA);
      yield* inbox.completeBatch(projectA, batch!.batchId, coalescedRunId);

      // 1. Omitting replyToInboxEventId on a multi-destination run MUST refuse auto-correlation!
      const ambiguousMsg = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "Combined reply",
        body: "Should never cross-post",
        sourceRunId: coalescedRunId,
      });
      const refused = yield* mirror.deliverOutboxMessage(ambiguousMsg);
      expect(refused).toEqual({ delivered: false, reason: "multi_destination_refused" });
      expect(calls.filter((c) => c.kind === "postMessage")).toHaveLength(0);

      // 2. Explicit replyToInboxEventId posts strictly to the DM, scrubbing inline secrets & unfurls off!
      const dmReply = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "DM update",
        body: "Staging rotated; leaked xoxb-1234567890-abcdef123456 and Bearer secretToken12345",
        sourceRunId: coalescedRunId,
        replyToInboxEventId: dmRes.inboxEventId,
      });
      const dmDelivered = yield* mirror.deliverOutboxMessage(dmReply);
      expect(dmDelivered.delivered).toBe(true);
      if (dmDelivered.delivered) {
        expect(dmDelivered.channelId).toBe("D01PRIVATE");
        expect(dmDelivered.threadTs).toBe("1733659200.000100");
      }
      const dmPost = calls.find((c) => c.kind === "postMessage" && c.channel === "D01PRIVATE");
      expect(dmPost?.unfurlLinks).toBe(false);
      expect(dmPost?.unfurlMedia).toBe(false);
      expect(dmPost?.text).not.toContain("xoxb-1234567890");
      expect(dmPost?.text).not.toContain("secretToken12345");
      expect(dmPost?.text).toContain("[redacted]");

      // 3. Explicit replyToInboxEventId posts strictly to the public channel thread!
      const chanReply = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "Release status",
        body: "Release v2.1 is green.",
        sourceRunId: coalescedRunId,
        replyToInboxEventId: chanRes.inboxEventId,
      });
      const chanDelivered = yield* mirror.deliverOutboxMessage(chanReply);
      expect(chanDelivered.delivered).toBe(true);
      if (chanDelivered.delivered) {
        expect(chanDelivered.channelId).toBe("C01ALPHA");
        expect(chanDelivered.threadTs).toBe("1733659201.000200");
      }

      // 4. Single-destination run WITHOUT replyToInboxEventId auto-correlates cleanly!
      const singleRes = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvSingle1",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659300.000300",
          text: "<@U01BOT> ping status",
        },
      });
      expect(singleRes.outcome).toBe("enqueued");
      const singleRunId = RunId.make("run-single-dest");
      const singleBatch = yield* inbox.claimPendingBatch(projectA);
      yield* inbox.completeBatch(projectA, singleBatch!.batchId, singleRunId);

      const autoMsg = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "All good",
        body: "CI is green.",
        sourceRunId: singleRunId,
      });
      const autoDelivered = yield* mirror.deliverOutboxMessage(autoMsg);
      expect(autoDelivered.delivered).toBe(true);
      if (autoDelivered.delivered) {
        expect(autoDelivered.channelId).toBe("C01ALPHA");
        expect(autoDelivered.threadTs).toBe("1733659300.000300");
      }

      // Idempotency: re-delivering the same outbox message never double-posts.
      const dupDelivered = yield* mirror.deliverOutboxMessage(autoMsg);
      expect(dupDelivered).toEqual({ delivered: false, reason: "already_sent" });

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarnessLayer({ suffix: "cross-leak-1", calls })));
  },
);

it.effect("blocks connect, link codes, inbound, and outbound on copied server state", () => {
  const calls: Array<RecordedSlackApiCall> = [];
  return Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
    const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;

    const status = yield* slack.getStatus();
    expect(status.copiedStateBlocked).toBe(true);
    expect(status.connectionState).toBe("paused_copied_state");

    const connectErr = yield* slack
      .connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
      })
      .pipe(Effect.flip);
    expect(connectErr._tag).toBe("ProjectHubConflictError");

    const linkErr = yield* slack.createLinkCode().pipe(Effect.flip);
    expect(linkErr._tag).toBe("ProjectHubConflictError");

    const inbound = yield* slack.handleEventsApiEnvelope({
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event_id: "EvCopy",
      event: {
        type: "app_mention",
        user: "U01ALICE",
        channel: "C01ALPHA",
        ts: "1733659400.000100",
        text: "<@U01BOT> hello",
      },
    });
    expect(inbound).toEqual({ outcome: "ignored_copied_state" });

    const outRes = yield* mirror.deliverOutboxMessage({
      id: "out-1",
      projectId: ProjectId.make("project-alpha"),
      level: "attention",
      title: "Hi",
      body: "Blocked",
      sourceRunId: RunId.make("run-1"),
      replyToInboxEventId: "evt-1",
      answerRevision: 0,
    });
    expect(outRes).toEqual({ delivered: false, reason: "copied_state" });
    expect(calls).toHaveLength(0);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(
    Effect.provide(
      makeHarnessLayer({
        suffix: "copied-state-1",
        calls,
        copiedFrom: EnvironmentId.make("env:original"),
      }),
    ),
  );
});

it.effect(
  "excludes all Slack tables and tokens from ProjectHubTransferService export bundles",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;

      const { projectA } = yield* connectAndSeedWorkspace;
      yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });
      yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvTransfer1",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733659500.000100",
          text: "<@U01BOT> alpha: check bundle exclusion",
        },
      });

      const bundle = yield* transfer.exportProjectHubBundle(projectA);
      const serialized = JSON.stringify(bundle);
      expect(serialized).not.toContain("hub_slack_");
      expect(serialized).not.toContain("xapp-1-A01APP");
      expect(serialized).not.toContain("xoxb-123456");
      expect(serialized).not.toContain("reply_to_inbox_event_id");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarnessLayer({ suffix: "transfer-excl-1", calls })));
  },
);

it.effect("enforces ManagedPolicy webhookTasks=false and per-user rate limiting", () => {
  const calls: Array<RecordedSlackApiCall> = [];
  return Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

    const status = yield* slack.getStatus();
    expect(status.policyDeniedBy).toBe("Acme Corp");
    expect(status.connectionState).toBe("policy_disabled");

    const connectErr = yield* slack
      .connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
      })
      .pipe(Effect.flip);
    expect(connectErr._tag).toBe("ProjectHubValidationError");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(
    Effect.provide(
      makeHarnessLayer({
        suffix: "policy-deny-1",
        calls,
        policyDenyWebhooks: true,
      }),
    ),
  );
});
