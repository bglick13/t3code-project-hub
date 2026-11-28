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
