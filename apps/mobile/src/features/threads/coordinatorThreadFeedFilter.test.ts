import {
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ThreadGuestMessage,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry } from "../../lib/threadActivity";
import {
  applyCoordinatorFilterToThreadFeed,
  findMobileCoordinatorBackgroundGroupIdForMessage,
} from "./coordinatorThreadFeedFilter";
import type { ThreadFeedRow } from "./pending-thread-feed";

const THREAD_ID = ThreadId.make("thread-coord");

function userEntry(id: string, text: string, createdAt = "2026-12-04T12:00:00Z"): ThreadFeedEntry {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      attachments: [],
      runId: null,
      streaming: false,
      visibility: "local",
      sourceThreadId: THREAD_ID,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function assistantEntry(
  id: string,
  text: string,
  createdAt = "2026-12-04T12:00:05Z",
): ThreadFeedEntry {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text,
      attachments: [],
      runId: RunId.make(`run-${id}`),
      streaming: false,
      visibility: "local",
      sourceThreadId: THREAD_ID,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function notifyUserActivityEntry(id: string): ThreadFeedEntry {
  const item = {
    type: "dynamic_tool",
    toolName: "project_hub",
    input: { action: "notify_user", title: "Ready", body: "Needs approval" },
  } as unknown as OrchestrationV2TurnItem;
  return {
    type: "activity-group",
    id,
    createdAt: "2026-12-04T12:01:02Z",
    runId: RunId.make("run-notify"),
    activities: [
      {
        id,
        createdAt: "2026-12-04T12:01:02Z",
        runId: RunId.make("run-notify"),
        attemptId: null,
        summary: "project_hub",
        detail: null,
        canExpand: false,
        fetchesDetail: false,
        getFullDetail: () => null,
        getCopyText: () => "",
        icon: "wrench",
        logo: null,
        toolLike: true,
        prominent: false,
        status: "success",
        lifecycleStatus: "completed",
        workEntry: {
          id,
          createdAt: "2026-12-04T12:01:02Z",
          label: "project_hub",
          tone: "tool",
          structuredPayload: item,
        },
        projectedItem: {
          position: 1,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: id as never,
          item,
        },
      },
    ],
  };
}

describe("coordinatorThreadFeedFilter", () => {
  const bgInbox = (kind: string, payload: string) =>
    `<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [${kind}] (source=board:1, at=2026-12-04T12:00:00Z): ${payload}\n</project_inbox_batch>`;

  it("keeps all rows unchanged in All activity mode and collapses consecutive background turns in For me mode", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Ship #140"),
      assistantEntry("a-human", "On it!"),
      userEntry("u-bg-1", bgInbox("task_completed", '{"seq":1,"title":"A"}')),
      assistantEntry("a-bg-1", "Noted."),
      userEntry("u-bg-2", bgInbox("timer_fired", '{"title":"Tick"}')),
      assistantEntry("a-bg-2", "No-op."),
      userEntry("u-notified", bgInbox("task_failed", '{"seq":2,"title":"B"}')),
      notifyUserActivityEntry("w-notify"),
      assistantEntry("a-notified", "Alerted you in Outbox."),
    ];
    const guestPending: ThreadFeedRow = {
      type: "guest-pending",
      id: "guest-pending:g-1",
      createdAt: "2026-12-04T12:10:00Z",
      guestName: "Sam",
      message: { id: "g-1" } as ThreadGuestMessage,
    };
    const presentedFeed: ReadonlyArray<ThreadFeedRow> = [
      rawFeed[0]!,
      rawFeed[1]!,
      rawFeed[2]!,
      rawFeed[3]!,
      rawFeed[4]!,
      rawFeed[5]!,
      rawFeed[6]!,
      rawFeed[8]!,
      guestPending,
    ];

    expect(
      applyCoordinatorFilterToThreadFeed({
        rawFeed,
        presentedFeed,
        viewMode: "all",
        expandedGroupIds: new Set(),
      }),
    ).toBe(presentedFeed);

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-1",
      "u-notified",
      "a-notified",
      "guest-pending:g-1",
    ]);

    const groupRow = filtered[2];
    expect(groupRow?.type).toBe("coordinator-background-group");
    if (groupRow?.type === "coordinator-background-group") {
      expect(groupRow.turnCount).toBe(2);
      expect(groupRow.expanded).toBe(false);
    }

    expect(findMobileCoordinatorBackgroundGroupIdForMessage(rawFeed, "a-bg-2")).toBe(
      "coordinator-bg-group:u-bg-1",
    );

    const expanded = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(["coordinator-bg-group:u-bg-1"]),
    });
    expect(expanded.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-1",
      "u-bg-1",
      "a-bg-1",
      "u-bg-2",
      "a-bg-2",
      "u-notified",
      "a-notified",
      "guest-pending:g-1",
    ]);
  });

  it("keeps the collapsed pill visible when every turn is background", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-bg-only", bgInbox("dream_completed", '{"summary":"Merged notes"}')),
      assistantEntry("a-bg-only", "Done."),
    ];
    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe("coordinator-bg-group:u-bg-only");
  });
});
