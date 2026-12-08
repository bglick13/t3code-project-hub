import type { ProjectId, ProjectOutboxMessage, RunId } from "@t3tools/contracts";
import * as Context from "effect/Context";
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

interface WorkspaceRow {
  readonly team_id: string;
  readonly enabled: number;
}

interface InboundMessageKey {
  readonly team_id: string;
  readonly channel_id: string;
  readonly ts: string;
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

  // Serialize cosmetic 👀 and terminal ✅/⚠️ transitions under one mutex so fast turns never
  // leave a stale 👀 behind.
  const applyTerminalReactions = Effect.fnUntraced(function* (
    botToken: string,
    activeTeamId: string,
    rows: ReadonlyArray<InboundMessageKey>,
    terminalName: "white_check_mark" | "warning",
  ) {
    for (const row of rows) {
      if (row.team_id !== activeTeamId) continue;
      yield* slackClient
        .removeReaction({
          botToken,
          channel: row.channel_id,
          timestamp: row.ts,
          name: "eyes",
        })
        .pipe(Effect.ignore);
      yield* slackClient
        .addReaction({
          botToken,
          channel: row.channel_id,
          timestamp: row.ts,
          name: terminalName,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("SlackOutboundMirror failed to add terminal reaction", {
              channelId: row.channel_id,
              reactionName: terminalName,
              error: error.message,
            }),
          ),
        );
    }
  });

  const onInboundAccepted: SlackOutboundMirror["Service"]["onInboundAccepted"] = Effect.fn(
    "SlackOutboundMirror.onInboundAccepted",
  )(function* (input) {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok || active.teamId !== input.teamId) return;
    yield* reactionMutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* db.sql<{ readonly delivery_state: string }>`
          SELECT delivery_state FROM hub_slack_messages
          WHERE team_id = ${input.teamId}
            AND channel_id = ${input.channelId}
            AND ts = ${input.ts}
            AND direction = 'inbound'
          LIMIT 1
        `.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly delivery_state: string }>),
        );
        if (rows[0]?.delivery_state !== "accepted") return;
        yield* slackClient
          .addReaction({
            botToken: active.botToken,
            channel: input.channelId,
            timestamp: input.ts,
            name: "eyes",
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("SlackOutboundMirror failed to add eyes reaction", {
                channelId: input.channelId,
                error: error.message,
              }),
            ),
          );
      }),
    );
  });

  const onCoordinatorRunSettled: SlackOutboundMirror["Service"]["onCoordinatorRunSettled"] =
    Effect.fn("SlackOutboundMirror.onCoordinatorRunSettled")(function* (input) {
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) return;
      const isOk = input.status === "completed";
      const deliveryState = isOk ? "reacted_ok" : "reacted_error";
      const terminalName = isOk ? "white_check_mark" : "warning";
      yield* reactionMutex.withPermits(1)(
        Effect.gen(function* () {
          const rows = yield* db.sql<InboundMessageKey>`
            UPDATE hub_slack_messages
            SET delivery_state = ${deliveryState}
            WHERE project_id = ${input.projectId}
              AND direction = 'inbound'
              AND delivery_state = 'accepted'
              AND inbox_event_id IN (
                SELECT id FROM hub_inbox_events
                WHERE project_id = ${input.projectId}
                  AND coordinator_run_id = ${input.runId}
              )
            RETURNING team_id, channel_id, ts
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));
          yield* applyTerminalReactions(active.botToken, active.teamId, rows, terminalName);
        }),
      );
    });

  const onInboxEventsFailed: SlackOutboundMirror["Service"]["onInboxEventsFailed"] = Effect.fn(
    "SlackOutboundMirror.onInboxEventsFailed",
  )(function* (input) {
    if (input.inboxEventIds.length === 0) return;
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;
    yield* reactionMutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* db.sql<InboundMessageKey>`
          UPDATE hub_slack_messages
          SET delivery_state = 'reacted_error'
          WHERE project_id = ${input.projectId}
            AND direction = 'inbound'
            AND delivery_state = 'accepted'
            AND ${db.sql.in("inbox_event_id", input.inboxEventIds)}
          RETURNING team_id, channel_id, ts
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));
        yield* applyTerminalReactions(active.botToken, active.teamId, rows, "warning");
      }),
    );
  });

  const markOutboxDeliveryStatus = Effect.fnUntraced(function* (
    outboxId: string,
    fromStatus: "pending" | "sending",
    toStatus: "pending" | "sent" | "failed" | "skipped",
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
        outboxState.slack_delivery_status === "failed"
      ) {
        return { delivered: false, reason: "send_failed" };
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
        const retryable = posted.error.status === 429 || posted.error.slackError === "ratelimited";
        yield* markOutboxDeliveryStatus(message.id, "sending", retryable ? "pending" : "failed");
        yield* Effect.logWarning(
          retryable
            ? "SlackOutboundMirror rate-limited; will retry reply"
            : "SlackOutboundMirror post failed; suppressing automatic retry to prevent duplicate Slack post",
          {
            projectId: message.projectId,
            outboxId: message.id,
            channelId: target.channel_id,
            error: posted.error.message,
          },
        );
        return { delivered: false, reason: "send_failed" };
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

  const reconcileNow: SlackOutboundMirror["Service"]["reconcileNow"] = Effect.fn(
    "SlackOutboundMirror.reconcileNow",
  )(function* () {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;

    // Recover eligible Slack-correlated outbox messages for enabled Hubs without starvation.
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
