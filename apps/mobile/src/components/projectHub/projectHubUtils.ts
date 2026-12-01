import type { ProjectBoardTaskSort } from "@t3tools/client-runtime/project-hub-board-search";
import type {
  ProjectArtifactKind,
  ProjectBoardPostKind,
  ProjectBoardTaskDisplayStatus,
  ProjectOutboxLevel,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { StatusTone } from "../StatusPill";
import type { ProjectHubMobileTab } from "./projectHubLayout";

export const PROJECT_HUB_MOBILE_TABS: ReadonlyArray<{
  readonly value: ProjectHubMobileTab;
  readonly label: string;
}> = [
  { value: "overview", label: msg("Overview", { $context: "Project Hub tab" }) },
  { value: "board", label: msg("Board", { $context: "Project Hub tab" }) },
  { value: "memory", label: msg("Memory", { $context: "Project Hub tab" }) },
  { value: "artifacts", label: msg("Artifacts", { $context: "Project Hub tab" }) },
];

export const BOARD_TASK_STATUS_FILTERS: ReadonlyArray<{
  readonly value: "all" | ProjectBoardTaskDisplayStatus;
  readonly label: string;
}> = [
  { value: "all", label: msg("All", { $context: "board task filter" }) },
  { value: "ready", label: msg("Ready", { $context: "board task status" }) },
  { value: "claimed", label: msg("Claimed", { $context: "board task status" }) },
  { value: "waiting", label: msg("Waiting", { $context: "board task status" }) },
  { value: "blocked", label: msg("Blocked", { $context: "board task status" }) },
  { value: "in_review", label: msg("In review", { $context: "board task status" }) },
  { value: "completed", label: msg("Completed", { $context: "board task status" }) },
  { value: "failed", label: msg("Failed", { $context: "board task status" }) },
  { value: "canceled", label: msg("Canceled", { $context: "board task status" }) },
];

export const BOARD_TASK_SORT_OPTIONS: ReadonlyArray<{
  readonly value: ProjectBoardTaskSort;
  readonly label: string;
}> = [
  { value: "priority", label: msg("Priority", { $context: "board task sort" }) },
  { value: "updated", label: msg("Recently updated", { $context: "board task sort" }) },
  { value: "seq_desc", label: msg("Newest (#seq)", { $context: "board task sort" }) },
  { value: "seq_asc", label: msg("Oldest (#seq)", { $context: "board task sort" }) },
];

const BOARD_TASK_SORT_LABELS: Record<ProjectBoardTaskSort, string> = {
  priority: msg("Priority", { $context: "board task sort" }),
  updated: msg("Recently updated", { $context: "board task sort" }),
  seq_desc: msg("Newest (#seq)", { $context: "board task sort" }),
  seq_asc: msg("Oldest (#seq)", { $context: "board task sort" }),
};

export function boardTaskSortLabel(
  sortBy: ProjectBoardTaskSort,
  resolve: MessageResolver = m,
): string {
  return resolve(BOARD_TASK_SORT_LABELS[sortBy]);
}

export const BOARD_POST_KINDS: ReadonlyArray<{
  readonly value: ProjectBoardPostKind;
  readonly label: string;
}> = [
  { value: "note", label: msg("Note", { $context: "board post kind" }) },
  { value: "status", label: msg("Status", { $context: "board post kind" }) },
  { value: "decision", label: msg("Decision", { $context: "board post kind" }) },
  { value: "handoff", label: msg("Handoff", { $context: "board post kind" }) },
  { value: "question", label: msg("Question", { $context: "board post kind" }) },
  { value: "review", label: msg("Review", { $context: "board post kind" }) },
];

const BOARD_POST_KIND_LABELS: Record<ProjectBoardPostKind, string> = {
  note: msg("Note", { $context: "board post kind" }),
  status: msg("Status", { $context: "board post kind" }),
  decision: msg("Decision", { $context: "board post kind" }),
  handoff: msg("Handoff", { $context: "board post kind" }),
  question: msg("Question", { $context: "board post kind" }),
  review: msg("Review", { $context: "board post kind" }),
  system_event: msg("System event", { $context: "board post kind" }),
};

export function boardPostKindLabel(
  kind: ProjectBoardPostKind,
  resolve: MessageResolver = m,
): string {
  return resolve(BOARD_POST_KIND_LABELS[kind]);
}

export const ARTIFACT_KIND_FILTERS: ReadonlyArray<{
  readonly value: "all" | ProjectArtifactKind;
  readonly label: string;
}> = [
  { value: "all", label: msg("All", { $context: "artifact filter" }) },
  { value: "markdown", label: msg("Markdown") },
  { value: "json", label: msg("JSON") },
  { value: "html", label: msg("HTML") },
  { value: "code_ref", label: msg("Code Ref") },
  { value: "file_ref", label: msg("File Ref") },
  { value: "image", label: msg("Image") },
];

export function formatHubTimestamp(
  iso: string | null | undefined,
  resolve: MessageResolver = m,
): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffMs = Date.now() - date.getTime();
  const absMs = Math.abs(diffMs);
  const future = diffMs < 0;
  if (absMs < 60_000) {
    return future ? resolve(msg("in <1m")) : resolve(msg("just now"));
  }
  const mins = Math.round(absMs / 60_000);
  if (mins < 60) {
    return future ? resolve(msg("in {mins}m"), { mins }) : resolve(msg("{mins}m ago"), { mins });
  }
  const hours = Math.round(mins / 60);
  if (hours < 24) {
    return future
      ? resolve(msg("in {hours}h"), { hours })
      : resolve(msg("{hours}h ago"), { hours });
  }
  const days = Math.round(hours / 24);
  if (days < 14) {
    return future ? resolve(msg("in {days}d"), { days }) : resolve(msg("{days}d ago"), { days });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function extractMentions(body: string): string[] {
  const found = new Set<string>();
  const regex = /@([a-zA-Z0-9_-]+)/g;
  let match = regex.exec(body);
  while (match !== null) {
    if (match[1]) found.add(match[1]);
    match = regex.exec(body);
  }
  return [...found];
}

export function formatJsonContent(content: string): string {
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    return content;
  }
}

export function outboxLevelTone(
  level: ProjectOutboxLevel,
  resolve: MessageResolver = m,
): StatusTone {
  switch (level) {
    case "urgent":
      return {
        label: resolve(msg("Urgent", { $context: "outbox severity" })),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "attention":
      return {
        label: resolve(msg("Attention", { $context: "outbox severity" })),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "digest":
      return {
        label: resolve(msg("Digest", { $context: "outbox severity" })),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "silent":
      return {
        label: resolve(msg("Silent", { $context: "outbox severity" })),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

export function taskStatusTone(
  status: ProjectBoardTaskDisplayStatus,
  resolve: MessageResolver = m,
): StatusTone {
  switch (status) {
    case "ready":
      return {
        label: resolve(msg("Ready", { $context: "board task status" })),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "claimed":
      return {
        label: resolve(msg("Claimed", { $context: "board task status" })),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "waiting":
      return {
        label: resolve(msg("Waiting", { $context: "board task status" })),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
    case "blocked":
      return {
        label: resolve(msg("Blocked", { $context: "board task status" })),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "in_review":
      return {
        label: resolve(msg("In review", { $context: "board task status" })),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "completed":
      return {
        label: resolve(msg("Completed", { $context: "board task status" })),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "failed":
      return {
        label: resolve(msg("Failed", { $context: "board task status" })),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "canceled":
      return {
        label: resolve(msg("Canceled", { $context: "board task status" })),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

const ARTIFACT_KIND_LABELS: Record<ProjectArtifactKind, string> = {
  markdown: msg("Markdown"),
  html: msg("HTML"),
  json: msg("JSON"),
  code_ref: msg("Code Ref"),
  image: msg("Image"),
  file_ref: msg("File Ref"),
};

export function artifactKindLabel(kind: ProjectArtifactKind, resolve: MessageResolver = m): string {
  return resolve(ARTIFACT_KIND_LABELS[kind]);
}
