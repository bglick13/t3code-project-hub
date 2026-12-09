import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import { parseStoredActionHandles } from "./SlackBlocks.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";

interface RecordedCall {
  readonly kind: "postMessage" | "chatUpdate" | "addReaction" | "removeReaction";
  readonly channel: string;
  readonly threadTs?: string | undefined;
  readonly timestamp?: string | undefined;
  readonly text?: string | undefined;
}

const makeHarnessLayer = (options: {
  readonly suffix: string;
  readonly calls: Array<RecordedCall>;
  readonly onCall?: (call: RecordedCall) => void;
  readonly authTestTeamId?: () => string;
  readonly usersInfo?: SlackClient.SlackClient["Service"]["usersInfo"];
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-slack-perms-test-${options.suffix}`);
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
        Layer.provide(ServerConfig.ServerConfig.layerTest(rootDir, { prefix: "slack-perms-" })),
      );
      const ownershipLayer = StateOwnership.layerCopiedFrom(null);
      const policyLayer = Layer.effect(
        ManagedPolicy.ManagedPolicy,
        ManagedPolicy.fromDocument("/etc/t3/policy.json", undefined).pipe(Effect.orDie),
      );
      const projectLayer = Layer.succeed(ProjectService.ProjectService, {
        snapshot: Effect.succeed({
          projects: [
            { id: ProjectId.make("project-alpha"), title: "Alpha" },
            { id: ProjectId.make("project-beta"), title: "Beta" },
          ],
        }),
      } as unknown as ProjectService.ProjectService["Service"]);

      let postCounter = 0;
      const recordCall = (call: RecordedCall) => {
        options.calls.push(call);
        options.onCall?.(call);
      };
      const fakeSlackClient = Layer.succeed(
        SlackClient.SlackClient,
        SlackClient.SlackClient.of({
          authTest: () =>
            Effect.succeed({
              teamId: options.authTestTeamId ? options.authTestTeamId() : "T01TEAM",
              teamName: "Acme Workspace",
              botUserId: "U01BOT",
              botId: "B01BOT",
            }),
          botsInfo: (input) => Effect.succeed({ botId: input.botId, appId: "A01APP" }),
          conversationsHistory: () => Effect.succeed({ messages: [] }),
          conversationsReplies: () => Effect.succeed({ messages: [] }),
          usersInfo:
            options.usersInfo ??
            ((input) => Effect.succeed({ id: input.user, displayName: input.user })),
          openSocketConnection: () =>
            Effect.succeed({ url: "wss://wss-primary.slack.com/link/?ticket=fake" }),
          chatPostMessage: (input) =>
            Effect.sync(() => {
              postCounter += 1;
              recordCall({
                kind: "postMessage",
                channel: input.channel,
                threadTs: input.threadTs,
                text: input.text,
              });
              return { channel: input.channel, ts: `1733680000.000${postCounter}` };
            }),
          chatUpdate: (input) =>
            Effect.sync(() => {
              recordCall({
                kind: "chatUpdate",
                channel: input.channel,
                timestamp: input.ts,
                text: input.text,
              });
              return { channel: input.channel, ts: input.ts };
            }),
          addReaction: (input) =>
            Effect.sync(() => {
              recordCall({
                kind: "addReaction",
                channel: input.channel,
                timestamp: input.timestamp,
              });
            }),
          removeReaction: (input) =>
            Effect.sync(() => {
              recordCall({
                kind: "removeReaction",
                channel: input.channel,
                timestamp: input.timestamp,
              });
            }),
          runSocketSession: () => Effect.never,
        }),
      );

      const baseEnv = Layer.mergeAll(
        timerAndTransferLayer,
        secretLayer,
        ownershipLayer,
        policyLayer,
        projectLayer,
        fakeSlackClient,
      );
      const mirrorLayer = SlackOutboundMirror.layer.pipe(Layer.provideMerge(baseEnv));
      return ProjectHubSlackService.layer.pipe(Layer.provideMerge(mirrorLayer));
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const seedTwoHubsAndAdmin = Effect.gen(function* () {
  const config = yield* ProjectHubConfigService.ProjectHubConfigService;
  const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
  const projectA = ProjectId.make("project-alpha");
  const projectB = ProjectId.make("project-beta");

  yield* config.upsert({
    projectId: projectA,
    goal: "Alpha",
    coordinatorThreadId: ThreadId.make("thread-coord-a"),
  });
  yield* config.upsert({
    projectId: projectB,
    goal: "Beta",
    coordinatorThreadId: ThreadId.make("thread-coord-b"),
  });

  yield* slack.connect({
    appToken: "xapp-1-A01APP-1234567890-abcdef1234",
    botToken: "xoxb-123456-789012-secrettoken9876",
    enabled: true,
  });
  yield* slack.updateHub({ projectId: projectA, enabled: true, handle: "alpha" });
  yield* slack.updateHub({
    projectId: projectB,
    enabled: true,
    handle: "beta",
    homeChannelId: "C01BETAHOME",
  });
  yield* slack.updateUsers({ action: "add", userId: "U01ALICE", displayName: "Alice" });
  return { projectA, projectB };
});

it.effect(
  "enforces strict per-Hub isolation, command restrictions, and Outbox approval denial for chat-only collaborators",
  () => {
    const calls: Array<RecordedCall> = [];
    const initialReactionsDrained = Deferred.makeUnsafe<void>();
    const fiveCmdRepliesDrained = Deferred.makeUnsafe<void>();
    let reactionCount = 0;
    let cmdPostCount = 0;
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const mirror = yield* SlackOutboundMirror.SlackOutboundMirror;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const { projectA, projectB } = yield* seedTwoHubsAndAdmin;

      // Add Bob as a chat-only collaborator strictly on Hub A.
      const statusAfterAdd = yield* slack.updateUsers({
        projectId: projectA,
        action: "add",
        userId: "U02BOB01",
        displayName: "Bob",
      });
      expect(statusAfterAdd.users.map((u) => u.userId)).toEqual(["U01ALICE"]);
      const hubAStatus = statusAfterAdd.hubs.find((h) => h.projectId === projectA);
      const hubBStatus = statusAfterAdd.hubs.find((h) => h.projectId === projectB);
      expect(hubAStatus?.users).toHaveLength(1);
      expect(hubAStatus?.users[0]).toMatchObject({
        userId: "U02BOB01",
        displayName: "Bob",
        role: "chat",
        addedBy: "settings",
      });
      expect(hubBStatus?.users).toEqual([]);

      // Unknown projectId fails with ProjectHubNotFoundError.
      const unknownExit = yield* Effect.exit(
        slack.updateUsers({
          projectId: ProjectId.make("project-does-not-exist"),
          action: "add",
          userId: "U02BOB01",
        }),
      );
      expect(Exit.isFailure(unknownExit)).toBe(true);

      // 1. Alice starts a bound thread on Hub A and another bound thread on Hub B.
      const aliceA = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01SHARED",
          ts: "1733680100.000100",
          text: "<@U01BOT> alpha: start Alpha thread",
        },
      });
      expect(aliceA.outcome).toBe("enqueued");
      if (aliceA.outcome !== "enqueued") throw new Error("expected enqueued");

      const aliceEventsA = yield* inbox.listRecent(projectA, 10);
      const alicePayload = aliceEventsA.find((e) => e.id === aliceA.inboxEventId)?.payload as {
        readonly slack?: { readonly senderScope?: string; readonly senderRole?: string };
      };
      expect(alicePayload.slack?.senderScope).toBe("environment_admin");
      expect(alicePayload.slack?.senderRole).toBe("admin");

      const aliceB = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U01ALICE",
          channel: "C01SHARED",
          ts: "1733680200.000100",
          text: "<@U01BOT> beta: start Beta thread",
        },
      });
      expect(aliceB.outcome).toBe("enqueued");

      // 2. Bob replies in Hub A's bound thread -> succeeds with hub_collaborator / chat metadata.
      const bobA = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01SHARED",
          ts: "1733680100.000200",
          thread_ts: "1733680100.000100",
          text: "Follow up on Alpha",
        },
      });
      expect(bobA.outcome).toBe("enqueued");
      if (bobA.outcome !== "enqueued") throw new Error("expected enqueued");
      expect(bobA.projectId).toBe(projectA);

      const bobEventsA = yield* inbox.listRecent(projectA, 10);
      const bobPayload = bobEventsA.find((e) => e.id === bobA.inboxEventId)?.payload as {
        readonly author?: string;
        readonly slack?: { readonly senderScope?: string; readonly senderRole?: string };
      };
      expect(bobPayload.author).toBe("Bob (U02BOB01)");
      expect(bobPayload.slack?.senderScope).toBe("hub_collaborator");
      expect(bobPayload.slack?.senderRole).toBe("chat");

      // 3. Bob's plain follow-up in Hub B's bound thread -> silently ignored (no reply, no inbox event).
      yield* Deferred.await(initialReactionsDrained);
      const callsBeforeB = calls.length;
      const bobPlainB = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01SHARED",
          ts: "1733680200.000200",
          thread_ts: "1733680200.000100",
          text: "Trying to chime in on Beta",
        },
      });
      expect(bobPlainB).toEqual({ outcome: "ignored_unauthorized_hub" });
      expect(calls.slice(callsBeforeB)).toEqual([]);

      // 4. Bob's unprefixed @mention in Hub B's bound thread -> silently ignored (never routes to Hub A or leaks Hub B).
      const bobMentionUnprefixedB = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01SHARED",
          ts: "1733680200.000300",
          thread_ts: "1733680200.000100",
          text: "<@U01BOT> what is happening here?",
        },
      });
      expect(bobMentionUnprefixedB).toEqual({ outcome: "ignored_unauthorized_hub" });

      // 5. Bob's @mention targeting Beta in Hub B's bound thread -> silently ignored (zero leak).
      const bobMentionTargetB = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01SHARED",
          ts: "1733680200.000400",
          thread_ts: "1733680200.000100",
          text: "<@U01BOT> beta: tell me secrets",
        },
      });
      expect(bobMentionTargetB).toEqual({ outcome: "ignored_unauthorized_hub" });
      yield* Effect.yieldNow;
      expect(calls.slice(callsBeforeB)).toEqual([]);

      // 6. Bob's explicit cross-hub @mention targeting Alpha in Hub B's thread -> routes to Alpha without mutating Beta's thread binding.
      const bobCrossHubA = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01SHARED",
          ts: "1733680200.000500",
          thread_ts: "1733680200.000100",
          text: "<@U01BOT> alpha: summarize this for Alpha",
        },
      });
      expect(bobCrossHubA.outcome).toBe("enqueued");
      if (bobCrossHubA.outcome !== "enqueued") throw new Error("expected enqueued");
      expect(bobCrossHubA.projectId).toBe(projectA);

      const boundThreadRows = yield* db.sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_slack_threads
        WHERE team_id = 'T01TEAM'
          AND channel_id = 'C01SHARED'
          AND thread_ts = '1733680200.000100'
      `;
      expect(boundThreadRows).toEqual([{ project_id: projectB }]);

      // 7. `hubs`, `help`, `home_set`, `home_off`, `home_show` isolation for Bob.
      const postsBeforeCmds = calls.length;
      yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "im",
          user: "U02BOB01",
          channel: "D02BOB",
          ts: "1733680300.000100",
          text: "hubs",
        },
      });
      yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "im",
          user: "U02BOB01",
          channel: "D02BOB",
          ts: "1733680300.000200",
          text: "help",
        },
      });
      yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01BETAHOME",
          ts: "1733680300.000300",
          text: "<@U01BOT> home",
        },
      });
      yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01BETAHOME",
          ts: "1733680300.000400",
          text: "<@U01BOT> home alpha",
        },
      });
      yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "app_mention",
          channel_type: "channel",
          user: "U02BOB01",
          channel: "C01BETAHOME",
          ts: "1733680300.000500",
          text: "<@U01BOT> home off",
        },
      });
      yield* Deferred.await(fiveCmdRepliesDrained);

      const cmdReplies = calls
        .slice(postsBeforeCmds)
        .filter((call) => call.kind === "postMessage")
        .map((call) => call.text ?? "");
      expect(cmdReplies).toHaveLength(5);
      // hubs: lists Alpha, never leaks Beta
      expect(cmdReplies[0]).toContain("`alpha`");
      expect(cmdReplies[0]).not.toContain("beta");
      expect(cmdReplies[0]).not.toContain("Beta");
      // help: omits admin home commands
      expect(cmdReplies[1]).not.toContain("home <project>");
      expect(cmdReplies[1]).not.toContain("home off");
      // home_show in Beta's home channel: never leaks Beta
      expect(cmdReplies[2]).not.toContain("beta");
      expect(cmdReplies[2]).not.toContain("Beta");
      // home_set & home_off denied
      expect(cmdReplies[3]).toBe("Only environment admins can change a channel's default Hub.");
      expect(cmdReplies[4]).toBe("Only environment admins can change a channel's default Hub.");

      // Verify Beta's home channel was NOT cleared or overwritten.
      const statusAfterCmds = yield* slack.getStatus();
      expect(statusAfterCmds.hubs.find((h) => h.projectId === projectB)?.homeChannelId).toBe(
        "C01BETAHOME",
      );

      // 8. Block Kit Outbox button click by Bob on Hub A's Outbox message is rejected fail-closed!
      const outboxMsg = yield* outbox.publish({
        projectId: projectA,
        level: "attention",
        title: "Approve deploy?",
        body: "Ready to deploy v2.",
        replyToInboxEventId: bobA.inboxEventId,
        slackReplyEligible: true,
        options: [
          { id: "approve", label: "Approve", recommended: true },
          { id: "cancel", label: "Cancel" },
        ],
      });
      const delivered = yield* mirror.deliverOutboxMessage(outboxMsg);
      expect(delivered.delivered).toBe(true);

      const outboundRows = yield* db.sql<{
        readonly channel_id: string;
        readonly ts: string;
        readonly action_handles_json: string | null;
      }>`
        SELECT channel_id, ts, action_handles_json
        FROM hub_slack_messages
        WHERE outbox_id = ${outboxMsg.id}
          AND direction = 'outbound'
        LIMIT 1
      `;
      expect(outboundRows).toHaveLength(1);
      const storedHandles = parseStoredActionHandles(outboundRows[0]!.action_handles_json);
      expect(storedHandles).not.toBeNull();
      const firstHandle = Object.keys(storedHandles!.handles)[0]!;

      const bobClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U02BOB01" },
        channel: { id: outboundRows[0]!.channel_id },
        message: { ts: outboundRows[0]!.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: firstHandle }],
      });
      expect(bobClick).toEqual({ outcome: "ignored_unauthorized" });

      // Outbox message remains unanswered; Alice (environment admin) can still answer it.
      const unanswered = yield* outbox.listPage(projectA, { messageId: outboxMsg.id });
      expect(unanswered.messages[0]?.answer).toBeNull();

      const aliceClick = yield* slack.handleInteractiveEnvelope({
        type: "block_actions",
        team: { id: "T01TEAM" },
        api_app_id: "A01APP",
        user: { id: "U01ALICE" },
        channel: { id: outboundRows[0]!.channel_id },
        message: { ts: outboundRows[0]!.ts },
        actions: [{ type: "button", action_id: "b3_outbox_opt:0", value: firstHandle }],
      });
      expect(aliceClick).toMatchObject({
        outcome: "answered",
        projectId: projectA,
        outboxId: outboxMsg.id,
      });

      // 9. Disabling Hub A in Slack makes Bob's messages silently ignored.
      yield* slack.updateHub({ projectId: projectA, enabled: false });
      const bobWhenDisabled = yield* slack.handleEventsApiEnvelope({
        team_id: "T01TEAM",
        api_app_id: "A01APP",
        event: {
          type: "message",
          channel_type: "im",
          user: "U02BOB01",
          channel: "D02BOB",
          ts: "1733680400.000100",
          text: "hello after disable",
        },
      });
      expect(bobWhenDisabled).toEqual({ outcome: "ignored_unauthorized_hub" });

      // Verify Beta only ever received Alice's 1 message.
      const betaEvents = yield* inbox.listRecent(projectB, 10);
      expect(betaEvents).toHaveLength(1);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "isolation",
          calls,
          onCall: (call) => {
            if (call.kind === "addReaction") {
              reactionCount += 1;
              if (reactionCount >= 3) {
                Deferred.doneUnsafe(initialReactionsDrained, Exit.void);
              }
            } else if (call.kind === "postMessage") {
              cmdPostCount += 1;
              if (cmdPostCount >= 5) {
                Deferred.doneUnsafe(fiveCmdRepliesDrained, Exit.void);
              }
            }
          },
        }),
      ),
    );
  },
);

it.effect(
  "resolves display names via best-effort users.info with graceful fallback and cleans up hub users on workspace switch or clearTokens",
  () => {
    const calls: Array<RecordedCall> = [];
    let currentTeamId = "T01TEAM";
    return Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const slack = yield* ProjectHubSlackService.ProjectHubSlackService;
      const { projectA } = yield* seedTwoHubsAndAdmin;

      // Blank displayName resolves via users.info.
      const afterCarol = yield* slack.updateUsers({
        projectId: projectA,
        action: "add",
        userId: "U03CAROL",
      });
      expect(
        afterCarol.hubs
          .find((h) => h.projectId === projectA)
          ?.users.find((u) => u.userId === "U03CAROL")?.displayName,
      ).toBe("Carol Chen");

      // Failed users.info falls back to userId without failing updateUsers.
      const afterDave = yield* slack.updateUsers({
        projectId: projectA,
        action: "add",
        userId: "U04DAVE",
      });
      expect(
        afterDave.hubs
          .find((h) => h.projectId === projectA)
          ?.users.find((u) => u.userId === "U04DAVE")?.displayName,
      ).toBe("U04DAVE");

      // Removing a collaborator deletes only that collaborator.
      const afterRemoveDave = yield* slack.updateUsers({
        projectId: projectA,
        action: "remove",
        userId: "U04DAVE",
      });
      expect(
        afterRemoveDave.hubs.find((h) => h.projectId === projectA)?.users.map((u) => u.userId),
      ).toEqual(["U03CAROL"]);

      // Workspace switch clears hub_slack_hub_users from the previous team_id.
      currentTeamId = "T02OTHER";
      const switched = yield* slack.connect({
        appToken: "xapp-1-A01APP-1234567890-abcdef1234",
        botToken: "xoxb-123456-789012-secrettoken9876",
        enabled: true,
      });
      expect(switched.teamId).toBe("T02OTHER");
      expect(switched.hubs.find((h) => h.projectId === projectA)?.users).toEqual([]);
      const remainingAfterSwitch = yield* db.sql<{ readonly user_id: string }>`
        SELECT user_id FROM hub_slack_hub_users
      `;
      expect(remainingAfterSwitch).toEqual([]);

      // Re-add collaborator on T02OTHER, then disconnect({ clearTokens: true }) clears hub_slack_hub_users.
      yield* slack.updateUsers({
        projectId: projectA,
        action: "add",
        userId: "U03CAROL",
        displayName: "Carol",
      });
      yield* slack.disconnect({ clearTokens: true });
      const remainingAfterClear = yield* db.sql<{ readonly user_id: string }>`
        SELECT user_id FROM hub_slack_hub_users
      `;
      expect(remainingAfterClear).toEqual([]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(
      Effect.provide(
        makeHarnessLayer({
          suffix: "users-info-cleanup",
          calls,
          authTestTeamId: () => currentTeamId,
          usersInfo: (input) => {
            if (input.user === "U03CAROL") {
              return Effect.succeed({ id: "U03CAROL", displayName: "Carol Chen" });
            }
            return Effect.fail(
              new SlackClient.SlackClientError({
                operation: "users.info",
                slackError: "user_not_found",
              }),
            );
          },
        }),
      ),
    );
  },
);
