import { useAtomValue } from "@effect/atom-react";
import {
  openOutboxQuestions,
  outboxQuestionChoices,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import type { EnvironmentId, ProjectOutboxMessage } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";

/** One-tap answers for an Outbox question. Picking another option changes the answer. */
export function OutboxQuestionChoices(props: {
  readonly environmentId: EnvironmentId;
  readonly message: ProjectOutboxMessage;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const canAnswer = useAtomValue(
    serverEnvironment.projectHubOutboxAnswer.permissionAtom(props.environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.projectHubOutboxAnswer, {
    reportFailure: false,
  });
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const choices = outboxQuestionChoices(props.message);
  if (choices.length === 0) return null;

  const choose = async (optionId: string) => {
    setPendingOptionId(optionId);
    const result = await answer({
      environmentId: props.environmentId,
      input: { projectId: props.message.projectId, messageId: props.message.id, optionId },
    });
    setPendingOptionId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Could not send your answer"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  return (
    <View className="gap-1.5">
      <View className="flex-row flex-wrap gap-2">
        {choices.map((choice) => (
          <Chip
            key={choice.id}
            label={choice.label}
            size="small"
            selected={choice.selected}
            {...(choice.selected ? { icon: "checkmark.circle.fill" as const } : {})}
            {...(choice.recommended ? { trailingIcon: "star.fill" as const } : {})}
            accessibilityLabel={
              choice.recommended
                ? gt("{label}, recommended", { label: choice.label })
                : choice.label
            }
            disabled={!canAnswer || pendingOptionId !== null}
            onPress={() => {
              if (!choice.selected) void choose(choice.id);
            }}
          />
        ))}
      </View>
      {props.message.answer ? (
        <Text textRole="caption" className="text-foreground-muted">
          <T>Answered. Pick another option to change your answer.</T>
        </Text>
      ) : null}
    </View>
  );
}

/** Unanswered Outbox questions, docked above the Coordinator thread. */
export function CoordinatorOutboxQuestions(props: {
  readonly environmentId: EnvironmentId;
  readonly outbox: ReadonlyArray<ProjectOutboxMessage>;
}) {
  const questions = openOutboxQuestions(props.outbox);
  if (questions.length === 0) return null;

  return (
    <ScrollView
      className="max-h-56 grow-0 border-b border-border-subtle bg-card"
      contentContainerClassName="gap-3 px-3 py-2.5"
    >
      {questions.map((message) => (
        <View key={message.id} className="gap-1.5">
          <View className="flex-row items-center gap-1.5">
            <SymbolView
              name="questionmark.bubble"
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text textRole="caption" className="text-foreground-muted">
              <T>The Coordinator is asking</T>
            </Text>
          </View>
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {message.title}
          </Text>
          {message.body.trim().length > 0 ? (
            <Text textRole="caption" numberOfLines={3} className="text-foreground-muted">
              {message.body}
            </Text>
          ) : null}
          <OutboxQuestionChoices environmentId={props.environmentId} message={message} />
        </View>
      ))}
    </ScrollView>
  );
}
