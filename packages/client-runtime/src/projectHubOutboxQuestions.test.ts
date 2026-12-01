import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  ProjectHubRequestError,
  type ProjectId,
  type ProjectOutboxMessage,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import {
  isCustomOutboxAnswer,
  isLongCoordinatorQuestionBody,
  isLongOutboxBody,
  isProjectHubOutboxFilterTruncated,
  mergePagedOutboxMessages,
  openOutboxQuestions,
  outboxAnswerStaleCode,
  outboxMessageAnswerRevision,
  outboxQuestionChoices,
  resolveProjectHubOutboxCounts,
} from "./projectHubOutboxQuestions.ts";

const message = (overrides: Partial<ProjectOutboxMessage>): ProjectOutboxMessage => ({
  id: "m1",
  projectId: "p1" as ProjectId,
  level: "attention",
  title: "Ship now?",
  body: "",
  dedupeKey: null,
  sourceRunId: null,
  relatedTaskId: null,
  relatedArtifactId: null,
  status: "delivered",
  createdAt: "2026-11-29T10:00:00.000Z",
  deliveredAt: "2026-11-29T10:00:00.000Z",
  readAt: null,
  ...overrides,
});

const options = [
  { id: "now", label: "Ship now", recommended: true },
  { id: "later", label: "Later" },
];

describe("outboxQuestionChoices", () => {
  it("marks the answered option and keeps the others selectable", () => {
    const choices = outboxQuestionChoices(
      message({
        options,
        answer: { optionId: "later", label: "Later", answeredAt: "2026-11-29T10:05:00.000Z" },
      }),
    );
    expect(choices.map((choice) => [choice.id, choice.selected])).toEqual([
      ["now", false],
      ["later", true],
    ]);
  });

  it("returns no choices for a plain notification", () => {
    expect(outboxQuestionChoices(message({}))).toEqual([]);
  });

  it("leaves canned choices unselected when answered via free-form Other reply", () => {
    const answer = {
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      label: "Let's discuss tradeoffs first",
      answeredAt: "2026-11-29T10:05:00.000Z",
    };
    const choices = outboxQuestionChoices(message({ options, answer }));
    expect(choices.every((choice) => !choice.selected)).toBe(true);
    expect(isCustomOutboxAnswer(answer)).toBe(true);
    expect(isCustomOutboxAnswer({ optionId: "now" })).toBe(false);
    expect(isCustomOutboxAnswer(null)).toBe(false);
  });

  it("uses explicit isCustom to distinguish a legacy __other__ canned option from a custom reply", () => {
    const legacyOptions = [
      { id: PROJECT_OUTBOX_OTHER_OPTION_ID, label: "Legacy other option" },
      { id: "keep", label: "Keep" },
    ];
    const cannedAnswer = {
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      label: "Legacy other option",
      answeredAt: "2026-11-29T10:05:00.000Z",
      isCustom: false,
    };
    expect(isCustomOutboxAnswer(cannedAnswer)).toBe(false);
    expect(
      outboxQuestionChoices(message({ options: legacyOptions, answer: cannedAnswer })).map(
        (choice) => [choice.id, choice.selected],
      ),
    ).toEqual([
      [PROJECT_OUTBOX_OTHER_OPTION_ID, true],
      ["keep", false],
    ]);

    const customAnswer = {
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      label: "Write a custom reply instead",
      answeredAt: "2026-11-29T10:06:00.000Z",
      isCustom: true,
    };
    expect(isCustomOutboxAnswer(customAnswer)).toBe(true);
    expect(
      outboxQuestionChoices(message({ options: legacyOptions, answer: customAnswer })).every(
        (choice) => !choice.selected,
      ),
    ).toBe(true);
  });
});

describe("openOutboxQuestions", () => {
  it("keeps unanswered, undismissed questions, newest first", () => {
    const open = openOutboxQuestions([
      message({ id: "old", options, createdAt: "2026-11-29T09:00:00.000Z" }),
      message({ id: "plain" }),
      message({
        id: "answered",
        options,
        answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:01:00.000Z" },
      }),
      message({
        id: "answered-other",
        options,
        answer: {
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          label: "Hold until we talk",
          answeredAt: "2026-11-29T10:02:00.000Z",
        },
      }),
      message({ id: "dismissed", options, status: "dismissed" }),
      message({ id: "new", options, createdAt: "2026-11-29T11:00:00.000Z" }),
    ]);
    expect(open.map((item) => item.id)).toEqual(["new", "old"]);
  });

  it("retains answered or dismissed questions when their id is in retainedMessageIds", () => {
    const retained = openOutboxQuestions(
      [
        message({
          id: "answered",
          options,
          createdAt: "2026-11-29T10:01:00.000Z",
          answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:02:00.000Z" },
        }),
        message({
          id: "dismissed",
          options,
          createdAt: "2026-11-29T10:03:00.000Z",
          status: "dismissed",
        }),
        message({ id: "plain", createdAt: "2026-11-29T10:04:00.000Z" }),
      ],
      new Set(["answered", "dismissed", "plain"]),
    );
    expect(retained.map((item) => item.id)).toEqual(["dismissed", "answered"]);
  });
});

describe("outbox body length heuristics", () => {
  it("flags long Overview briefs by character length or line count", () => {
    expect(isLongOutboxBody("Short update.")).toBe(false);
    expect(isLongOutboxBody("a".repeat(281))).toBe(true);
    expect(isLongOutboxBody("1\n2\n3\n4\n5\n6")).toBe(true);
    expect(isLongOutboxBody("1\n2\n3\n4")).toBe(false);
  });

  it("flags long Coordinator banner question bodies", () => {
    expect(isLongCoordinatorQuestionBody("Two options here.")).toBe(false);
    expect(isLongCoordinatorQuestionBody("b".repeat(181))).toBe(true);
    expect(isLongCoordinatorQuestionBody("line1\nline2\nline3\nline4")).toBe(true);
  });
});

describe("outbox optimistic revision helpers", () => {
  it("resolves answerRevision explicitly and defaults unanswered legacy messages to 0", () => {
    expect(outboxMessageAnswerRevision({ answer: null, answerRevision: 0 })).toBe(0);
    expect(
      outboxMessageAnswerRevision({
        answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:05:00.000Z" },
        answerRevision: 3,
      }),
    ).toBe(3);
    expect(outboxMessageAnswerRevision({ answer: null })).toBe(0);
    expect(
      outboxMessageAnswerRevision({
        answer: { optionId: "now", label: "Ship now", answeredAt: "2026-11-29T10:05:00.000Z" },
      }),
    ).toBeUndefined();
  });

  it("extracts conflict and not_found codes from ProjectHubRequestError causes", () => {
    expect(
      outboxAnswerStaleCode(
        Cause.fail(new ProjectHubRequestError({ code: "conflict", message: "already answered" })),
      ),
    ).toBe("conflict");
    expect(
      outboxAnswerStaleCode(
        Cause.fail(new ProjectHubRequestError({ code: "not_found", message: "dismissed" })),
      ),
    ).toBe("not_found");
    expect(
      outboxAnswerStaleCode(
        Cause.fail(new ProjectHubRequestError({ code: "internal", message: "boom" })),
      ),
    ).toBeNull();
    expect(outboxAnswerStaleCode(Cause.fail(new Error("network")))).toBeNull();
  });
});

describe("outbox exact counts and paged merge helpers", () => {
  it("prefers authoritative server outboxCounts and falls back to snapshot.outbox on older hosts", () => {
    const serverCounts = {
      total: 180,
      unread: 115,
      urgentUnread: 4,
      pending: 2,
      delivered: 115,
      read: 50,
      dismissed: 10,
      suppressed: 3,
    };
    expect(
      resolveProjectHubOutboxCounts({
        outbox: [message({ id: "m1", status: "delivered", level: "attention" })],
        outboxCounts: serverCounts,
      }),
    ).toEqual(serverCounts);

    expect(
      resolveProjectHubOutboxCounts({
        outbox: [
          message({ id: "m1", status: "delivered", level: "urgent" }),
          message({ id: "m2", status: "delivered", level: "attention" }),
          message({ id: "m3", status: "pending", level: "digest" }),
          message({ id: "m4", status: "read", level: "attention" }),
          message({ id: "m5", status: "dismissed", level: "attention" }),
          message({ id: "m6", status: "suppressed", level: "silent" }),
        ],
      }),
    ).toEqual({
      total: 6,
      unread: 2,
      urgentUnread: 1,
      pending: 1,
      delivered: 2,
      read: 1,
      dismissed: 1,
      suppressed: 1,
    });
  });

  it("detects when the active outbox filter is truncated beyond snapshot.outbox", () => {
    const boundedSnapshot = {
      outbox: [
        message({ id: "m1", status: "delivered", level: "attention" }),
        message({ id: "m2", status: "read", level: "attention" }),
      ],
      outboxCounts: {
        total: 120,
        unread: 110,
        urgentUnread: 0,
        pending: 0,
        delivered: 110,
        read: 10,
        dismissed: 0,
        suppressed: 0,
      },
    };
    expect(isProjectHubOutboxFilterTruncated(boundedSnapshot, "all")).toBe(true);
    expect(isProjectHubOutboxFilterTruncated(boundedSnapshot, "unread")).toBe(true);
    expect(isProjectHubOutboxFilterTruncated(boundedSnapshot, "urgent")).toBe(true);

    // Unread is NOT truncated when all delivered/pending items fit in snapshot.outbox, even if All is truncated.
    const onlyAllTruncated = {
      outbox: [
        message({ id: "m1", status: "delivered", level: "attention" }),
        message({ id: "m2", status: "read", level: "attention" }),
      ],
      outboxCounts: {
        total: 80,
        unread: 1,
        urgentUnread: 0,
        pending: 0,
        delivered: 1,
        read: 79,
        dismissed: 0,
        suppressed: 0,
      },
    };
    expect(isProjectHubOutboxFilterTruncated(onlyAllTruncated, "unread")).toBe(false);
    expect(isProjectHubOutboxFilterTruncated(onlyAllTruncated, "all")).toBe(true);

    // Older servers without outboxCounts never trigger unexpected paging fetches.
    expect(isProjectHubOutboxFilterTruncated({ outbox: boundedSnapshot.outbox }, "all")).toBe(
      false,
    );
  });

  it("merges live snapshot updates without pulling older priority-union items into an earlier page", () => {
    const page1 = [
      message({ id: "m10", status: "delivered", createdAt: "2026-11-29T10:10:00.000Z" }),
      message({ id: "m09", status: "delivered", createdAt: "2026-11-29T10:09:00.000Z" }),
    ];
    const snapshotOutbox = [
      message({ id: "m11", status: "delivered", createdAt: "2026-11-29T10:11:00.000Z" }),
      message({ id: "m10", status: "read", createdAt: "2026-11-29T10:10:00.000Z" }),
      // Old urgent item included by listForSnapshot union that belongs to a later page.
      message({
        id: "m01",
        status: "delivered",
        level: "urgent",
        createdAt: "2026-11-29T01:00:00.000Z",
      }),
    ];

    const unreadMerged = mergePagedOutboxMessages({
      pagedMessages: page1,
      snapshotMessages: snapshotOutbox,
      filter: "unread",
      hasMore: true,
    });
    expect(unreadMerged.messages.map((item) => item.id)).toEqual(["m11", "m09"]);
    expect(unreadMerged.addedCount).toBe(1);
    expect(unreadMerged.removedCount).toBe(1);

    const allMerged = mergePagedOutboxMessages({
      pagedMessages: page1,
      snapshotMessages: snapshotOutbox,
      filter: "all",
      hasMore: true,
    });
    expect(allMerged.messages.map((item) => [item.id, item.status])).toEqual([
      ["m11", "delivered"],
      ["m10", "read"],
      ["m09", "delivered"],
    ]);
  });
});
