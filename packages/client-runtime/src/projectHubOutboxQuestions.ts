import type { ProjectOutboxMessage, ProjectOutboxOption } from "@t3tools/contracts";

export interface OutboxQuestionChoice extends ProjectOutboxOption {
  readonly selected: boolean;
}

/** The message's one-tap choices with the current answer marked, or none for a plain notice. */
export function outboxQuestionChoices(
  message: Pick<ProjectOutboxMessage, "options" | "answer">,
): ReadonlyArray<OutboxQuestionChoice> {
  const answerId = message.answer?.optionId ?? null;
  return (message.options ?? []).map((option) => ({
    ...option,
    selected: option.id === answerId,
  }));
}

/** Questions still waiting on the user, newest first. */
export function openOutboxQuestions(
  outbox: ReadonlyArray<ProjectOutboxMessage>,
): ReadonlyArray<ProjectOutboxMessage> {
  return [...outbox]
    .filter(
      (message) =>
        (message.options?.length ?? 0) > 0 &&
        message.answer == null &&
        message.status !== "dismissed" &&
        message.status !== "suppressed",
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
