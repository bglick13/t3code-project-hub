import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectOutboxAnswer,
  type ProjectOutboxMessage,
  type ProjectOutboxOption,
} from "@t3tools/contracts";

export interface OutboxQuestionChoice extends ProjectOutboxOption {
  readonly selected: boolean;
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
  answer: Pick<ProjectOutboxAnswer, "optionId"> | null | undefined,
): boolean {
  return answer?.optionId === PROJECT_OUTBOX_OTHER_OPTION_ID;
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
  return outbox
    .filter(
      (message) =>
        (message.options?.length ?? 0) > 0 &&
        message.answer == null &&
        message.status !== "dismissed" &&
        message.status !== "suppressed",
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
