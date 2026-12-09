import {
  MAX_RELAY_SUMMARY_TEXT_LENGTH,
  relayChoiceNotificationBody,
  sanitizeRelayChildrenSummary,
  truncateRelayText,
  type RelayAgentActivityAggregateRow,
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import type { ApnsNotificationPayload } from "./apnsDeliveryJobs.ts";

export function isTerminalPhase(state: RelayAgentActivityState): boolean {
  return state.phase === "completed" || state.phase === "failed";
}

// Dead environments never publish terminal states; expire their rows so activeCount cannot remain inflated.
const RUNNING_AGENT_ACTIVITY_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_AGENT_ACTIVITY_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_AGENT_ACTIVITY_ROW_TTL_MS = Math.max(
  RUNNING_AGENT_ACTIVITY_ROW_TTL_MS,
  WAITING_AGENT_ACTIVITY_ROW_TTL_MS,
);

export function agentActivityExpiresAt(
  state: Pick<RelayAgentActivityState, "phase" | "updatedAt">,
): number {
  const updatedAtMs = Option.match(DateTime.make(state.updatedAt), {
    onNone: () => Number.NaN,
    onSome: (dt) => dt.epochMilliseconds,
  });
  if (Number.isNaN(updatedAtMs)) {
    return Number.NaN;
  }
  const ttlMs =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_AGENT_ACTIVITY_ROW_TTL_MS
      : WAITING_AGENT_ACTIVITY_ROW_TTL_MS;
  return updatedAtMs + ttlMs;
}

export function isExpiredAgentActivityState(
  state: RelayAgentActivityState,
  nowMs: number,
): boolean {
  const expiresAt = agentActivityExpiresAt(state);
  return !Number.isFinite(expiresAt) || nowMs > expiresAt;
}

export const MAX_SUMMARY_TEXT_LENGTH = MAX_RELAY_SUMMARY_TEXT_LENGTH;
export const MAX_NOTIFICATION_BODY_LENGTH = 160;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
// Banners render five rows; the expanded Dynamic Island shows the top three.
export const MAX_ACTIVITY_ROWS = 5;

export const truncateText = truncateRelayText;

export function stripControlCharacters(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      result += value[index];
    }
  }
  return result;
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/";
  }
  return truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

function sanitizeActivitySummary(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = truncateText(
    stripControlCharacters(value).replace(/\s+/g, " "),
    MAX_SUMMARY_TEXT_LENGTH,
  );
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeAgentActivityAggregateRow(
  row: RelayAgentActivityAggregateRow,
): RelayAgentActivityAggregateRow {
  const { children: rawChildren, summary: rawSummary, ...rest } = row;
  const children = sanitizeRelayChildrenSummary(rawChildren);
  const summary = sanitizeActivitySummary(rawSummary);
  return {
    ...rest,
    projectTitle: truncateText(row.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncateText(row.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    status: truncateText(row.status, MAX_STATUS_TEXT_LENGTH),
    ...(summary === undefined ? {} : { summary }),
    deepLink: sanitizeDeepLink(row.deepLink),
    ...(children === undefined ? {} : { children }),
  };
}

export function sanitizeAgentActivityAggregateState(
  aggregate: RelayAgentActivityAggregateState,
): RelayAgentActivityAggregateState {
  return {
    ...aggregate,
    title: truncateText(aggregate.title, MAX_SUMMARY_TEXT_LENGTH),
    subtitle: truncateText(aggregate.subtitle, MAX_SUMMARY_TEXT_LENGTH),
    activities: aggregate.activities
      .slice(0, MAX_ACTIVITY_ROWS)
      .map(sanitizeAgentActivityAggregateRow),
  };
}

// The headline plus four lettered options, each line within its own limit.
const MAX_CHOICE_BODY_LENGTH = MAX_SUMMARY_TEXT_LENGTH * 4;

export function sanitizeApnsNotificationPayload(
  notification: ApnsNotificationPayload,
): ApnsNotificationPayload {
  return {
    ...notification,
    title: truncateText(notification.title, MAX_SUMMARY_TEXT_LENGTH),
    body: truncateText(
      notification.body,
      notification.actionIds === undefined ? MAX_NOTIFICATION_BODY_LENGTH : MAX_CHOICE_BODY_LENGTH,
    ),
    deepLink: sanitizeDeepLink(notification.deepLink),
  };
}

export function choiceCategoryId(actionCount: number): string {
  return `hub-choice-${actionCount}`;
}

/**
 * A waiting row's choices become lettered buttons, with the option text listed in the body. Rows
 * whose options cannot be shown faithfully keep the plain alert. `sourceEnvironmentId` is the
 * environment whose credential published the row; the phone answers only on that environment.
 */
export function withActivityActions(
  notification: ApnsNotificationPayload,
  state: RelayAgentActivityState,
  sourceEnvironmentId: string | undefined,
): ApnsNotificationPayload {
  const { actions, actionTarget } = state;
  if (
    actions === undefined ||
    actionTarget === undefined ||
    sourceEnvironmentId === undefined ||
    state.environmentId !== sourceEnvironmentId ||
    (state.phase !== "waiting_for_input" && state.phase !== "waiting_for_approval")
  ) {
    return notification;
  }
  const body = relayChoiceNotificationBody(
    state.headline,
    actions.map((action) => action.label),
  );
  if (body === null) return notification;
  return sanitizeApnsNotificationPayload({
    ...notification,
    body,
    actionIds: actions.map((action) => action.id),
    actionTarget: { ...actionTarget, environmentId: sourceEnvironmentId },
  });
}

export function formatActivityNotificationBody(row: RelayAgentActivityAggregateRow): string {
  const activity = sanitizeAgentActivityAggregateRow(row);
  if (activity.summary === undefined) {
    return `${activity.status}: ${activity.projectTitle}`;
  }
  const titleIncludesProject =
    activity.projectTitle.length > 0 &&
    activity.threadTitle.toLowerCase().includes(activity.projectTitle.toLowerCase());
  const rawBody = titleIncludesProject
    ? activity.phase === "waiting_for_input" || activity.phase === "waiting_for_approval"
      ? activity.summary
      : `${activity.status} · ${activity.summary}`
    : activity.phase === "completed"
      ? `${activity.projectTitle} · ${activity.summary}`
      : `${activity.status} · ${activity.projectTitle} · ${activity.summary}`;
  return truncateText(rawBody, MAX_NOTIFICATION_BODY_LENGTH);
}

export function notificationForActivity(
  row: RelayAgentActivityAggregateRow,
): ApnsNotificationPayload {
  const activity = sanitizeAgentActivityAggregateRow(row);
  return sanitizeApnsNotificationPayload({
    title: activity.threadTitle,
    body: formatActivityNotificationBody(activity),
    environmentId: activity.environmentId,
    threadId: activity.threadId,
    deepLink: activity.deepLink,
    phase: activity.phase,
    updatedAt: activity.updatedAt,
  });
}
