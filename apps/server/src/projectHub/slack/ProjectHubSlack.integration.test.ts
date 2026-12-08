import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectService from "../../project/ProjectService.ts";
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

interface FakeSlackClientOverrides {
  readonly botsInfo?: SlackClient.SlackClient["Service"]["botsInfo"];
  readonly openSocketConnection?: SlackClient.SlackClient["Service"]["openSocketConnection"];
  readonly chatPostMessage?: SlackClient.SlackClient["Service"]["chatPostMessage"];
  readonly addReaction?: SlackClient.SlackClient["Service"]["addReaction"];
  readonly removeReaction?: SlackClient.SlackClient["Service"]["removeReaction"];
  readonly runSocketSession?: SlackClient.SlackClient["Service"]["runSocketSession"];
}

const makeFakeSlackClient = (
  calls: Array<RecordedSlackApiCall>,
  overrides?: FakeSlackClientOverrides,
) => {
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
      botsInfo:
        overrides?.botsInfo ??
        ((input) =>
          Effect.succeed({
            botId: input.botId,
            appId: "A01APP",
          })),
      openSocketConnection:
        overrides?.openSocketConnection ??
        (() =>
          Effect.succeed({
            url: "wss://wss-primary.slack.com/link/?ticket=fake-ticket",
          })),
      chatPostMessage:
        overrides?.chatPostMessage ??
        ((input) =>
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
          })),
      addReaction:
        overrides?.addReaction ??
        ((input) =>
          Effect.sync(() => {
            calls.push({
              kind: "addReaction",
              channel: input.channel,
              timestamp: input.timestamp,
              name: input.name,
            });
          })),
      removeReaction:
        overrides?.removeReaction ??
        ((input) =>
          Effect.sync(() => {
            calls.push({
              kind: "removeReaction",
              channel: input.channel,
              timestamp: input.timestamp,
              name: input.name,
            });
          })),
      runSocketSession: overrides?.runSocketSession ?? (() => Effect.never),
    }),
  );
};

const makeHarnessLayer = (options: {
  readonly suffix: string;
  readonly calls: Array<RecordedSlackApiCall>;
  readonly copiedFrom?: EnvironmentId | null;
  readonly policyDenyWebhooks?: boolean;
  readonly slackOverrides?: FakeSlackClientOverrides;
  readonly projectTitles?: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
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

      const projectLayer =
        options.projectTitles !== undefined
          ? Layer.succeed(ProjectService.ProjectService, {
              snapshot: Effect.succeed({ projects: options.projectTitles }),
            } as unknown as ProjectService.ProjectService["Service"])
          : Layer.empty;

      const baseEnv = Layer.mergeAll(
        timerAndTransferLayer,
        secretLayer,
        ownershipLayer,
        policyLayer,
        projectLayer,
        makeFakeSlackClient(options.calls, options.slackOverrides),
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
  "enforces Option C tag-free bound threads, side-chatter ignore, non-bound memory drop, dual-event atomic dedupe, reactions, link-code secrecy, and Coordinator rotation survival",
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

      // P1-1: createLinkCode returns the raw code ONLY in `linkCode`; status & updateHub NEVER leak it.
      const createdLink = yield* slack.createLinkCode();
      const code = createdLink.linkCode.code;
      expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(createdLink.status.pendingLinkCode).not.toBeNull();
      expect("code" in createdLink.status.pendingLinkCode!).toBe(false);
      expect(JSON.stringify(createdLink.status)).not.toContain(code);

      const statusWhileActive = yield* slack.getStatus();
      expect(statusWhileActive.pendingLinkCode).not.toBeNull();
      expect("code" in statusWhileActive.pendingLinkCode!).toBe(false);
      expect(JSON.stringify(statusWhileActive)).not.toContain(code);

      const hubUpdatedWhileActive = yield* slack.updateHub({
        projectId: projectA,
        enabled: true,
        handle: "alpha",
        homeChannelId: "C01ALPHA",
      });
      expect(hubUpdatedWhileActive.pendingLinkCode).not.toBeNull();
      expect(JSON.stringify(hubUpdatedWhileActive)).not.toContain(code);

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

      // P2-8: Non-bound channel message without mention is discarded purely in memory (ZERO SQLite queries).
      let sqlQueriesDuringChatter = 0;
      const originalSql = db.sql;
      const countingSql = new Proxy(originalSql, {
        apply(target, thisArg, argArray) {
          sqlQueriesDuringChatter += 1;
          return Reflect.apply(target, thisArg, argArray);
        },
      });
      Object.defineProperty(db, "sql", { value: countingSql, configurable: true });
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
      Object.defineProperty(db, "sql", { value: originalSql, configurable: true });
      expect(unbound).toEqual({ outcome: "ignored_unbound_channel_message" });
      expect(sqlQueriesDuringChatter).toBe(0);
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
      // with a different event_id — must deduplicate cleanly!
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

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarnessLayer({ suffix: "option-c-1", calls })));
  },
);

it.effect(
  "prevents cross-channel leaks, blocks system failure alerts from Slack (live & recovery), and allows eligible Coordinator replies",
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
        slackReplyEligible: true,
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
        slackReplyEligible: true,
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
        slackReplyEligible: true,
      });
      const chanDelivered = yield* mirror.deliverOutboxMessage(chanReply);
      expect(chanDelivered.delivered).toBe(true);
      if (chanDelivered.delivered) {
        expect(chanDelivered.channelId).toBe("C01ALPHA");
        expect(chanDelivered.threadTs).toBe("1733659201.000200");
      }

      // 4. Single-destination run: system failure alert (slackReplyEligible omitted/false) MUST NOT
      //    mirror to Slack (neither live nor on reconcileNow), while eligible Coordinator reply DOES!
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

      // P1-3: System failure alert with matching sourceRunId must NEVER reach Slack.
      const systemFailureAlert = yield* outbox.publish({
        projectId: projectA,
        level: "urgent",
        title: "Coordinator turn failed",
        body: "Internal provider diagnostic: quota exceeded on account X",
        sourceRunId: singleRunId,
      });
      const postsBeforeFailure = calls.filter((c) => c.kind === "postMessage").length;
      const failureDelivery = yield* mirror.deliverOutboxMessage(systemFailureAlert);
      expect(failureDelivery).toEqual({ delivered: false, reason: "not_slack_eligible" });
      yield* mirror.reconcileNow();
      expect(calls.filter((c) => c.kind === "postMessage")).toHaveLength(postsBeforeFailure);

      // Actual Coordinator notify_user reply (`slackReplyEligible: true`) auto-correlates cleanly!
      const autoMsg = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "All good",
        body: "CI is green.",
        sourceRunId: singleRunId,
        slackReplyEligible: true,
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

it.effect(
  "P2-1: rejects cross-app xapp/xoxb tokens on connect and treats mismatched hello.app_id as fatal without overwriting pinned app_id",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      // Cross-app token rejection BEFORE persisting secrets or hub_slack_workspace.
      const mismatchErr = yield* slack
        .connect({
          appToken: "xapp-1-A01APP-1234567890-abcdef1234",
          botToken: "xoxb-123456-789012-secrettoken9876",
        })
        .pipe(Effect.flip);
      expect(mismatchErr._tag).toBe("ProjectHubValidationError");
      expect(mismatchErr.message).toContain("different Slack apps");
      const statusAfterReject = yield* slack.getStatus();
      expect(statusAfterReject.configured).toBe(false);
      expect(statusAfterReject.appId).toBeNull();

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "p2-1-connect-mismatch",
          calls,
          slackOverrides: {
            botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A99OTHER" }),
          },
        }),
      ),
    );
  },
);

it.live(
  "P2-1: rejects mismatched hello.connection_info.app_id without overwriting pinned app_id",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    const helloHandled = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });

      yield* Deferred.await(helloHandled);
      const status = yield* slack.getStatus();
      expect(status.appId).toBe("A01APP");
      expect(status.connectionState).toBe("error");
      expect(status.lastError).toContain("app ID mismatch");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "p2-1-hello-mismatch",
          calls,
          slackOverrides: {
            runSocketSession: (input) =>
              input.handlers.onHello!({
                numConnections: 1,
                appId: "A99WRONG",
                approximateConnectionTimeSeconds: 600,
              }).pipe(
                Effect.matchEffect({
                  onFailure: (error) =>
                    Deferred.succeed(helloHandled, undefined).pipe(
                      Effect.andThen(Effect.fail(error)),
                    ),
                  onSuccess: () => Effect.succeed({ reason: "unexpected_ok" }),
                }),
              ),
          },
        }),
      ),
    );
  },
);

it.live(
  "P2-2: serializes concurrent connect and disconnect so disabled workspace never retains an active socket loop",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    const connectInFlight = Deferred.makeUnsafe<void>();
    const releaseConnect = Deferred.makeUnsafe<void>();
    let activeSocketSessions = 0;

    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      const connectFiber = yield* Effect.forkChild(
        slack.connect({
          appToken: "xapp-1-A01APP-1234567890-abcdef1234",
          botToken: "xoxb-123456-789012-secrettoken9876",
          enabled: true,
        }),
      );
      yield* Deferred.await(connectInFlight);

      // Call disconnect while connect is still mid-flight.
      const disconnectFiber = yield* Effect.forkChild(slack.disconnect({ clearTokens: false }));
      yield* Deferred.succeed(releaseConnect, undefined);

      yield* Fiber.join(connectFiber);
      const finalStatus = yield* Fiber.join(disconnectFiber);

      expect(finalStatus.enabled).toBe(false);
      expect(finalStatus.connectionState).toBe("disconnected");
      expect(activeSocketSessions).toBe(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "p2-2-serialize",
          calls,
          slackOverrides: {
            openSocketConnection: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(connectInFlight, undefined);
                yield* Deferred.await(releaseConnect);
                return { url: "wss://wss-primary.slack.com/link/?ticket=fake-ticket" };
              }),
            runSocketSession: () =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  activeSocketSessions += 1;
                }),
                () =>
                  Effect.sync(() => {
                    activeSocketSessions -= 1;
                  }),
              ).pipe(Effect.andThen(Effect.never), Effect.scoped),
          },
        }),
      ),
    );
  },
);

it.effect(
  "P2-4 & Nit-1: deduplicates dual app_mention + message in both arrival orders BEFORE rate limits and stateless commands, and scrubs project titles",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    const projectA = ProjectId.make("project-alpha");
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;

      yield* connectAndSeedWorkspace;
      yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });

      // Unbound channel: message arrives BEFORE app_mention -> message is dropped without polluting
      // the dedupe cache, so the subsequent app_mention with the SAME ts succeeds and binds the thread!
      const unboundMsgFirst = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvUnboundFirst",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660000.000100",
          text: "<@U01BOT> alpha: bind this thread",
        },
      });
      expect(unboundMsgFirst).toEqual({ outcome: "ignored_unbound_channel_message" });

      const bindMention = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvBindMention",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660000.000100",
          text: "<@U01BOT> alpha: bind this thread",
        },
      });
      expect(bindMention.outcome).toBe("enqueued");

      // Order 1 inside bound thread: app_mention first, message second for `hubs` command.
      // Also verifies Nit-1: project title containing an inline token is scrubbed!
      const hubsA = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvHubsMention",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660001.000100",
          thread_ts: "1733660000.000100",
          text: "<@U01BOT> hubs",
        },
      });
      expect(hubsA).toEqual({ outcome: "command_replied", command: "hubs" });

      const hubsB = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvHubsMessage",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660001.000100",
          thread_ts: "1733660000.000100",
          text: "<@U01BOT> hubs",
        },
      });
      expect(hubsB).toEqual({ outcome: "deduplicated" });

      const hubsPosts = calls.filter((c) => c.kind === "postMessage");
      expect(hubsPosts).toHaveLength(1);
      expect(hubsPosts[0]?.text).not.toContain("xoxb-1234567890-titleleak");
      expect(hubsPosts[0]?.text).toContain("[redacted]");

      // Order 2 inside bound thread: message first, app_mention second for `help` command.
      const helpA = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvHelpMessage",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660002.000100",
          thread_ts: "1733660000.000100",
          text: "<@U01BOT> help",
        },
      });
      expect(helpA).toEqual({ outcome: "command_replied", command: "help" });

      const helpB = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvHelpMention",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660002.000100",
          thread_ts: "1733660000.000100",
          text: "<@U01BOT> help",
        },
      });
      expect(helpB).toEqual({ outcome: "deduplicated" });
      expect(calls.filter((c) => c.kind === "postMessage")).toHaveLength(2);

      // Rate-limit quota: 3 distinct events used so far (bind + hubs + help). Send 7 more distinct
      // dual-delivered messages (14 envelopes) -> all 7 succeed (total 10/min), then #11 hits rate_limited!
      for (let i = 0; i < 7; i += 1) {
        const ts = `173366001${i}.000100`;
        const first = yield* slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event_id: `EvQuotaM${i}`,
          event: {
            type: "app_mention",
            channel_type: "channel",
            user: "U01ALICE",
            channel: "C01ALPHA",
            ts,
            thread_ts: "1733660000.000100",
            text: `<@U01BOT> message ${i}`,
          },
        });
        expect(first.outcome).toBe("enqueued");
        const dup = yield* slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event_id: `EvQuotaD${i}`,
          event: {
            type: "message",
            channel_type: "channel",
            user: "U01ALICE",
            channel: "C01ALPHA",
            ts,
            thread_ts: "1733660000.000100",
            text: `<@U01BOT> message ${i}`,
          },
        });
        expect(dup).toEqual({ outcome: "deduplicated" });
      }

      const eleventh = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvQuota11",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733660099.000100",
          thread_ts: "1733660000.000100",
          text: "<@U01BOT> eleventh message",
        },
      });
      expect(eleventh).toEqual({ outcome: "rate_limited" });

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "p2-4-dedupe-and-nit1",
          calls,
          projectTitles: [
            { id: projectA, title: "Alpha xoxb-1234567890-titleleak" },
            { id: ProjectId.make("project-beta"), title: "Beta" },
          ],
        }),
      ),
    );
  },
);

it.live(
  "P2-5: serializes fast-turn reaction races and reconciles transient terminal reaction failures",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    const eyesStarted = Deferred.makeUnsafe<void>();
    const releaseEyes = Deferred.makeUnsafe<void>();
    let failFirstCheck = true;

    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;

      const { projectA } = yield* connectAndSeedWorkspace;
      yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });

      // Start inbound handling in a child fiber; it blocks inside addReaction("eyes").
      const inboundFiber = yield* Effect.forkChild(
        slack.handleEventsApiEnvelope({
          team_id: "T01TEAM",
          api_app_id: "A01APP",
          event_id: "EvFastTurn",
          event: {
            type: "app_mention",
            channel_type: "channel",
            user: "U01ALICE",
            channel: "C01ALPHA",
            ts: "1733661000.000100",
            text: "<@U01BOT> alpha: quick check",
          },
        }),
      );
      yield* Deferred.await(eyesStarted);

      // Coordinator completes the run WHILE addReaction("eyes") is still in flight!
      const runId = RunId.make("run-fast-turn");
      const batch = yield* inbox.claimPendingBatch(projectA);
      expect(batch).not.toBeNull();
      yield* inbox.completeBatch(projectA, batch!.batchId, runId);

      const settledFiber = yield* Effect.forkChild(
        mirror.onCoordinatorRunSettled({ projectId: projectA, runId, status: "completed" }),
      );

      // Release eyes reaction: onCoordinatorRunSettled runs next, removes 👀, and hits transient
      // failure on white_check_mark -> row remains 'done_pending'.
      yield* Deferred.succeed(releaseEyes, undefined);
      yield* Fiber.join(inboundFiber);
      yield* Fiber.join(settledFiber);

      const midRow = yield* db.sql<{ readonly reaction_state: string }>`
        SELECT reaction_state FROM hub_slack_messages WHERE ts = '1733661000.000100'
      `;
      expect(midRow[0]?.reaction_state).toBe("done_pending");

      // Periodic reconciliation retries BOTH eyes removal and white_check_mark addition -> transitions to 'done'.
      yield* mirror.reconcileNow();
      const finalRow = yield* db.sql<{ readonly reaction_state: string }>`
        SELECT reaction_state FROM hub_slack_messages WHERE ts = '1733661000.000100'
      `;
      expect(finalRow[0]?.reaction_state).toBe("done");
      expect(
        calls.filter((c) => c.kind === "removeReaction" && c.name === "eyes").length,
      ).toBeGreaterThanOrEqual(1);
      expect(
        calls.filter((c) => c.kind === "addReaction" && c.name === "white_check_mark"),
      ).toHaveLength(1);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "p2-5-reactions",
          calls,
          slackOverrides: {
            addReaction: (input) =>
              Effect.gen(function* () {
                if (input.name === "eyes") {
                  yield* Deferred.succeed(eyesStarted, undefined);
                  yield* Deferred.await(releaseEyes);
                }
                if (input.name === "white_check_mark" && failFirstCheck) {
                  failFirstCheck = false;
                  return yield* new SlackClient.SlackClientError({
                    operation: "reactions.add",
                    slackError: "internal_error",
                  });
                }
                calls.push({
                  kind: "addReaction",
                  channel: input.channel,
                  timestamp: input.timestamp,
                  name: input.name,
                });
              }),
          },
        }),
      ),
    );
  },
);

it.effect(
  "P2-6 & P2-7: prevents recovery starvation behind >25 non-Slack rows and guards against duplicate posts on ambiguous failures",
  () => {
    const calls: Array<RecordedSlackApiCall> = [];
    let mode: "ok" | "ambiguous" | "retryable_error" = "ok";
    let postCounter = 0;

    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;

      const { projectA } = yield* connectAndSeedWorkspace;
      yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });

      // P2-6: Seed 30 non-Slack outbox rows (both non-eligible and eligible non-Slack runs)
      // plus a refused multi-destination row BEFORE an eligible Slack reply.
      for (let i = 0; i < 30; i += 1) {
        yield* outbox.publish({
          projectId: projectA,
          level: "attention",
          title: `Non-Slack notice ${i}`,
          body: "From web UI run",
          sourceRunId: RunId.make(`run-web-${i}`),
          slackReplyEligible: i % 2 === 0,
        });
      }

      const slackMsg = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event_id: "EvRecoverTarget",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01ALPHA",
          ts: "1733662000.000100",
          text: "<@U01BOT> alpha: recover me",
        },
      });
      if (slackMsg.outcome !== "enqueued") throw new Error("expected enqueued");
      const slackRunId = RunId.make("run-slack-recover");
      const batch = yield* inbox.claimPendingBatch(projectA);
      yield* inbox.completeBatch(projectA, batch!.batchId, slackRunId);

      yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "Recovered reply",
        body: "Found past 30 non-Slack rows",
        sourceRunId: slackRunId,
        slackReplyEligible: true,
      });

      yield* mirror.reconcileNow();
      expect(
        calls.filter((c) => c.kind === "postMessage" && c.text?.includes("Recovered reply")),
      ).toHaveLength(1);

      // P2-7 (part 1): Ambiguous failure (network drop after request sent) MUST NOT duplicate on recovery!
      mode = "ambiguous";
      const ambiguousReply = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "Ambiguous send",
        body: "Do not double post",
        replyToInboxEventId: slackMsg.inboxEventId,
        slackReplyEligible: true,
      });
      const ambiguousRes = yield* mirror.deliverOutboxMessage(ambiguousReply);
      expect(ambiguousRes).toEqual({ delivered: false, reason: "delivery_ambiguous" });
      const attemptsAfterAmbiguous = calls.filter(
        (c) => c.kind === "postMessage" && c.text?.includes("Ambiguous send"),
      ).length;
      expect(attemptsAfterAmbiguous).toBe(1);

      // Recovery must NOT re-post an ambiguous row even once Slack is healthy again!
      mode = "ok";
      yield* mirror.reconcileNow();
      expect(
        calls.filter((c) => c.kind === "postMessage" && c.text?.includes("Ambiguous send")),
      ).toHaveLength(1);

      // P2-7 (part 2): Definite retryable Slack API error (`ok: false`) resets to 'pending' and retries!
      mode = "retryable_error";
      const retryReply = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "Retryable send",
        body: "Should retry cleanly",
        replyToInboxEventId: slackMsg.inboxEventId,
        slackReplyEligible: true,
      });
      const firstRetryRes = yield* mirror.deliverOutboxMessage(retryReply);
      expect(firstRetryRes).toEqual({ delivered: false, reason: "send_failed" });

      mode = "ok";
      yield* mirror.reconcileNow();
      expect(
        calls.filter((c) => c.kind === "postMessage" && c.text?.includes("Retryable send")),
      ).toHaveLength(2);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "p2-6-p2-7-recovery",
          calls,
          slackOverrides: {
            chatPostMessage: (input) =>
              Effect.gen(function* () {
                postCounter += 1;
                calls.push({
                  kind: "postMessage",
                  channel: input.channel,
                  threadTs: input.threadTs,
                  text: input.text,
                  unfurlLinks: input.unfurlLinks,
                  unfurlMedia: input.unfurlMedia,
                });
                if (mode === "ambiguous") {
                  return yield* new SlackClient.SlackClientError({
                    operation: "chat.postMessage",
                    cause: new Error("socket hang up"),
                  });
                }
                if (mode === "retryable_error") {
                  return yield* new SlackClient.SlackClientError({
                    operation: "chat.postMessage",
                    slackError: "internal_error",
                  });
                }
                return { channel: input.channel, ts: `1733662999.000${postCounter}` };
              }),
          },
        }),
      ),
    );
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
      expect(serialized).not.toContain("slack_reply_eligible");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeHarnessLayer({ suffix: "transfer-excl-1", calls })));
  },
);

it.effect("enforces ManagedPolicy webhookTasks=false", () => {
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
