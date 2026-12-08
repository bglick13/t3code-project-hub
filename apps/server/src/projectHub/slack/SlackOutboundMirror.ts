import type { ProjectId, ProjectOutboxMessage, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import {
  isoFromEpochMs,
  nowEpochMs,
  nowIso,
  scrubInlineSecrets,
  truncateWithMarker,
} from "../projectHubUtils.ts";
import * as SlackClient from "./SlackClient.ts";

export const SLACK_BOT_TOKEN_SECRET_NAME = "project-hub-slack-bot-token";
const MAX_SLACK_OUTBOUND_CHARS = 3900;
const RECONCILE_INTERVAL_MS = 30_000;
const MESSAGE_RETENTION_DAYS = 90;
const OUTBOX_RECOVERY_WINDOW_HOURS = 24;

const PERMANENT_SLACK_POST_ERRORS: ReadonlySet<string> = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "msg_too_long",
  "restricted_action",
  "account_inactive",
  "invalid_auth",
  "token_revoked",
  "missing_scope",
  "cant_update_message",
  "no_text",
]);

// Only definite pre-commit rejections may return to 'pending' for retry. Server errors such as
// internal_error, fatal_error, or request_timeout may have already posted and stay 'ambiguous'.
const RETRYABLE_SLACK_POST_ERRORS: ReadonlySet<string> = new Set(["ratelimited"]);

const PERMANENT_SLACK_REACTION_ERRORS: ReadonlySet<string> = new Set([
  "message_not_found",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "too_many_reactions",
]);

const MAX_REACTION_RECONCILE_BATCHES = 4;

type SlackReactionState =
  | "pending"
  | "seen"
  | "done_pending"
  | "failed_pending"
  | "done"
  | "failed"
  | "retired";

interface WorkspaceRow {
  readonly team_id: string;
  readonly enabled: number;
}

interface InboundMessageKey {
  readonly team_id: string;
  readonly channel_id: string;
  readonly ts: string;
}

interface InboundMessageRow extends InboundMessageKey {
  readonly thread_ts: string;
  readonly delivery_state: string;
  readonly reaction_state: SlackReactionState;
}

interface OutboundDestinationRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly thread_ts: string;
}

interface SlackHubMirrorRow {
  readonly hub_enabled: number;
  readonly slack_enabled: number;
  readonly mirror_outbox_mode: string;
}

interface StaleReactionRunRow extends InboundMessageKey {
  readonly project_id: string;
  readonly coordinator_run_id: string;
  readonly coordinator_thread_id: string | null;
  readonly created_at: string;
}

interface OutboxSlackStateRow {
  readonly slack_reply_eligible: number;
  readonly slack_delivery_status: string;
  readonly slack_sent_ts: string | null;
}

interface PendingOutboxRecoveryRow {
  readonly id: string;
  readonly project_id: string;
  readonly level: ProjectOutboxMessage["level"];
  readonly title: string;
  readonly body: string;
  readonly source_run_id: string | null;
  readonly reply_to_inbox_event_id: string | null;
  readonly answer_revision: number | null;
}

export type SlackOutboundDeliveryOutcome =
  | {
      readonly delivered: true;
      readonly channelId: string;
      readonly threadTs: string;
      readonly ts: string;
    }
  | {
      readonly delivered: false;
      readonly reason:
        | "copied_state"
        | "policy_denied"
        | "workspace_disabled"
        | "missing_token"
        | "silent"
        | "not_slack_eligible"
        | "skipped"
        | "delivery_ambiguous"
        | "hub_disabled"
        | "already_sent"
        | "reply_target_not_found"
        | "no_slack_origin"
        | "multi_destination_refused"
        | "no_correlation"
        | "team_mismatch"
        | "send_failed";
    };

function formatSlackOutboundText(title: string, body: string): string {
  const safeTitle = scrubInlineSecrets(title.trim());
  const safeBody = scrubInlineSecrets(body.trim());
  const combined =
    safeTitle.length > 0 && safeBody.length > 0
      ? `*${safeTitle}*\n${safeBody}`
      : safeTitle.length > 0
        ? `*${safeTitle}*`
        : safeBody;
  return truncateWithMarker(combined, MAX_SLACK_OUTBOUND_CHARS).text;
}

function classifyPostError(
  error: SlackClient.SlackClientError,
): "permanent_rejection" | "retryable_rejection" | "ambiguous" {
  if (error.slackError !== undefined) {
    if (PERMANENT_SLACK_POST_ERRORS.has(error.slackError)) {
      return "permanent_rejection";
    }
    if (RETRYABLE_SLACK_POST_ERRORS.has(error.slackError)) {
      return "retryable_rejection";
    }
    // internal_error, fatal_error, request_timeout, invalid_json, missing_message_receipt, etc.
    // may have already posted to Slack; never blindly auto-retry them.
    return "ambiguous";
  }
  if (error.status !== undefined && error.status >= 400 && error.status < 500) {
    return error.status === 429 ? "retryable_rejection" : "permanent_rejection";
  }
  // Network drops, timeouts, 5xx, or unreadable receipts are ambiguous: never blindly re-send.
  return "ambiguous";
}

export class SlackOutboundMirror extends Context.Service<
  SlackOutboundMirror,
  {
    readonly start: () => Effect.Effect<void>;
    readonly onInboundAccepted: (input: {
      readonly teamId: string;
      readonly channelId: string;
      readonly ts: string;
    }) => Effect.Effect<void>;
    readonly onCoordinatorRunSettled: (input: {
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly status: "completed" | "failed" | "cancelled" | "interrupted";
    }) => Effect.Effect<void>;
    readonly onInboxEventsFailed: (input: {
      readonly projectId: ProjectId;
      readonly inboxEventIds: ReadonlyArray<string>;
    }) => Effect.Effect<void>;
    readonly deliverOutboxMessage: (
      message: Pick<
        ProjectOutboxMessage,
        | "id"
        | "projectId"
        | "level"
        | "title"
        | "body"
        | "sourceRunId"
        | "replyToInboxEventId"
        | "answerRevision"
      >,
    ) => Effect.Effect<SlackOutboundDeliveryOutcome>;
    readonly reconcileNow: () => Effect.Effect<void>;
  }
>()("t3/projectHub/slack/SlackOutboundMirror") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const stateOwnership = yield* StateOwnership.StateOwnership;
  const slackClient = yield* SlackClient.SlackClient;
  const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);

  const deliveryMutex = Semaphore.makeUnsafe(1);
  const reactionMutex = Semaphore.makeUnsafe(1);
  const startedRef = yield* Ref.make(false);
  const fibersRef = yield* Ref.make<ReadonlyArray<Fiber.Fiber<void, never>>>([]);

  const isPolicyDenied = (): boolean =>
    Option.isSome(managedPolicyOpt) &&
    ManagedPolicy.deniedBy(managedPolicyOpt.value, "webhookTasks") !== undefined;

  const readActiveWorkspaceAndBotToken = Effect.fnUntraced(function* () {
    if (stateOwnership.copiedFrom !== null) {
      return { ok: false as const, reason: "copied_state" as const };
    }
    if (isPolicyDenied()) {
      return { ok: false as const, reason: "policy_denied" as const };
    }
    const workspaceRows = yield* db.sql<WorkspaceRow>`
      SELECT team_id, enabled FROM hub_slack_workspace LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<WorkspaceRow>));
    const workspace = workspaceRows[0];
    if (workspace === undefined || workspace.enabled !== 1) {
      return { ok: false as const, reason: "workspace_disabled" as const };
    }
    if (Option.isNone(secretStoreOpt)) {
      return { ok: false as const, reason: "missing_token" as const };
    }
    const tokenOpt = yield* secretStoreOpt.value
      .get(SLACK_BOT_TOKEN_SECRET_NAME)
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isNone(tokenOpt)) {
      return { ok: false as const, reason: "missing_token" as const };
    }
    const botToken = new TextDecoder().decode(tokenOpt.value).trim();
    if (botToken.length === 0) {
      return { ok: false as const, reason: "missing_token" as const };
    }
    return { ok: true as const, teamId: workspace.team_id, botToken };
  });

  const readInboundReactionRow = Effect.fnUntraced(function* (key: InboundMessageKey) {
    const rows = yield* db.sql<InboundMessageRow>`
      SELECT team_id, channel_id, ts, thread_ts, delivery_state, reaction_state
      FROM hub_slack_messages
      WHERE team_id = ${key.team_id}
        AND channel_id = ${key.channel_id}
        AND ts = ${key.ts}
        AND direction = 'inbound'
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageRow>));
    return rows[0] ?? null;
  });

  const retireInboundReaction = (
    key: InboundMessageKey,
    expectedState: SlackReactionState,
    terminalState: "done" | "failed" | "retired",
  ) =>
    db.sql`
      UPDATE hub_slack_messages
      SET reaction_state = ${terminalState}, delivery_state = 'reaction_retired'
      WHERE team_id = ${key.team_id}
        AND channel_id = ${key.channel_id}
        AND ts = ${key.ts}
        AND direction = 'inbound'
        AND reaction_state = ${expectedState}
    `.pipe(Effect.ignore);

  // Serializes per-message reaction API transitions against persisted desired state so fast turns
  // never leave a stale 👀 behind, transient failures reconcile cleanly, and deleted messages retire.
  const reconcileInboundReaction = (
    botToken: string,
    key: InboundMessageKey,
  ): Effect.Effect<boolean> =>
    reactionMutex.withPermits(1)(
      Effect.gen(function* () {
        let row = yield* readInboundReactionRow(key);
        if (
          row === null ||
          row.reaction_state === "done" ||
          row.reaction_state === "failed" ||
          row.reaction_state === "retired"
        ) {
          return false;
        }

        if (row.reaction_state === "pending") {
          const pendingRow = row;
          const eyesOutcome = yield* slackClient
            .addReaction({
              botToken,
              channel: pendingRow.channel_id,
              timestamp: pendingRow.ts,
              name: "eyes",
            })
            .pipe(
              Effect.as("ok" as const),
              Effect.catch((error) => {
                if (error.slackError === "already_reacted") {
                  return Effect.succeed("ok" as const);
                }
                if (
                  error.slackError !== undefined &&
                  PERMANENT_SLACK_REACTION_ERRORS.has(error.slackError)
                ) {
                  return Effect.succeed("permanent" as const);
                }
                return Effect.logWarning("SlackOutboundMirror failed to add eyes reaction", {
                  channelId: pendingRow.channel_id,
                  error: error.message,
                }).pipe(Effect.as("transient" as const));
              }),
            );
          if (eyesOutcome === "transient") return false;
          if (eyesOutcome === "permanent") {
            yield* retireInboundReaction(pendingRow, "pending", "retired");
            return true;
          }

          const updated = yield* db.sql<{ readonly reaction_state: SlackReactionState }>`
            UPDATE hub_slack_messages
            SET reaction_state = 'seen', delivery_state = 'eyes_added'
            WHERE team_id = ${pendingRow.team_id}
              AND channel_id = ${pendingRow.channel_id}
              AND ts = ${pendingRow.ts}
              AND direction = 'inbound'
              AND reaction_state = 'pending'
            RETURNING reaction_state
          `.pipe(
            Effect.orElseSucceed(
              () => [] as ReadonlyArray<{ readonly reaction_state: SlackReactionState }>,
            ),
          );

          if (updated.length > 0) {
            return true;
          }
          // Row concurrently moved to done_pending/failed_pending while addReaction was in flight;
          // immediately proceed to remove 👀 and apply the terminal reaction.
          row = yield* readInboundReactionRow(key);
          if (row === null) return true;
        }

        const currentRow = row;
        if (
          currentRow.reaction_state !== "done_pending" &&
          currentRow.reaction_state !== "failed_pending"
        ) {
          return false;
        }

        const isOk = currentRow.reaction_state === "done_pending";
        const terminalName = isOk ? "white_check_mark" : "warning";
        const nextReactionState: "done" | "failed" = isOk ? "done" : "failed";
        const nextDeliveryState = isOk ? "reacted_ok" : "reacted_error";

        const eyesRemovedOutcome = yield* slackClient
          .removeReaction({
            botToken,
            channel: currentRow.channel_id,
            timestamp: currentRow.ts,
            name: "eyes",
          })
          .pipe(
            Effect.as("ok" as const),
            Effect.catch((error) => {
              if (error.slackError === "no_reaction") {
                return Effect.succeed("ok" as const);
              }
              if (
                error.slackError !== undefined &&
                PERMANENT_SLACK_REACTION_ERRORS.has(error.slackError)
              ) {
                return Effect.succeed("permanent" as const);
              }
              return Effect.logWarning("SlackOutboundMirror failed to remove eyes reaction", {
                channelId: currentRow.channel_id,
                error: error.message,
              }).pipe(Effect.as("transient" as const));
            }),
          );
        if (eyesRemovedOutcome === "permanent") {
          yield* retireInboundReaction(currentRow, currentRow.reaction_state, nextReactionState);
          return true;
        }

        const terminalAddedOutcome = yield* slackClient
          .addReaction({
            botToken,
            channel: currentRow.channel_id,
            timestamp: currentRow.ts,
            name: terminalName,
          })
          .pipe(
            Effect.as("ok" as const),
            Effect.catch((error) => {
              if (error.slackError === "already_reacted") {
                return Effect.succeed("ok" as const);
              }
              if (
                error.slackError !== undefined &&
                PERMANENT_SLACK_REACTION_ERRORS.has(error.slackError)
              ) {
                return Effect.succeed("permanent" as const);
              }
              return Effect.logWarning("SlackOutboundMirror failed to add terminal reaction", {
                channelId: currentRow.channel_id,
                reactionName: terminalName,
                error: error.message,
              }).pipe(Effect.as("transient" as const));
            }),
          );
        if (terminalAddedOutcome === "permanent") {
          yield* retireInboundReaction(currentRow, currentRow.reaction_state, nextReactionState);
          return true;
        }

        if (eyesRemovedOutcome !== "ok" || terminalAddedOutcome !== "ok") {
          return false;
        }

        yield* db.sql`
          UPDATE hub_slack_messages
          SET reaction_state = ${nextReactionState}, delivery_state = ${nextDeliveryState}
          WHERE team_id = ${currentRow.team_id}
            AND channel_id = ${currentRow.channel_id}
            AND ts = ${currentRow.ts}
            AND direction = 'inbound'
            AND reaction_state = ${currentRow.reaction_state}
        `.pipe(Effect.ignore);
        return true;
      }),
    );

  const onInboundAccepted: SlackOutboundMirror["Service"]["onInboundAccepted"] = Effect.fn(
    "SlackOutboundMirror.onInboundAccepted",
  )(function* (input) {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok || active.teamId !== input.teamId) return;
    yield* reconcileInboundReaction(active.botToken, {
      team_id: input.teamId,
      channel_id: input.channelId,
      ts: input.ts,
    });
  });

  const onCoordinatorRunSettled: SlackOutboundMirror["Service"]["onCoordinatorRunSettled"] =
    Effect.fn("SlackOutboundMirror.onCoordinatorRunSettled")(function* (input) {
      const pendingState: SlackReactionState =
        input.status === "completed" ? "done_pending" : "failed_pending";
      // Persist desired terminal state first so fast turns and transient outages still reconcile.
      const rows = yield* db.sql<InboundMessageKey>`
        UPDATE hub_slack_messages
        SET reaction_state = ${pendingState}
        WHERE project_id = ${input.projectId}
          AND direction = 'inbound'
          AND reaction_state IN ('pending', 'seen')
          AND inbox_event_id IN (
            SELECT id FROM hub_inbox_events
            WHERE project_id = ${input.projectId}
              AND coordinator_run_id = ${input.runId}
          )
        RETURNING team_id, channel_id, ts
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));

      if (rows.length === 0) return;
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) return;
      for (const row of rows) {
        if (row.team_id !== active.teamId) continue;
        yield* reconcileInboundReaction(active.botToken, row);
      }
    });

  const onInboxEventsFailed: SlackOutboundMirror["Service"]["onInboxEventsFailed"] = Effect.fn(
    "SlackOutboundMirror.onInboxEventsFailed",
  )(function* (input) {
    if (input.inboxEventIds.length === 0) return;
    const rows = yield* db.sql<InboundMessageKey>`
      UPDATE hub_slack_messages
      SET reaction_state = 'failed_pending'
      WHERE project_id = ${input.projectId}
        AND direction = 'inbound'
        AND reaction_state IN ('pending', 'seen')
        AND ${db.sql.in("inbox_event_id", input.inboxEventIds)}
      RETURNING team_id, channel_id, ts
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));

    if (rows.length === 0) return;
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;
    for (const row of rows) {
      if (row.team_id !== active.teamId) continue;
      yield* reconcileInboundReaction(active.botToken, row);
    }
  });

  const markOutboxDeliveryStatus = Effect.fnUntraced(function* (
    outboxId: string,
    fromStatus: "pending" | "sending",
    toStatus: "pending" | "sent" | "ambiguous" | "skipped",
    sentTs?: string | null,
  ) {
    if (sentTs !== undefined) {
      yield* db.sql`
        UPDATE hub_outbox_messages
        SET slack_delivery_status = ${toStatus}, slack_sent_ts = ${sentTs}
        WHERE id = ${outboxId}
          AND slack_delivery_status = ${fromStatus}
      `.pipe(Effect.ignore);
    } else {
      yield* db.sql`
        UPDATE hub_outbox_messages
        SET slack_delivery_status = ${toStatus}
        WHERE id = ${outboxId}
          AND slack_delivery_status = ${fromStatus}
      `.pipe(Effect.ignore);
    }
  });

  const deliverOutboxMessageInternal = Effect.fn("SlackOutboundMirror.deliverOutboxMessage")(
    function* (
      message: Pick<
        ProjectOutboxMessage,
        | "id"
        | "projectId"
        | "level"
        | "title"
        | "body"
        | "sourceRunId"
        | "replyToInboxEventId"
        | "answerRevision"
      >,
    ): Effect.fn.Return<SlackOutboundDeliveryOutcome> {
      if (message.level === "silent") {
        return { delivered: false, reason: "silent" };
      }
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) {
        return { delivered: false, reason: active.reason };
      }

      const outboxStateRows = yield* db.sql<OutboxSlackStateRow>`
        SELECT slack_reply_eligible, slack_delivery_status, slack_sent_ts
        FROM hub_outbox_messages
        WHERE id = ${message.id}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboxSlackStateRow>));
      const outboxState = outboxStateRows[0];
      if (outboxState === undefined || outboxState.slack_reply_eligible !== 1) {
        return { delivered: false, reason: "not_slack_eligible" };
      }
      if (outboxState.slack_delivery_status === "sent") {
        return { delivered: false, reason: "already_sent" };
      }
      if (
        outboxState.slack_delivery_status === "sending" ||
        outboxState.slack_delivery_status === "ambiguous"
      ) {
        return { delivered: false, reason: "delivery_ambiguous" };
      }
      if (outboxState.slack_delivery_status === "skipped") {
        return { delivered: false, reason: "skipped" };
      }

      const hubRows = yield* db.sql<SlackHubMirrorRow>`
        SELECT
          p.enabled AS hub_enabled,
          h.enabled AS slack_enabled,
          h.mirror_outbox_mode
        FROM hub_projects p
        INNER JOIN hub_slack_hubs h ON h.project_id = p.project_id
        WHERE p.project_id = ${message.projectId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackHubMirrorRow>));
      const hubRow = hubRows[0];
      if (
        hubRow === undefined ||
        hubRow.hub_enabled !== 1 ||
        hubRow.slack_enabled !== 1 ||
        hubRow.mirror_outbox_mode === "off"
      ) {
        if (hubRow !== undefined && hubRow.hub_enabled !== 1) {
          yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        }
        return { delivered: false, reason: "hub_disabled" };
      }

      const alreadySent = yield* db.sql<{ readonly ts: string }>`
        SELECT ts FROM hub_slack_messages
        WHERE outbox_id = ${message.id}
          AND direction = 'outbound'
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly ts: string }>));
      if (alreadySent[0] !== undefined) {
        yield* markOutboxDeliveryStatus(message.id, "pending", "sent", alreadySent[0].ts);
        return { delivered: false, reason: "already_sent" };
      }

      let target: OutboundDestinationRow | null = null;
      const replyToInboxEventId = message.replyToInboxEventId ?? null;
      if (replyToInboxEventId !== null && replyToInboxEventId.trim().length > 0) {
        const matched = yield* db.sql<OutboundDestinationRow>`
          SELECT team_id, channel_id, thread_ts
          FROM hub_slack_messages
          WHERE inbox_event_id = ${replyToInboxEventId}
            AND project_id = ${message.projectId}
            AND direction = 'inbound'
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboundDestinationRow>));
        if (matched[0] === undefined) {
          yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
          return { delivered: false, reason: "reply_target_not_found" };
        }
        target = matched[0];
      } else if (message.sourceRunId !== null) {
        const destinations = yield* db.sql<OutboundDestinationRow>`
          SELECT DISTINCT m.team_id, m.channel_id, m.thread_ts
          FROM hub_slack_messages m
          INNER JOIN hub_inbox_events e ON e.id = m.inbox_event_id
          WHERE m.project_id = ${message.projectId}
            AND e.coordinator_run_id = ${message.sourceRunId}
            AND e.status IN ('processing', 'completed')
            AND m.direction = 'inbound'
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboundDestinationRow>));
        if (destinations.length === 0) {
          yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
          return { delivered: false, reason: "no_slack_origin" };
        }
        if (destinations.length > 1) {
          yield* Effect.logWarning(
            "SlackOutboundMirror refused auto-correlation for multi-destination coalesced run; explicit replyToInboxEventId is required",
            {
              projectId: message.projectId,
              outboxId: message.id,
              sourceRunId: message.sourceRunId,
              destinationCount: destinations.length,
            },
          );
          yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
          return { delivered: false, reason: "multi_destination_refused" };
        }
        target = destinations[0]!;
      } else {
        yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        return { delivered: false, reason: "no_correlation" };
      }

      if (target.team_id !== active.teamId) {
        yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        return { delivered: false, reason: "team_mismatch" };
      }

      // Atomically claim 'pending' -> 'sending' BEFORE sending over the network so crashes or
      // post-send receipt failures never cause recovery to duplicate the Slack post.
      const claimed = yield* db.sql<{ readonly id: string }>`
        UPDATE hub_outbox_messages
        SET slack_delivery_status = 'sending'
        WHERE id = ${message.id}
          AND slack_reply_eligible = 1
          AND slack_delivery_status = 'pending'
        RETURNING id
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly id: string }>));
      if (claimed.length === 0) {
        return { delivered: false, reason: "already_sent" };
      }

      const text = formatSlackOutboundText(message.title, message.body);
      const posted = yield* slackClient
        .chatPostMessage({
          botToken: active.botToken,
          channel: target.channel_id,
          threadTs: target.thread_ts,
          text,
          unfurlLinks: false,
          unfurlMedia: false,
        })
        .pipe(
          Effect.map((receipt) => ({ ok: true as const, receipt })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

      if (!posted.ok) {
        const failureKind = classifyPostError(posted.error);
        if (failureKind === "permanent_rejection") {
          yield* markOutboxDeliveryStatus(message.id, "sending", "skipped");
          yield* Effect.logWarning("SlackOutboundMirror permanently skipped rejected reply", {
            projectId: message.projectId,
            outboxId: message.id,
            channelId: target.channel_id,
            error: posted.error.message,
          });
          return { delivered: false, reason: "send_failed" };
        }
        if (failureKind === "retryable_rejection") {
          yield* markOutboxDeliveryStatus(message.id, "sending", "pending");
          yield* Effect.logWarning("SlackOutboundMirror will retry rejected reply", {
            projectId: message.projectId,
            outboxId: message.id,
            channelId: target.channel_id,
            error: posted.error.message,
          });
          return { delivered: false, reason: "send_failed" };
        }
        yield* markOutboxDeliveryStatus(message.id, "sending", "ambiguous");
        yield* Effect.logWarning(
          "SlackOutboundMirror encountered ambiguous post failure; suppressing automatic retry to prevent duplicate Slack post",
          {
            projectId: message.projectId,
            outboxId: message.id,
            channelId: target.channel_id,
            error: posted.error.message,
          },
        );
        return { delivered: false, reason: "delivery_ambiguous" };
      }

      const createdAt = yield* nowIso;
      yield* markOutboxDeliveryStatus(message.id, "sending", "sent", posted.receipt.ts);
      yield* db.sql`
        INSERT OR IGNORE INTO hub_slack_messages (
          team_id,
          channel_id,
          ts,
          thread_ts,
          project_id,
          direction,
          inbox_event_id,
          outbox_id,
          outbox_revision,
          delivery_state,
          reaction_state,
          created_at
        ) VALUES (
          ${target.team_id},
          ${posted.receipt.channel},
          ${posted.receipt.ts},
          ${target.thread_ts},
          ${message.projectId},
          'outbound',
          ${replyToInboxEventId},
          ${message.id},
          ${message.answerRevision ?? 0},
          'sent',
          'done',
          ${createdAt}
        )
      `.pipe(Effect.ignore);

      return {
        delivered: true,
        channelId: posted.receipt.channel,
        threadTs: target.thread_ts,
        ts: posted.receipt.ts,
      };
    },
  );

  const deliverOutboxMessage: SlackOutboundMirror["Service"]["deliverOutboxMessage"] = (message) =>
    deliveryMutex.withPermits(1)(deliverOutboxMessageInternal(message));

  const pruneOldMessages = Effect.fn("SlackOutboundMirror.pruneOldMessages")(function* () {
    const cutoff = isoFromEpochMs((yield* nowEpochMs) - MESSAGE_RETENTION_DAYS * 86_400_000);
    yield* db.sql`
      DELETE FROM hub_slack_messages
      WHERE created_at < ${cutoff}
    `.pipe(Effect.ignore);
  });

  const promoteSettledInboundReactions = Effect.fn(
    "SlackOutboundMirror.promoteSettledInboundReactions",
  )(function* (teamId: string) {
    // 1. Any inbound Slack message whose inbox event failed promotes to failed_pending.
    yield* db.sql`
      UPDATE hub_slack_messages
      SET reaction_state = 'failed_pending'
      WHERE team_id = ${teamId}
        AND direction = 'inbound'
        AND reaction_state IN ('pending', 'seen')
        AND inbox_event_id IN (
          SELECT id FROM hub_inbox_events
          WHERE status = 'failed'
        )
    `.pipe(Effect.ignore);

    if (Option.isNone(projectionStoreOpt)) return;
    const projectionStore = projectionStoreOpt.value;

    // 2. Inspect 'pending'/'seen' rows whose dispatched Coordinator run already settled durably
    //    (e.g., across a server restart that dropped the in-memory run.updated callback).
    const candidates = yield* db.sql<StaleReactionRunRow>`
      SELECT
        m.team_id,
        m.channel_id,
        m.ts,
        m.project_id,
        e.coordinator_run_id,
        p.coordinator_thread_id,
        m.created_at
      FROM hub_slack_messages m
      INNER JOIN hub_inbox_events e ON e.id = m.inbox_event_id
      INNER JOIN hub_projects p ON p.project_id = m.project_id
      WHERE m.team_id = ${teamId}
        AND m.direction = 'inbound'
        AND m.reaction_state IN ('pending', 'seen')
        AND e.status = 'completed'
        AND e.coordinator_run_id IS NOT NULL
      ORDER BY m.created_at ASC
      LIMIT 50
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StaleReactionRunRow>));
    if (candidates.length === 0) return;

    const runsByThread = new Map<
      ThreadId,
      {
        readonly runStatusById: ReadonlyMap<string, string>;
        readonly threadCreatedAt: string | null;
      }
    >();

    for (const row of candidates) {
      if (row.coordinator_thread_id === null || row.coordinator_thread_id.length === 0) continue;
      const threadId = row.coordinator_thread_id as ThreadId;
      let cached = runsByThread.get(threadId);
      if (cached === undefined) {
        const [records, shell] = yield* Effect.all([
          projectionStore
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.orElseSucceed(() => null)),
          projectionStore.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
        ]);
        const runStatusById = new Map<string, string>();
        for (const run of records?.runs ?? []) {
          runStatusById.set(run.id, run.status);
        }
        const entry = {
          runStatusById,
          threadCreatedAt: shell !== null ? DateTime.formatIso(shell.createdAt) : null,
        };
        runsByThread.set(threadId, entry);
        cached = entry;
      }

      const runStatus = cached.runStatusById.get(row.coordinator_run_id);
      let nextPendingState: "done_pending" | "failed_pending" | null = null;
      if (runStatus === "completed") {
        nextPendingState = "done_pending";
      } else if (
        runStatus === "failed" ||
        runStatus === "cancelled" ||
        runStatus === "interrupted" ||
        runStatus === "rolled_back"
      ) {
        nextPendingState = "failed_pending";
      } else if (
        runStatus === undefined &&
        cached.threadCreatedAt !== null &&
        cached.threadCreatedAt > row.created_at
      ) {
        // Coordinator thread rotated after this message arrived; the previous thread's run settled.
        nextPendingState = "done_pending";
      }

      if (nextPendingState !== null) {
        yield* db.sql`
          UPDATE hub_slack_messages
          SET reaction_state = ${nextPendingState}
          WHERE team_id = ${row.team_id}
            AND channel_id = ${row.channel_id}
            AND ts = ${row.ts}
            AND direction = 'inbound'
            AND reaction_state IN ('pending', 'seen')
        `.pipe(Effect.ignore);
      }
    }
  });

  const reconcileNow: SlackOutboundMirror["Service"]["reconcileNow"] = Effect.fn(
    "SlackOutboundMirror.reconcileNow",
  )(function* () {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;

    // 1. Promote any stale 'pending'/'seen' rows whose Coordinator run or inbox event already settled.
    yield* promoteSettledInboundReactions(active.teamId);

    // 2. Reconcile pending 👀 acknowledgements and pending terminal ✅/⚠️ transitions.
    //    Retire permanently deleted messages so they never starve newer rows behind a 25-row window.
    for (let batch = 0; batch < MAX_REACTION_RECONCILE_BATCHES; batch += 1) {
      const pendingReactions = yield* db.sql<InboundMessageKey>`
        SELECT team_id, channel_id, ts
        FROM hub_slack_messages
        WHERE team_id = ${active.teamId}
          AND direction = 'inbound'
          AND reaction_state IN ('pending', 'done_pending', 'failed_pending')
        ORDER BY created_at ASC
        LIMIT 25
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));
      if (pendingReactions.length === 0) break;
      let progressed = 0;
      for (const row of pendingReactions) {
        if (yield* reconcileInboundReaction(active.botToken, row)) {
          progressed += 1;
        }
      }
      if (pendingReactions.length < 25 || progressed === 0) break;
    }

    // 3. Recover eligible Slack-correlated outbox messages for enabled Hubs without starvation.
    const cutoff = isoFromEpochMs((yield* nowEpochMs) - OUTBOX_RECOVERY_WINDOW_HOURS * 3_600_000);
    const pendingOutbox = yield* db.sql<PendingOutboxRecoveryRow>`
      SELECT
        o.id,
        o.project_id,
        o.level,
        o.title,
        o.body,
        o.source_run_id,
        o.reply_to_inbox_event_id,
        o.answer_revision
      FROM hub_outbox_messages o
      INNER JOIN hub_projects p ON p.project_id = o.project_id
      INNER JOIN hub_slack_hubs h ON h.project_id = o.project_id
      WHERE p.enabled = 1
        AND h.enabled = 1
        AND h.mirror_outbox_mode != 'off'
        AND o.level != 'silent'
        AND o.slack_reply_eligible = 1
        AND o.slack_delivery_status = 'pending'
        AND o.created_at >= ${cutoff}
        AND (
          (o.reply_to_inbox_event_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM hub_slack_messages m
            WHERE m.inbox_event_id = o.reply_to_inbox_event_id
              AND m.project_id = o.project_id
              AND m.direction = 'inbound'
          ))
          OR
          (o.reply_to_inbox_event_id IS NULL AND o.source_run_id IS NOT NULL AND EXISTS (
            SELECT 1
            FROM hub_slack_messages m
            INNER JOIN hub_inbox_events e ON e.id = m.inbox_event_id
            WHERE m.project_id = o.project_id
              AND e.coordinator_run_id = o.source_run_id
              AND e.status IN ('processing', 'completed')
              AND m.direction = 'inbound'
          ))
        )
      ORDER BY o.created_at ASC
      LIMIT 25
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<PendingOutboxRecoveryRow>));

    for (const row of pendingOutbox) {
      yield* deliverOutboxMessage({
        id: row.id,
        projectId: row.project_id as ProjectId,
        level: row.level,
        title: row.title,
        body: row.body,
        sourceRunId: row.source_run_id as RunId | null,
        replyToInboxEventId: row.reply_to_inbox_event_id,
        answerRevision: row.answer_revision ?? 0,
      });
    }

    yield* pruneOldMessages();
  });

  const start: SlackOutboundMirror["Service"]["start"] = Effect.fn("SlackOutboundMirror.start")(
    function* () {
      if (stateOwnership.copiedFrom !== null) return;
      const alreadyStarted = yield* Ref.getAndSet(startedRef, true);
      if (alreadyStarted) return;

      const outboxFiber = yield* Effect.forkDetach(
        Stream.runForEach(outboxService.subscribePublished, (published) =>
          published.slackReplyEligible
            ? deliverOutboxMessage(published.message).pipe(Effect.asVoid, Effect.ignore)
            : Effect.void,
        ).pipe(Effect.ignoreCause),
      );
      const reconcileFiber = yield* Effect.forkDetach(
        Effect.gen(function* () {
          yield* reconcileNow().pipe(Effect.ignore);
          while (true) {
            yield* Effect.sleep(Duration.millis(RECONCILE_INTERVAL_MS));
            yield* reconcileNow().pipe(Effect.ignore);
          }
        }).pipe(Effect.ignoreCause),
      );
      yield* Ref.set(fibersRef, [outboxFiber, reconcileFiber]);
    },
  );

  yield* Effect.addFinalizer(() =>
    Ref.get(fibersRef).pipe(
      Effect.flatMap((fibers) =>
        Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
          discard: true,
        }),
      ),
    ),
  );

  return SlackOutboundMirror.of({
    start,
    onInboundAccepted,
    onCoordinatorRunSettled,
    onInboxEventsFailed,
    deliverOutboxMessage,
    reconcileNow,
  });
});

export const layer = Layer.effect(SlackOutboundMirror, make);
