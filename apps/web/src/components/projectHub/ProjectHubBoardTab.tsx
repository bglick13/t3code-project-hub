import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  filterProjectHubBoard,
  mergeScopedBoardPosts,
  PROJECT_HUB_BOARD_HISTORY_LIMIT,
} from "@t3tools/client-runtime/project-hub-board-search";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  boardTaskDisplayStatus,
  type EnvironmentId,
  type ProjectBoardPost,
  type ProjectBoardPostKind,
  type ProjectBoardTask,
  type ProjectBoardTaskDisplayStatus,
  type ProjectHubSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AtSignIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  HashIcon,
  MessageSquareIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  SendIcon,
  TagIcon,
  UnlockIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

import { useThreadTitlesForProjectRefs } from "../../state/entities";
import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd } from "../ui/kbd";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  extractMentions,
  formatHubTimestamp,
  parseCsvTokens,
  taskStatusBadgeVariant,
} from "./projectHubUtils";

type TaskStatusFilter = "all" | ProjectBoardTaskDisplayStatus;

const BOARD_DISCUSSION_DEFAULT_WIDTH = 440;
const BOARD_DISCUSSION_DEFAULT_FRACTION = 5 / 12;
const BOARD_DISCUSSION_MIN_WIDTH = 300;
const BOARD_DISCUSSION_MAX_WIDTH = 760;
const BOARD_TASKS_MIN_WIDTH = 280;

const TASK_STATUS_FILTERS: ReadonlyArray<{
  readonly value: TaskStatusFilter;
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
];

const TASK_STATUS_LABELS: Record<ProjectBoardTaskDisplayStatus, string> = {
  waiting: msg("Waiting", { $context: "board task status" }),
  ready: msg("Ready", { $context: "board task status" }),
  claimed: msg("Claimed", { $context: "board task status" }),
  blocked: msg("Blocked", { $context: "board task status" }),
  in_review: msg("In review", { $context: "board task status" }),
  completed: msg("Completed", { $context: "board task status" }),
  failed: msg("Failed", { $context: "board task status" }),
  canceled: msg("Canceled", { $context: "board task status" }),
};

const POST_KINDS: ReadonlyArray<{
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

const BOARD_MARKDOWN_BASE_CLASS = "project-hub-board-markdown max-w-full text-xs leading-relaxed";
const BOARD_MARKDOWN_FOREGROUND_CLASS = `${BOARD_MARKDOWN_BASE_CLASS} text-foreground`;
const BOARD_MARKDOWN_MUTED_CLASS = `${BOARD_MARKDOWN_BASE_CLASS} text-muted-foreground`;

const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], [data-slot$="-popup"]:not([data-slot="tooltip-popup"]):not([role="tooltip"])';
const MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
const HIDDEN_OVERLAY_ANCESTOR_SELECTOR = '[hidden], [inert], [data-closed], [aria-hidden="true"]';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return true;
  }
  return target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

function hasExternalActiveOverlay(target: EventTarget | null, input: HTMLInputElement): boolean {
  const isExternalOverlay = (element: Element | null) =>
    element !== null &&
    !element.contains(input) &&
    element.closest(HIDDEN_OVERLAY_ANCESTOR_SELECTOR) === null &&
    element.closest('[data-slot="toast-viewport"]') === null;

  if (target instanceof HTMLElement && isExternalOverlay(target.closest(OVERLAY_SELECTOR))) {
    return true;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && isExternalOverlay(active.closest(OVERLAY_SELECTOR))) {
    return true;
  }
  for (const modal of document.querySelectorAll(MODAL_SELECTOR)) {
    if (isExternalOverlay(modal)) {
      return true;
    }
  }
  return false;
}

export function ProjectHubBoardTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
}) {
  const gt = useGT();
  const { fits: splitFits, observeRow: observeSplitRow } = useSplitFits(
    BOARD_TASKS_MIN_WIDTH + BOARD_DISCUSSION_MIN_WIDTH,
  );
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);

  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [scopedHistoryRetryNonce, setScopedHistoryRetryNonce] = useState(0);
  const [scopedHistory, setScopedHistory] = useState<{
    readonly scopeKey: string;
    readonly requestKey: string;
    readonly posts: ReadonlyArray<ProjectBoardPost> | null;
    readonly error: string | null;
  } | null>(null);

  const [showChannelForm, setShowChannelForm] = useState(false);
  const [channelName, setChannelName] = useState("");
  const [creatingChannel, setCreatingChannel] = useState(false);

  const [showTaskForm, setShowTaskForm] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [taskPriority, setTaskPriority] = useState("0");
  const [taskLabels, setTaskLabels] = useState("");
  const [taskDependsOn, setTaskDependsOn] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const [postKind, setPostKind] = useState<ProjectBoardPostKind>("note");
  const [postBody, setPostBody] = useState("");
  const [posting, setPosting] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);

  const workerThreadTitles = useThreadTitlesForProjectRefs([
    scopeProjectRef(environmentId, projectId),
  ]);

  const createChannel = useAtomCommand(serverEnvironment.projectHubBoardCreateChannel);
  const createTask = useAtomCommand(serverEnvironment.projectHubBoardCreateTask);
  const completeTask = useAtomCommand(serverEnvironment.projectHubBoardCompleteTask);
  const failTask = useAtomCommand(serverEnvironment.projectHubBoardFailTask);
  const releaseLease = useAtomCommand(serverEnvironment.projectHubBoardReleaseLease);
  const updateTask = useAtomCommand(serverEnvironment.projectHubBoardUpdateTask);
  const createPost = useAtomCommand(serverEnvironment.projectHubBoardPost);
  const canOperateTasks = useAtomValue(
    serverEnvironment.projectHubBoardCompleteTask.permissionAtom(environmentId),
  );
  const canUpdateTasks = useAtomValue(
    serverEnvironment.projectHubBoardUpdateTask.permissionAtom(environmentId),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to global window keydown events for the '/' Board search focus shortcut.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.defaultPrevented
      ) {
        return;
      }
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) {
        return;
      }
      const input = searchInputRef.current;
      if (!input || hasExternalActiveOverlay(event.target, input)) {
        return;
      }
      event.preventDefault();
      input.focus();
      input.select();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const activeChannel =
    selectedChannelId === null
      ? null
      : (snapshot.channels.find((ch) => ch.id === selectedChannelId) ?? null);
  const defaultChannel =
    activeChannel ??
    snapshot.channels.find((ch) => ch.name === "general") ??
    snapshot.channels[0] ??
    null;

  const taskById = new Map<string, ProjectBoardTask>();
  for (const task of snapshot.tasks) {
    taskById.set(task.id, task);
  }
  const channelById = new Map(snapshot.channels.map((ch) => [ch.id, ch]));

  const channelTasks =
    activeChannel === null
      ? snapshot.tasks
      : snapshot.tasks.filter((task) => task.channelId === activeChannel.id);

  const focusedTask = focusedTaskId ? (taskById.get(focusedTaskId) ?? null) : null;
  const scopedChannelId = focusedTask !== null ? null : (activeChannel?.id ?? null);
  const scopedTaskId = focusedTask?.id ?? null;
  const scopedScopeKey =
    scopedTaskId !== null
      ? JSON.stringify([environmentId, projectId, "task", scopedTaskId])
      : scopedChannelId !== null
        ? JSON.stringify([environmentId, projectId, "channel", scopedChannelId])
        : null;
  const activeHistoryRequestKey =
    scopedScopeKey === null ? null : JSON.stringify([scopedScopeKey, scopedHistoryRetryNonce]);

  const [trackedScopeKey, setTrackedScopeKey] = useState<string | null>(scopedScopeKey);
  if (trackedScopeKey !== scopedScopeKey) {
    setTrackedScopeKey(scopedScopeKey);
    if (scopedHistory !== null) {
      setScopedHistory(null);
    }
  } else if (
    scopedScopeKey !== null &&
    scopedHistory !== null &&
    scopedHistory.scopeKey === scopedScopeKey &&
    scopedHistory.posts !== null
  ) {
    const mergedLivePosts = mergeScopedBoardPosts({
      snapshotPosts: snapshot.recentPosts,
      scopedPosts: scopedHistory.posts,
      channelId: scopedChannelId,
      taskId: scopedTaskId,
    }).slice(0, PROJECT_HUB_BOARD_HISTORY_LIMIT);
    const hasNewScopedPost =
      mergedLivePosts.length !== scopedHistory.posts.length ||
      mergedLivePosts.some((post, index) => post.id !== scopedHistory.posts![index]?.id);
    if (hasNewScopedPost) {
      setScopedHistory({
        ...scopedHistory,
        posts: mergedLivePosts,
      });
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches channel/task-scoped board post history once per scope (or manual retry) and aborts superseded reads.
  useEffect(() => {
    if (scopedScopeKey === null || activeHistoryRequestKey === null) return;
    const controller = new AbortController();
    const scopeKey = scopedScopeKey;
    const requestKey = activeHistoryRequestKey;

    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubBoardListPosts,
        {
          environmentId,
          input: {
            projectId,
            ...(scopedTaskId !== null ? { taskId: scopedTaskId } : {}),
            ...(scopedChannelId !== null ? { channelId: scopedChannelId } : {}),
            limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
          },
        },
        { reportFailure: false, signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (result._tag === "Success") {
        setScopedHistory({
          scopeKey,
          requestKey,
          posts: result.value.posts,
          error: null,
        });
      } else {
        setScopedHistory({
          scopeKey,
          requestKey,
          posts: null,
          error: formatEnvironmentQueryError(result.cause),
        });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    registry,
    environmentId,
    projectId,
    scopedChannelId,
    scopedTaskId,
    scopedScopeKey,
    activeHistoryRequestKey,
  ]);

  const scopedHistorySettled =
    activeHistoryRequestKey === null || scopedHistory?.requestKey === activeHistoryRequestKey;
  const scopedHistoryLoading = activeHistoryRequestKey !== null && !scopedHistorySettled;
  const scopedHistoryError =
    scopedScopeKey !== null &&
    scopedHistory?.scopeKey === scopedScopeKey &&
    scopedHistory.requestKey === activeHistoryRequestKey
      ? scopedHistory.error
      : null;

  const scopedPosts = mergeScopedBoardPosts({
    snapshotPosts: snapshot.recentPosts,
    scopedPosts:
      scopedScopeKey !== null && scopedHistory?.scopeKey === scopedScopeKey
        ? scopedHistory.posts
        : null,
    channelId: scopedChannelId,
    taskId: scopedTaskId,
  });

  const boardFilter = filterProjectHubBoard({
    tasks: channelTasks,
    allTasks: snapshot.tasks,
    posts: scopedPosts,
    query: searchQuery,
    statusFilter,
    labelFilter,
    workerThreadTitles,
  });

  const filteredTasks = boardFilter.tasks;
  const filteredPosts = boardFilter.posts;
  const labelOptions =
    boardFilter.normalizedLabelFilter !== null &&
    !boardFilter.availableLabels.some(
      (label) => label.toLowerCase() === boardFilter.normalizedLabelFilter!.toLowerCase(),
    )
      ? [boardFilter.normalizedLabelFilter, ...boardFilter.availableLabels]
      : boardFilter.availableLabels;

  const handleClearFilters = () => {
    setSearchQuery("");
    setStatusFilter("all");
    setLabelFilter(null);
  };

  const handleToggleLabel = (label: string) => {
    setLabelFilter((prev) =>
      prev !== null && prev.toLowerCase() === label.toLowerCase() ? null : label,
    );
  };

  const handleCreateChannel = async () => {
    const trimmed = channelName.trim().replace(/^#/, "");
    if (!trimmed) return;
    setCreatingChannel(true);
    const result = await createChannel({
      environmentId,
      input: { projectId, name: trimmed },
    });
    setCreatingChannel(false);
    if (result._tag === "Success") {
      setSelectedChannelId(result.value.id);
      setChannelName("");
      setShowChannelForm(false);
      toastManager.add({
        type: "success",
        title: gt("Created #{name}", { name: result.value.name }),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to create channel"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleCreateTask = async () => {
    const trimmedTitle = taskTitle.trim();
    if (!trimmedTitle) {
      toastManager.add({ type: "error", title: gt("Enter a task title") });
      return;
    }
    const labels = parseCsvTokens(taskLabels);
    const rawDeps = parseCsvTokens(taskDependsOn);
    const dependsOn = rawDeps.map((token) => {
      if (token.startsWith("#")) {
        const seqNum = Number.parseInt(token.slice(1), 10);
        const matched = snapshot.tasks.find((task) => task.seq === seqNum);
        return matched ? matched.id : token;
      }
      return token;
    });
    const priority = Math.max(0, Number.parseInt(taskPriority, 10) || 0);

    setCreatingTask(true);
    const result = await createTask({
      environmentId,
      input: {
        projectId,
        ...(defaultChannel ? { channelName: defaultChannel.name } : {}),
        title: trimmedTitle,
        description: taskDescription.trim(),
        priority,
        ...(labels.length > 0 ? { labels } : {}),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
      },
    });
    setCreatingTask(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Created task #{seq}", { seq: result.value.seq }),
      });
      setTaskTitle("");
      setTaskDescription("");
      setTaskPriority("0");
      setTaskLabels("");
      setTaskDependsOn("");
      setShowTaskForm(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to create task"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleTaskAction = async (
    task: ProjectBoardTask,
    action: "complete" | "fail" | "release" | "reopen" | "cancel",
  ) => {
    const taskId = task.id;
    setBusyTaskId(taskId);
    const result =
      action === "complete"
        ? await completeTask({
            environmentId,
            input: {
              projectId,
              taskId,
              ...(task.review === undefined
                ? {}
                : { land: { deliveryId: task.review.deliveryId } }),
            },
          })
        : action === "fail"
          ? await failTask({ environmentId, input: { projectId, taskId } })
          : action === "release"
            ? await releaseLease({ environmentId, input: { projectId, taskId } })
            : await updateTask({
                environmentId,
                input: {
                  projectId,
                  taskId,
                  status: action === "reopen" ? "ready" : "canceled",
                },
              });
    setBusyTaskId(null);
    if (result._tag === "Success") {
      const label =
        action === "complete"
          ? result.value.review !== undefined
            ? gt("Task in review until its branch lands")
            : gt("Task marked completed")
          : action === "fail"
            ? gt("Task marked failed")
            : action === "release"
              ? gt("Task lease released")
              : action === "reopen"
                ? gt("Task reopened")
                : gt("Task canceled");
      toastManager.add({ type: "success", title: label });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Task update failed"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handlePostSubmit = async () => {
    const trimmed = postBody.trim();
    if (!trimmed) return;
    const mentions = extractMentions(trimmed);
    const targetChannel = focusedTask
      ? (channelById.get(focusedTask.channelId) ?? defaultChannel)
      : defaultChannel;

    setPosting(true);
    const result = await createPost({
      environmentId,
      input: {
        projectId,
        ...(targetChannel ? { channelId: targetChannel.id } : { channelName: "general" }),
        ...(focusedTask ? { taskId: focusedTask.id } : {}),
        kind: postKind,
        body: trimmed,
        ...(mentions.length > 0 ? { mentions } : {}),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      setPostBody("");
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to post message"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const appendDependencyToken = (task: ProjectBoardTask) => {
    const existing = parseCsvTokens(taskDependsOn);
    const seqToken = `#${task.seq}`;
    if (existing.includes(task.id) || existing.includes(seqToken)) return;
    setTaskDependsOn([...existing, seqToken].join(", "));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant={selectedChannelId === null ? "secondary" : "ghost"}
            onClick={() => {
              setSelectedChannelId(null);
              setFocusedTaskId(null);
            }}
          >
            <T>All channels</T>
          </Button>
          {snapshot.channels.map((channel) => (
            <Button
              key={channel.id}
              size="xs"
              variant={selectedChannelId === channel.id ? "secondary" : "ghost"}
              onClick={() => {
                setSelectedChannelId(channel.id);
                setFocusedTaskId(null);
              }}
            >
              <HashIcon />
              {channel.name}
            </Button>
          ))}
          {showChannelForm ? (
            <div className="flex items-center gap-1">
              <div className="w-32">
                <Input
                  size="compact"
                  value={channelName}
                  onChange={(event) => setChannelName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleCreateChannel();
                    if (event.key === "Escape") setShowChannelForm(false);
                  }}
                  placeholder={gt("channel-name")}
                  aria-label={gt("New channel name")}
                />
              </div>
              <Button
                size="xs"
                disabled={creatingChannel || !channelName.trim()}
                onClick={() => void handleCreateChannel()}
              >
                <T>Add</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setShowChannelForm(false)}>
                <T>Cancel</T>
              </Button>
            </div>
          ) : (
            <Button size="xs" variant="ghost-muted" onClick={() => setShowChannelForm(true)}>
              <PlusIcon />
              <T>Channel</T>
            </Button>
          )}
        </div>

        <Button
          size="sm"
          variant={showTaskForm ? "secondary" : "default"}
          onClick={() => setShowTaskForm((prev) => !prev)}
        >
          <PlusIcon />
          <T>New Task</T>
        </Button>
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-card/30 px-6 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-52 flex-1 sm:max-w-md">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchInputRef}
                size="compact"
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Escape" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  ) {
                    return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  setSearchQuery("");
                  event.currentTarget.blur();
                }}
                placeholder={gt("Search #seq, tasks, labels, workers, or posts...")}
                aria-label={gt("Search board tasks and posts")}
              />
              <InputGroupAddon align="inline-end">
                {searchQuery.length > 0 ? (
                  <Button
                    size="icon-micro"
                    variant="ghost"
                    aria-label={gt("Clear search")}
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    <XIcon />
                  </Button>
                ) : (
                  <Kbd>/</Kbd>
                )}
              </InputGroupAddon>
            </InputGroup>
          </div>

          {boardFilter.hasActiveFilters ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">
                <T>
                  Showing <Var>{boardFilter.matchedTaskCount}</Var> of{" "}
                  <Var>{boardFilter.totalTaskCount}</Var> tasks,{" "}
                  <Var>{boardFilter.matchedPostCount}</Var> of{" "}
                  <Var>{boardFilter.totalPostCount}</Var> posts
                </T>
              </span>
              <Button size="xs" variant="ghost" onClick={handleClearFilters}>
                <XIcon />
                <T>Clear filters</T>
              </Button>
            </div>
          ) : null}
        </div>

        {labelOptions.length > 0 ? (
          <div
            data-board-label-filter-bar=""
            className="flex max-h-16 flex-wrap items-center gap-1 overflow-y-auto"
          >
            <span className="inline-flex items-center gap-1 pr-1 text-xs text-muted-foreground">
              <TagIcon className="size-3" aria-hidden />
              <T>Labels:</T>
            </span>
            {labelOptions.map((label) => {
              const isSelected =
                boardFilter.normalizedLabelFilter !== null &&
                boardFilter.normalizedLabelFilter.toLowerCase() === label.toLowerCase();
              return (
                <Button
                  key={label}
                  size="micro"
                  variant={isSelected ? "secondary" : "ghost"}
                  aria-pressed={isSelected}
                  onClick={() => handleToggleLabel(label)}
                >
                  {label}
                </Button>
              );
            })}
          </div>
        ) : null}
      </div>

      {showTaskForm ? (
        <div className="border-b border-border bg-card/60 px-6 py-4">
          <div className="mx-auto flex max-w-4xl flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {defaultChannel ? (
                  <T>
                    New Task in #<Var>{defaultChannel.name}</Var>
                  </T>
                ) : (
                  <T>New Task</T>
                )}
              </h3>
              <Button size="xs" variant="ghost" onClick={() => setShowTaskForm(false)}>
                <T>Close</T>
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
              <div className="sm:col-span-3">
                <Input
                  size="sm"
                  value={taskTitle}
                  onChange={(event) => setTaskTitle(event.target.value)}
                  placeholder={gt("Task title")}
                  aria-label={gt("Task title")}
                />
              </div>
              <Input
                size="sm"
                type="number"
                min={0}
                value={taskPriority}
                onChange={(event) => setTaskPriority(event.target.value)}
                placeholder={gt("Priority (0)")}
                aria-label={gt("Task priority")}
              />
            </div>
            <Textarea
              rows={2}
              size="sm"
              value={taskDescription}
              onChange={(event) => setTaskDescription(event.target.value)}
              placeholder={gt("Acceptance criteria, context, or links...")}
              aria-label={gt("Task description")}
            />
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Input
                size="sm"
                value={taskLabels}
                onChange={(event) => setTaskLabels(event.target.value)}
                placeholder={gt("Labels (comma-separated, e.g. frontend, auth)")}
                aria-label={gt("Task labels")}
              />
              <Input
                size="sm"
                value={taskDependsOn}
                onChange={(event) => setTaskDependsOn(event.target.value)}
                placeholder={gt("Depends on (comma-separated #seq or task IDs)")}
                aria-label={gt("Task dependencies")}
              />
            </div>
            {snapshot.tasks.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground">
                  <T>Quick add dependency:</T>
                </span>
                {snapshot.tasks.slice(0, 8).map((task) => (
                  <Button
                    key={task.id}
                    size="micro"
                    variant="outline"
                    onClick={() => appendDependencyToken(task)}
                  >
                    #{task.seq} {task.title.slice(0, 24)}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setShowTaskForm(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={creatingTask || !taskTitle.trim()}
                onClick={() => void handleCreateTask()}
              >
                {creatingTask ? <T>Creating...</T> : <T>Create Task</T>}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        ref={observeSplitRow}
        className={cn(
          "flex min-h-0 flex-1 divide-border",
          splitFits ? "flex-row divide-x" : "flex-col divide-y",
        )}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-2">
            {TASK_STATUS_FILTERS.map((filter) => {
              const count = boardFilter.statusCounts[filter.value];
              return (
                <Button
                  key={filter.value}
                  size="micro"
                  variant={statusFilter === filter.value ? "secondary" : "ghost"}
                  onClick={() => setStatusFilter(filter.value)}
                >
                  {resolveMessage(filter.label)} ({count})
                </Button>
              );
            })}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex min-w-0 flex-col gap-2.5 p-4">
              {filteredTasks.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-8 text-center">
                  <p className="text-xs text-muted-foreground">
                    {boardFilter.hasSearchQuery ? (
                      <T>No tasks match your search.</T>
                    ) : boardFilter.hasActiveFilters ? (
                      <T>No tasks match this filter.</T>
                    ) : (
                      <T>No tasks yet.</T>
                    )}
                  </p>
                  {boardFilter.hasActiveFilters ? (
                    <Button size="xs" variant="outline" onClick={handleClearFilters}>
                      <T>Clear filters</T>
                    </Button>
                  ) : null}
                </div>
              ) : (
                filteredTasks.map((task) => {
                  const isFocused = focusedTaskId === task.id;
                  const isBusy = busyTaskId === task.id;
                  const channel = channelById.get(task.channelId);
                  const displayStatus = boardTaskDisplayStatus(task);
                  const inReview = task.review !== undefined;
                  const isTerminal =
                    task.status === "completed" ||
                    task.status === "failed" ||
                    task.status === "canceled";
                  return (
                    <div
                      key={task.id}
                      data-board-task-id={task.id}
                      className={
                        isFocused
                          ? "flex min-w-0 flex-col gap-2 rounded-lg border border-ring bg-card p-3.5"
                          : "flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3.5"
                      }
                    >
                      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs text-muted-foreground">
                            #{task.seq}
                          </span>
                          <span className="min-w-0 max-w-full wrap-anywhere text-sm font-medium text-foreground">
                            {task.title}
                          </span>
                          <Badge variant={taskStatusBadgeVariant(displayStatus)} size="sm">
                            {resolveMessage(TASK_STATUS_LABELS[displayStatus])}
                          </Badge>
                          {task.priority > 0 ? (
                            <Badge variant="outline" size="sm">
                              {`P${task.priority}`}
                            </Badge>
                          ) : null}
                          {channel && activeChannel === null ? (
                            <Badge variant="secondary" size="sm">
                              #{channel.name}
                            </Badge>
                          ) : null}
                        </div>
                        <Button
                          size="micro"
                          variant={isFocused ? "secondary" : "ghost"}
                          onClick={() => setFocusedTaskId(isFocused ? null : task.id)}
                        >
                          <MessageSquareIcon />
                          {isFocused ? <T>Focused</T> : <T>Discuss</T>}
                        </Button>
                      </div>

                      {task.description ? (
                        <div className="min-w-0 overflow-hidden">
                          <ChatMarkdown
                            text={task.description}
                            cwd={workspaceRoot}
                            environmentId={environmentId}
                            lineBreaks
                            headingLevelOffset={3}
                            className={BOARD_MARKDOWN_MUTED_CLASS}
                          />
                        </div>
                      ) : null}

                      {task.resultSummary ? (
                        <div className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-foreground">
                          <T>
                            <span className="font-medium">Result:</span>{" "}
                            <Var>
                              <div className="min-w-0 overflow-hidden">
                                <ChatMarkdown
                                  text={task.resultSummary}
                                  cwd={workspaceRoot}
                                  environmentId={environmentId}
                                  lineBreaks
                                  headingLevelOffset={3}
                                  className={BOARD_MARKDOWN_FOREGROUND_CLASS}
                                />
                              </div>
                            </Var>
                          </T>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-1.5">
                        {task.labels.map((label) => {
                          const isSelectedLabel =
                            boardFilter.normalizedLabelFilter !== null &&
                            boardFilter.normalizedLabelFilter.toLowerCase() === label.toLowerCase();
                          return (
                            <Badge
                              key={label}
                              variant={isSelectedLabel ? "secondary" : "outline"}
                              size="sm"
                              render={
                                <button
                                  type="button"
                                  aria-pressed={isSelectedLabel}
                                  onClick={() => handleToggleLabel(label)}
                                />
                              }
                            >
                              {label}
                            </Badge>
                          );
                        })}
                        {task.dependsOn.map((depId) => {
                          const dep = taskById.get(depId);
                          const depLabel = dep ? `#${dep.seq}` : depId.slice(0, 8);
                          return (
                            <Badge key={depId} variant="secondary" size="sm">
                              <T>
                                depends: <Var>{depLabel}</Var>
                              </T>
                            </Badge>
                          );
                        })}
                        {task.leaseExpiresAt ? (
                          <Badge variant="warning" size="sm">
                            <T>
                              lease{" "}
                              <Var>{formatHubTimestamp(task.leaseExpiresAt, resolveMessage)}</Var>
                            </T>
                          </Badge>
                        ) : null}
                        {task.claimedByThreadId ? (
                          <Button
                            size="micro"
                            variant="outline"
                            render={
                              <Link
                                to="/$environmentId/$threadId"
                                params={{
                                  environmentId,
                                  threadId: task.claimedByThreadId,
                                }}
                              />
                            }
                          >
                            <ExternalLinkIcon />
                            {workerThreadTitles.get(task.claimedByThreadId) ?? <T>Worker Thread</T>}
                          </Button>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <span className="text-xs text-muted-foreground">
                          <T>
                            Updated <Var>{formatHubTimestamp(task.updatedAt, resolveMessage)}</Var>
                          </T>
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {canOperateTasks && task.status === "claimed" && !inReview ? (
                            <Button
                              size="micro"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleTaskAction(task, "release")}
                            >
                              <UnlockIcon />
                              <T>Release Lease</T>
                            </Button>
                          ) : null}
                          {canOperateTasks && !isTerminal ? (
                            <Button
                              size="micro"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleTaskAction(task, "complete")}
                            >
                              {inReview ? (
                                <>
                                  <PullRequestGlyph.merged />
                                  <T>Mark Landed</T>
                                </>
                              ) : (
                                <>
                                  <CheckCircle2Icon />
                                  <T>Complete</T>
                                </>
                              )}
                            </Button>
                          ) : null}
                          {canUpdateTasks && (isTerminal || inReview) ? (
                            <Button
                              size="micro"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleTaskAction(task, "reopen")}
                            >
                              <RotateCcwIcon />
                              {gt("Reopen", { $context: "reopen board task" })}
                            </Button>
                          ) : null}
                          {canOperateTasks && !isTerminal ? (
                            <Button
                              size="micro"
                              variant="ghost-destructive"
                              disabled={isBusy}
                              onClick={() => void handleTaskAction(task, "fail")}
                            >
                              <XCircleIcon />
                              <T>Fail</T>
                            </Button>
                          ) : null}
                          {canUpdateTasks && !isTerminal ? (
                            <Button
                              size="micro"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleTaskAction(task, "cancel")}
                            >
                              <XIcon />
                              {gt("Cancel", { $context: "cancel board task" })}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </div>

        <ResizablePane
          aria-label={gt("Board discussion")}
          resizable={splitFits}
          storageKey="t3code.projectHub.boardDiscussionWidth"
          edge="left"
          defaultWidth={BOARD_DISCUSSION_DEFAULT_WIDTH}
          defaultWidthFraction={BOARD_DISCUSSION_DEFAULT_FRACTION}
          minWidth={BOARD_DISCUSSION_MIN_WIDTH}
          maxWidth={BOARD_DISCUSSION_MAX_WIDTH}
          contentMinWidth={BOARD_TASKS_MIN_WIDTH}
          resizeLabel={gt("Resize board discussion")}
          className="flex flex-col"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-xs font-semibold text-foreground">
                {focusedTask ? (
                  <T>
                    Task #<Var>{focusedTask.seq}</Var>: <Var>{focusedTask.title}</Var>
                  </T>
                ) : activeChannel ? (
                  <T>
                    #<Var>{activeChannel.name}</Var> discussion
                  </T>
                ) : (
                  <T>Recent Board Posts</T>
                )}
              </span>
            </div>
            {focusedTask ? (
              <Button size="micro" variant="ghost" onClick={() => setFocusedTaskId(null)}>
                <T>Show channel</T>
              </Button>
            ) : null}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex min-w-0 flex-col gap-2.5 p-4">
              {scopedHistoryError !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">{scopedHistoryError}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setScopedHistoryRetryNonce((nonce) => nonce + 1)}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}
              {filteredPosts.length === 0 ? (
                scopedHistoryLoading ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    <T>Loading...</T>
                  </p>
                ) : scopedHistoryError !== null ? null : (
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <p className="text-xs text-muted-foreground">
                      {boardFilter.hasSearchQuery ? (
                        <T>No posts match your search.</T>
                      ) : (
                        <T>No posts yet. Mention @coordinator to wake the project coordinator.</T>
                      )}
                    </p>
                    {boardFilter.hasSearchQuery ? (
                      <Button size="xs" variant="outline" onClick={handleClearFilters}>
                        <T>Clear filters</T>
                      </Button>
                    ) : null}
                  </div>
                )
              ) : (
                filteredPosts.map((post) => {
                  const postChannel = channelById.get(post.channelId);
                  const postTask = post.taskId ? taskById.get(post.taskId) : null;
                  return (
                    <div
                      key={post.id}
                      data-board-post-id={post.id}
                      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border/70 bg-card p-3"
                    >
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <span className="min-w-0 max-w-full wrap-anywhere text-xs font-semibold text-foreground">
                            {post.authorLabel}
                          </span>
                          <Badge variant="secondary" size="sm">
                            {post.authorKind}
                          </Badge>
                          <Badge variant="outline" size="sm">
                            {post.kind}
                          </Badge>
                          {postChannel && activeChannel === null ? (
                            <span className="text-xs text-muted-foreground">
                              #{postChannel.name}
                            </span>
                          ) : null}
                          {postTask && focusedTask === null ? (
                            <span className="font-mono text-xs text-muted-foreground">
                              #{postTask.seq}
                            </span>
                          ) : null}
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {formatHubTimestamp(post.createdAt, resolveMessage)}
                        </span>
                      </div>
                      <div className="min-w-0 overflow-hidden">
                        <ChatMarkdown
                          text={post.body}
                          cwd={workspaceRoot}
                          environmentId={environmentId}
                          lineBreaks
                          headingLevelOffset={3}
                          className={BOARD_MARKDOWN_FOREGROUND_CLASS}
                        />
                      </div>
                      {post.mentions.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {post.mentions.map((mention) => (
                            <Badge key={mention} variant="info" size="sm">
                              @{mention}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>

          <div className="flex flex-col gap-2 border-t border-border bg-card/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="w-32">
                <Select
                  value={postKind}
                  onValueChange={(value) => {
                    if (value !== null) setPostKind(value as ProjectBoardPostKind);
                  }}
                >
                  <SelectTrigger size="xs" aria-label={gt("Post kind")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {POST_KINDS.map((kind) => (
                      <SelectItem key={kind.value} value={kind.value}>
                        {resolveMessage(kind.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <Button
                size="micro"
                variant="ghost"
                onClick={() =>
                  setPostBody((prev) =>
                    prev.includes("@coordinator")
                      ? prev
                      : prev.length > 0
                        ? `${prev} @coordinator `
                        : "@coordinator ",
                  )
                }
              >
                <AtSignIcon />
                <T>Mention @coordinator</T>
              </Button>
            </div>
            <Textarea
              rows={2}
              size="sm"
              value={postBody}
              onChange={(event) => setPostBody(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  void handlePostSubmit();
                }
              }}
              placeholder={
                focusedTask
                  ? gt("Post an update on task #{seq}... (Cmd+Enter to send)", {
                      seq: focusedTask.seq,
                    })
                  : gt("Post to #{channel}... (supports @coordinator)", {
                      channel: defaultChannel?.name ?? "general",
                    })
              }
              aria-label={gt("Board post body")}
            />
            <div className="flex justify-end">
              <Button
                size="xs"
                disabled={posting || !postBody.trim()}
                onClick={() => void handlePostSubmit()}
              >
                <SendIcon />
                {posting ? <T>Posting...</T> : <T>Post</T>}
              </Button>
            </div>
          </div>
        </ResizablePane>
      </div>
    </div>
  );
}
