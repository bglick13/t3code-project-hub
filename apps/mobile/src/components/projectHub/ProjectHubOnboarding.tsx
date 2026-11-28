import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SymbolView, type AppSymbolName } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import * as Dialog from "../ui/Dialog";

export function ProjectHubOnboarding(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly initialGoal: string;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [goal, setGoal] = useState(props.initialGoal);
  const [enabling, setEnabling] = useState(false);
  const canEnable = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(props.environmentId),
  );
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, {
    reportFailure: false,
  });

  const handleEnable = async () => {
    if (!canEnable || enabling) return;
    setEnabling(true);
    const result = await enableHub({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        goal: goal.trim(),
        createCoordinatorThread: true,
      },
    });
    setEnabling(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Failed to enable Project Hub"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const pillars: ReadonlyArray<{
    readonly key: string;
    readonly icon: AppSymbolName;
    readonly title: string;
    readonly description: string;
  }> = [
    {
      key: "coordinator",
      icon: "robot",
      title: gt("Always-on Coordinator"),
      description: gt(
        "A dedicated coordinator thread wakes on task completions, mentions, and follow-ups.",
      ),
    },
    {
      key: "board",
      icon: "square.grid.2x2",
      title: gt("Coordination Board"),
      description: gt(
        "Dependency-aware tasks, worker leases, and channel discussions with @coordinator mentions.",
      ),
    },
    {
      key: "memory",
      icon: "doc.text",
      title: gt("Shared Memory"),
      description: gt(
        "Versioned Markdown knowledge (INSTRUCTIONS.md, MEMORY.md, decisions) accessible to every agent.",
      ),
    },
    {
      key: "artifacts",
      icon: "cube",
      title: gt("Artifacts Library"),
      description: gt(
        "Versioned Markdown specs, JSON outputs, and code references shared across devices.",
      ),
    },
  ];

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-4 px-5 py-6"
      keyboardShouldPersistTaps="handled"
    >
      <View className="gap-4 rounded-2xl border border-border bg-card p-5">
        <View className="flex-row items-start gap-3">
          <View className="h-10 w-10 items-center justify-center rounded-xl bg-subtle">
            <SymbolView name="square.grid.2x2" size={20} tintColorClassName="accent-foreground" />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="headline" className="font-t3-semibold text-foreground">
              <T>
                Enable Project Hub for <Var>{props.projectName}</Var>
              </T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              <T>
                Coordinate multi-agent work with shared memory, durable task boards, versioned
                artifacts, and an always-on coordinator.
              </T>
            </Text>
          </View>
        </View>

        <View className="gap-2.5">
          {pillars.map((pillar) => (
            <View
              key={pillar.key}
              className="flex-row items-start gap-3 rounded-xl border border-border-subtle bg-screen p-3"
            >
              <SymbolView name={pillar.icon} size={18} tintColorClassName="accent-icon-muted" />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="footnote" className="font-t3-semibold text-foreground">
                  {pillar.title}
                </Text>
                <Text textRole="label" className="text-foreground-muted">
                  {pillar.description}
                </Text>
              </View>
            </View>
          ))}
        </View>

        <View className="gap-2">
          <Text textRole="label" className="font-t3-medium text-foreground">
            <T>Project Goal (optional)</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt("Project Goal")}
            multiline
            numberOfLines={3}
            value={goal}
            onChangeText={setGoal}
            placeholder={gt("What is the primary goal for this project?")}
            textAlignVertical="top"
            className="min-h-24"
          />
        </View>

        <Button
          label={enabling ? gt("Enabling Project Hub…") : gt("Enable Project Hub")}
          icon="square.grid.2x2"
          tone="primary"
          fullWidth
          disabled={!canEnable || enabling}
          loading={enabling}
          onPress={() => void handleEnable()}
        />
      </View>
    </ScrollView>
  );
}
