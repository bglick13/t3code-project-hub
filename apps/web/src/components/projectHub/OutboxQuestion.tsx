import { useAtomValue } from "@effect/atom-react";
import {
  openOutboxQuestions,
  outboxQuestionChoices,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import type { EnvironmentId, ProjectOutboxMessage } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** One-tap answers for an Outbox question. Picking another option changes the answer. */
export function OutboxQuestionChoices({
  environmentId,
  message,
}: {
  readonly environmentId: EnvironmentId;
  readonly message: ProjectOutboxMessage;
}) {
  const gt = useGT();
  const canAnswer = useAtomValue(
    serverEnvironment.projectHubOutboxAnswer.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.projectHubOutboxAnswer);
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const choices = outboxQuestionChoices(message);
  if (choices.length === 0) return null;

  const choose = async (optionId: string, label: string) => {
    setPendingOptionId(optionId);
    const result = await answer({
      environmentId,
      input: { projectId: message.projectId, messageId: message.id, optionId },
    });
    setPendingOptionId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Sent “{label}” to the Coordinator", { label }),
      });
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div role="group" aria-label={gt("Answer options")} className="flex flex-wrap gap-1.5">
        {choices.map((choice) => (
          <Button
            key={choice.id}
            size="sm-multiline"
            className="max-w-full"
            variant={choice.selected ? "default" : "outline"}
            aria-pressed={choice.selected}
            disabled={!canAnswer || pendingOptionId !== null}
            onClick={() => {
              if (!choice.selected) void choose(choice.id, choice.label);
            }}
          >
            {choice.selected ? <CheckIcon /> : null}
            <span className="min-w-0 text-left wrap-anywhere">{choice.label}</span>
            {choice.recommended ? (
              <Badge variant={choice.selected ? "secondary" : "info"} size="sm">
                <T>Recommended</T>
              </Badge>
            ) : null}
          </Button>
        ))}
      </div>
      {message.answer ? (
        <p className="text-xs text-muted-foreground">
          <T>Answered. Pick another option to change your answer.</T>
        </p>
      ) : null}
    </div>
  );
}

/** Unanswered Outbox questions, docked above the Coordinator chat. */
export function CoordinatorOutboxQuestions({
  environmentId,
  outbox,
}: {
  readonly environmentId: EnvironmentId;
  readonly outbox: ReadonlyArray<ProjectOutboxMessage>;
}) {
  const gt = useGT();
  const questions = openOutboxQuestions(outbox);
  if (questions.length === 0) return null;

  return (
    <section
      aria-label={gt("Coordinator questions")}
      className="flex max-h-[40%] shrink-0 flex-col gap-3 overflow-y-auto border-b bg-card px-4 py-3"
    >
      {questions.map((message) => (
        <div key={message.id} className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <MessageCircleQuestionIcon aria-hidden className="size-3.5 text-info-foreground" />
            <T>The Coordinator is asking</T>
          </div>
          <p className="text-sm font-medium text-foreground">{message.title}</p>
          {message.body.trim().length > 0 ? (
            <p className="line-clamp-3 whitespace-pre-wrap text-xs text-muted-foreground">
              {message.body}
            </p>
          ) : null}
          <OutboxQuestionChoices environmentId={environmentId} message={message} />
        </div>
      ))}
    </section>
  );
}
