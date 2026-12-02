import { describe, expect, it } from "@effect/vitest";
import type { ProjectBoardGroomingSuggestion } from "@t3tools/contracts";

import {
  buildSelectedBoardGroomingActions,
  groupBoardGroomingSuggestions,
  resolveBoardGroomingBadgeCount,
  selectAllBoardGroomingSuggestions,
  toggleBoardGroomingSelection,
} from "./projectHubBoardGrooming.ts";

const NOW = "2026-12-01T12:00:00.000Z";

const SAMPLE_SUGGESTIONS: ReadonlyArray<ProjectBoardGroomingSuggestion> = [
  {
    id: "reprioritize_stale:t-prio",
    category: "reprioritize_stale",
    taskId: "t-prio",
    taskSeq: 12,
    taskTitle: "Investigate flaky cache",
    currentStatus: "ready",
    fromPriority: 2,
    toPriority: 50,
    staleDays: 18,
    expectedUpdatedAt: NOW,
    reason: "High-priority (P2) task untouched for 18d; demote to normal priority (P50).",
  },
  {
    id: "close_stale_parent:t-parent",
    category: "close_stale_parent",
    taskId: "t-parent",
    taskSeq: 52,
    taskTitle: "Epic: Board hygiene",
    currentStatus: "ready",
    targetStatus: "completed",
    completedChildSeqs: [53, 54],
    expectedCompletedTaskIds: ["t-53", "t-54"],
    expectedUpdatedAt: NOW,
    reason: "All 2 child task(s) (#53, #54) are completed.",
  },
  {
    id: "merge_duplicate_label:Bug=>bug",
    category: "merge_duplicate_label",
    fromLabel: "Bug",
    toLabel: "bug",
    tasks: [
      { taskId: "t-1", seq: 1, title: "Fix crash", expectedUpdatedAt: NOW },
      { taskId: "t-2", seq: 2, title: "Fix scroll", expectedUpdatedAt: NOW },
    ],
    canonicalUsageCount: 4,
    reason: 'Case variant of "bug" (4 open task(s)).',
  },
  {
    id: "archive_stale_waiting:t-wait",
    category: "archive_stale_waiting",
    taskId: "t-wait",
    taskSeq: 88,
    taskTitle: "Dream idea",
    currentStatus: "waiting",
    targetStatus: "canceled",
    staleDays: 11,
    isDreamProposed: true,
    expectedUpdatedAt: NOW,
    reason: "Dream-proposed waiting task untouched for 11d.",
  },
];

describe("projectHubBoardGrooming", () => {
  it("resolves badge count from snapshot summary with zero fallback", () => {
    expect(resolveBoardGroomingBadgeCount({ boardGroomingSummary: undefined })).toBe(0);
    expect(
      resolveBoardGroomingBadgeCount({
        boardGroomingSummary: { suggestionCount: 3, detectedAt: NOW },
      }),
    ).toBe(3);
  });

  it("groups suggestions in canonical category order and skips empty categories", () => {
    const groups = groupBoardGroomingSuggestions(SAMPLE_SUGGESTIONS);
    expect(groups.map((group) => group.category)).toEqual([
      "close_stale_parent",
      "merge_duplicate_label",
      "archive_stale_waiting",
      "reprioritize_stale",
    ]);

    const partial = groupBoardGroomingSuggestions([SAMPLE_SUGGESTIONS[2]!]);
    expect(partial.map((group) => group.category)).toEqual(["merge_duplicate_label"]);
  });

  it("toggles selection and builds actions only for checked suggestions", () => {
    const all = selectAllBoardGroomingSuggestions(SAMPLE_SUGGESTIONS);
    expect(all).toHaveLength(4);

    const toggled = toggleBoardGroomingSelection(all, "reprioritize_stale:t-prio");
    expect(toggled).not.toContain("reprioritize_stale:t-prio");
    expect(toggled).toHaveLength(3);

    const retoggled = toggleBoardGroomingSelection(toggled, "reprioritize_stale:t-prio");
    expect(retoggled).toContain("reprioritize_stale:t-prio");

    const actions = buildSelectedBoardGroomingActions(SAMPLE_SUGGESTIONS, [
      "close_stale_parent:t-parent",
      "merge_duplicate_label:Bug=>bug",
    ]);
    expect(actions).toEqual([
      {
        suggestionId: "close_stale_parent:t-parent",
        category: "close_stale_parent",
        taskId: "t-parent",
        expectedStatus: "ready",
        expectedUpdatedAt: NOW,
        expectedCompletedTaskIds: ["t-53", "t-54"],
      },
      {
        suggestionId: "merge_duplicate_label:Bug=>bug",
        category: "merge_duplicate_label",
        fromLabel: "Bug",
        toLabel: "bug",
        tasks: [
          { taskId: "t-1", expectedUpdatedAt: NOW },
          { taskId: "t-2", expectedUpdatedAt: NOW },
        ],
      },
    ]);
  });
});
