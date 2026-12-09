import type { CoordinatorThreadViewMode } from "@t3tools/client-runtime/project-hub-coordinator-thread";
import { useGT } from "gt-react-native";

import { SegmentedControl } from "../ui/SegmentedControl";

export function CoordinatorThreadViewToggle(props: {
  readonly mode: CoordinatorThreadViewMode;
  readonly onChange: (mode: CoordinatorThreadViewMode) => void;
}) {
  const gt = useGT();
  return (
    <SegmentedControl<CoordinatorThreadViewMode>
      selected={props.mode}
      onSelect={props.onChange}
      size="compact"
      variant="card"
      options={[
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
      ]}
    />
  );
}
