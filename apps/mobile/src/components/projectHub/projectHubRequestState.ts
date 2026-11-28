import type { ProjectBoardPost } from "@t3tools/contracts";

/**
 * Determines whether tapping an artifact version chip should trigger a fresh read RPC.
 * Re-tapping the already loaded active version (without an error) is a no-op so loading never hangs.
 */
export function shouldReloadArtifactVersion(input: {
  readonly activeVersion: number | null;
  readonly targetVersion: number;
  readonly hasLoadedVersion: boolean;
  readonly hasError: boolean;
}): boolean {
  if (input.hasError || !input.hasLoadedVersion) return true;
  return input.activeVersion !== input.targetVersion;
}

export interface LatestRequestTracker {
  next(): number;
  invalidate(): number;
  isCurrent(requestId: number): boolean;
  current(): number;
}

/**
 * Monotonic request sequence guard used to discard stale async RPC responses when a user
 * clears a query, changes scope, or fires a newer request while an earlier one is in flight.
 */
export function createLatestRequestTracker(): LatestRequestTracker {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    invalidate() {
      seq += 1;
      return seq;
    },
    isCurrent(requestId: number) {
      return requestId === seq;
    },
    current() {
      return seq;
    },
  };
}

export interface MemorySearchState<THit> {
  readonly searching: boolean;
  readonly hits: ReadonlyArray<THit> | null;
  readonly error: string | null;
}

export function createInitialMemorySearchState<THit>(): MemorySearchState<THit> {
  return {
    searching: false,
    hits: null,
    error: null,
  };
}

export function reduceMemorySearchStart<THit>(
  prev: MemorySearchState<THit>,
): MemorySearchState<THit> {
  return {
    searching: true,
    hits: prev.hits,
    error: null,
  };
}

export function reduceMemorySearchSuccess<THit>(
  hits: ReadonlyArray<THit>,
): MemorySearchState<THit> {
  return {
    searching: false,
    hits,
    error: null,
  };
}

export function reduceMemorySearchError<THit>(error: string): MemorySearchState<THit> {
  return {
    searching: false,
    hits: null,
    error,
  };
}

export function reduceMemorySearchClear<THit>(): MemorySearchState<THit> {
  return {
    searching: false,
    hits: null,
    error: null,
  };
}

export const PROJECT_HUB_BOARD_HISTORY_LIMIT = 500;

/**
 * Merges live snapshot posts matching the active channel/task scope with paginated history
 * returned from `projectHub.boardListPosts`, deduplicating by id (newest first).
 */
export function resolveScopedBoardPosts(input: {
  readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
  readonly scopedPosts: ReadonlyArray<ProjectBoardPost> | null;
  readonly channelId: string | null;
  readonly taskId: string | null;
}): ReadonlyArray<ProjectBoardPost> {
  const matchesScope = (post: ProjectBoardPost) => {
    if (input.taskId !== null) return post.taskId === input.taskId;
    if (input.channelId !== null) return post.channelId === input.channelId;
    return true;
  };

  if (input.scopedPosts === null) {
    return input.snapshotPosts.filter(matchesScope);
  }

  const byId = new Map<string, ProjectBoardPost>();
  for (const post of input.scopedPosts) {
    if (matchesScope(post)) byId.set(post.id, post);
  }
  for (const post of input.snapshotPosts) {
    if (matchesScope(post) && !byId.has(post.id)) {
      byId.set(post.id, post);
    }
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Locates a deep-linked post by id when it is absent from `snapshot.recentPosts`.
 * Queries project-wide history first (up to `limit`), then scans channels so an older post in a
 * quiet channel can still be located, selected, and scrolled into view.
 */
export async function resolveBoardPostById(input: {
  readonly postId: string;
  readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
  readonly channelIds: ReadonlyArray<string>;
  readonly limit?: number;
  readonly listPosts: (query: {
    readonly channelId?: string;
    readonly limit: number;
  }) => Promise<ReadonlyArray<ProjectBoardPost> | null>;
}): Promise<{
  readonly post: ProjectBoardPost | null;
  readonly channelPosts: ReadonlyArray<ProjectBoardPost> | null;
}> {
  const inSnapshot = input.snapshotPosts.find((post) => post.id === input.postId) ?? null;
  if (inSnapshot !== null) {
    return { post: inSnapshot, channelPosts: null };
  }

  const limit = input.limit ?? PROJECT_HUB_BOARD_HISTORY_LIMIT;
  const projectPosts = await input.listPosts({ limit });
  if (projectPosts !== null) {
    const inProject = projectPosts.find((post) => post.id === input.postId) ?? null;
    if (inProject !== null) {
      return {
        post: inProject,
        channelPosts: projectPosts.filter((post) => post.channelId === inProject.channelId),
      };
    }
    if (projectPosts.length < limit) {
      return { post: null, channelPosts: null };
    }
  }

  for (const channelId of input.channelIds) {
    const posts = await input.listPosts({ channelId, limit });
    if (posts === null) continue;
    const match = posts.find((post) => post.id === input.postId) ?? null;
    if (match !== null) {
      return { post: match, channelPosts: posts };
    }
  }

  return { post: null, channelPosts: null };
}
