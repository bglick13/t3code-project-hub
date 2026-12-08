import type {
  ProjectHubSlackConnectionState,
  ProjectHubSlackCreateLinkCodeResult,
  ProjectHubSlackHubConfig,
  ProjectHubSlackMirrorOutboxMode,
  ProjectHubSlackStatus,
  ProjectHubSlackUser,
  ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "../ProjectHubErrors.ts";
import * as ProjectHubService from "../ProjectHubService.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import { isoFromEpochMs, nowEpochMs, nowIso, scrubInlineSecrets } from "../projectHubUtils.ts";
import {
  isSlackInteractiveOutboxFenced,
  parseStoredActionHandles,
  resolveOpaqueActionHandle,
  type SlackInteractiveEnvelope,
  validateInteractiveBlockAction,
} from "./SlackBlocks.ts";
import * as SlackClient from "./SlackClient.ts";
import * as SlackOutboundMirror from "./SlackOutboundMirror.ts";
import {
  buildSlackCreateAppUrl,
  extractAppIdFromAppToken,
  getEffectiveSlackHubTag,
  isHumanSideChatterInBoundThread,
  isValidSlackChannelId,
  isValidSlackUserId,
  maskTokenLast4,
  matchSlackHubsByTarget,
  normalizeSlackHandle,
  parseLinkCommand,
  resolveSlackRoute,
  SLACK_APP_MANIFEST_YAML,
  type SlackEventsApiEnvelope,
  type SlackRoutableHub,
  unwrapSlackMrkdwn,
  validateInboundSlackEvent,
} from "./SlackRouting.ts";

const SLACK_APP_TOKEN_SECRET_NAME = "project-hub-slack-app-token";
const SLACK_BOT_TOKEN_SECRET_NAME = SlackOutboundMirror.SLACK_BOT_TOKEN_SECRET_NAME;

const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const LINK_CODE_MAX_ATTEMPTS = 5;
const LINK_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LINK_ATTEMPTS_PER_USER_PER_MINUTE = 3;

const OPERATOR_LIMIT_PER_MINUTE = 10;
const OPERATOR_LIMIT_PER_HOUR = 60;
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const CHURN_WINDOW_MS = 120_000;
const CHURN_THRESHOLD = 3;

const INITIAL_RECONNECT_BACKOFF_MS = 1_500;
const MAX_RECONNECT_BACKOFF_MS = 30_000;
const INBOUND_DEDUPE_TTL_MS = 10 * 60 * 1000;
const INBOUND_DEDUPE_MAX_ENTRIES = 2_000;
const INBOUND_QUEUE_CAPACITY = 256;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000;
const USER_NAME_CACHE_TTL_MS = 60 * 60 * 1000;
const USER_NAME_CACHE_MAX_ENTRIES = 500;
const CONTEXT_FETCH_TIMEOUT_MS = 3_000;
const CHANNEL_CONTEXT_LIMIT = 15;
const THREAD_CONTEXT_LIMIT = 25;
const THREAD_REPLIES_PAGE_LIMIT = 100;
const MAX_THREAD_REPLIES_PAGES = 5;

type SlackRecentContextMessage = {
  readonly author: string;
  readonly ts: string;
  readonly text: string;
};

type SlackRecentContext = {
  readonly source: "channel" | "thread";
  readonly messages: ReadonlyArray<SlackRecentContextMessage>;
};

interface WorkspaceRow {
  readonly team_id: string;
  readonly team_name: string;
  readonly app_id: string;
  readonly bot_user_id: string;
  readonly enabled: number;
  readonly updated_at: string;
}

interface SlackUserRow {
  readonly team_id: string;
  readonly user_id: string;
  readonly display_name: string;
  readonly added_by: string;
  readonly added_at: string;
}

interface SlackHubRow {
  readonly project_id: string;
  readonly hub_enabled: number;
  readonly slack_enabled: number | null;
  readonly handle: string | null;
  readonly home_channel_id: string | null;
  readonly mirror_outbox_mode: string | null;
}

interface BoundThreadRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly thread_ts: string;
  readonly project_id: string;
}

interface PendingLinkCodeState {
  readonly code: string;
  readonly expiresAtMs: number;
  readonly remainingAttempts: number;
}

interface RuntimeConnectionState {
  readonly state: ProjectHubSlackConnectionState;
  readonly numConnections: number;
  readonly disconnectTimestampsMs: ReadonlyArray<number>;
  readonly lastError: string | null;
  readonly lastConnectedAt: string | null;
}

export type SlackInboundHandleResult =
  | { readonly outcome: "ignored_disabled" }
  | { readonly outcome: "ignored_copied_state" }
  | { readonly outcome: "ignored_policy_denied" }
  | { readonly outcome: "ignored_invalid"; readonly reason: string }
  | { readonly outcome: "ignored_unbound_channel_message" }
  | { readonly outcome: "ignored_unauthorized" }
  | { readonly outcome: "ignored_side_chatter" }
  | { readonly outcome: "rate_limited" }
  | { readonly outcome: "enrolled_user"; readonly userId: string }
  | { readonly outcome: "link_failed"; readonly reason: string }
  | { readonly outcome: "command_replied"; readonly command: string }
  | { readonly outcome: "hint_replied"; readonly reason: string }
  | { readonly outcome: "deduplicated" }
  | { readonly outcome: "enqueued"; readonly projectId: ProjectId; readonly inboxEventId: string };

export type SlackInteractiveHandleResult =
  | { readonly outcome: "ignored_disabled" }
  | { readonly outcome: "ignored_copied_state" }
  | { readonly outcome: "ignored_policy_denied" }
  | { readonly outcome: "ignored_invalid"; readonly reason: string }
  | { readonly outcome: "ignored_link_button" }
  | { readonly outcome: "ignored_unauthorized" }
  | { readonly outcome: "ignored_hub_disabled" }
  | { readonly outcome: "rejected_unknown_message" }
  | { readonly outcome: "rejected_invalid_handle" }
  | { readonly outcome: "rejected_fenced_review" }
  | { readonly outcome: "rejected_validation"; readonly reason: string }
  | { readonly outcome: "stale_conflict"; readonly projectId: ProjectId; readonly outboxId: string }
  | {
      readonly outcome: "already_dismissed";
      readonly projectId: ProjectId;
      readonly outboxId: string;
    }
  | {
      readonly outcome: "answered";
      readonly projectId: ProjectId;
      readonly outboxId: string;
      readonly optionId: string;
      readonly revision: number;
    };

type SlackInboundEnvelope =
  | { readonly _tag: "events_api"; readonly envelope: SlackEventsApiEnvelope }
  | { readonly _tag: "interactive"; readonly envelope: SlackInteractiveEnvelope };

export type ProjectHubSlackServiceError =
  | ProjectHubValidationError
  | ProjectHubConflictError
  | ProjectHubNotFoundError
  | ProjectHubStorageError;

export class ProjectHubSlackService extends Context.Service<
  ProjectHubSlackService,
  {
    readonly start: () => Effect.Effect<void>;
    readonly getStatus: () => Effect.Effect<ProjectHubSlackStatus, ProjectHubStorageError>;
    readonly connect: (input: {
      readonly appToken?: string | undefined;
      readonly botToken?: string | undefined;
      readonly enabled?: boolean | undefined;
    }) => Effect.Effect<ProjectHubSlackStatus, ProjectHubSlackServiceError>;
    readonly disconnect: (input?: {
      readonly clearTokens?: boolean | undefined;
    }) => Effect.Effect<ProjectHubSlackStatus, ProjectHubStorageError>;
    readonly createLinkCode: () => Effect.Effect<
      ProjectHubSlackCreateLinkCodeResult,
      ProjectHubSlackServiceError
    >;
    readonly updateUsers: (input: {
      readonly action: "add" | "remove";
      readonly userId: string;
      readonly displayName?: string | undefined;
    }) => Effect.Effect<ProjectHubSlackStatus, ProjectHubSlackServiceError>;
    readonly updateHub: (input: {
      readonly projectId: ProjectId;
      readonly enabled?: boolean | undefined;
      readonly handle?: string | null | undefined;
      readonly homeChannelId?: string | null | undefined;
      readonly mirrorOutboxMode?: ProjectHubSlackMirrorOutboxMode | undefined;
    }) => Effect.Effect<ProjectHubSlackStatus, ProjectHubSlackServiceError>;
    readonly handleEventsApiEnvelope: (
      envelope: SlackEventsApiEnvelope,
    ) => Effect.Effect<SlackInboundHandleResult>;
    readonly handleInteractiveEnvelope: (
      envelope: SlackInteractiveEnvelope,
    ) => Effect.Effect<SlackInteractiveHandleResult>;
  }
>()("t3/projectHub/slack/ProjectHubSlackService") {}

const threadKey = (teamId: string, channelId: string, threadTs: string): string =>
  `${teamId}:${channelId}:${threadTs}`;

const normalizeMirrorMode = (raw: string | null | undefined): ProjectHubSlackMirrorOutboxMode =>
  raw === "off" || raw === "correlated_only" || raw === "attention" ? raw : "correlated_only";

const constantTimeCodeEquals = (expected: string, actual: string): boolean => {
  const maxLen = Math.max(expected.length, actual.length);
  let diff = expected.length ^ actual.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (expected.charCodeAt(i) || 0) ^ (actual.charCodeAt(i) || 0);
  }
  return diff === 0;
};

const pruneWindow = (timestamps: ReadonlyArray<number>, cutoffMs: number): Array<number> =>
  timestamps.filter((ts) => ts >= cutoffMs);

const parseSlackTsParts = (ts: string): readonly [number, number] | null => {
  const dot = ts.indexOf(".");
  const secStr = dot === -1 ? ts : ts.slice(0, dot);
  const fracStr =
    dot === -1
      ? "0"
      : ts
          .slice(dot + 1)
          .padEnd(6, "0")
          .slice(0, 6);
  const sec = Number.parseInt(secStr, 10);
  const frac = Number.parseInt(fracStr, 10);
  return Number.isFinite(sec) && Number.isFinite(frac) ? [sec, frac] : null;
};

const compareSlackTs = (a: string, b: string): number => {
  const pa = parseSlackTsParts(a);
  const pb = parseSlackTsParts(b);
  if (pa !== null && pb !== null) {
    if (pa[0] !== pb[0]) return pa[0] - pb[0];
    if (pa[1] !== pb[1]) return pa[1] - pb[1];
  }
  return a < b ? -1 : a > b ? 1 : 0;
};

const extractHistoryMessageText = (message: SlackClient.SlackHistoryMessage): string => {
  const mainText = message.text.trim();
  if (mainText.length > 0) {
    return unwrapSlackMrkdwn(mainText).trim();
  }
  const parts: Array<string> = [];
  for (const attachment of message.attachments) {
    const attParts: Array<string> = [];
    if (attachment.pretext !== undefined && attachment.pretext.trim().length > 0) {
      attParts.push(attachment.pretext.trim());
    }
    if (attachment.title !== undefined && attachment.title.trim().length > 0) {
      attParts.push(attachment.title.trim());
    }
    if (attachment.text !== undefined && attachment.text.trim().length > 0) {
      attParts.push(attachment.text.trim());
    }
    if (
      attParts.length === 0 &&
      attachment.fallback !== undefined &&
      attachment.fallback.trim().length > 0
    ) {
      attParts.push(attachment.fallback.trim());
    }
    if (attParts.length > 0) {
      parts.push(attParts.join("\n"));
    }
  }
  if (parts.length === 0) return "";
  return unwrapSlackMrkdwn(parts.join("\n")).trim();
};

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const hubServiceOpt = yield* Effect.serviceOption(ProjectHubService.ProjectHubService);
  const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const stateOwnership = yield* StateOwnership.StateOwnership;
  const slackClient = yield* SlackClient.SlackClient;
  const outboundMirror = yield* SlackOutboundMirror.SlackOutboundMirror;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);

  const inboundMutex = Semaphore.makeUnsafe(1);
  const socketControlMutex = Semaphore.makeUnsafe(1);

  const boundThreads = new Map<string, ProjectId>();
  const recentInboundEvents = new Map<string, number>();
  const userNameCache = new Map<
    string,
    { readonly displayName: string; readonly expiresAtMs: number }
  >();
  const operatorRateWindows = new Map<string, Array<number>>();
  const linkRateWindows = new Map<string, Array<number>>();

  const pendingLinkCodeRef = yield* Ref.make<PendingLinkCodeState | null>(null);
  const socketFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
  const connectionStateRef = yield* Ref.make<RuntimeConnectionState>({
    state: "disconnected",
    numConnections: 0,
    disconnectTimestampsMs: [],
    lastError: null,
    lastConnectedAt: null,
  });

  // Service-owned bounded queues & scope keep ACKed Socket Mode envelopes alive across reconnects
  // while keeping slow Slack HTTP calls (👀 reactions, command replies) off the SQLite commit path.
  const handlerScope = yield* Scope.make();
  const inboundQueue = yield* Queue.bounded<SlackInboundEnvelope, Cause.Done>(
    INBOUND_QUEUE_CAPACITY,
  );
  const reactionQueue = yield* Queue.dropping<
    { readonly teamId: string; readonly channelId: string; readonly ts: string },
    Cause.Done
  >(INBOUND_QUEUE_CAPACITY);
  const statelessReplyQueue = yield* Queue.dropping<
    {
      readonly botToken: string;
      readonly channel: string;
      readonly threadTs: string;
      readonly text: string;
    },
    Cause.Done
  >(INBOUND_QUEUE_CAPACITY);

  const checkAndRecordInboundDedupe = (key: string, nowMs: number): boolean => {
    const cutoff = nowMs - INBOUND_DEDUPE_TTL_MS;
    const existing = recentInboundEvents.get(key);
    if (existing !== undefined && existing >= cutoff) {
      return true;
    }
    if (existing !== undefined) {
      recentInboundEvents.delete(key);
    }
    for (const [entryKey, ts] of recentInboundEvents) {
      if (ts < cutoff) {
        recentInboundEvents.delete(entryKey);
      } else {
        break;
      }
    }
    while (recentInboundEvents.size >= INBOUND_DEDUPE_MAX_ENTRIES) {
      const oldestKey = recentInboundEvents.keys().next().value;
      if (oldestKey === undefined) break;
      recentInboundEvents.delete(oldestKey);
    }
    recentInboundEvents.set(key, nowMs);
    return false;
  };

  const getPolicyDeniedBy = (): string | null =>
    Option.isSome(managedPolicyOpt)
      ? (ManagedPolicy.deniedBy(managedPolicyOpt.value, "webhookTasks") ?? null)
      : null;

  const hydrateBoundThreads = Effect.fn("ProjectHubSlackService.hydrateBoundThreads")(function* () {
    const rows = yield* db.sql<BoundThreadRow>`
      SELECT team_id, channel_id, thread_ts, project_id
      FROM hub_slack_threads
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BoundThreadRow>));
    boundThreads.clear();
    for (const row of rows) {
      boundThreads.set(
        threadKey(row.team_id, row.channel_id, row.thread_ts),
        row.project_id as ProjectId,
      );
    }
  });

  yield* hydrateBoundThreads();
  const unregisterBoundThreadListener = yield* outboundMirror.registerBoundThreadListener(
    (binding) => {
      boundThreads.set(
        threadKey(binding.teamId, binding.channelId, binding.threadTs),
        binding.projectId,
      );
    },
  );

  const readSecretString = (name: string) =>
    Option.isNone(secretStoreOpt)
      ? Effect.succeed<string | null>(null)
      : secretStoreOpt.value.get(name).pipe(
          Effect.map(
            Option.match({
              onNone: () => null,
              onSome: (bytes) => {
                const text = new TextDecoder().decode(bytes).trim();
                return text.length > 0 ? text : null;
              },
            }),
          ),
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: `slack.secret.get.${name}`, cause }),
          ),
        );

  const writeSecretString = (name: string, value: string) =>
    Option.isNone(secretStoreOpt)
      ? Effect.fail(
          new ProjectHubStorageError({
            operation: `slack.secret.set.${name}`,
            cause: "ServerSecretStore is unavailable",
          }),
        )
      : secretStoreOpt.value
          .set(name, new TextEncoder().encode(value.trim()))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: `slack.secret.set.${name}`, cause }),
            ),
          );

  const removeSecretString = (name: string) =>
    Option.isNone(secretStoreOpt)
      ? Effect.void
      : secretStoreOpt.value
          .remove(name)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: `slack.secret.remove.${name}`, cause }),
            ),
          );

  const readWorkspaceRow = Effect.fnUntraced(function* () {
    const rows = yield* db.sql<WorkspaceRow>`
      SELECT team_id, team_name, app_id, bot_user_id, enabled, updated_at
      FROM hub_slack_workspace
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "slack.readWorkspace", cause }),
      ),
    );
    return rows[0] ?? null;
  });

  const loadProjectTitles = Effect.fnUntraced(function* () {
    const titles = new Map<string, string>();
    if (Option.isSome(projectServiceOpt)) {
      const snapshot = yield* projectServiceOpt.value.snapshot.pipe(
        Effect.orElseSucceed(() => ({
          projects: [] as ReadonlyArray<{ readonly id: string; readonly title: string }>,
        })),
      );
      for (const project of snapshot.projects) {
        titles.set(project.id, project.title);
      }
    }
    return titles;
  });

  const loadHubConfigs = Effect.fnUntraced(function* () {
    const rows = yield* db.sql<SlackHubRow>`
      SELECT
        p.project_id,
        p.enabled AS hub_enabled,
        s.enabled AS slack_enabled,
        s.handle,
        s.home_channel_id,
        s.mirror_outbox_mode
      FROM hub_projects p
      LEFT JOIN hub_slack_hubs s ON s.project_id = p.project_id
      ORDER BY p.created_at ASC, p.project_id ASC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "slack.listHubs", cause }),
      ),
    );
    const titles = yield* loadProjectTitles();
    return rows.map((row): ProjectHubSlackHubConfig => ({
      projectId: row.project_id as ProjectId,
      projectTitle: titles.get(row.project_id) ?? row.project_id,
      hubEnabled: row.hub_enabled === 1,
      enabled: row.slack_enabled === 1,
      handle: row.handle,
      homeChannelId: row.home_channel_id,
      mirrorOutboxMode: normalizeMirrorMode(row.mirror_outbox_mode),
    }));
  });

  const loadRoutableEnabledHubs = Effect.fnUntraced(function* (): Effect.fn.Return<
    ReadonlyArray<SlackRoutableHub>,
    ProjectHubStorageError
  > {
    const hubs = yield* loadHubConfigs();
    return hubs
      .filter((hub) => hub.hubEnabled && hub.enabled)
      .map((hub) => ({
        projectId: hub.projectId,
        projectTitle: hub.projectTitle,
        handle: hub.handle,
        homeChannelId: hub.homeChannelId,
      }));
  });

  const stopSocketLoop = Effect.fn("ProjectHubSlackService.stopSocketLoop")(function* () {
    const existing = yield* Ref.getAndSet(socketFiberRef, null);
    if (existing !== null) {
      yield* Fiber.interrupt(existing).pipe(Effect.ignore);
    }
    yield* Ref.update(connectionStateRef, (prev) => ({
      ...prev,
      state: "disconnected" as const,
      numConnections: 0,
    }));
  });

  const postStatelessReply = (botToken: string, channel: string, threadTs: string, text: string) =>
    slackClient
      .chatPostMessage({
        botToken,
        channel,
        threadTs,
        text,
        unfurlLinks: false,
        unfurlMedia: false,
      })
      .pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning("ProjectHubSlackService failed to post reply", {
            channel,
            error: error.message,
          }),
        ),
      );

  const enqueueStatelessReply = (
    botToken: string,
    channel: string,
    threadTs: string,
    text: string,
  ): void => {
    Queue.offerUnsafe(statelessReplyQueue, { botToken, channel, threadTs, text });
  };

  const enqueueReactionEyes = (input: {
    readonly teamId: string;
    readonly channelId: string;
    readonly ts: string;
  }): void => {
    Queue.offerUnsafe(reactionQueue, input);
  };

  const resolveSlackUserName = Effect.fn("ProjectHubSlackService.resolveSlackUserName")(function* (
    teamId: string,
    botToken: string,
    userId: string,
  ) {
    const cacheKey = `${teamId}:${userId}`;
    const currentMs = yield* nowEpochMs;
    const cached = userNameCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs > currentMs) {
      userNameCache.delete(cacheKey);
      userNameCache.set(cacheKey, cached);
      return cached.displayName;
    }
    if (cached !== undefined) {
      userNameCache.delete(cacheKey);
    }
    const fetched = yield* slackClient.usersInfo({ botToken, user: userId }).pipe(
      Effect.map((info) => info.displayName.trim()),
      Effect.catch((error) =>
        Effect.logWarning("ProjectHubSlackService failed to fetch Slack user info", {
          userId,
          error: error.message,
        }).pipe(Effect.as("")),
      ),
    );
    if (fetched.length === 0) {
      return `<@${userId}>`;
    }
    const safeName = scrubInlineSecrets(fetched);
    if (userNameCache.size >= USER_NAME_CACHE_MAX_ENTRIES) {
      const oldestKey = userNameCache.keys().next().value;
      if (oldestKey !== undefined) {
        userNameCache.delete(oldestKey);
      }
    }
    userNameCache.set(cacheKey, {
      displayName: safeName,
      expiresAtMs: currentMs + USER_NAME_CACHE_TTL_MS,
    });
    return safeName;
  });

  const fetchRecentSlackContext = Effect.fn("ProjectHubSlackService.fetchRecentSlackContext")(
    function* (input: {
      readonly botToken: string;
      readonly teamId: string;
      readonly channelId: string;
      readonly ts: string;
      readonly threadTs: string;
      readonly source: "channel" | "thread";
    }): Effect.fn.Return<SlackRecentContext | null> {
      const fetchEffect = Effect.gen(function* () {
        let rawMessages: ReadonlyArray<SlackClient.SlackHistoryMessage>;
        if (input.source === "channel") {
          const res = yield* slackClient.conversationsHistory({
            botToken: input.botToken,
            channel: input.channelId,
            latest: input.ts,
            limit: CHANNEL_CONTEXT_LIMIT,
          });
          rawMessages = res.messages;
        } else {
          const seenByTs = new Map<string, SlackClient.SlackHistoryMessage>();
          const seenCursors = new Set<string>();
          let cursor: string | undefined = undefined;
          for (let page = 0; page < MAX_THREAD_REPLIES_PAGES; page += 1) {
            const pageResult: SlackClient.SlackConversationsHistoryResult =
              yield* slackClient.conversationsReplies({
                botToken: input.botToken,
                channel: input.channelId,
                ts: input.threadTs,
                latest: input.ts,
                limit: THREAD_REPLIES_PAGE_LIMIT,
                ...(cursor !== undefined ? { cursor } : {}),
              });
            for (const msg of pageResult.messages) {
              if (!seenByTs.has(msg.ts)) {
                seenByTs.set(msg.ts, msg);
              }
            }
            const nextCursor = pageResult.nextCursor?.trim() ?? "";
            if (nextCursor.length === 0 || seenCursors.has(nextCursor)) {
              break;
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }
          rawMessages = Array.from(seenByTs.values());
        }

        const filtered = rawMessages
          .filter((msg) => {
            if (msg.ts === input.ts || compareSlackTs(msg.ts, input.ts) >= 0) return false;
            if (msg.team !== null && msg.team !== input.teamId) return false;
            if (msg.userTeam !== null && msg.userTeam !== input.teamId) return false;
            if (msg.sourceTeam !== null && msg.sourceTeam !== input.teamId) return false;
            return true;
          })
          .toSorted((a, b) => compareSlackTs(a.ts, b.ts));

        const extractedAll = filtered
          .map((msg) => ({ msg, text: extractHistoryMessageText(msg) }))
          .filter((entry) => entry.text.length > 0);
        if (extractedAll.length === 0) return null;

        let extracted = extractedAll;
        if (input.source === "thread" && extractedAll.length > THREAD_CONTEXT_LIMIT) {
          const parentIdx = extractedAll.findIndex((entry) => entry.msg.ts === input.threadTs);
          if (parentIdx !== -1) {
            const parentEntry = extractedAll[parentIdx]!;
            const replies = extractedAll.filter((_, idx) => idx !== parentIdx);
            extracted = [parentEntry, ...replies.slice(-(THREAD_CONTEXT_LIMIT - 1))];
          } else {
            extracted = extractedAll.slice(-THREAD_CONTEXT_LIMIT);
          }
        }

        const uniqueUserIds = Array.from(
          new Set(
            extracted
              .map((entry) => entry.msg.user)
              .filter((userId): userId is string => userId !== null),
          ),
        );
        const resolvedUsers = new Map<string, string>();
        yield* Effect.forEach(
          uniqueUserIds,
          (userId) =>
            resolveSlackUserName(input.teamId, input.botToken, userId).pipe(
              Effect.tap((displayName) =>
                Effect.sync(() => {
                  resolvedUsers.set(userId, displayName);
                }),
              ),
            ),
          { concurrency: 5, discard: true },
        );

        const messages: Array<SlackRecentContextMessage> = extracted.map(({ msg, text }) => {
          const author =
            msg.user !== null
              ? (resolvedUsers.get(msg.user) ?? `<@${msg.user}>`)
              : msg.username !== null
                ? scrubInlineSecrets(msg.username.trim())
                : msg.botId !== null
                  ? `bot:${msg.botId}`
                  : "unknown";
          return { author, ts: msg.ts, text };
        });

        return messages.length > 0 ? { source: input.source, messages } : null;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("ProjectHubSlackService failed to fetch recent Slack context", {
            channelId: input.channelId,
            source: input.source,
            error: error.message,
          }).pipe(Effect.as(null)),
        ),
      );

      const timed = yield* fetchEffect.pipe(
        Effect.timeoutOption(Duration.millis(CONTEXT_FETCH_TIMEOUT_MS)),
      );
      if (Option.isNone(timed)) {
        yield* Effect.logWarning("ProjectHubSlackService timed out fetching recent Slack context", {
          channelId: input.channelId,
          source: input.source,
          timeoutMs: CONTEXT_FETCH_TIMEOUT_MS,
        });
        return null;
      }
      return timed.value;
    },
  );

  const formatHubLabel = (hub: SlackRoutableHub): string => {
    const tag = getEffectiveSlackHubTag(hub);
    if (tag === null) {
      return `${hub.projectTitle} (set a custom handle in Settings)`;
    }
    return hub.projectTitle.trim().toLowerCase() === tag
      ? `\`${tag}\``
      : `\`${tag}\` (${hub.projectTitle})`;
  };

  const formatEnabledHubsList = (hubs: ReadonlyArray<SlackRoutableHub>): string => {
    if (hubs.length === 0) {
      return "No Project Hubs are currently enabled for Slack. Enable a Hub in B3 Settings → Project Hub → Slack.";
    }
    const tagCounts = new Map<string, number>();
    const titleCounts = new Map<string, number>();
    for (const hub of hubs) {
      const tag = getEffectiveSlackHubTag(hub);
      if (tag !== null) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
      const titleKey = hub.projectTitle.trim().toLowerCase();
      titleCounts.set(titleKey, (titleCounts.get(titleKey) ?? 0) + 1);
    }
    return hubs
      .map((hub) => {
        const tag = getEffectiveSlackHubTag(hub);
        const titleKey = hub.projectTitle.trim().toLowerCase();
        const isColliding =
          (tag !== null && (tagCounts.get(tag) ?? 0) > 1) || (titleCounts.get(titleKey) ?? 0) > 1;
        const idSuffix = isColliding ? ` [\`${hub.projectId}\`]` : "";
        const homeLabel = hub.homeChannelId ? ` (home: <#${hub.homeChannelId}>)` : "";
        return `• ${formatHubLabel(hub)}${idSuffix}${homeLabel}`;
      })
      .join("\n");
  };

  const handleEventsApiEnvelopeInternal = Effect.fn(
    "ProjectHubSlackService.handleEventsApiEnvelope",
  )(function* (envelope: SlackEventsApiEnvelope): Effect.fn.Return<SlackInboundHandleResult> {
    if (stateOwnership.copiedFrom !== null) {
      return { outcome: "ignored_copied_state" };
    }
    if (getPolicyDeniedBy() !== null) {
      return { outcome: "ignored_policy_denied" };
    }
    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    if (workspace === null || workspace.enabled !== 1) {
      return { outcome: "ignored_disabled" };
    }

    const validation = validateInboundSlackEvent(envelope, {
      teamId: workspace.team_id,
      appId: workspace.app_id,
      botUserId: workspace.bot_user_id,
    });
    if (!validation.ok) {
      return { outcome: "ignored_invalid", reason: validation.reason };
    }
    const event = validation.event;

    // Strict Option C ingress filter: any non-mention channel message outside a bound thread is
    // discarded immediately in memory with zero SQLite queries and zero content logging.
    const tKey = threadKey(event.teamId, event.channelId, event.threadTs);
    const cachedBoundProjectId = boundThreads.get(tKey) ?? null;
    if (event.eventType === "message" && !event.isDm && cachedBoundProjectId === null) {
      return { outcome: "ignored_unbound_channel_message" };
    }

    const botToken = yield* readSecretString(SLACK_BOT_TOKEN_SECRET_NAME).pipe(
      Effect.orElseSucceed(() => null),
    );

    const userRows = yield* db.sql<SlackUserRow>`
      SELECT team_id, user_id, display_name, added_by, added_at
      FROM hub_slack_users
      WHERE team_id = ${event.teamId}
        AND user_id = ${event.userId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackUserRow>));
    const authorizedUser = userRows[0];

    if (authorizedUser === undefined) {
      // Fail-closed: unauthorized users may ONLY attempt a DM `link <code>` handshake.
      if (!event.isDm) {
        return { outcome: "ignored_unauthorized" };
      }
      const candidateCode = parseLinkCommand(event.rawText, workspace.bot_user_id);
      if (candidateCode === null) {
        return { outcome: "ignored_unauthorized" };
      }
      const nowMs = yield* nowEpochMs;
      const recentAttempts = pruneWindow(
        linkRateWindows.get(event.userId) ?? [],
        nowMs - ONE_MINUTE_MS,
      );
      if (recentAttempts.length >= LINK_ATTEMPTS_PER_USER_PER_MINUTE) {
        linkRateWindows.set(event.userId, recentAttempts);
        return { outcome: "link_failed", reason: "rate_limited" };
      }
      recentAttempts.push(nowMs);
      linkRateWindows.set(event.userId, recentAttempts);

      const pending = yield* Ref.get(pendingLinkCodeRef);
      if (pending === null || nowMs > pending.expiresAtMs || pending.remainingAttempts <= 0) {
        yield* Ref.set(pendingLinkCodeRef, null);
        if (botToken !== null) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "That link code is invalid or expired. Generate a new code in B3 Settings → Project Hub → Slack.",
          );
        }
        return { outcome: "link_failed", reason: "expired_or_missing" };
      }
      if (!constantTimeCodeEquals(pending.code, candidateCode)) {
        const nextRemaining = Math.max(0, pending.remainingAttempts - 1);
        yield* Ref.set(
          pendingLinkCodeRef,
          nextRemaining > 0 ? { ...pending, remainingAttempts: nextRemaining } : null,
        );
        if (botToken !== null) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            nextRemaining > 0
              ? "Invalid link code. Double-check the code in B3 Settings → Project Hub → Slack."
              : "Too many failed attempts. Generate a new link code in B3 Settings → Project Hub → Slack.",
          );
        }
        return { outcome: "link_failed", reason: "mismatch" };
      }

      const addedAt = yield* nowIso;
      yield* db.sql`
        INSERT INTO hub_slack_users (team_id, user_id, display_name, added_by, added_at)
        VALUES (${event.teamId}, ${event.userId}, ${event.userId}, 'dm_link_code', ${addedAt})
        ON CONFLICT(team_id, user_id) DO NOTHING
      `.pipe(Effect.ignore);
      yield* Ref.set(pendingLinkCodeRef, null);
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Authorized. You can now message enabled B3 Project Hubs from Slack by project name or custom handle. Send `hubs` to see available Hubs or `help` for commands.",
        );
      }
      return { outcome: "enrolled_user", userId: event.userId };
    }

    // Inside a bound channel thread, ignore human-to-human side-chatter starting with `<@U_OTHER>`
    // unless the bot itself was also mentioned.
    if (
      event.eventType === "message" &&
      !event.isDm &&
      isHumanSideChatterInBoundThread(event.rawText, workspace.bot_user_id)
    ) {
      return { outcome: "ignored_side_chatter" };
    }

    // Deduplicate dual app_mention + message.channels/groups deliveries BEFORE rate limiting
    // and stateless command execution while keeping durable SQLite dedupe in enqueueIfUnseen.
    const nowMs = yield* nowEpochMs;
    const inboundDedupeKey = `${event.teamId}:${event.channelId}:${event.ts}`;
    if (checkAndRecordInboundDedupe(inboundDedupeKey, nowMs)) {
      return { outcome: "deduplicated" };
    }

    // In-memory per-operator rate limiting: 10/min and 60/hr.
    const hourWindow = pruneWindow(
      operatorRateWindows.get(event.userId) ?? [],
      nowMs - ONE_HOUR_MS,
    );
    const minuteCount = hourWindow.filter((ts) => ts >= nowMs - ONE_MINUTE_MS).length;
    if (minuteCount >= OPERATOR_LIMIT_PER_MINUTE || hourWindow.length >= OPERATOR_LIMIT_PER_HOUR) {
      operatorRateWindows.set(event.userId, hourWindow);
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Rate limit reached (max 10 messages/minute, 60/hour). Please wait a moment before sending another message.",
        );
      }
      return { outcome: "rate_limited" };
    }
    hourWindow.push(nowMs);
    operatorRateWindows.set(event.userId, hourWindow);

    const enabledHubs = yield* loadRoutableEnabledHubs().pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<SlackRoutableHub>),
    );
    const boundProjectId =
      cachedBoundProjectId ??
      (yield* db.sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_slack_threads
        WHERE team_id = ${event.teamId}
          AND channel_id = ${event.channelId}
          AND thread_ts = ${event.threadTs}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => (rows[0]?.project_id as ProjectId | undefined) ?? null),
        Effect.orElseSucceed(() => null),
      ));
    if (boundProjectId !== null) {
      boundThreads.set(tKey, boundProjectId);
    }

    const decision = resolveSlackRoute({
      rawText: event.rawText,
      botUserId: workspace.bot_user_id,
      channelId: event.channelId,
      isDm: event.isDm,
      boundProjectId,
      enabledHubs,
    });

    if (decision.kind === "command") {
      if (botToken === null) {
        return { outcome: "command_replied", command: decision.command };
      }
      if (decision.command === "help") {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          [
            "*B3 Project Hub Slack commands:*",
            "• `hubs`: list Slack-enabled Project Hubs and tags",
            "• `<project>: <message>`, `#<project> <message>`, or `<Project Name>: <message>`: route a message to a specific Hub",
            "• `home <project>`: set this channel's default Hub",
            "• `home off`: clear this channel's default Hub",
            "• Follow-up replies in a bound thread route automatically without tagging the bot (start with `<@teammate>` to talk to a teammate undisturbed, or mention the bot with `<other-project>` for a one-off cross-hub message).",
          ].join("\n"),
        );
        return { outcome: "command_replied", command: "help" };
      }
      if (decision.command === "hubs") {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `*Slack-enabled Project Hubs:*\n${formatEnabledHubsList(enabledHubs)}`,
        );
        return { outcome: "command_replied", command: "hubs" };
      }
      if (decision.command === "link") {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Your Slack account is already authorized for this B3 environment.",
        );
        return { outcome: "command_replied", command: "link" };
      }
      if (decision.command === "home_show") {
        const currentHome = enabledHubs.find((hub) => hub.homeChannelId === event.channelId);
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          currentHome !== undefined
            ? `This channel's default Hub is ${formatHubLabel(currentHome)}.`
            : "This channel does not have a default Hub set. Run `home <project>` to set one.",
        );
        return { outcome: "command_replied", command: "home_show" };
      }
      if (decision.command === "home_off") {
        if (event.isDm) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "`home` commands only apply to channels, not direct messages.",
          );
          return { outcome: "command_replied", command: "home_off" };
        }
        const updatedAt = yield* nowIso;
        yield* db.sql`
          UPDATE hub_slack_hubs
          SET home_channel_id = NULL, updated_at = ${updatedAt}
          WHERE home_channel_id = ${event.channelId}
        `.pipe(Effect.ignore);
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Cleared this channel's default Hub.",
        );
        return { outcome: "command_replied", command: "home_off" };
      }
      if (decision.command === "home_set") {
        if (event.isDm) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            "`home <project>` only applies to channels, not direct messages.",
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        const matchedHubs = matchSlackHubsByTarget(enabledHubs, decision.handle);
        if (matchedHubs.length === 0) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            `No enabled Hub matches \`${decision.handle}\`.\n${formatEnabledHubsList(enabledHubs)}`,
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        if (matchedHubs.length > 1) {
          enqueueStatelessReply(
            botToken,
            event.channelId,
            event.threadTs,
            `Multiple enabled Hubs match \`${decision.handle}\`:\n${formatEnabledHubsList(matchedHubs)}\nSet a custom handle in B3 Settings → Project Hub → Slack to disambiguate.`,
          );
          return { outcome: "command_replied", command: "home_set" };
        }
        const targetHub = matchedHubs[0]!;
        const updatedAt = yield* nowIso;
        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.sql`
                UPDATE hub_slack_hubs
                SET home_channel_id = NULL, updated_at = ${updatedAt}
                WHERE home_channel_id = ${event.channelId}
                  AND project_id != ${targetHub.projectId}
              `;
              yield* db.sql`
                UPDATE hub_slack_hubs
                SET home_channel_id = ${event.channelId}, updated_at = ${updatedAt}
                WHERE project_id = ${targetHub.projectId}
              `;
            }),
          )
          .pipe(Effect.ignore);
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `Set this channel's default Hub to ${formatHubLabel(targetHub)}.`,
        );
        return { outcome: "command_replied", command: "home_set" };
      }
      return { outcome: "command_replied", command: decision.command };
    }

    if (decision.kind === "bound_thread_conflict") {
      if (botToken !== null) {
        const boundHub = enabledHubs.find((hub) => hub.projectId === decision.boundProjectId);
        const boundLabel = boundHub
          ? formatHubLabel(boundHub)
          : decision.boundHandle
            ? `\`${decision.boundHandle}\``
            : decision.boundProjectId;
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `This thread is already bound to ${boundLabel}. Mention the bot with \`${decision.requestedHandle}\` or start a new thread to message \`${decision.requestedHandle}\`.`,
        );
      }
      return { outcome: "hint_replied", reason: "bound_thread_conflict" };
    }

    if (decision.kind === "bound_hub_disabled") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "The Project Hub bound to this thread is currently disabled for Slack.",
        );
      }
      return { outcome: "hint_replied", reason: "bound_hub_disabled" };
    }

    if (decision.kind === "unknown_handle") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `No enabled Hub matches \`${decision.requestedHandle}:\`.\n${formatEnabledHubsList(decision.enabledHubs)}`,
        );
      }
      return { outcome: "hint_replied", reason: "unknown_handle" };
    }

    if (decision.kind === "ambiguous_tag") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `Multiple enabled Hubs match \`${decision.requestedTag}\`:\n${formatEnabledHubsList(decision.matchingHubs)}\nSet a custom handle in B3 Settings → Project Hub → Slack or set a channel default with \`home <handle>\` to disambiguate.`,
        );
      }
      return { outcome: "hint_replied", reason: "ambiguous_tag" };
    }

    if (decision.kind === "empty_message") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          "Include a message after addressing the Hub.",
        );
      }
      return { outcome: "hint_replied", reason: "empty_message" };
    }

    if (decision.kind === "ambiguous") {
      if (botToken !== null) {
        enqueueStatelessReply(
          botToken,
          event.channelId,
          event.threadTs,
          `Which Project Hub should receive this message? Prefix with a project name or tag like \`<project>:\` or \`#<project>\` (or set a channel default with \`home <project>\`).\n${formatEnabledHubsList(decision.enabledHubs)}`,
        );
      }
      return { outcome: "hint_replied", reason: "ambiguous" };
    }

    // Routed to a concrete Project Hub: optionally fetch bounded surrounding Slack context
    // on top-level channel mentions, first mentions in an existing thread, or cross-hub mentions.
    const contextSource: "channel" | "thread" | null =
      event.isDm || botToken === null
        ? null
        : event.threadTs === event.ts
          ? "channel"
          : boundProjectId === null || decision.projectId !== boundProjectId
            ? "thread"
            : null;
    const recentContext =
      contextSource !== null && botToken !== null
        ? yield* fetchRecentSlackContext({
            botToken,
            teamId: workspace.team_id,
            channelId: event.channelId,
            ts: event.ts,
            threadTs: event.threadTs,
            source: contextSource,
          })
        : null;

    // Atomically deduplicate on (team_id, channel_id, ts) inside ProjectInboxService.enqueueIfUnseen
    // so dual app_mention + message.channels events commit exactly once.
    const dedupeKey = `slack:${event.teamId}:${event.channelId}:${event.ts}`;
    const sourceId = `slack:${event.channelId}:${event.ts}`;
    const committedAt = yield* nowIso;
    const payload = {
      text: decision.body,
      author:
        authorizedUser.display_name.trim().length > 0
          ? `${authorizedUser.display_name} (${event.userId})`
          : event.userId,
      slack: {
        teamId: event.teamId,
        channelId: event.channelId,
        threadTs: event.threadTs,
        messageTs: event.ts,
        userId: event.userId,
        channelType: event.channelType,
        isDm: event.isDm,
        ...(decision.handle !== null ? { handle: decision.handle } : {}),
        ...(recentContext !== null ? { recentContext } : {}),
      },
    };

    const enqueued = yield* inboxService
      .enqueueIfUnseen({
        projectId: decision.projectId,
        kind: "user_message",
        sourceType: "user",
        sourceId,
        dedupeKey,
        priority: 10,
        includeAllStatuses: true,
        payload,
        // Transactional callback shares the enclosing enqueueIfUnseen span.
        onInTransaction: Effect.fnUntraced(
          function* (inboxEvent) {
            yield* db.sql`
              INSERT INTO hub_slack_threads (
                team_id,
                channel_id,
                thread_ts,
                project_id,
                initiator_user_id,
                linked_task_ids_json,
                updated_at
              ) VALUES (
                ${event.teamId},
                ${event.channelId},
                ${event.threadTs},
                ${decision.projectId},
                ${event.userId},
                '[]',
                ${committedAt}
              )
              ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET
                updated_at = excluded.updated_at
            `;
            yield* db.sql`
              INSERT INTO hub_slack_messages (
                team_id,
                channel_id,
                ts,
                thread_ts,
                project_id,
                direction,
                inbox_event_id,
                delivery_state,
                created_at
              ) VALUES (
                ${event.teamId},
                ${event.channelId},
                ${event.ts},
                ${event.threadTs},
                ${decision.projectId},
                'inbound',
                ${inboxEvent.id},
                'accepted',
                ${committedAt}
              )
            `;
          },
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "slack.persistInbound", cause }),
          ),
        ),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("ProjectHubSlackService failed to enqueue Slack message", {
            projectId: decision.projectId,
            channelId: event.channelId,
            error: String(error),
          }).pipe(Effect.as(null)),
        ),
      );

    if (enqueued === null) {
      return { outcome: "deduplicated" };
    }

    // Preserve an existing thread binding on one-off cross-hub mentions (SQL ON CONFLICT also keeps project_id).
    if (boundProjectId === null) {
      boundThreads.set(tKey, decision.projectId);
    }
    // Dispatch eyes reaction asynchronously strictly AFTER durable SQLite inbox commit so slow
    // Slack HTTP / Retry-After sleeps never block committing subsequent ACKed envelopes.
    enqueueReactionEyes({
      teamId: event.teamId,
      channelId: event.channelId,
      ts: event.ts,
    });

    return {
      outcome: "enqueued",
      projectId: decision.projectId,
      inboxEventId: enqueued.id,
    };
  });

  const handleInteractiveEnvelopeInternal = Effect.fn(
    "ProjectHubSlackService.handleInteractiveEnvelope",
  )(function* (envelope: SlackInteractiveEnvelope): Effect.fn.Return<SlackInteractiveHandleResult> {
    if (stateOwnership.copiedFrom !== null) {
      return { outcome: "ignored_copied_state" };
    }
    if (getPolicyDeniedBy() !== null) {
      return { outcome: "ignored_policy_denied" };
    }
    const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
    if (workspace === null || workspace.enabled !== 1) {
      return { outcome: "ignored_disabled" };
    }

    const validation = validateInteractiveBlockAction(envelope, {
      teamId: workspace.team_id,
      appId: workspace.app_id,
      botUserId: workspace.bot_user_id,
    });
    if (!validation.ok) {
      return { outcome: "ignored_invalid", reason: validation.reason };
    }
    if (validation.action.kind === "artifact_link") {
      return { outcome: "ignored_link_button" };
    }
    const action = validation.action;

    const userRows = yield* db.sql<SlackUserRow>`
      SELECT team_id, user_id, display_name, added_by, added_at
      FROM hub_slack_users
      WHERE team_id = ${action.teamId}
        AND user_id = ${action.userId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackUserRow>));
    if (userRows[0] === undefined) {
      return { outcome: "ignored_unauthorized" };
    }

    // Resolve server-side mapping strictly from persisted (team_id, channel_id, ts);
    // never trust client-submitted projectId/outboxId/optionId.
    const msgRows = yield* db.sql<{
      readonly project_id: string;
      readonly outbox_id: string | null;
      readonly action_handles_json: string | null;
      readonly delivery_state: string;
    }>`
      SELECT project_id, outbox_id, action_handles_json, delivery_state
      FROM hub_slack_messages
      WHERE team_id = ${action.teamId}
        AND channel_id = ${action.channelId}
        AND ts = ${action.messageTs}
        AND direction = 'outbound'
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly project_id: string;
            readonly outbox_id: string | null;
            readonly action_handles_json: string | null;
            readonly delivery_state: string;
          }>,
      ),
    );
    const msgRow = msgRows[0];
    if (msgRow === undefined || msgRow.outbox_id === null) {
      return { outcome: "rejected_unknown_message" };
    }
    const projectId = msgRow.project_id as ProjectId;
    const outboxId = msgRow.outbox_id;

    // Re-verify hub_projects.enabled = 1 and hub_slack_hubs.enabled = 1.
    const hubRows = yield* db.sql<{
      readonly hub_enabled: number;
      readonly slack_enabled: number;
    }>`
      SELECT p.enabled AS hub_enabled, h.enabled AS slack_enabled
      FROM hub_projects p
      INNER JOIN hub_slack_hubs h ON h.project_id = p.project_id
      WHERE p.project_id = ${projectId}
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly hub_enabled: number; readonly slack_enabled: number }>,
      ),
    );
    const hubRow = hubRows[0];
    if (hubRow === undefined || hubRow.hub_enabled !== 1 || hubRow.slack_enabled !== 1) {
      return { outcome: "ignored_hub_disabled" };
    }

    // Load authoritative Outbox row and enforce Maintainer-review / sensitive approval fence.
    const outboxPage = yield* outboxService
      .listPage(projectId, { messageId: outboxId })
      .pipe(Effect.orElseSucceed(() => null));
    const outboxMessage = outboxPage?.messages[0] ?? null;
    if (outboxMessage === null) {
      return { outcome: "rejected_unknown_message" };
    }
    if (isSlackInteractiveOutboxFenced(outboxMessage)) {
      return { outcome: "rejected_fenced_review" };
    }

    const storedHandles = parseStoredActionHandles(msgRow.action_handles_json);
    if (storedHandles === null) {
      if (outboxMessage.status === "dismissed") {
        yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
        return { outcome: "already_dismissed", projectId, outboxId };
      }
      if (outboxMessage.answer !== null && outboxMessage.answer !== undefined) {
        yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
        return { outcome: "stale_conflict", projectId, outboxId };
      }
      return { outcome: "rejected_invalid_handle" };
    }

    const resolvedHandle = resolveOpaqueActionHandle(storedHandles, action.opaqueHandle);
    if (resolvedHandle === null) {
      return { outcome: "rejected_invalid_handle" };
    }

    if (outboxMessage.status === "dismissed") {
      yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
      return { outcome: "already_dismissed", projectId, outboxId };
    }

    const answerInput = {
      projectId,
      messageId: outboxId,
      optionId: resolvedHandle.optionId,
      expectedRevision: resolvedHandle.expectedRevision,
      answerChannel: "slack" as const,
      actor: {
        sessionId: `slack:${action.teamId}:${action.userId}`,
        subject: `slack:${action.userId}`,
        method: "slack",
        role: "operator" as const,
      },
    };

    const answerResult = yield* (
      Option.isSome(hubServiceOpt)
        ? hubServiceOpt.value.answerOutbox(answerInput)
        : outboxService.answer(answerInput)
    ).pipe(
      Effect.map((answered) => ({ kind: "answered" as const, answered })),
      Effect.catchTags({
        ProjectHubConflictError: () => Effect.succeed({ kind: "conflict" as const }),
        ProjectHubNotFoundError: () => Effect.succeed({ kind: "dismissed" as const }),
        ProjectHubNotEnabledError: () => Effect.succeed({ kind: "hub_disabled" as const }),
        ProjectHubValidationError: (error) =>
          Effect.succeed({ kind: "validation" as const, reason: error.reason }),
      }),
      Effect.catch((error) =>
        Effect.logWarning("ProjectHubSlackService failed to answer Outbox from Slack", {
          projectId,
          outboxId,
          error: error.message,
        }).pipe(Effect.as({ kind: "validation" as const, reason: "storage_error" })),
      ),
    );

    if (answerResult.kind === "hub_disabled") {
      return { outcome: "ignored_hub_disabled" };
    }

    if (answerResult.kind === "conflict") {
      yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
      return { outcome: "stale_conflict", projectId, outboxId };
    }
    if (answerResult.kind === "dismissed") {
      yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);
      return { outcome: "already_dismissed", projectId, outboxId };
    }
    if (answerResult.kind === "validation") {
      return { outcome: "rejected_validation", reason: answerResult.reason };
    }

    // Ensure the Slack card reflects the committed answer (idempotent if stateSync already ran).
    yield* outboundMirror.syncOutboxMessageState({ projectId, outboxId }).pipe(Effect.ignore);

    return {
      outcome: "answered",
      projectId,
      outboxId,
      optionId: resolvedHandle.optionId,
      revision: answerResult.answered.answerRevision ?? resolvedHandle.expectedRevision + 1,
    };
  });

  const handleEventsApiEnvelope: ProjectHubSlackService["Service"]["handleEventsApiEnvelope"] = (
    envelope,
  ) => inboundMutex.withPermits(1)(handleEventsApiEnvelopeInternal(envelope));

  const handleInteractiveEnvelope: ProjectHubSlackService["Service"]["handleInteractiveEnvelope"] =
    (envelope) => inboundMutex.withPermits(1)(handleInteractiveEnvelopeInternal(envelope));

  // Long-lived inbound worker survives WebSocket reconnects and drains cleanly on shutdown.
  const inboundWorkerFiber = yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(inboundQueue).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() => Option.none<SlackInboundEnvelope>()),
        );
        if (Option.isNone(next)) return;
        if (next.value._tag === "events_api") {
          yield* handleEventsApiEnvelope(next.value.envelope).pipe(Effect.asVoid, Effect.ignore);
        } else {
          yield* handleInteractiveEnvelope(next.value.envelope).pipe(Effect.asVoid, Effect.ignore);
        }
      }
    }).pipe(Effect.ignoreCause),
    handlerScope,
  );

  // Separate background workers for Slack HTTP side effects (👀 reactions & stateless replies)
  // so 429 Retry-After sleeps never stall the inbound SQLite commit worker.
  yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(reactionQueue).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() =>
            Option.none<{
              readonly teamId: string;
              readonly channelId: string;
              readonly ts: string;
            }>(),
          ),
        );
        if (Option.isNone(next)) return;
        yield* outboundMirror.onInboundAccepted(next.value).pipe(Effect.ignore);
      }
    }).pipe(Effect.ignoreCause),
    handlerScope,
  );

  yield* Effect.forkIn(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(statelessReplyQueue).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() =>
            Option.none<{
              readonly botToken: string;
              readonly channel: string;
              readonly threadTs: string;
              readonly text: string;
            }>(),
          ),
        );
        if (Option.isNone(next)) return;
        yield* postStatelessReply(
          next.value.botToken,
          next.value.channel,
          next.value.threadTs,
          next.value.text,
        );
      }
    }).pipe(Effect.ignoreCause),
    handlerScope,
  );

  const startSocketLoopIfReady = Effect.fn("ProjectHubSlackService.startSocketLoopIfReady")(
    function* () {
      yield* stopSocketLoop();
      if (stateOwnership.copiedFrom !== null) {
        yield* Ref.update(connectionStateRef, (prev) => ({
          ...prev,
          state: "paused_copied_state" as const,
          numConnections: 0,
        }));
        return;
      }
      if (getPolicyDeniedBy() !== null) {
        yield* Ref.update(connectionStateRef, (prev) => ({
          ...prev,
          state: "policy_disabled" as const,
          numConnections: 0,
        }));
        return;
      }
      const workspace = yield* readWorkspaceRow().pipe(Effect.orElseSucceed(() => null));
      if (workspace === null || workspace.enabled !== 1) {
        return;
      }
      const appToken = yield* readSecretString(SLACK_APP_TOKEN_SECRET_NAME).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (appToken === null) {
        return;
      }

      const loop = Effect.gen(function* () {
        let backoffMs = INITIAL_RECONNECT_BACKOFF_MS;
        while (true) {
          if (stateOwnership.copiedFrom !== null || getPolicyDeniedBy() !== null) {
            return;
          }
          yield* Ref.update(connectionStateRef, (prev) => ({
            ...prev,
            state: "connecting" as const,
          }));

          const opened = yield* slackClient.openSocketConnection(appToken).pipe(
            Effect.map((result) => ({ ok: true as const, url: result.url })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
          if (!opened.ok) {
            yield* Ref.update(connectionStateRef, (prev) => ({
              ...prev,
              state: "error" as const,
              numConnections: 0,
              lastError: opened.error.message,
            }));
            yield* Effect.sleep(Duration.millis(backoffMs));
            backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_BACKOFF_MS);
            continue;
          }

          const sessionResult = yield* slackClient
            .runSocketSession({
              socketUrl: opened.url,
              handlers: {
                // Socket lifecycle callbacks run inside the background socket loop.
                onHello: Effect.fnUntraced(function* (info) {
                  if (
                    workspace.app_id.length > 0 &&
                    info.appId !== null &&
                    info.appId.length > 0 &&
                    info.appId.toUpperCase() !== workspace.app_id
                  ) {
                    yield* Ref.update(connectionStateRef, (prev) => ({
                      ...prev,
                      state: "error" as const,
                      numConnections: 0,
                      lastError: `Slack Socket Mode app ID mismatch (expected ${workspace.app_id}, got ${info.appId}). Reconnect with App-Level (xapp-) and Bot (xoxb-) tokens from the same Slack app.`,
                    }));
                    return yield* new SlackClient.SlackClientError({
                      operation: "socket.hello",
                      slackError: "app_id_mismatch",
                    });
                  }
                  backoffMs = INITIAL_RECONNECT_BACKOFF_MS;
                  const connectedAt = yield* nowIso;
                  yield* Ref.update(connectionStateRef, (prev) => ({
                    ...prev,
                    state: "connected" as const,
                    numConnections: info.numConnections,
                    lastError: null,
                    lastConnectedAt: connectedAt,
                  }));
                }),
                onDisconnect: Effect.fnUntraced(function* (reason) {
                  const nowMs = yield* nowEpochMs;
                  yield* Ref.update(connectionStateRef, (prev) => ({
                    ...prev,
                    disconnectTimestampsMs: [
                      ...pruneWindow(prev.disconnectTimestampsMs, nowMs - CHURN_WINDOW_MS),
                      nowMs,
                    ],
                  }));
                  yield* Effect.logInfo("Slack Socket Mode received disconnect", { reason });
                }),
                tryEnqueueEventsApi: (envelope) =>
                  Queue.offerUnsafe(inboundQueue, { _tag: "events_api", envelope }),
                tryEnqueueInteractive: (envelope) =>
                  Queue.offerUnsafe(inboundQueue, { _tag: "interactive", envelope }),
              },
            })
            .pipe(
              Effect.map((outcome) => ({ ok: true as const, reason: outcome.reason })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            );

          if (!sessionResult.ok) {
            if (sessionResult.error.slackError === "app_id_mismatch") {
              // Fatal misconfiguration: stop reconnecting until the operator reconnects valid tokens.
              return;
            }
            const nowMs = yield* nowEpochMs;
            yield* Ref.update(connectionStateRef, (prev) => ({
              ...prev,
              state: "error" as const,
              numConnections: 0,
              lastError: sessionResult.error.message,
              disconnectTimestampsMs: [
                ...pruneWindow(prev.disconnectTimestampsMs, nowMs - CHURN_WINDOW_MS),
                nowMs,
              ],
            }));
            yield* Effect.sleep(Duration.millis(backoffMs));
            backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_BACKOFF_MS);
          } else {
            // Graceful refresh_requested reconnects quickly; other disconnects use gentle backoff.
            const delayMs =
              sessionResult.reason === "refresh_requested" ? 250 : INITIAL_RECONNECT_BACKOFF_MS;
            yield* Effect.sleep(Duration.millis(delayMs));
          }
        }
      }).pipe(Effect.ignoreCause);

      const fiber = yield* Effect.forkDetach(loop);
      yield* Ref.set(socketFiberRef, fiber);
    },
  );

  const getStatus: ProjectHubSlackService["Service"]["getStatus"] = Effect.fn(
    "ProjectHubSlackService.getStatus",
  )(function* () {
    const workspace = yield* readWorkspaceRow();
    const [appToken, botToken, hubs] = yield* Effect.all([
      readSecretString(SLACK_APP_TOKEN_SECRET_NAME),
      readSecretString(SLACK_BOT_TOKEN_SECRET_NAME),
      loadHubConfigs(),
    ]);
    const users =
      workspace === null
        ? []
        : (yield* db.sql<SlackUserRow>`
            SELECT team_id, user_id, display_name, added_by, added_at
            FROM hub_slack_users
            WHERE team_id = ${workspace.team_id}
            ORDER BY added_at ASC, user_id ASC
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.listUsers", cause }),
            ),
          )).map((row): ProjectHubSlackUser => ({
            userId: row.user_id,
            displayName: row.display_name,
            addedBy: row.added_by,
            addedAt: row.added_at,
          }));

    const copiedStateBlocked = stateOwnership.copiedFrom !== null;
    const policyDeniedBy = getPolicyDeniedBy();
    const runtime = yield* Ref.get(connectionStateRef);
    const nowMs = yield* nowEpochMs;
    const recentDisconnects = pruneWindow(runtime.disconnectTimestampsMs, nowMs - CHURN_WINDOW_MS);

    let pendingLinkCode = yield* Ref.get(pendingLinkCodeRef);
    if (
      pendingLinkCode !== null &&
      (nowMs > pendingLinkCode.expiresAtMs || pendingLinkCode.remainingAttempts <= 0)
    ) {
      pendingLinkCode = null;
      yield* Ref.set(pendingLinkCodeRef, null);
    }

    const configured = workspace !== null && appToken !== null && botToken !== null;
    const enabled = configured && workspace.enabled === 1;
    const connectionState: ProjectHubSlackConnectionState = copiedStateBlocked
      ? "paused_copied_state"
      : policyDeniedBy !== null
        ? "policy_disabled"
        : enabled
          ? runtime.state
          : "disconnected";

    return {
      configured,
      enabled,
      transportMode: "socket_mode" as const,
      relayAvailable: false,
      tunnelReachable: false,
      connectionState,
      copiedStateBlocked,
      policyDeniedBy,
      teamId: workspace?.team_id ?? null,
      teamName: workspace?.team_name ?? null,
      appId: workspace?.app_id ?? null,
      botUserId: workspace?.bot_user_id ?? null,
      installedByUserId: null,
      reauthReason: null,
      appTokenLast4: maskTokenLast4(appToken),
      botTokenLast4: maskTokenLast4(botToken),
      numConnections: runtime.numConnections,
      multiConnectionWarning:
        runtime.numConnections > 1 || recentDisconnects.length >= CHURN_THRESHOLD,
      lastError: runtime.lastError,
      lastConnectedAt: runtime.lastConnectedAt,
      users,
      hubs,
      pendingLinkCode:
        pendingLinkCode === null
          ? null
          : {
              expiresAt: isoFromEpochMs(pendingLinkCode.expiresAtMs),
              remainingAttempts: pendingLinkCode.remainingAttempts,
            },
      manifestYaml: SLACK_APP_MANIFEST_YAML,
      createAppUrl: buildSlackCreateAppUrl(SLACK_APP_MANIFEST_YAML),
    };
  });

  const connect: ProjectHubSlackService["Service"]["connect"] = Effect.fn(
    "ProjectHubSlackService.connect",
  )(function* (input) {
    return yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        if (stateOwnership.copiedFrom !== null) {
          return yield* new ProjectHubConflictError({
            entity: "SlackWorkspace",
            id: "singleton",
            reason:
              "Cannot connect to Slack while running on copied server state. Adopt or run on the primary environment instead.",
          });
        }
        const deniedBy = getPolicyDeniedBy();
        if (deniedBy !== null) {
          return yield* new ProjectHubValidationError({
            field: "managedPolicy",
            reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
          });
        }

        const existingAppToken = yield* readSecretString(SLACK_APP_TOKEN_SECRET_NAME);
        const existingBotToken = yield* readSecretString(SLACK_BOT_TOKEN_SECRET_NAME);
        const appToken = (input.appToken ?? existingAppToken ?? "").trim();
        const botToken = (input.botToken ?? existingBotToken ?? "").trim();

        if (!appToken.startsWith("xapp-")) {
          return yield* new ProjectHubValidationError({
            field: "appToken",
            reason: "App-Level Token must start with 'xapp-'.",
          });
        }
        if (!botToken.startsWith("xoxb-")) {
          return yield* new ProjectHubValidationError({
            field: "botToken",
            reason: "Bot User OAuth Token must start with 'xoxb-'.",
          });
        }

        const authResult = yield* slackClient.authTest(botToken).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "botToken",
                reason: error.message,
              }),
          ),
        );

        const tokenAppId = extractAppIdFromAppToken(appToken);
        if (tokenAppId === null) {
          return yield* new ProjectHubValidationError({
            field: "appToken",
            reason: "App-Level Token must include a valid Slack App ID (format 'xapp-1-A...-...').",
          });
        }
        if (authResult.botId === null || authResult.botId.trim().length === 0) {
          return yield* new ProjectHubValidationError({
            field: "botToken",
            reason:
              "Slack auth.test did not return a bot_id. Verify you pasted a Bot User OAuth Token (xoxb-) from the same Slack app as your App-Level Token.",
          });
        }
        const botInfo = yield* slackClient.botsInfo({ botToken, botId: authResult.botId }).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "botToken",
                reason:
                  error.slackError === "missing_scope"
                    ? "Bot User OAuth Token is missing the 'users:read' scope required to verify it belongs to the same Slack app as the App-Level Token. Update your Slack app manifest and reinstall the app."
                    : error.message,
              }),
          ),
        );
        const verifiedBotAppId = botInfo.appId?.trim().toUpperCase() ?? null;
        if (verifiedBotAppId === null || verifiedBotAppId.length === 0) {
          return yield* new ProjectHubValidationError({
            field: "botToken",
            reason:
              "Could not verify the Bot User OAuth Token's Slack App ID via bots.info. Ensure the app has the 'users:read' scope and belongs to the same Slack app as the App-Level Token.",
          });
        }
        if (verifiedBotAppId !== tokenAppId) {
          return yield* new ProjectHubValidationError({
            field: "appToken",
            reason: `App-Level Token (${tokenAppId}) and Bot User OAuth Token (${verifiedBotAppId}) belong to different Slack apps.`,
          });
        }

        yield* slackClient.openSocketConnection(appToken).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "appToken",
                reason: error.message,
              }),
          ),
        );

        const existingWorkspace = yield* readWorkspaceRow();
        const appId = verifiedBotAppId;
        const enabled = input.enabled !== false;
        const updatedAt = yield* nowIso;

        yield* writeSecretString(SLACK_APP_TOKEN_SECRET_NAME, appToken);
        yield* writeSecretString(SLACK_BOT_TOKEN_SECRET_NAME, botToken);

        yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              if (existingWorkspace !== null && existingWorkspace.team_id !== authResult.teamId) {
                yield* db.sql`DELETE FROM hub_slack_workspace`;
                yield* db.sql`DELETE FROM hub_slack_users WHERE team_id != ${authResult.teamId}`;
              }
              yield* db.sql`
                INSERT INTO hub_slack_workspace (
                  team_id,
                  team_name,
                  app_id,
                  bot_user_id,
                  enabled,
                  updated_at
                ) VALUES (
                  ${authResult.teamId},
                  ${authResult.teamName},
                  ${appId},
                  ${authResult.botUserId},
                  ${enabled ? 1 : 0},
                  ${updatedAt}
                )
                ON CONFLICT(team_id) DO UPDATE SET
                  team_name = excluded.team_name,
                  app_id = excluded.app_id,
                  bot_user_id = excluded.bot_user_id,
                  enabled = excluded.enabled,
                  updated_at = excluded.updated_at
              `;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.saveWorkspace", cause }),
            ),
          );

        yield* hydrateBoundThreads();
        if (existingWorkspace !== null && existingWorkspace.team_id !== authResult.teamId) {
          userNameCache.clear();
        }
        yield* enabled ? startSocketLoopIfReady() : stopSocketLoop();

        return yield* getStatus();
      }),
    );
  });

  const disconnect: ProjectHubSlackService["Service"]["disconnect"] = Effect.fn(
    "ProjectHubSlackService.disconnect",
  )(function* (input) {
    return yield* socketControlMutex.withPermits(1)(
      Effect.gen(function* () {
        yield* stopSocketLoop();
        const updatedAt = yield* nowIso;
        yield* Ref.set(pendingLinkCodeRef, null);
        if (input?.clearTokens === true) {
          yield* removeSecretString(SLACK_APP_TOKEN_SECRET_NAME);
          yield* removeSecretString(SLACK_BOT_TOKEN_SECRET_NAME);
          yield* db.sql`DELETE FROM hub_slack_workspace`.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.clearWorkspace", cause }),
            ),
          );
          recentInboundEvents.clear();
          userNameCache.clear();
        } else {
          yield* db.sql`
            UPDATE hub_slack_workspace
            SET enabled = 0, updated_at = ${updatedAt}
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "slack.disableWorkspace", cause }),
            ),
          );
        }
        yield* Ref.update(connectionStateRef, (prev) => ({
          ...prev,
          state: "disconnected" as const,
          numConnections: 0,
          lastError: null,
        }));
        return yield* getStatus();
      }),
    );
  });

  const createLinkCode: ProjectHubSlackService["Service"]["createLinkCode"] = Effect.fn(
    "ProjectHubSlackService.createLinkCode",
  )(function* () {
    if (stateOwnership.copiedFrom !== null) {
      return yield* new ProjectHubConflictError({
        entity: "SlackWorkspace",
        id: "singleton",
        reason: "Cannot create a Slack link code while running on copied server state.",
      });
    }
    const deniedBy = getPolicyDeniedBy();
    if (deniedBy !== null) {
      return yield* new ProjectHubValidationError({
        field: "managedPolicy",
        reason: `Slack integration is disabled by ${deniedBy}'s managed policy.`,
      });
    }
    const workspace = yield* readWorkspaceRow();
    if (workspace === null) {
      return yield* new ProjectHubValidationError({
        field: "workspace",
        reason: "Connect a Slack app before generating a link code.",
      });
    }
    const bytes = yield* secureRandom
      .randomBytes(8)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "slack.createLinkCode", cause }),
        ),
      );
    const chars: Array<string> = [];
    for (let i = 0; i < 8; i += 1) {
      const byte = bytes[i] ?? 0;
      chars.push(LINK_CODE_ALPHABET[byte % LINK_CODE_ALPHABET.length]!);
    }
    const code = `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}`;
    const expiresAtMs = (yield* nowEpochMs) + LINK_CODE_TTL_MS;
    yield* Ref.set(pendingLinkCodeRef, {
      code,
      expiresAtMs,
      remainingAttempts: LINK_CODE_MAX_ATTEMPTS,
    });
    const status = yield* getStatus();
    return {
      status,
      linkCode: {
        code,
        expiresAt: isoFromEpochMs(expiresAtMs),
        remainingAttempts: LINK_CODE_MAX_ATTEMPTS,
      },
    };
  });

  const updateUsers: ProjectHubSlackService["Service"]["updateUsers"] = Effect.fn(
    "ProjectHubSlackService.updateUsers",
  )(function* (input) {
    const workspace = yield* readWorkspaceRow();
    if (workspace === null) {
      return yield* new ProjectHubValidationError({
        field: "workspace",
        reason: "Connect a Slack app before managing authorized operators.",
      });
    }
    const normalizedUserId = input.userId.trim().toUpperCase();
    if (!isValidSlackUserId(normalizedUserId)) {
      return yield* new ProjectHubValidationError({
        field: "userId",
        reason: "Slack user ID must look like 'U0123456789'.",
      });
    }
    if (input.action === "add") {
      const addedAt = yield* nowIso;
      const displayName = (input.displayName ?? "").trim() || normalizedUserId;
      yield* db.sql`
        INSERT INTO hub_slack_users (team_id, user_id, display_name, added_by, added_at)
        VALUES (${workspace.team_id}, ${normalizedUserId}, ${displayName}, 'settings', ${addedAt})
        ON CONFLICT(team_id, user_id) DO UPDATE SET
          display_name = excluded.display_name
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "slack.addUser", cause }),
        ),
      );
    } else {
      yield* db.sql`
        DELETE FROM hub_slack_users
        WHERE team_id = ${workspace.team_id}
          AND user_id = ${normalizedUserId}
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "slack.removeUser", cause }),
        ),
      );
    }
    return yield* getStatus();
  });

  const updateHub: ProjectHubSlackService["Service"]["updateHub"] = Effect.fn(
    "ProjectHubSlackService.updateHub",
  )(function* (input) {
    const hubConfig = yield* configService.get(input.projectId);
    if (hubConfig === null) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectHub",
        id: input.projectId,
      });
    }

    const existingRows = yield* db.sql<{
      readonly enabled: number;
      readonly handle: string | null;
      readonly home_channel_id: string | null;
      readonly mirror_outbox_mode: string;
    }>`
      SELECT enabled, handle, home_channel_id, mirror_outbox_mode
      FROM hub_slack_hubs
      WHERE project_id = ${input.projectId}
      LIMIT 1
    `.pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "slack.getHub", cause })),
    );
    const existing = existingRows[0];

    const nextEnabled = input.enabled ?? existing?.enabled === 1;
    let nextHandle = existing?.handle ?? null;
    if (input.handle !== undefined) {
      const trimmed = input.handle === null ? "" : input.handle.trim();
      if (trimmed.length === 0) {
        nextHandle = null;
      } else {
        const normalized = normalizeSlackHandle(trimmed);
        if (normalized === null) {
          return yield* new ProjectHubValidationError({
            field: "handle",
            reason:
              "Handle must be 1-32 lowercase letters, digits, hyphens, or underscores, and cannot be a reserved command (help, hubs, home, link).",
          });
        }
        const collision = yield* db.sql<{ readonly project_id: string }>`
          SELECT project_id FROM hub_slack_hubs
          WHERE handle = ${normalized}
            AND project_id != ${input.projectId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "slack.checkHandle", cause }),
          ),
        );
        if (collision[0] !== undefined) {
          return yield* new ProjectHubConflictError({
            entity: "SlackHubHandle",
            id: normalized,
            reason: `Handle '${normalized}' is already assigned to another Project Hub.`,
          });
        }
        nextHandle = normalized;
      }
    }

    let nextHomeChannelId = existing?.home_channel_id ?? null;
    if (input.homeChannelId !== undefined) {
      const trimmed = input.homeChannelId === null ? "" : input.homeChannelId.trim().toUpperCase();
      if (trimmed.length === 0) {
        nextHomeChannelId = null;
      } else if (!isValidSlackChannelId(trimmed)) {
        return yield* new ProjectHubValidationError({
          field: "homeChannelId",
          reason: "Home channel ID must look like 'C0123456789' or 'G0123456789'.",
        });
      } else {
        nextHomeChannelId = trimmed;
      }
    }

    const nextMirrorMode =
      input.mirrorOutboxMode ?? normalizeMirrorMode(existing?.mirror_outbox_mode);
    const updatedAt = yield* nowIso;

    yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          if (nextHomeChannelId !== null) {
            yield* db.sql`
              UPDATE hub_slack_hubs
              SET home_channel_id = NULL, updated_at = ${updatedAt}
              WHERE home_channel_id = ${nextHomeChannelId}
                AND project_id != ${input.projectId}
            `;
          }
          yield* db.sql`
            INSERT INTO hub_slack_hubs (
              project_id,
              enabled,
              handle,
              home_channel_id,
              mirror_outbox_mode,
              updated_at
            ) VALUES (
              ${input.projectId},
              ${nextEnabled ? 1 : 0},
              ${nextHandle},
              ${nextHomeChannelId},
              ${nextMirrorMode},
              ${updatedAt}
            )
            ON CONFLICT(project_id) DO UPDATE SET
              enabled = excluded.enabled,
              handle = excluded.handle,
              home_channel_id = excluded.home_channel_id,
              mirror_outbox_mode = excluded.mirror_outbox_mode,
              updated_at = excluded.updated_at
          `;
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "slack.updateHub", cause }),
        ),
      );

    return yield* getStatus();
  });

  const start: ProjectHubSlackService["Service"]["start"] = Effect.fn(
    "ProjectHubSlackService.start",
  )(function* () {
    yield* hydrateBoundThreads();
    yield* socketControlMutex.withPermits(1)(startSocketLoopIfReady());
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Effect.sync(() => unregisterBoundThreadListener());
      yield* stopSocketLoop().pipe(Effect.ignore);
      yield* Queue.end(inboundQueue).pipe(Effect.ignore);
      yield* Fiber.await(inboundWorkerFiber).pipe(
        Effect.timeoutOption(Duration.millis(SHUTDOWN_DRAIN_TIMEOUT_MS)),
        Effect.ignore,
      );
      yield* Queue.end(reactionQueue).pipe(Effect.ignore);
      yield* Queue.end(statelessReplyQueue).pipe(Effect.ignore);
      yield* Scope.close(handlerScope, Exit.void).pipe(Effect.ignore);
    }).pipe(Effect.ignore),
  );

  return ProjectHubSlackService.of({
    start,
    getStatus,
    connect,
    disconnect,
    createLinkCode,
    updateUsers,
    updateHub,
    handleEventsApiEnvelope,
    handleInteractiveEnvelope,
  });
});

export const layer = Layer.effect(ProjectHubSlackService, make);
