import { GuestMessageId, ScheduledTaskId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyCoordinatorTurn,
  classifyCoordinatorTurns,
  collapseCoordinatorBackgroundRows,
  DEFAULT_COORDINATOR_THREAD_VIEW_MODE,
  extractCoordinatorBackgroundGroups,
  findCoordinatorBackgroundGroupIdForEntry,
  formatCoordinatorBackgroundGroupBreakdown,
  formatCoordinatorBackgroundGroupLabel,
  formatCoordinatorPromptCardLabel,
  formatCoordinatorPromptCardSummary,
  groupCoordinatorTurnsForFilter,
  isCoordinatorThreadViewMode,
  parseCoordinatorAutomatedPrompt,
  workItemNotifiesUser,
  type CoordinatorWorkItemLike,
} from "./projectHubCoordinatorThread.ts";

describe("projectHubCoordinatorThread", () => {
  it("defaults to All activity and validates view modes", () => {
    expect(DEFAULT_COORDINATOR_THREAD_VIEW_MODE).toBe("all");
    expect(isCoordinatorThreadViewMode("all")).toBe(true);
    expect(isCoordinatorThreadViewMode("for_me")).toBe(true);
    expect(isCoordinatorThreadViewMode("other")).toBe(false);
    expect(isCoordinatorThreadViewMode(null)).toBe(false);
  });

  describe("parseCoordinatorAutomatedPrompt", () => {
    it("parses multi-event <project_inbox_batch> payloads with human and background events", () => {
      const prompt = [
        "<project_inbox_batch>",
        "You have 5 coalesced project events to process:",
        "Priority: handle direct human messages and `@coordinator` user posts listed first before background updates.",
        "",
        '- [user_message] (source=user, at=2026-12-04T12:00:00Z): Outbox answer for messageId=msg-1: the user chose "Option A: default to All activity" (optionId=opt_a). Question: "Which default view?"',
        '- [board_mention] (source=board:post-1, at=2026-12-04T12:01:00Z): {"postId":"post-1","authorKind":"user","authorLabel":"Ben","body":"@coordinator please prioritize #140"}',
        '- [task_completed] (source=board:task-138, at=2026-12-04T12:02:00Z): {"taskId":"task-138","seq":138,"title":"Mobile coordinator scroll stability"}',
        '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:03:00Z): {"timerId":"t-1","title":"Daily PR triage"}',
        '- [cross_project_message] (eventId=ev-9, fromProjectId=p-2, fromProjectTitle="Infra Hub", hopCount=1, maxHops=3, at=2026-12-04T12:04:00Z): subject="Release cut" | Ready when you are',
        "- ... (2 more lower-priority events omitted to stay within batch prompt budget; deferred to next batch)",
        "",
        "Review these updates and call `project_hub` `notify_user` only if needed.",
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({ role: "user", text: prompt });
      expect(parsed).not.toBeNull();
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;

      expect(parsed.eventCount).toBe(7);
      expect(parsed.omittedCount).toBe(2);
      expect(parsed.hasHumanInput).toBe(true);
      expect(parsed.events.map((event) => event.category)).toEqual([
        "outbox_answer",
        "human_board_mention",
        "task_completed",
        "timer_fired",
        "cross_project_message",
      ]);
      expect(parsed.events.map((event) => event.isHumanInput)).toEqual([
        true,
        true,
        false,
        false,
        false,
      ]);
      expect(parsed.summaryLines).toEqual([
        "Which default view?: Option A: default to All activity",
        "Ben: @coordinator please prioritize #140",
        "#138 Mobile coordinator scroll stability",
        "Daily PR triage",
        "Infra Hub: Release cut",
      ]);
      expect(parsed.rawBody).toBe(prompt);
      expect(formatCoordinatorPromptCardLabel(parsed)).toBe("Project inbox");
      expect(formatCoordinatorPromptCardSummary(parsed)).toContain("7 updates");
    });

    it("detects artifact comments and background-only inbox batches", () => {
      const prompt = [
        "<project_inbox_batch>",
        "You have 2 coalesced project events to process:",
        "",
        '- [board_comment] (source=board:post-2, at=2026-12-04T12:00:00Z): {"postId":"post-2","authorKind":"agent","body":"Updated the diagram","artifactComment":{"artifactSlug":"arch-doc","anchorId":"a-1"}}',
        '- [dream_completed] (source=system, at=2026-12-04T12:05:00Z): {"summary":"Compacted 4 memory notes"}',
        "</project_inbox_batch>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({ role: "user", text: prompt });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;

      expect(parsed.hasHumanInput).toBe(false);
      expect(parsed.eventCount).toBe(2);
      expect(parsed.events.map((event) => event.category)).toEqual([
        "artifact_comment",
        "dream_completed",
      ]);
      expect(parsed.summaryLines).toEqual([
        "arch-doc: Updated the diagram",
        "Compacted 4 memory notes",
      ]);
    });

    it("handles header-only <project_inbox_batch> payloads gracefully", () => {
      const parsed = parseCoordinatorAutomatedPrompt({
        role: "user",
        text: "<project_inbox_batch>\nYou have 4 coalesced project events.\n</project_inbox_batch>",
      });
      expect(parsed?.kind).toBe("inbox_batch");
      if (parsed?.kind !== "inbox_batch") return;
      expect(parsed.eventCount).toBe(4);
      expect(parsed.hasHumanInput).toBe(false);
      expect(formatCoordinatorPromptCardSummary(parsed)).toBe("4 updates");
    });

    it("parses <project_coordinator_session_rotation> prompts", () => {
      const prompt = [
        "<project_coordinator_session_rotation>",
        "Your Coordinator session has rotated to a fresh context boundary (rotation #3, trigger: threshold, reason: turn limit reached).",
        "Pre-rotation checkpoint saved to `memory/checkpoints/r3.md`.",
        "2 pending inbox events remain queued and will be delivered into this fresh session next.",
        "</project_coordinator_session_rotation>",
      ].join("\n");

      const parsed = parseCoordinatorAutomatedPrompt({ role: "user", text: prompt });
      expect(parsed).toEqual({
        kind: "session_rotation",
        rotationNumber: 3,
        trigger: "threshold",
        reason: "turn limit reached",
        pendingInboxCount: 2,
        hasHumanInput: false,
        summaryLines: ["turn limit reached"],
        rawBody: prompt,
      });
      expect(formatCoordinatorPromptCardLabel(parsed!)).toBe("Session rotation");
      expect(formatCoordinatorPromptCardSummary(parsed!)).toBe("Rotation #3 · turn limit reached");
    });

    it("parses structured Delegated task wakeup prompts without misclassifying human prose", () => {
      const wake = parseCoordinatorAutomatedPrompt({
        role: "user",
        createdBy: "agent",
        creationSource: "server",
        text: "Delegated task task-1 (Implement #140) in child thread thread-9 [completed]:\nDone.",
      });
      expect(wake?.kind).toBe("delegated_task_wake");
      if (wake?.kind === "delegated_task_wake") {
        expect(wake.taskCount).toBe(1);
        expect(wake.statuses).toEqual(["completed"]);
        expect(wake.summaryLines).toEqual(["Implement #140 [completed]"]);
        expect(formatCoordinatorPromptCardLabel(wake)).toBe("Worker wakeup");
        expect(formatCoordinatorPromptCardSummary(wake)).toBe("Implement #140 [completed]");
      }

      const terminalWake = parseCoordinatorAutomatedPrompt({
        role: "user",
        text: "Delegated task t-1 reached a terminal state. Use task_status with taskId t-1 to read the result.",
      });
      expect(terminalWake?.kind).toBe("delegated_task_wake");

      // A human talking about a failed delegated task must NOT be treated as an automated wakeup.
      const humanProse = parseCoordinatorAutomatedPrompt({
        role: "user",
        text: "Delegated task #20 failed. Retry it with the original settings.",
      });
      expect(humanProse).toBeNull();

      // A human mentioning <project_inbox_batch> mid-sentence must NOT be treated as a batch.
      const humanMention = parseCoordinatorAutomatedPrompt({
        role: "user",
        text: "Why did <project_inbox_batch> fire twice this morning?",
      });
      expect(humanMention).toBeNull();
    });
  });

  describe("workItemNotifiesUser", () => {
    it("detects direct, MCP-prefixed, and deferred tool_call project_hub notify_user calls", () => {
      const cases: ReadonlyArray<[string, CoordinatorWorkItemLike, boolean]> = [
        [
          "direct dynamic_tool",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "project_hub",
              input: { action: "notify_user", title: "Ready", body: "PR is up" },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          true,
        ],
        [
          "mcp__t3-code__project_hub",
          {
            projectedItem: {
              item: {
                type: "dynamic_tool",
                toolName: "mcp__t3-code__project_hub",
                input: { action: "notify_user", title: "Check", body: "Needs approval" },
              } as NonNullable<CoordinatorWorkItemLike["structuredPayload"]>,
            },
          },
          true,
        ],
        [
          "deferred tool_call wrapper with JSON string input",
          {
            toolTitle: "t3-code.tool_call",
            toolData: {
              toolName: "t3-code.tool_call",
              arguments: JSON.stringify({
                name: "project_hub",
                arguments: { action: "notify_user", title: "Done", body: "Shipped" },
              }),
            },
          },
          true,
        ],
        [
          "project_hub non-notify action",
          {
            structuredPayload: {
              type: "dynamic_tool",
              toolName: "project_hub",
              input: { action: "status" },
            } as CoordinatorWorkItemLike["structuredPayload"],
          },
          false,
        ],
        [
          "user_input_request item",
          {
            itemType: "user_input_request",
          },
          true,
        ],
        [
          "approval_request item",
          {
            itemType: "approval_request",
          },
          true,
        ],
        [
          "unrelated command execution",
          {
            itemType: "command_execution",
            toolTitle: "bash",
            toolData: { command: "git status" },
          },
          false,
        ],
      ];

      for (const [_name, item, expected] of cases) {
        expect(workItemNotifiesUser(item)).toBe(expected);
      }
    });
  });

  describe("classifyCoordinatorTurn & grouping", () => {
    it("classifies human, guest, human-inbox, notify_user, and quiet background turns accurately", () => {
      const human = classifyCoordinatorTurn({
        id: "m-human",
        userMessage: { role: "user", text: "What's the status of #140?" },
      });
      expect(human.visibility).toBe("for_me");
      expect(human.reason).toBe("human_message");

      const guest = classifyCoordinatorTurn({
        id: "m-guest",
        userMessage: {
          role: "user",
          text: "[Guest Sam]: Can we ship today?",
          context: {
            guest: {
              guestMessageId: GuestMessageId.make("guest-msg-1"),
              name: "Sam",
              text: "Can we ship today?",
            },
          },
        },
      });
      expect(guest.visibility).toBe("for_me");
      expect(guest.reason).toBe("guest_message");

      const humanInbox = classifyCoordinatorTurn({
        id: "m-inbox-human",
        userMessage: {
          role: "user",
          createdBy: "agent",
          creationSource: "server",
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [user_message] (source=user, at=2026-12-04T12:00:00Z): {"body":"Please pause worker #2"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
      });
      expect(humanInbox.visibility).toBe("for_me");
      expect(humanInbox.reason).toBe("inbox_human_input");

      const automatedNotified = classifyCoordinatorTurn({
        id: "m-inbox-notified",
        userMessage: {
          role: "user",
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [task_failed] (source=board:t-1, at=2026-12-04T12:00:00Z): {"seq":140,"title":"Build failed"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
        workItems: [
          {
            toolData: {
              server: "t3-code",
              tool: "project_hub",
              arguments: { action: "notify_user", title: "Task #140 failed", body: "Needs look" },
            },
          },
        ],
      });
      expect(automatedNotified.visibility).toBe("for_me");
      expect(automatedNotified.reason).toBe("coordinator_notified_user");
      expect(automatedNotified.notifiedUser).toBe(true);

      const automatedQuiet = classifyCoordinatorTurn({
        id: "m-inbox-quiet",
        userMessage: {
          role: "user",
          text: [
            "<project_inbox_batch>",
            "You have 1 coalesced project event to process:",
            '- [timer_fired] (source=timer:t-1, at=2026-12-04T12:00:00Z): {"title":"Heartbeat"}',
            "</project_inbox_batch>",
          ].join("\n"),
        },
      });
      expect(automatedQuiet.visibility).toBe("background");
      expect(automatedQuiet.reason).toBe("inbox_background");

      const scheduled = classifyCoordinatorTurn({
        id: "m-sched",
        userMessage: {
          role: "user",
          text: "Run nightly triage",
          scheduledTaskId: ScheduledTaskId.make("sched-1"),
        },
      });
      expect(scheduled.visibility).toBe("background");
      expect(scheduled.reason).toBe("scheduled_automation");
    });

    it("groups consecutive background turns with stable IDs and collapses/expands rows cleanly", () => {
      const makeInbox = (kind: string, payload: string) =>
        `<project_inbox_batch>\nYou have 1 coalesced project event to process:\n- [${kind}] (source=board:1, at=2026-12-04T12:00:00Z): ${payload}\n</project_inbox_batch>`;

      const turns = classifyCoordinatorTurns([
        {
          id: "u1",
          createdAt: "2026-12-04T10:00:00Z",
          userMessage: { role: "user", text: "Kick off the sprint" },
          entryIds: ["u1", "a1"],
        },
        {
          id: "u2",
          createdAt: "2026-12-04T10:05:00Z",
          userMessage: { role: "user", text: makeInbox("task_completed", '{"seq":1,"title":"A"}') },
          entryIds: ["u2", "w2", "a2"],
        },
        {
          id: "u3",
          createdAt: "2026-12-04T10:10:00Z",
          userMessage: { role: "user", text: makeInbox("timer_fired", '{"title":"Tick"}') },
          entryIds: ["u3", "a3"],
        },
        {
          id: "u4",
          createdAt: "2026-12-04T10:15:00Z",
          userMessage: {
            role: "user",
            text: "<project_coordinator_session_rotation>\nYour Coordinator session has rotated to a fresh context boundary (rotation #2, trigger: idle, reason: idle window).\n</project_coordinator_session_rotation>",
          },
          entryIds: ["u4", "a4"],
        },
        {
          id: "u5",
          createdAt: "2026-12-04T10:20:00Z",
          userMessage: { role: "user", text: "Thanks, how did it go?" },
          entryIds: ["u5", "a5"],
        },
      ]);

      const segments = groupCoordinatorTurnsForFilter(turns);
      expect(segments.map((segment) => segment.kind)).toEqual(["turn", "background_group", "turn"]);

      const groups = extractCoordinatorBackgroundGroups(turns);
      expect(groups).toHaveLength(1);
      const group = groups[0]!;
      expect(group.id).toBe("coordinator-bg-group:u2");
      expect(group.turnCount).toBe(3);
      expect(group.turnIds).toEqual(["u2", "u3", "u4"]);
      expect(formatCoordinatorBackgroundGroupLabel(group.turnCount)).toBe("3 background updates");
      expect(formatCoordinatorBackgroundGroupBreakdown(group.breakdown)).toBe(
        "1 task update, 1 timer, 1 session rotation",
      );
      expect(findCoordinatorBackgroundGroupIdForEntry(groups, "w2")).toBe(
        "coordinator-bg-group:u2",
      );
      expect(findCoordinatorBackgroundGroupIdForEntry(groups, "a5")).toBeNull();

      type Row = { readonly id: string; readonly isUser?: boolean; readonly pinned?: boolean };
      const rows: ReadonlyArray<Row> = [
        { id: "preamble" },
        { id: "u1", isUser: true },
        { id: "a1" },
        { id: "u2", isUser: true },
        { id: "w2" },
        { id: "a2" },
        { id: "u3", isUser: true },
        { id: "a3" },
        { id: "u4", isUser: true },
        { id: "a4" },
        { id: "u5", isUser: true },
        { id: "a5" },
        { id: "guest-pending-1", pinned: true },
      ];

      const collapsed = collapseCoordinatorBackgroundRows({
        rows,
        turns,
        expandedGroupIds: new Set(),
        getAnchorTurnId: (row) => (row.isUser ? row.id : null),
        isTrailingPinnedRow: (row) => row.pinned === true,
        createGroupRow: ({ group: nextGroup, expanded }) => ({
          id: nextGroup.id,
          group: true,
          expanded,
        }),
      });
      expect(collapsed.map((row) => row.id)).toEqual([
        "preamble",
        "u1",
        "a1",
        "coordinator-bg-group:u2",
        "u5",
        "a5",
        "guest-pending-1",
      ]);

      const expanded = collapseCoordinatorBackgroundRows({
        rows,
        turns,
        expandedGroupIds: new Set(["coordinator-bg-group:u2"]),
        getAnchorTurnId: (row) => (row.isUser ? row.id : null),
        isTrailingPinnedRow: (row) => row.pinned === true,
        createGroupRow: ({ group: nextGroup, expanded: isExpanded }) => ({
          id: nextGroup.id,
          group: true,
          expanded: isExpanded,
        }),
      });
      expect(expanded.map((row) => row.id)).toEqual([
        "preamble",
        "u1",
        "a1",
        "coordinator-bg-group:u2",
        "u2",
        "w2",
        "a2",
        "u3",
        "a3",
        "u4",
        "a4",
        "u5",
        "a5",
        "guest-pending-1",
      ]);
    });

    it("never leaves an empty list when all turns are background and keeps trailing pinned rows outside", () => {
      const turns = classifyCoordinatorTurns([
        {
          id: "u1",
          userMessage: {
            role: "user",
            text: "<project_inbox_batch>\nYou have 1 coalesced project event.\n</project_inbox_batch>",
          },
        },
        {
          id: "u2",
          userMessage: {
            role: "user",
            text: "<project_inbox_batch>\nYou have 2 coalesced project events.\n</project_inbox_batch>",
          },
        },
      ]);

      const collapsed = collapseCoordinatorBackgroundRows({
        rows: [
          { id: "u1", isUser: true },
          { id: "a1" },
          { id: "u2", isUser: true },
          { id: "a2" },
          { id: "guest-1", pinned: true },
        ],
        turns,
        expandedGroupIds: new Set(),
        getAnchorTurnId: (row) => (row.isUser ? row.id : null),
        isTrailingPinnedRow: (row) => row.pinned === true,
        createGroupRow: ({ group, expanded }) => ({ id: group.id, expanded }),
      });

      expect(collapsed.map((row) => row.id)).toEqual(["coordinator-bg-group:u1", "guest-1"]);
    });
  });
});
