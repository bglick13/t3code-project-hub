import {
  boardTaskDisplayStatus,
  type ProjectBoardPost,
  type ProjectBoardTask,
  type ProjectBoardTaskDisplayStatus,
} from "@t3tools/contracts";

export type ProjectBoardTaskStatusFilter = "all" | ProjectBoardTaskDisplayStatus;

export type WorkerThreadTitleLookup =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>;

export interface ProjectBoardFilterInput {
  readonly tasks: ReadonlyArray<ProjectBoardTask>;
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly allTasks?: ReadonlyArray<ProjectBoardTask>;
  readonly query: string;
  readonly statusFilter: ProjectBoardTaskStatusFilter;
  readonly labelFilter: string | null;
  readonly workerThreadTitles?: WorkerThreadTitleLookup;
}

export interface ProjectBoardStatusCounts {
  readonly all: number;
  readonly waiting: number;
  readonly ready: number;
  readonly claimed: number;
  readonly blocked: number;
  readonly in_review: number;
  readonly completed: number;
  readonly failed: number;
  readonly canceled: number;
}

export interface ProjectBoardFilterResult {
  readonly tokens: ReadonlyArray<string>;
  readonly normalizedLabelFilter: string | null;
  readonly hasSearchQuery: boolean;
  readonly hasActiveFilters: boolean;
  readonly availableLabels: ReadonlyArray<string>;
  readonly statusCounts: ProjectBoardStatusCounts;
  readonly tasks: ReadonlyArray<ProjectBoardTask>;
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly totalTaskCount: number;
  readonly totalPostCount: number;
  readonly matchedTaskCount: number;
  readonly matchedPostCount: number;
}

export function tokenizeBoardSearchQuery(query: string): ReadonlyArray<string> {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return [];
  }
  return normalized.split(/\s+/).filter((token) => token.length > 0);
}

function resolveWorkerThreadTitle(
  threadId: string,
  lookup: WorkerThreadTitleLookup | undefined,
): string | undefined {
  if (!lookup) {
    return undefined;
  }
  if (lookup instanceof Map) {
    return lookup.get(threadId);
  }
  return Object.hasOwn(lookup, threadId)
    ? (lookup as Readonly<Record<string, string>>)[threadId]
    : undefined;
}

export function matchesProjectBoardTask(
  task: ProjectBoardTask,
  tokens: ReadonlyArray<string>,
  workerThreadTitles?: WorkerThreadTitleLookup,
): boolean {
  if (tokens.length === 0) {
    return true;
  }

  const fields: string[] = [
    `#${task.seq}`,
    task.title.toLowerCase(),
    task.description.toLowerCase(),
    task.status.toLowerCase(),
    boardTaskDisplayStatus(task).replaceAll("_", " "),
  ];

  for (const label of task.labels) {
    fields.push(label.toLowerCase());
  }

  if (task.claimedByThreadId) {
    fields.push(task.claimedByThreadId.toLowerCase());
    const workerTitle = resolveWorkerThreadTitle(task.claimedByThreadId, workerThreadTitles);
    if (workerTitle && workerTitle.trim().length > 0) {
      fields.push(workerTitle.toLowerCase());
    }
  }

  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

export function matchesProjectBoardPost(
  post: ProjectBoardPost,
  tokens: ReadonlyArray<string>,
  taskById: ReadonlyMap<string, ProjectBoardTask>,
): boolean {
  if (tokens.length === 0) {
    return true;
  }

  const fields: string[] = [
    post.body.toLowerCase(),
    post.authorLabel.toLowerCase(),
    post.kind.toLowerCase(),
  ];

  if (post.kind.includes("_")) {
    fields.push(post.kind.replaceAll("_", " ").toLowerCase());
  }

  if (post.taskId) {
    const linkedTask = taskById.get(post.taskId);
    if (linkedTask) {
      fields.push(`#${linkedTask.seq}`, linkedTask.title.toLowerCase());
    }
  }

  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

export function collectBoardLabels(tasks: ReadonlyArray<ProjectBoardTask>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const task of tasks) {
    for (const label of task.labels) {
      const trimmed = label.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(trimmed);
    }
  }
  return labels.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function filterProjectHubBoard(input: ProjectBoardFilterInput): ProjectBoardFilterResult {
  const tokens = tokenizeBoardSearchQuery(input.query);
  const trimmedLabel = input.labelFilter?.trim() ?? "";
  const normalizedLabelFilter = trimmedLabel.length > 0 ? trimmedLabel : null;
  const normalizedLabelLower = normalizedLabelFilter?.toLowerCase() ?? null;
  const hasSearchQuery = tokens.length > 0;
  const hasActiveFilters =
    hasSearchQuery || input.statusFilter !== "all" || normalizedLabelFilter !== null;

  const availableLabels = collectBoardLabels(input.tasks);

  const taskById = new Map<string, ProjectBoardTask>();
  for (const task of input.allTasks ?? input.tasks) {
    taskById.set(task.id, task);
  }

  const counts = {
    all: 0,
    waiting: 0,
    ready: 0,
    claimed: 0,
    blocked: 0,
    in_review: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
  };

  const tasksMatchingQueryAndLabel: ProjectBoardTask[] = [];
  for (const task of input.tasks) {
    if (
      normalizedLabelLower !== null &&
      !task.labels.some((label) => label.trim().toLowerCase() === normalizedLabelLower)
    ) {
      continue;
    }
    if (!matchesProjectBoardTask(task, tokens, input.workerThreadTitles)) {
      continue;
    }
    tasksMatchingQueryAndLabel.push(task);
    counts.all += 1;
    counts[boardTaskDisplayStatus(task)] += 1;
  }

  const tasks =
    input.statusFilter === "all"
      ? tasksMatchingQueryAndLabel
      : tasksMatchingQueryAndLabel.filter(
          (task) => boardTaskDisplayStatus(task) === input.statusFilter,
        );

  const posts = hasSearchQuery
    ? input.posts.filter((post) => matchesProjectBoardPost(post, tokens, taskById))
    : input.posts;

  return {
    tokens,
    normalizedLabelFilter,
    hasSearchQuery,
    hasActiveFilters,
    availableLabels,
    statusCounts: counts,
    tasks,
    posts,
    totalTaskCount: input.tasks.length,
    totalPostCount: input.posts.length,
    matchedTaskCount: tasks.length,
    matchedPostCount: posts.length,
  };
}

export const PROJECT_HUB_BOARD_HISTORY_LIMIT = 500;

export function mergeScopedBoardPosts(input: {
  readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
  readonly scopedPosts: ReadonlyArray<ProjectBoardPost> | null;
  readonly pinnedPost?: ProjectBoardPost | null;
  readonly channelId: string | null;
  readonly taskId: string | null;
}): ReadonlyArray<ProjectBoardPost> {
  const matchesScope = (post: ProjectBoardPost) => {
    if (input.taskId !== null) return post.taskId === input.taskId;
    if (input.channelId !== null) return post.channelId === input.channelId;
    return true;
  };

  const pinned =
    input.pinnedPost !== undefined && input.pinnedPost !== null && matchesScope(input.pinnedPost)
      ? input.pinnedPost
      : null;

  if (input.scopedPosts === null && pinned === null) {
    return input.snapshotPosts.filter(matchesScope);
  }

  const byId = new Map<string, ProjectBoardPost>();
  if (input.scopedPosts !== null) {
    for (const post of input.scopedPosts) {
      if (matchesScope(post)) {
        byId.set(post.id, post);
      }
    }
  }
  for (const post of input.snapshotPosts) {
    if (matchesScope(post) && !byId.has(post.id)) {
      byId.set(post.id, post);
    }
  }
  if (pinned !== null && !byId.has(pinned.id)) {
    byId.set(pinned.id, pinned);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
