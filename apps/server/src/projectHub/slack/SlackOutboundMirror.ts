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

interface InboundMessageRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly ts: string;
  readonly thread_ts: string;
  readonly delivery_state: string;
}

interface OutboundDestinationRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly thread_ts: string;
}

interface SlackHubMirrorRow {
  readonly enabled: number;
  readonly mirror_outbox_mode: string;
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

  const addEyesReactionToRow = Effect.fn("SlackOutboundMirror.addEyesReaction")(function* (
    botToken: string,
    row: { readonly team_id: string; readonly channel_id: string; readonly ts: string },
  ) {
    const ok = yield* slackClient
      .addReaction({
        botToken,
        channel: row.channel_id,
        timestamp: row.ts,
        name: "eyes",
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("SlackOutboundMirror failed to add eyes reaction", {
            channelId: row.channel_id,
            error: error.message,
          }).pipe(Effect.as(false)),
        ),
      );
    if (!ok) return;
    yield* db.sql`
      UPDATE hub_slack_messages
      SET delivery_state = 'eyes_added'
      WHERE team_id = ${row.team_id}
        AND channel_id = ${row.channel_id}
        AND ts = ${row.ts}
        AND direction = 'inbound'
        AND delivery_state = 'accepted'
    `.pipe(Effect.ignore);
  });

  const swapInboundReaction = Effect.fn("SlackOutboundMirror.swapInboundReaction")(function* (
    botToken: string,
    row: InboundMessageRow,
    outcome: "ok" | "error",
  ) {
    if (row.delivery_state === "eyes_added") {
      yield* slackClient
        .removeReaction({
          botToken,
          channel: row.channel_id,
          timestamp: row.ts,
          name: "eyes",
        })
        .pipe(Effect.ignore);
    }
    const reactionName = outcome === "ok" ? "white_check_mark" : "warning";
    const ok = yield* slackClient
      .addReaction({
        botToken,
        channel: row.channel_id,
        timestamp: row.ts,
        name: reactionName,
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("SlackOutboundMirror failed to add terminal reaction", {
            channelId: row.channel_id,
            reactionName,
            error: error.message,
          }).pipe(Effect.as(false)),
        ),
      );
    if (!ok) return;
    const nextState = outcome === "ok" ? "reacted_ok" : "reacted_error";
    yield* db.sql`
      UPDATE hub_slack_messages
      SET delivery_state = ${nextState}
      WHERE team_id = ${row.team_id}
        AND channel_id = ${row.channel_id}
        AND ts = ${row.ts}
        AND direction = 'inbound'
        AND delivery_state IN ('accepted', 'eyes_added')
    `.pipe(Effect.ignore);
  });

  const onInboundAccepted: SlackOutboundMirror["Service"]["onInboundAccepted"] = Effect.fn(
    "SlackOutboundMirror.onInboundAccepted",
  )(function* (input) {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok || active.teamId !== input.teamId) return;
    yield* addEyesReactionToRow(active.botToken, {
      team_id: input.teamId,
      channel_id: input.channelId,
      ts: input.ts,
    });
  });

  const onCoordinatorRunSettled: SlackOutboundMirror["Service"]["onCoordinatorRunSettled"] =
    Effect.fn("SlackOutboundMirror.onCoordinatorRunSettled")(function* (input) {
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) return;
      const rows = yield* db.sql<InboundMessageRow>`
        SELECT m.team_id, m.channel_id, m.ts, m.thread_ts, m.delivery_state
        FROM hub_slack_messages m
        INNER JOIN hub_inbox_events e ON e.id = m.inbox_event_id
        WHERE m.project_id = ${input.projectId}
          AND e.coordinator_run_id = ${input.runId}
          AND m.team_id = ${active.teamId}
          AND m.direction = 'inbound'
          AND m.delivery_state IN ('accepted', 'eyes_added')
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageRow>));
      const outcome = input.status === "completed" ? "ok" : "error";
      for (const row of rows) {
        yield* swapInboundReaction(active.botToken, row, outcome);
      }
    });

  const onInboxEventsFailed: SlackOutboundMirror["Service"]["onInboxEventsFailed"] = Effect.fn(
    "SlackOutboundMirror.onInboxEventsFailed",
  )(function* (input) {
    if (input.inboxEventIds.length === 0) return;
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;
    const rows = yield* db.sql<InboundMessageRow>`
      SELECT team_id, channel_id, ts, thread_ts, delivery_state
      FROM hub_slack_messages
      WHERE project_id = ${input.projectId}
        AND team_id = ${active.teamId}
        AND direction = 'inbound'
        AND delivery_state IN ('accepted', 'eyes_added')
        AND ${db.sql.in("inbox_event_id", input.inboxEventIds)}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageRow>));
    for (const row of rows) {
      yield* swapInboundReaction(active.botToken, row, "error");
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
      const hubRows = yield* db.sql<SlackHubMirrorRow>`
        SELECT enabled, mirror_outbox_mode
        FROM hub_slack_hubs
        WHERE project_id = ${message.projectId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackHubMirrorRow>));
      const hubRow = hubRows[0];
      if (hubRow === undefined || hubRow.enabled !== 1 || hubRow.mirror_outbox_mode === "off") {
        return { delivered: false, reason: "hub_disabled" };
      }

      const alreadySent = yield* db.sql<{ readonly ts: string }>`
        SELECT ts FROM hub_slack_messages
        WHERE outbox_id = ${message.id}
          AND direction = 'outbound'
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly ts: string }>));
      if (alreadySent[0] !== undefined) {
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
            AND m.direction = 'inbound'
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboundDestinationRow>));
        if (destinations.length === 0) {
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
          return { delivered: false, reason: "multi_destination_refused" };
        }
        target = destinations[0]!;
      } else {
        return { delivered: false, reason: "no_correlation" };
      }

      if (target.team_id !== active.teamId) {
        return { delivered: false, reason: "team_mismatch" };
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
          Effect.catch((error) =>
            Effect.logWarning("SlackOutboundMirror failed to post correlated reply", {
              projectId: message.projectId,
              outboxId: message.id,
              channelId: target.channel_id,
              error: error.message,
            }).pipe(Effect.as({ ok: false as const })),
          ),
        );

      if (!posted.ok) {
        return { delivered: false, reason: "send_failed" };
      }

      const createdAt = yield* nowIso;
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

    // 1. Ensure accepted inbound messages have the eyes reaction.
    const pendingEyes = yield* db.sql<InboundMessageRow>`
      SELECT team_id, channel_id, ts, thread_ts, delivery_state
      FROM hub_slack_messages
      WHERE team_id = ${active.teamId}
        AND direction = 'inbound'
        AND delivery_state = 'accepted'
      ORDER BY created_at ASC
      LIMIT 25
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageRow>));
    for (const row of pendingEyes) {
      yield* addEyesReactionToRow(active.botToken, row);
    }

    // 2. Recover any correlated outbox messages missed across a restart.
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
      INNER JOIN hub_slack_hubs h ON h.project_id = o.project_id
      WHERE h.enabled = 1
        AND h.mirror_outbox_mode != 'off'
        AND o.level != 'silent'
        AND o.created_at >= ${cutoff}
        AND (o.reply_to_inbox_event_id IS NOT NULL OR o.source_run_id IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM hub_slack_messages m
          WHERE m.outbox_id = o.id AND m.direction = 'outbound'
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
        Stream.runForEach(outboxService.subscribePublished, (message) =>
          deliverOutboxMessage(message).pipe(Effect.asVoid, Effect.ignore),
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
