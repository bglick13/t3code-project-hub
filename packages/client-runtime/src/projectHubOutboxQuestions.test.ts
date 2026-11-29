import type { ProjectId, ProjectOutboxMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { openOutboxQuestions, outboxQuestionChoices } from "./projectHubOutboxQuestions.ts";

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
      message({ id: "dismissed", options, status: "dismissed" }),
      message({ id: "new", options, createdAt: "2026-11-29T11:00:00.000Z" }),
    ]);
    expect(open.map((item) => item.id)).toEqual(["new", "old"]);
  });
});
