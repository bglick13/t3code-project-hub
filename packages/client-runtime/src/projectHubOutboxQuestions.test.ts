import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectId,
  type ProjectOutboxMessage,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isCustomOutboxAnswer,
  isLongCoordinatorQuestionBody,
  isLongOutboxBody,
  openOutboxQuestions,
  outboxQuestionChoices,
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
