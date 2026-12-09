import {
  isCoordinatorThreadViewMode,
  type CoordinatorThreadViewMode,
} from "@t3tools/client-runtime/project-hub-coordinator-thread";
import { T, useGT } from "gt-react";

import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

export function CoordinatorThreadViewToggle(props: {
  readonly mode: CoordinatorThreadViewMode;
  readonly onChange: (mode: CoordinatorThreadViewMode) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      aria-label={gt`Coordinator activity filter`}
      variant="segmented"
      value={[props.mode]}
      data-testid="coordinator-view-filter"
      data-coordinator-view-mode={props.mode}
      onValueChange={(next) => {
        const value = next[0];
        if (isCoordinatorThreadViewMode(value)) {
          props.onChange(value);
        }
      }}
    >
      <Toggle value="for_me">
        <T context="Coordinator thread view filter option showing only user-facing activity">
          For me
        </T>
      </Toggle>
      <Toggle value="all">
        <T context="Coordinator thread view filter option showing all activity">All activity</T>
      </Toggle>
    </ToggleGroup>
  );
}
