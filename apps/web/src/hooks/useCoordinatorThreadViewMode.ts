import {
  DEFAULT_COORDINATOR_THREAD_VIEW_MODE,
  type CoordinatorThreadViewMode,
} from "@t3tools/client-runtime/project-hub-coordinator-thread";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "./useLocalStorage";

const COORDINATOR_THREAD_VIEW_MODE_STORAGE_KEY = "t3code:project-hub:coordinator-thread-view-mode";

const CoordinatorThreadViewModeSchema = Schema.Literals(["all", "for_me"]);

export function useCoordinatorThreadViewMode(): [
  CoordinatorThreadViewMode,
  (mode: CoordinatorThreadViewMode) => void,
] {
  return useLocalStorage(
    COORDINATOR_THREAD_VIEW_MODE_STORAGE_KEY,
    DEFAULT_COORDINATOR_THREAD_VIEW_MODE,
    CoordinatorThreadViewModeSchema,
  );
}
