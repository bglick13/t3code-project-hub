import { ProjectId, type ProjectBoardPost, type ProjectBoardPostKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_HUB_BOARD_HISTORY_LIMIT,
  createInitialMemorySearchState,
  createLatestRequestTracker,
  isScopedBoardHistorySettled,
  reduceMemorySearchClear,
  reduceMemorySearchError,
  reduceMemorySearchStart,
  reduceMemorySearchSuccess,
  resolveBoardHighlightScrollAction,
  resolveBoardPostById,
  resolveScopedBoardPosts,
  shouldReloadArtifactVersion,
} from "./projectHubRequestState";
import { boardPostKindLabel } from "./projectHubUtils";

function makePost(
  overrides: Partial<ProjectBoardPost> & { readonly id: string },
): ProjectBoardPost {
  return {
    projectId: ProjectId.make("project-1"),
    channelId: "chan-general",
    taskId: null,
    authorKind: "user",
    authorThreadId: null,
    authorLabel: "User",
    kind: "note",
    body: "Hello",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-27T12:00:00.000Z",
    ...overrides,
  };
}

describe("shouldReloadArtifactVersion", () => {
  it("prevents infinite loading when re-tapping the already loaded active version", () => {
    expect(
      shouldReloadArtifactVersion({
        activeVersion: 2,
        targetVersion: 2,
        hasLoadedVersion: true,
        hasError: false,
      }),
    ).toBe(false);
  });

  it("reloads when switching versions or retrying after an error", () => {
    expect(
      shouldReloadArtifactVersion({
        activeVersion: 2,
        targetVersion: 1,
        hasLoadedVersion: true,
        hasError: false,
      }),
    ).toBe(true);

    expect(
      shouldReloadArtifactVersion({
        activeVersion: 2,
        targetVersion: 2,
        hasLoadedVersion: false,
        hasError: true,
      }),
    ).toBe(true);
  });
});

describe("Memory search stale-request cancellation and error state", () => {
  it("invalidates in-flight search requests when the query is cleared or superseded", () => {
    const tracker = createLatestRequestTracker();
    const first = tracker.next();
    expect(tracker.isCurrent(first)).toBe(true);

    // Clearing invalidates the in-flight request immediately.
    tracker.invalidate();
    expect(tracker.isCurrent(first)).toBe(false);

    // A newer request supersedes an older one.
    const second = tracker.next();
    const third = tracker.next();
    expect(tracker.isCurrent(second)).toBe(false);
    expect(tracker.isCurrent(third)).toBe(true);
  });

  it("keeps search errors distinct from empty search results and resets cleanly on clear", () => {
    let state = createInitialMemorySearchState<string>();
    state = reduceMemorySearchStart(state);
    expect(state.searching).toBe(true);
    expect(state.error).toBeNull();

    state = reduceMemorySearchError("Connection lost");
    expect(state).toEqual({
      searching: false,
      hits: null,
      error: "Connection lost",
    });

    state = reduceMemorySearchSuccess([]);
    expect(state).toEqual({
      searching: false,
      hits: [],
      error: null,
    });

    state = reduceMemorySearchClear();
    expect(state).toEqual({
      searching: false,
      hits: null,
      error: null,
    });
  });
});

describe("resolveScopedBoardPosts", () => {
  it("returns scoped history for quiet channels beyond snapshot.recentPosts and deduplicates newest-first", () => {
    const snapshotPosts = [
      makePost({
        id: "post-general-new",
        channelId: "chan-general",
        createdAt: "2026-11-27T15:00:00.000Z",
      }),
      makePost({
        id: "post-quiet-new",
        channelId: "chan-quiet",
        createdAt: "2026-11-27T14:00:00.000Z",
      }),
    ];
    const scopedPosts = [
      makePost({
        id: "post-quiet-old",
        channelId: "chan-quiet",
        createdAt: "2026-11-20T09:00:00.000Z",
      }),
      makePost({
        id: "post-quiet-new",
        channelId: "chan-quiet",
        createdAt: "2026-11-27T14:00:00.000Z",
      }),
    ];

    const resolved = resolveScopedBoardPosts({
      snapshotPosts,
      scopedPosts,
      channelId: "chan-quiet",
      taskId: null,
    });

    expect(resolved.map((post) => post.id)).toEqual(["post-quiet-new", "post-quiet-old"]);
  });

  it("filters strictly by taskId when a task is focused", () => {
    const snapshotPosts = [
      makePost({ id: "post-other-task", taskId: "task-2" }),
      makePost({ id: "post-task-1-live", taskId: "task-1", createdAt: "2026-11-27T16:00:00.000Z" }),
    ];
    const scopedPosts = [
      makePost({ id: "post-task-1-hist", taskId: "task-1", createdAt: "2026-11-25T10:00:00.000Z" }),
    ];

    const resolved = resolveScopedBoardPosts({
      snapshotPosts,
      scopedPosts,
      channelId: "chan-general",
      taskId: "task-1",
    });

    expect(resolved.map((post) => post.id)).toEqual(["post-task-1-live", "post-task-1-hist"]);
  });

  it("keeps a pinned deep-linked post visible even when scoped history contains only newer posts", () => {
    const olderPinned = makePost({
      id: "post-ancient-1",
      channelId: "chan-general",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const newerScoped = [
      makePost({
        id: "post-new-500",
        channelId: "chan-general",
        createdAt: "2026-11-27T16:00:00.000Z",
      }),
    ];

    const resolved = resolveScopedBoardPosts({
      snapshotPosts: [],
      scopedPosts: newerScoped,
      pinnedPost: olderPinned,
      channelId: "chan-general",
      taskId: null,
    });

    expect(resolved.map((post) => post.id)).toEqual(["post-new-500", "post-ancient-1"]);
  });
});

describe("resolveBoardPostById", () => {
  it("resolves a postId already in snapshot.recentPosts without extra RPCs", async () => {
    const target = makePost({ id: "post-live", channelId: "chan-reviews" });
    let calls = 0;
    const result = await resolveBoardPostById({
      postId: "post-live",
      snapshotPosts: [target],
      channelIds: ["chan-general", "chan-reviews"],
      listPosts: async () => {
        calls += 1;
        return [];
      },
    });
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-live");
    expect(result.post?.channelId).toBe("chan-reviews");
    expect(calls).toBe(0);
  });

  it("resolves a historical post with >500 newer posts in the same channel via direct postId lookup", async () => {
    const ancientPost = makePost({
      id: "post-ancient-550",
      channelId: "chan-general",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-ancient-550",
      snapshotPosts: [makePost({ id: "post-latest", channelId: "chan-general" })],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async (query) => {
        queries.push(query);
        if (query.postId === "post-ancient-550") {
          return [ancientPost];
        }
        // Bounded channel/project queries would only see the newest 500 posts.
        return [makePost({ id: "post-latest", channelId: "chan-general" })];
      },
    });

    expect(queries).toEqual([{ postId: "post-ancient-550", limit: 1 }]);
    expect(result).toEqual({
      status: "found",
      post: ancientPost,
      channelPosts: null,
    });
  });

  it("queries project-wide history when an older server ignores postId and post is outside latest 100 snapshot posts", async () => {
    const olderPost = makePost({
      id: "post-older-142",
      channelId: "chan-decisions",
      createdAt: "2026-11-10T08:00:00.000Z",
    });
    const siblingPost = makePost({
      id: "post-decisions-other",
      channelId: "chan-decisions",
      createdAt: "2026-11-12T08:00:00.000Z",
    });
    const latestGeneral = makePost({ id: "post-latest", channelId: "chan-general" });
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-older-142",
      snapshotPosts: [latestGeneral],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async (query) => {
        queries.push(query);
        // Simulate an older server that strips unknown `postId` and returns newest `limit` rows.
        const all = [latestGeneral, siblingPost, olderPost];
        return all.slice(0, query.limit);
      },
    });

    expect(queries).toEqual([
      { postId: "post-older-142", limit: 1 },
      { limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
    ]);
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-older-142");
    expect(result.post?.channelId).toBe("chan-decisions");
    expect(result.channelPosts?.map((post) => post.id)).toEqual([
      "post-decisions-other",
      "post-older-142",
    ]);
  });

  it("executes per-channel fallback on a legacy 200-row-cap remote server instead of skipping when posts.length < 500", async () => {
    const quietPost = makePost({
      id: "post-quiet-archive",
      channelId: "chan-decisions",
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    const legacyProjectPosts = Array.from({ length: 200 }, (_, index) =>
      makePost({
        id: `post-general-${index + 1}`,
        channelId: "chan-general",
      }),
    );
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-quiet-archive",
      snapshotPosts: [legacyProjectPosts[0]!],
      channelIds: ["chan-general", "chan-decisions", "chan-reviews"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        queries.push(query);
        // Legacy server ignores `postId` and caps all queries at 200 rows.
        const cap = Math.min(query.limit, 200);
        if (query.channelId === undefined) {
          return legacyProjectPosts.slice(0, cap);
        }
        if (query.channelId === "chan-general") {
          return legacyProjectPosts.slice(0, cap);
        }
        if (query.channelId === "chan-decisions") {
          return [quietPost];
        }
        return [];
      },
    });

    expect(queries).toEqual([
      { postId: "post-quiet-archive", limit: 1 },
      { limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
      { channelId: "chan-general", limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
      { channelId: "chan-decisions", limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
    ]);
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-quiet-archive");
    expect(result.channelPosts?.map((post) => post.id)).toEqual(["post-quiet-archive"]);
  });

  it("falls back cleanly when a strict older server rejects postId with null", async () => {
    const quietPost = makePost({
      id: "post-strict-legacy",
      channelId: "chan-decisions",
    });
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-strict-legacy",
      snapshotPosts: [],
      channelIds: ["chan-decisions"],
      limit: 500,
      listPosts: async (query) => {
        queries.push(query);
        if (query.postId !== undefined) return null;
        if (query.channelId === "chan-decisions") return [quietPost];
        return [];
      },
    });

    expect(queries).toEqual([
      { postId: "post-strict-legacy", limit: 1 },
      { limit: 500 },
      { channelId: "chan-decisions", limit: 500 },
    ]);
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-strict-legacy");
  });

  it("returns structured not_found status when a post does not exist on upgraded or legacy servers, and error when all RPCs fail", async () => {
    const upgradedNotFound = await resolveBoardPostById({
      postId: "post-deleted",
      snapshotPosts: [makePost({ id: "post-live" })],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async (query) => {
        if (query.postId !== undefined) return [];
        return [makePost({ id: "post-live" })];
      },
    });
    expect(upgradedNotFound).toEqual({
      status: "not_found",
      post: null,
      channelPosts: null,
    });

    const legacyNotFound = await resolveBoardPostById({
      postId: "post-deleted",
      snapshotPosts: [makePost({ id: "post-live" })],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async () => [makePost({ id: "post-live" })],
    });
    expect(legacyNotFound).toEqual({
      status: "not_found",
      post: null,
      channelPosts: null,
    });

    const transportError = await resolveBoardPostById({
      postId: "post-unreachable",
      snapshotPosts: [],
      channelIds: ["chan-general"],
      listPosts: async () => null,
    });
    expect(transportError).toEqual({
      status: "error",
      post: null,
      channelPosts: null,
    });
  });

  it("returns retryable error status instead of not_found when a per-channel legacy fallback fails after a capped project scan", async () => {
    const newerProjectPosts = Array.from({ length: 200 }, (_, index) =>
      makePost({
        id: `post-newer-${index + 1}`,
        channelId: "chan-a",
      }),
    );

    // Project-wide scan returns 200 newer posts without postId, channel A succeeds without postId,
    // and channel B throws an error -> scan is incomplete, must return "error" so Retry is offered.
    const thrownChannelResult = await resolveBoardPostById({
      postId: "post-in-chan-b",
      snapshotPosts: [newerProjectPosts[0]!],
      channelIds: ["chan-a", "chan-b"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        if (query.postId !== undefined) {
          return newerProjectPosts.slice(0, query.limit);
        }
        if (query.channelId === undefined) {
          return newerProjectPosts;
        }
        if (query.channelId === "chan-a") {
          return newerProjectPosts;
        }
        if (query.channelId === "chan-b") {
          throw new Error("Channel B request timed out");
        }
        return [];
      },
    });
    expect(thrownChannelResult).toEqual({
      status: "error",
      post: null,
      channelPosts: null,
    });

    // Same partial failure when the transport reports failure via null (as ProjectHubBoardTab does).
    const nullChannelResult = await resolveBoardPostById({
      postId: "post-in-chan-b",
      snapshotPosts: [newerProjectPosts[0]!],
      channelIds: ["chan-a", "chan-b"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        if (query.channelId === "chan-b") return null;
        return newerProjectPosts.slice(0, Math.min(query.limit, 200));
      },
    });
    expect(nullChannelResult).toEqual({
      status: "error",
      post: null,
      channelPosts: null,
    });

    // If a later channel still contains the target post after an earlier channel fails, return found.
    const foundInChanC = makePost({ id: "post-in-chan-c", channelId: "chan-c" });
    const recoveredResult = await resolveBoardPostById({
      postId: "post-in-chan-c",
      snapshotPosts: [newerProjectPosts[0]!],
      channelIds: ["chan-a", "chan-b", "chan-c"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        if (query.channelId === "chan-b") {
          throw new Error("Transient channel B failure");
        }
        if (query.channelId === "chan-c") {
          return [foundInChanC];
        }
        return newerProjectPosts.slice(0, Math.min(query.limit, 200));
      },
    });
    expect(recoveredResult).toEqual({
      status: "found",
      post: foundInChanC,
      channelPosts: [foundInChanC],
    });
  });
});

describe("boardPostKindLabel", () => {
  it("localizes all board post kinds including system_event", () => {
    const kinds: ReadonlyArray<ProjectBoardPostKind> = [
      "note",
      "status",
      "decision",
      "handoff",
      "question",
      "review",
      "system_event",
    ];
    expect(kinds.map((kind) => boardPostKindLabel(kind))).toEqual([
      "Note",
      "Status",
      "Decision",
      "Handoff",
      "Question",
      "Review",
      "System event",
    ]);
  });
});

describe("Board highlight scroll readiness", () => {
  it("waits on Board remount while delayed channel history shifts a pinned post from index 4 to index 503", () => {
    const ancientPinned = makePost({
      id: "post-ancient-550",
      channelId: "chan-decisions",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const recentSnapshotPost = makePost({
      id: "post-recent-1",
      channelId: "chan-decisions",
      createdAt: "2026-11-27T12:00:00.000Z",
    });
    // Simulate 3 leading feed rows (tasks-header, tasks-empty, posts-header) before the post rows.
    const leadingFeedRows = 3;

    // 1. Immediately after Board -> Overview -> Board remount, scoped channel history is still
    // in flight (`loadedScopeKey: null`), so `pinnedPost` sits at interim feed index 4.
    const interimPosts = resolveScopedBoardPosts({
      snapshotPosts: [recentSnapshotPost],
      scopedPosts: null,
      pinnedPost: ancientPinned,
      channelId: "chan-decisions",
      taskId: null,
    });
    const interimIndex =
      leadingFeedRows + interimPosts.findIndex((post) => post.id === ancientPinned.id);
    expect(interimIndex).toBe(4);

    let lastScrolledPostId: string | null = null;
    const settledBeforeHistory = isScopedBoardHistorySettled({
      activeScopeKey: "channel:chan-decisions",
      loadedScopeKey: null,
      activeFetchNonce: 0,
      loadedFetchNonce: null,
    });
    expect(settledBeforeHistory).toBe(false);

    const interimDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: ancientPinned.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledBeforeHistory,
      highlightedIndex: interimIndex,
      lastScrolledPostId,
    });
    expect(interimDecision).toEqual({ action: "wait" });
    expect(lastScrolledPostId).toBeNull();

    // 2. Delayed channel history resolves with 500 newer posts, shifting the pinned post to 503.
    const channelHistoryPosts = Array.from({ length: 500 }, (_, index) =>
      makePost({
        id: index === 0 ? recentSnapshotPost.id : `post-history-${index + 1}`,
        channelId: "chan-decisions",
        createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, 0) - index * 60_000).toISOString(),
      }),
    );
    const settledPosts = resolveScopedBoardPosts({
      snapshotPosts: [recentSnapshotPost],
      scopedPosts: channelHistoryPosts,
      pinnedPost: ancientPinned,
      channelId: "chan-decisions",
      taskId: null,
    });
    const finalIndex =
      leadingFeedRows + settledPosts.findIndex((post) => post.id === ancientPinned.id);
    expect(finalIndex).toBe(503);

    const settledAfterHistory = isScopedBoardHistorySettled({
      activeScopeKey: "channel:chan-decisions",
      loadedScopeKey: "channel:chan-decisions",
      activeFetchNonce: 0,
      loadedFetchNonce: 0,
    });
    expect(settledAfterHistory).toBe(true);

    const finalDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: ancientPinned.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledAfterHistory,
      highlightedIndex: finalIndex,
      lastScrolledPostId,
    });
    expect(finalDecision).toEqual({
      action: "scroll",
      postId: ancientPinned.id,
      index: 503,
    });

    // 3. Once locked, subsequent renders do not re-scroll; clearing the highlight resets the lock.
    lastScrolledPostId = finalDecision.action === "scroll" ? finalDecision.postId : null;
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: ancientPinned.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: 503,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: null,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: -1,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "reset" });
  });

  it("handles unscoped All views, pending postId resolution, stale scope keys, and scoped fetch errors cleanly", () => {
    // Unscoped ("All") requires no scoped fetch and is immediately settled.
    expect(
      isScopedBoardHistorySettled({
        activeScopeKey: null,
        loadedScopeKey: null,
        activeFetchNonce: 0,
        loadedFetchNonce: null,
      }),
    ).toBe(true);

    // Even when unscoped history is settled, do not scroll while postId resolution is still pending.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-42",
        pendingPostResolutionId: "post-42",
        scopedHistorySettled: true,
        highlightedIndex: 4,
        lastScrolledPostId: null,
      }),
    ).toEqual({ action: "wait" });

    // Once pendingPostResolutionId clears in an unscoped view, scroll immediately.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-42",
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: 4,
        lastScrolledPostId: null,
      }),
    ).toEqual({ action: "scroll", postId: "post-42", index: 4 });

    // Stale loaded scope from another channel is not settled for the active scope.
    expect(
      isScopedBoardHistorySettled({
        activeScopeKey: "channel:chan-decisions",
        loadedScopeKey: "channel:chan-general",
        activeFetchNonce: 0,
        loadedFetchNonce: 0,
      }),
    ).toBe(false);

    // If a scoped fetch errors, scopedState still records the active scopeKey and nonce so
    // history is settled and the user still scrolls to the visible pinned post.
    const settledAfterError = isScopedBoardHistorySettled({
      activeScopeKey: "channel:chan-decisions",
      loadedScopeKey: "channel:chan-decisions",
      activeFetchNonce: 0,
      loadedFetchNonce: 0,
    });
    expect(settledAfterError).toBe(true);
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-ancient-550",
        pendingPostResolutionId: null,
        scopedHistorySettled: settledAfterError,
        highlightedIndex: 4,
        lastScrolledPostId: null,
      }),
    ).toEqual({ action: "scroll", postId: "post-ancient-550", index: 4 });

    // Retrying scoped fetch bumps activeFetchNonce so it waits until the retry settles.
    expect(
      isScopedBoardHistorySettled({
        activeScopeKey: "channel:chan-decisions",
        loadedScopeKey: "channel:chan-decisions",
        activeFetchNonce: 1,
        loadedFetchNonce: 0,
      }),
    ).toBe(false);
  });
});
