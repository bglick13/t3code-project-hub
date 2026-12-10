import type { CoordinatorThreadViewMode } from "@t3tools/client-runtime/project-hub-coordinator-thread";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../ui/AppText";
import { SegmentedControl } from "../ui/SegmentedControl";

export function CoordinatorThreadViewToggle(props: {
  readonly mode: CoordinatorThreadViewMode;
  readonly onChange: (mode: CoordinatorThreadViewMode) => void;
  readonly variant?: "segmented" | "inline";
}) {
  const gt = useGT();
  const options: ReadonlyArray<{
    readonly value: CoordinatorThreadViewMode;
    readonly label: string;
  }> = [
    {
      value: "for_me",
      label: gt({
        context: "Coordinator thread view filter option showing only user-facing activity",
      })`For me`,
    },
    {
      value: "all",
      label: gt({
        context: "Coordinator thread view filter option showing all activity",
      })`All activity`,
    },
  ];

  if (props.variant === "inline") {
    return (
      <View className="shrink-0 flex-row items-center gap-4">
        {options.map((option) => {
          const isSelected = option.value === props.mode;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="tab"
              accessibilityState={{ selected: isSelected }}
              accessibilityLabel={option.label}
              hitSlop={6}
              onPress={() => props.onChange(option.value)}
              className={
                isSelected
                  ? "shrink-0 border-b-2 border-foreground pb-2 pt-1.5"
                  : "shrink-0 border-b-2 border-transparent pb-2 pt-1.5 active:opacity-70"
              }
            >
              <Text
                textRole="footnote"
                numberOfLines={1}
                className={
                  isSelected
                    ? "font-t3-semibold text-foreground"
                    : "font-t3-medium text-foreground-muted"
                }
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  }

  return (
    <SegmentedControl<CoordinatorThreadViewMode>
      selected={props.mode}
      onSelect={props.onChange}
      size="compact"
      variant="card"
      options={options}
    />
  );
}
