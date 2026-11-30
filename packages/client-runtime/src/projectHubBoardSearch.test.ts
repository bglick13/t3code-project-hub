import {
  ProjectId,
  ThreadId,
  type ProjectBoardPost,
  type ProjectBoardTask,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectBoardLabels,
  filterProjectHubBoard,
  matchesProjectBoardPost,
  matchesProjectBoardTask,
  mergeScopedBoardPosts,
  tokenizeBoardSearchQuery,
} from "./projectHubBoardSearch.ts";

const PROJECT_ID = ProjectId.make("proj-search");
const NOW = "2026-11-28T12:00:00.000Z";

function makeTask(
  overrides: Partial<ProjectBoardTask> & { readonly id: string; readonly seq: number },
): ProjectBoardTask {
  return {
    projectId: PROJECT_ID,
    channelId: "chan-general",
    title: `Task ${overrides.seq}`,
    description: "",
    status: "ready",
    priority: 0,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    createdByThreadId: null,
    reviewRound: 0,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

function makePost(
  overrides: Partial<ProjectBoardPost> & { readonly id: string },
): ProjectBoardPost {
  return {
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: null,
    authorKind: "coordinator",
    authorThreadId: null,
    authorLabel: "Coordinator",
    kind: "note",
    body: "",
    artifactIds: [],
    mentions: [],
    createdAt: NOW,
    ...overrides,
  };
}

describe("projectHubBoardSearch", () => {
  it("tokenizes whitespace-separated queries case-insensitively", () => {
    expect(tokenizeBoardSearchQuery("")).toEqual([]);
    expect(tokenizeBoardSearchQuery("   \t\n  ")).toEqual([]);
    expect(tokenizeBoardSearchQuery("  #23   Area=Web  Ready ")).toEqual([
      "#23",
      "area=web",
      "ready",
    ]);
  });

  it("matches tasks by #seq, bare seq, title, description, labels, status, and worker thread ID/title", () => {
    const workerThreadId = ThreadId.make("worker-thread-alpha-42");
    const task = makeTask({
      id: "task-23",
      seq: 23,
      title: "Search & Filter Bar on Board Tab",
      description: "Implement instant client-side filtering for tasks and posts.",
      status: "claimed",
      labels: ["area=web", "area=mobile", "ux-polish"],
      claimedByThreadId: workerThreadId,
    });
    const workerTitles = new Map<string, string>([
      [workerThreadId, "Impl Worker: Board Search Polish"],
    ]);

    expect(matchesProjectBoardTask(task, ["#23"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["23"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["filter", "board"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["client-side", "posts"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["area=mobile"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["claimed"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["worker-thread-alpha-42"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["impl", "polish"], workerTitles)).toBe(true);
    expect(
      matchesProjectBoardTask(task, ["#23", "claimed", "area=web", "impl"], workerTitles),
    ).toBe(true);
    expect(matchesProjectBoardTask(task, ["#23", "nonexistent"], workerTitles)).toBe(false);
    expect(matchesProjectBoardTask(task, ["#24"], workerTitles)).toBe(false);
  });

  it("supports plain object worker title lookups without prototype-key leakage", () => {
    const task = makeTask({
      id: "task-proto",
      seq: 5,
      title: "Check worker lookup",
      claimedByThreadId: ThreadId.make("toString"),
    });

    expect(matchesProjectBoardTask(task, ["function"], {})).toBe(false);
    expect(
      matchesProjectBoardTask(task, ["custom-worker"], {
        toString: "Custom-Worker Thread",
      }),
    ).toBe(true);
  });

  it("matches posts by body, authorLabel, kind (including system_event), and linked task #seq/title", () => {
    const linkedTask = makeTask({
      id: "task-23",
      seq: 23,
      title: "Board Search Bar",
    });
    const taskById = new Map<string, ProjectBoardTask>([[linkedTask.id, linkedTask]]);

    const reviewPost = makePost({
      id: "post-1",
      taskId: linkedTask.id,
      authorLabel: "Code Reviewer",
      kind: "review",
      body: "Looks clean; check keyboard shortcuts.",
    });
    const systemPost = makePost({
      id: "post-2",
      authorLabel: "Hub System",
      kind: "system_event",
      body: "Lease expired on background worker.",
    });

    expect(matchesProjectBoardPost(reviewPost, ["keyboard", "reviewer"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(reviewPost, ["review", "#23"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(reviewPost, ["board", "search"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(reviewPost, ["handoff"], taskById)).toBe(false);

    expect(matchesProjectBoardPost(systemPost, ["system_event"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(systemPost, ["system", "event", "lease"], taskById)).toBe(true);
  });

  it("collects unique sorted labels across tasks case-insensitively", () => {
    const tasks = [
      makeTask({ id: "t1", seq: 1, labels: ["ux-polish", "area=web"] }),
      makeTask({ id: "t2", seq: 2, labels: ["Area=Web", "area=mobile", "  "] }),
    ];

    expect(collectBoardLabels(tasks)).toEqual(["area=mobile", "area=web", "ux-polish"]);
  });

  it("filters tasks and posts together, computes live statusCounts, and tracks hasActiveFilters", () => {
    const workerA = ThreadId.make("worker-a");
    const task1 = makeTask({
      id: "t1",
      seq: 11,
      title: "Add OAuth login",
      status: "ready",
      labels: ["area=web", "auth"],
    });
    const task2 = makeTask({
      id: "t2",
      seq: 23,
      title: "Add Board search bar",
      status: "claimed",
      labels: ["area=web", "ux-polish"],
      claimedByThreadId: workerA,
    });
    const task3 = makeTask({
      id: "t3",
      seq: 24,
      title: "Sync mobile board filters",
      status: "completed",
      labels: ["area=mobile", "ux-polish"],
    });
    const post1 = makePost({
      id: "p1",
      taskId: "t2",
      authorLabel: "Coordinator",
      kind: "handoff",
      body: "Ready for review on web and mobile.",
    });
    const post2 = makePost({
      id: "p2",
      authorLabel: "Security Bot",
      kind: "decision",
      body: "Use PKCE for OAuth.",
    });

    const workerTitles = new Map<string, string>([[workerA, "Search Specialist"]]);

    const unfiltered = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "",
      statusFilter: "all",
      labelFilter: null,
      workerThreadTitles: workerTitles,
    });
    expect(unfiltered.hasActiveFilters).toBe(false);
    expect(unfiltered.hasSearchQuery).toBe(false);
    expect(unfiltered.matchedTaskCount).toBe(3);
    expect(unfiltered.matchedPostCount).toBe(2);
    expect(unfiltered.statusCounts).toEqual({
      all: 3,
      waiting: 0,
      ready: 1,
      claimed: 1,
      blocked: 0,
      in_review: 0,
      completed: 1,
      failed: 0,
      canceled: 0,
    });

    const byWorkerAndStatus = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "specialist",
      statusFilter: "claimed",
      labelFilter: "area=web",
      workerThreadTitles: workerTitles,
    });
    expect(byWorkerAndStatus.hasActiveFilters).toBe(true);
    expect(byWorkerAndStatus.hasSearchQuery).toBe(true);
    expect(byWorkerAndStatus.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(byWorkerAndStatus.posts).toEqual([]);
    expect(byWorkerAndStatus.statusCounts.all).toBe(1);
    expect(byWorkerAndStatus.statusCounts.claimed).toBe(1);
    expect(byWorkerAndStatus.statusCounts.ready).toBe(0);

    const byLabelOnly = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "",
      statusFilter: "all",
      labelFilter: "ux-polish",
      workerThreadTitles: workerTitles,
    });
    expect(byLabelOnly.hasActiveFilters).toBe(true);
    expect(byLabelOnly.hasSearchQuery).toBe(false);
    expect(byLabelOnly.tasks.map((t) => t.id)).toEqual(["t2", "t3"]);
    // Label filter scopes tasks without hiding channel posts when search query is empty.
    expect(byLabelOnly.posts.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(byLabelOnly.statusCounts.all).toBe(2);
    expect(byLabelOnly.statusCounts.claimed).toBe(1);
    expect(byLabelOnly.statusCounts.completed).toBe(1);

    const byLinkedTaskSeq = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "#23",
      statusFilter: "all",
      labelFilter: null,
      workerThreadTitles: workerTitles,
    });
    expect(byLinkedTaskSeq.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(byLinkedTaskSeq.posts.map((p) => p.id)).toEqual(["p1"]);
  });

  it("counts and filters a delivered branch as in review, not claimed", () => {
    const claimed = makeTask({ id: "t1", seq: 1, status: "claimed" });
    const inReview = makeTask({
      id: "t2",
      seq: 2,
      status: "claimed",
      linkedBranch: "t3/branch",
      review: { deliveryId: "delivery-1", branch: "t3/branch", headSha: null, deliveredAt: NOW },
    });
    const result = filterProjectHubBoard({
      tasks: [claimed, inReview],
      posts: [],
      query: "",
      statusFilter: "in_review",
      labelFilter: null,
    });
    expect(result.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(result.statusCounts.claimed).toBe(1);
    expect(result.statusCounts.in_review).toBe(1);
  });

  it("resolves linked posts against allTasks when scoped tasks exclude the linked task", () => {
    const otherChannelTask = makeTask({
      id: "t-other",
      seq: 99,
      channelId: "chan-ops",
      title: "Deploy release train",
    });
    const post = makePost({
      id: "p-cross",
      taskId: otherChannelTask.id,
      body: "Deployment started",
    });

    const result = filterProjectHubBoard({
      tasks: [],
      allTasks: [otherChannelTask],
      posts: [post],
      query: "#99 train",
      statusFilter: "all",
      labelFilter: null,
    });
    expect(result.posts.map((p) => p.id)).toEqual(["p-cross"]);
  });

  it("merges scoped history posts with snapshot posts newest-first without duplicates", () => {
    const olderChannelPost = makePost({
      id: "p-old",
      channelId: "chan-general",
      createdAt: "2026-11-28T01:00:00.000Z",
      body: "Older archived post outside snapshot 100",
    });
    const recentChannelPost = makePost({
      id: "p-recent",
      channelId: "chan-general",
      createdAt: "2026-11-28T10:00:00.000Z",
      body: "Latest snapshot post",
    });
    const otherChannelPost = makePost({
      id: "p-other",
      channelId: "chan-reviews",
      createdAt: "2026-11-28T11:00:00.000Z",
      body: "Different channel",
    });

    const merged = mergeScopedBoardPosts({
      snapshotPosts: [recentChannelPost, otherChannelPost],
      scopedPosts: [recentChannelPost, olderChannelPost, otherChannelPost],
      channelId: "chan-general",
      taskId: null,
    });
    expect(merged.map((post) => post.id)).toEqual(["p-recent", "p-old"]);
  });
});
