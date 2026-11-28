import { ProjectId, type ProjectBoardPost, type ProjectBoardPostKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createInitialMemorySearchState,
  createLatestRequestTracker,
  reduceMemorySearchClear,
  reduceMemorySearchError,
  reduceMemorySearchStart,
  reduceMemorySearchSuccess,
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
