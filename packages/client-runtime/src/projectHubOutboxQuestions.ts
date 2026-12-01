import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectOutboxAnswer,
  type ProjectOutboxMessage,
  type ProjectOutboxOption,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";

export interface OutboxQuestionChoice extends ProjectOutboxOption {
  readonly selected: boolean;
}

export interface OutboxCustomReplyDraft {
  readonly open: boolean;
  readonly text: string;
  readonly expectedRevision: number | undefined;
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
  answer: Pick<ProjectOutboxAnswer, "optionId" | "isCustom"> | null | undefined,
): boolean {
  if (answer == null) return false;
  if (answer.isCustom !== undefined) return answer.isCustom;
  return answer.optionId === PROJECT_OUTBOX_OTHER_OPTION_ID;
}

/** Answer revision for optimistic concurrency (0 when unanswered; undefined on older hosts once answered). */
export function outboxMessageAnswerRevision(
  message: Pick<ProjectOutboxMessage, "answer" | "answerRevision">,
): number | undefined {
  if (message.answerRevision !== undefined) return message.answerRevision;
  return message.answer == null ? 0 : undefined;
}

/** Extracts `"conflict"` or `"not_found"` when an outbox answer fails because the question changed concurrently. */
export function outboxAnswerStaleCode(
  cause: Cause.Cause<unknown>,
): "conflict" | "not_found" | null {
  const error = Cause.squash(cause);
  if (error === null || typeof error !== "object") return null;
  const candidate = error as { readonly _tag?: unknown; readonly code?: unknown };
  if (
    candidate._tag === "ProjectHubRequestError" &&
    (candidate.code === "conflict" || candidate.code === "not_found")
  ) {
    return candidate.code;
  }
  return null;
}

/** The message's one-tap choices with the current answer marked, or none for a plain notice. */
export function outboxQuestionChoices(
  message: Pick<ProjectOutboxMessage, "options" | "answer">,
): ReadonlyArray<OutboxQuestionChoice> {
  const answerId = isCustomOutboxAnswer(message.answer) ? null : (message.answer?.optionId ?? null);
  return (message.options ?? []).map((option) => ({
    ...option,
    selected: option.id === answerId,
  }));
}

/** Questions still waiting on the user, plus any with an active draft being edited, newest first. */
export function openOutboxQuestions(
  outbox: ReadonlyArray<ProjectOutboxMessage>,
  retainedMessageIds?: ReadonlySet<string>,
): ReadonlyArray<ProjectOutboxMessage> {
  return outbox
    .filter(
      (message) =>
        (message.options?.length ?? 0) > 0 &&
        ((message.answer == null &&
          message.status !== "dismissed" &&
          message.status !== "suppressed") ||
          retainedMessageIds?.has(message.id) === true),
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
