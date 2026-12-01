import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubSnapshot,
  type ProjectOutboxAnswer,
  type ProjectOutboxCounts,
  type ProjectOutboxMessage,
  type ProjectOutboxOption,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";

export interface OutboxQuestionChoice extends ProjectOutboxOption {
  readonly selected: boolean;
}

export interface OutboxCustomReplyDraft {
  readonly open: boolean;
  readonly text: string;
  readonly expectedRevision: number | undefined;
}

const LONG_OUTBOX_BODY_CHARS = 280;
const LONG_OUTBOX_BODY_NEWLINES = 5;
const LONG_BANNER_BODY_CHARS = 180;
const LONG_BANNER_BODY_NEWLINES = 3;

function exceedsTextThreshold(text: string, maxChars: number, maxNewlines: number): boolean {
  const trimmed = text.trim();
  if (trimmed.length > maxChars) return true;
  let newlineCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) {
      newlineCount += 1;
      if (newlineCount >= maxNewlines) return true;
    }
  }
  return false;
}

/** Whether an Outbox body in Overview is long enough to offer inline expand and a full reader. */
export function isLongOutboxBody(body: string): boolean {
  return exceedsTextThreshold(body, LONG_OUTBOX_BODY_CHARS, LONG_OUTBOX_BODY_NEWLINES);
}

/** Whether a question body inside the compact Coordinator banner should offer a "Read more" toggle. */
export function isLongCoordinatorQuestionBody(body: string): boolean {
  return exceedsTextThreshold(body, LONG_BANNER_BODY_CHARS, LONG_BANNER_BODY_NEWLINES);
}

/** Whether the stored answer is a free-form "Other" reply rather than one of the canned options. */
export function isCustomOutboxAnswer(
  answer: Pick<ProjectOutboxAnswer, "optionId" | "isCustom"> | null | undefined,
): boolean {
  if (answer == null) return false;
  if (answer.isCustom !== undefined) return answer.isCustom;
  return answer.optionId === PROJECT_OUTBOX_OTHER_OPTION_ID;
}

/** Answer revision for optimistic concurrency (0 when unanswered; undefined on older hosts once answered). */
export function outboxMessageAnswerRevision(
  message: Pick<ProjectOutboxMessage, "answer" | "answerRevision">,
): number | undefined {
  if (message.answerRevision !== undefined) return message.answerRevision;
  return message.answer == null ? 0 : undefined;
}

/** Extracts `"conflict"` or `"not_found"` when an outbox answer fails because the question changed concurrently. */
export function outboxAnswerStaleCode(
  cause: Cause.Cause<unknown>,
): "conflict" | "not_found" | null {
  const error = Cause.squash(cause);
  if (error === null || typeof error !== "object") return null;
  const candidate = error as { readonly _tag?: unknown; readonly code?: unknown };
  if (
    candidate._tag === "ProjectHubRequestError" &&
    (candidate.code === "conflict" || candidate.code === "not_found")
  ) {
    return candidate.code;
  }
  return null;
}

/** The message's one-tap choices with the current answer marked, or none for a plain notice. */
export function outboxQuestionChoices(
  message: Pick<ProjectOutboxMessage, "options" | "answer">,
): ReadonlyArray<OutboxQuestionChoice> {
  const answerId = isCustomOutboxAnswer(message.answer) ? null : (message.answer?.optionId ?? null);
  return (message.options ?? []).map((option) => ({
    ...option,
    selected: option.id === answerId,
  }));
}

/** Questions still waiting on the user, plus any with an active draft being edited, newest first. */
export function openOutboxQuestions(
  outbox: ReadonlyArray<ProjectOutboxMessage>,
  retainedMessageIds?: ReadonlySet<string>,
): ReadonlyArray<ProjectOutboxMessage> {
  return outbox
    .filter(
      (message) =>
        (message.options?.length ?? 0) > 0 &&
        ((message.answer == null &&
          message.status !== "dismissed" &&
          message.status !== "suppressed") ||
          retainedMessageIds?.has(message.id) === true),
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export const PROJECT_HUB_OUTBOX_PAGE_LIMIT = 50;

export type ProjectHubOutboxFilter = "unread" | "urgent" | "all";

export function matchesProjectHubOutboxFilter(
  message: Pick<ProjectOutboxMessage, "level" | "status">,
  filter: ProjectHubOutboxFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "urgent") {
    return (
      message.level === "urgent" &&
      message.status !== "suppressed" &&
      message.status !== "dismissed"
    );
  }
  return message.status === "delivered" || message.status === "pending";
}

/** Resolves authoritative server outbox counts, falling back to `snapshot.outbox` on older hosts. */
export function resolveProjectHubOutboxCounts(
  snapshot: Pick<ProjectHubSnapshot, "outbox" | "outboxCounts">,
): ProjectOutboxCounts {
  if (snapshot.outboxCounts !== undefined) {
    return snapshot.outboxCounts;
  }
  let unread = 0;
  let urgentUnread = 0;
  let pending = 0;
  let delivered = 0;
  let read = 0;
  let dismissed = 0;
  let suppressed = 0;
  for (const item of snapshot.outbox) {
    switch (item.status) {
      case "pending":
        pending += 1;
        break;
      case "delivered":
        delivered += 1;
        if (item.level !== "silent") {
          unread += 1;
        }
        if (item.level === "urgent") {
          urgentUnread += 1;
        }
        break;
      case "read":
        read += 1;
        break;
      case "dismissed":
        dismissed += 1;
        break;
      case "suppressed":
        suppressed += 1;
        break;
    }
  }
  return {
    total: snapshot.outbox.length,
    unread,
    urgentUnread,
    pending,
    delivered,
    read,
    dismissed,
    suppressed,
  };
}

/** Whether the active Outbox filter has server rows beyond the bounded `snapshot.outbox` slice. */
export function isProjectHubOutboxFilterTruncated(
  snapshot: Pick<ProjectHubSnapshot, "outbox" | "outboxCounts">,
  filter: ProjectHubOutboxFilter,
): boolean {
  if (snapshot.outboxCounts === undefined) {
    return false;
  }
  if (filter === "unread") {
    const snapshotUnread = snapshot.outbox.filter((item) =>
      matchesProjectHubOutboxFilter(item, "unread"),
    ).length;
    return snapshot.outboxCounts.delivered + snapshot.outboxCounts.pending > snapshotUnread;
  }
  return snapshot.outboxCounts.total > snapshot.outbox.length;
}

/**
 * Merges live `snapshot.outbox` updates into a cursor-paged Outbox list without pulling older
 * out-of-window rows from `listForSnapshot`'s priority unions into an earlier page.
 */
export function mergePagedOutboxMessages(input: {
  readonly pagedMessages: ReadonlyArray<ProjectOutboxMessage>;
  readonly snapshotMessages: ReadonlyArray<ProjectOutboxMessage>;
  readonly filter: ProjectHubOutboxFilter;
  readonly hasMore: boolean;
}): {
  readonly messages: ReadonlyArray<ProjectOutboxMessage>;
  readonly addedCount: number;
  readonly removedCount: number;
} {
  const snapshotById = new Map(input.snapshotMessages.map((item) => [item.id, item]));
  const byId = new Map<string, ProjectOutboxMessage>();
  let removedCount = 0;
  let oldestLoadedCreatedAt: string | null = null;

  for (const item of input.pagedMessages) {
    if (oldestLoadedCreatedAt === null || item.createdAt < oldestLoadedCreatedAt) {
      oldestLoadedCreatedAt = item.createdAt;
    }
    const latest = snapshotById.get(item.id) ?? item;
    if (matchesProjectHubOutboxFilter(latest, input.filter)) {
      byId.set(latest.id, latest);
    } else {
      removedCount += 1;
    }
  }

  let addedCount = 0;
  for (const snapItem of input.snapshotMessages) {
    if (byId.has(snapItem.id)) continue;
    if (!matchesProjectHubOutboxFilter(snapItem, input.filter)) continue;
    if (
      input.hasMore &&
      oldestLoadedCreatedAt !== null &&
      snapItem.createdAt < oldestLoadedCreatedAt
    ) {
      continue;
    }
    byId.set(snapItem.id, snapItem);
    addedCount += 1;
  }

  const messages = [...byId.values()].sort((left, right) => {
    const timeDiff = right.createdAt.localeCompare(left.createdAt);
    return timeDiff !== 0 ? timeDiff : right.id.localeCompare(left.id);
  });

  return { messages, addedCount, removedCount };
}
