import {
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ThreadGuestMessage,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry, ThreadFeedMessage } from "../../lib/threadActivity";
import {
  applyCoordinatorFilterToThreadFeed,
  findMobileCoordinatorBackgroundGroupIdForMessage,
} from "./coordinatorThreadFeedFilter";
import type { ThreadFeedRow } from "./pending-thread-feed";

const THREAD_ID = ThreadId.make("thread-coord");
const SERVER_SYSTEM = { createdBy: "system" as const, creationSource: "server" as const };

function userEntry(
  id: string,
  text: string,
  extras?: Partial<ThreadFeedMessage>,
  createdAt = "2026-12-04T12:00:00Z",
): ThreadFeedEntry {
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
      ...extras,
    },
  };
}

function assistantEntry(
  id: string,
  text: string,
  extras?: Partial<ThreadFeedMessage>,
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
      ...extras,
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
      userEntry("u-human", "Ship #140", { runId: RunId.make("r-human") }),
      assistantEntry("a-human", "On it!", { runId: RunId.make("r-human") }),
      userEntry("u-bg-1", bgInbox("task_completed", '{"seq":1,"title":"A"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-bg-1"),
      }),
      assistantEntry("a-bg-1", "Noted.", { runId: RunId.make("r-bg-1") }),
      userEntry("u-bg-2", bgInbox("timer_fired", '{"title":"Tick"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-bg-2"),
      }),
      assistantEntry("a-bg-2", "No-op.", { runId: RunId.make("r-bg-2") }),
      userEntry("u-notified", bgInbox("task_failed", '{"seq":2,"title":"B"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("run-notify"),
      }),
      notifyUserActivityEntry("w-notify"),
      assistantEntry("a-notified", "Alerted you in Outbox.", { runId: RunId.make("run-notify") }),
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
      "coordinator-bg-group:u-bg-2",
      "u-notified",
      "a-notified",
      "guest-pending:g-1",
    ]);

    const groupRow = filtered[2];
    expect(groupRow?.type).toBe("coordinator-background-group");
    if (groupRow?.type === "coordinator-background-group") {
      expect(groupRow.turnCount).toBe(2);
      expect(groupRow.expanded).toBe(false);
      expect(groupRow.memberTurnIds).toEqual(["u-bg-1", "u-bg-2"]);
    }

    expect(findMobileCoordinatorBackgroundGroupIdForMessage(rawFeed, "a-bg-2")).toBe(
      "coordinator-bg-group:u-bg-2",
    );

    const expanded = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(["coordinator-bg-group:u-bg-2"]),
    });
    expect(expanded.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-2",
      "u-bg-1",
      "a-bg-1",
      "u-bg-2",
      "a-bg-2",
      "u-notified",
      "a-notified",
      "guest-pending:g-1",
    ]);

    // Prepending an older background turn preserves group ID and open state.
    const olderRawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-bg-0", bgInbox("timer_fired", '{"title":"Older tick"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-bg-0"),
      }),
      assistantEntry("a-bg-0", "Earlier.", { runId: RunId.make("r-bg-0") }),
      ...rawFeed.slice(2),
    ];
    const olderPresented: ReadonlyArray<ThreadFeedRow> = [
      olderRawFeed[0]!,
      olderRawFeed[1]!,
      ...presentedFeed.slice(2),
    ];
    const prepended = applyCoordinatorFilterToThreadFeed({
      rawFeed: olderRawFeed,
      presentedFeed: olderPresented,
      viewMode: "for_me",
      expandedGroupIds: new Set(["coordinator-bg-group:u-bg-2"]),
    });
    expect(prepended[0]).toMatchObject({
      type: "coordinator-background-group",
      groupId: "coordinator-bg-group:u-bg-2",
      turnCount: 3,
      expanded: true,
    });
    expect(prepended.map((row) => row.id)).toContain("u-bg-0");
    expect(prepended.map((row) => row.id)).toContain("u-bg-2");
  });

  it("keeps an active/streaming background turn visible in For me mode until it settles", () => {
    const liveRunId = RunId.make("run-bg-live");
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Keep going", { runId: RunId.make("r-human") }),
      assistantEntry("a-human", "On it.", { runId: RunId.make("r-human") }),
      userEntry("u-bg-live", bgInbox("timer_fired", '{"title":"Heartbeat"}'), {
        ...SERVER_SYSTEM,
        runId: liveRunId,
      }),
      assistantEntry("a-bg-live", "Working...", { runId: liveRunId, streaming: true }),
    ];

    const whileActive = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
      unsettledRunId: liveRunId,
    });
    expect(whileActive.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "u-bg-live",
      "a-bg-live",
    ]);

    const settledFeed = rawFeed.map((entry) =>
      entry.type === "message" && entry.id === "a-bg-live"
        ? { ...entry, message: { ...entry.message, streaming: false } }
        : entry,
    );
    const onceSettled = applyCoordinatorFilterToThreadFeed({
      rawFeed: settledFeed,
      presentedFeed: settledFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
      unsettledRunId: null,
    });
    expect(onceSettled.map((row) => row.id)).toEqual([
      "u-human",
      "a-human",
      "coordinator-bg-group:u-bg-live",
    ]);
  });

  it("never hides a human turn's reply when a quiet inbox batch steers the same run", () => {
    const humanRunId = RunId.make("run-human-steer");
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-human", "Ship the mobile release", {
        createdBy: "user",
        creationSource: "mobile",
        runId: humanRunId,
      }),
      userEntry("u-inbox-steer", bgInbox("timer_fired", '{"title":"Heartbeat"}'), {
        ...SERVER_SYSTEM,
        runId: humanRunId,
        inputIntent: "steer",
      }),
      assistantEntry("a-human-reply", "Mobile release shipped!", { runId: humanRunId }),
    ];

    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual(["u-human", "u-inbox-steer", "a-human-reply"]);
  });

  it("never collapses a human message that pastes <project_inbox_batch> tags", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-paste", bgInbox("timer_fired", '{"title":"Pasted"}'), {
        createdBy: "user",
        creationSource: "mobile",
        runId: RunId.make("r-paste"),
      }),
      assistantEntry("a-paste", "Got it.", { runId: RunId.make("r-paste") }),
    ];
    const filtered = applyCoordinatorFilterToThreadFeed({
      rawFeed,
      presentedFeed: rawFeed,
      viewMode: "for_me",
      expandedGroupIds: new Set(),
    });
    expect(filtered.map((row) => row.id)).toEqual(["u-paste", "a-paste"]);
  });

  it("keeps the collapsed pill visible when every turn is background", () => {
    const rawFeed: ReadonlyArray<ThreadFeedEntry> = [
      userEntry("u-bg-only", bgInbox("dream_completed", '{"summary":"Merged notes"}'), {
        ...SERVER_SYSTEM,
        runId: RunId.make("r-dream"),
      }),
      assistantEntry("a-bg-only", "Done.", { runId: RunId.make("r-dream") }),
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
