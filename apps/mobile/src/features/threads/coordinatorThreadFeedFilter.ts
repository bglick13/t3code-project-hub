import {
  classifyCoordinatorTurns,
  collapseCoordinatorBackgroundRows,
  extractCoordinatorBackgroundGroups,
  findCoordinatorBackgroundGroupIdForEntry,
  type ClassifiedCoordinatorTurn,
  type CoordinatorThreadViewMode,
  type CoordinatorTurnClassificationInput,
  type CoordinatorWorkItemLike,
} from "@t3tools/client-runtime/project-hub-coordinator-thread";

import {
  feedEntryHistoryEndOrdinal,
  type ThreadFeedEntry,
  type ThreadFeedMessage,
} from "../../lib/threadActivity";
import type { CoordinatorBackgroundGroupFeedEntry, ThreadFeedRow } from "./pending-thread-feed";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export function classifyMobileFeedCoordinatorTurns(
  feed: ReadonlyArray<ThreadFeedEntry>,
  revealedMessageId?: string | null,
): ReadonlyArray<ClassifiedCoordinatorTurn> {
  const inputs: Array<{
    id: string;
    createdAt: string | null;
    userMessage: ThreadFeedMessage;
    workItems: Array<CoordinatorWorkItemLike>;
    entryIds: Array<string>;
    hasPendingUserAction: boolean;
  }> = [];
  let current: (typeof inputs)[number] | null = null;

  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      current = {
        id: entry.message.id,
        createdAt: entry.createdAt,
        userMessage: entry.message,
        workItems: [],
        entryIds: [entry.id, entry.message.id],
        hasPendingUserAction: revealedMessageId != null && entry.message.id === revealedMessageId,
      };
      inputs.push(current);
      continue;
    }
    if (current === null) continue;
    current.entryIds.push(entry.id);
    if (entry.type === "message") {
      if (entry.message.id !== entry.id) current.entryIds.push(entry.message.id);
      if (revealedMessageId != null && entry.message.id === revealedMessageId) {
        current.hasPendingUserAction = true;
      }
    } else if (entry.type === "sent-message") {
      if (revealedMessageId != null && entry.id === revealedMessageId) {
        current.hasPendingUserAction = true;
      }
    } else if (entry.type === "activity-group") {
      for (const activity of entry.activities) {
        current.workItems.push({
          ...activity.workEntry,
          projectedItem: activity.projectedItem,
        });
      }
    }
  }

  return classifyCoordinatorTurns(inputs as ReadonlyArray<CoordinatorTurnClassificationInput>);
}

export function findMobileCoordinatorBackgroundGroupIdForMessage(
  feed: ReadonlyArray<ThreadFeedEntry>,
  messageId: string | null | undefined,
): string | null {
  if (!messageId) return null;
  const turns = classifyMobileFeedCoordinatorTurns(feed);
  const groups = extractCoordinatorBackgroundGroups(turns);
  return findCoordinatorBackgroundGroupIdForEntry(groups, messageId);
}

export function applyCoordinatorFilterToThreadFeed(input: {
  readonly rawFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly presentedFeed: ReadonlyArray<ThreadFeedRow>;
  readonly viewMode: CoordinatorThreadViewMode | undefined;
  readonly expandedGroupIds: ReadonlySet<string>;
  readonly revealedMessageId?: string | null;
}): ReadonlyArray<ThreadFeedRow> {
  if (input.viewMode !== "for_me") {
    return input.presentedFeed;
  }

  const turns = classifyMobileFeedCoordinatorTurns(input.rawFeed, input.revealedMessageId);
  return collapseCoordinatorBackgroundRows<ThreadFeedRow, CoordinatorBackgroundGroupFeedEntry>({
    rows: input.presentedFeed,
    turns,
    expandedGroupIds: input.expandedGroupIds ?? EMPTY_STRING_SET,
    getAnchorTurnId: (row) =>
      row.type === "message" && row.message.role === "user" ? row.message.id : null,
    isTrailingPinnedRow: (row) => row.type === "guest-pending",
    createGroupRow: ({ group, expanded, memberRows }) => {
      const historyEndOrdinal = memberRows
        .map((row) =>
          row.type === "guest-pending" ||
          row.type === "pending-fold" ||
          row.type === "coordinator-background-group"
            ? undefined
            : feedEntryHistoryEndOrdinal(row),
        )
        .findLast((ordinal) => ordinal !== undefined);
      return {
        type: "coordinator-background-group",
        id: group.id,
        groupId: group.id,
        createdAt: group.createdAt ?? "",
        turnCount: group.turnCount,
        eventCount: group.eventCount,
        breakdown: group.breakdown,
        expanded,
        ...(historyEndOrdinal === undefined ? {} : { historyEndOrdinal }),
      };
    },
  });
}
