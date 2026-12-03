import { describe, expect, it } from "vite-plus/test";

import {
  formatReviewRoundBanner,
  prependReviewRoundBanner,
  resolveReviewScope,
  type ReviewScopeTask,
} from "./projectReviewCap.ts";

const makeTask = (
  overrides: Partial<ReviewScopeTask> & { readonly id: string; readonly seq: number },
): ReviewScopeTask => ({
  status: "claimed",
  linkedPrUrl: null,
  linkedBranch: null,
  reviewRound: 0,
  updatedAt: "2026-12-03T10:00:00.000Z",
  ...overrides,
});

describe("projectReviewCap", () => {
  it("resolves Tier 1a Board tasks by #N or task:#N without confusing PR #N", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-12", seq: 12, status: "canceled", updatedAt: "2026-12-03T12:00:00.000Z" }),
      makeTask({ id: "t-133", seq: 133, status: "claimed", reviewRound: 1 }),
    ];

    const fromTitle = resolveReviewScope({
      tasks,
      title: "Review #133 (R2 Codex): Enforce review round cap",
      taskPrompt: "Check changes.",
    });
    expect(fromTitle).toEqual({
      scopeKey: "task:t-133",
      scopeLabel: "task #133",
      taskId: "t-133",
      taskReviewRound: 1,
    });

    // PR #12 must NOT match Board task #12 when task #12 has no linkedPrUrl.
    const prOnly = resolveReviewScope({
      tasks,
      title: "Review PR #12 (R1)",
      taskPrompt: "Audit pull request #12.",
    });
    expect(prOnly).toEqual({
      scopeKey: "pr:12",
      scopeLabel: "PR #12",
      taskId: null,
      taskReviewRound: 0,
    });
  });

  it("resolves Tier 1b by linkedPrUrl and Tier 1c by linkedBranch preferring active tasks and longer branches", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({
        id: "t-pr-done",
        seq: 40,
        status: "completed",
        linkedPrUrl: "https://github.com/org/repo/pull/88",
        updatedAt: "2026-12-03T12:00:00.000Z",
      }),
      makeTask({
        id: "t-pr-active",
        seq: 41,
        status: "claimed",
        linkedPrUrl: "https://github.com/org/repo/pull/88",
        updatedAt: "2026-12-03T11:00:00.000Z",
        reviewRound: 1,
      }),
      makeTask({
        id: "t-short",
        seq: 50,
        linkedBranch: "t3/cap",
      }),
      makeTask({
        id: "t-long",
        seq: 51,
        linkedBranch: "t3/cap-lean",
      }),
    ];

    expect(
      resolveReviewScope({
        tasks,
        title: "Code review for PR #88",
        taskPrompt: "Please inspect https://github.com/org/repo/pull/88",
      }),
    ).toEqual({
      scopeKey: "task:t-pr-active",
      scopeLabel: "task #41",
      taskId: "t-pr-active",
      taskReviewRound: 1,
    });

    expect(
      resolveReviewScope({
        tasks,
        title: "Review branch changes",
        taskPrompt: "Inspect git diff origin/main..t3/cap-lean carefully.",
      }),
    ).toEqual({
      scopeKey: "task:t-long",
      scopeLabel: "task #51",
      taskId: "t-long",
      taskReviewRound: 0,
    });
  });

  it("collapses Tier 3 fallback scopes across round markers, re-review prefixes, and commit SHAs", () => {
    const r1 = resolveReviewScope({
      tasks: [],
      title: "Review Auth Refactor (R1) deadbeef12",
      taskPrompt: "Check commit deadbeef12.",
    });
    const r2 = resolveReviewScope({
      tasks: [],
      title: "Re-review Auth Refactor Round 2 cafebabe99",
      taskPrompt: "Check commit cafebabe99.",
    });
    expect(r1.scopeKey).toBe("target:auth-refactor");
    expect(r2.scopeKey).toBe(r1.scopeKey);
  });

  it("prepends Full Review on R1/non-final rounds and Blocker Verification Only on final rounds without double-prefixing", () => {
    const prompt = "Review the branch diff.";
    const r1 = prependReviewRoundBanner(prompt, {
      roundNumber: 1,
      effectiveCap: 2,
      isFinalRound: false,
    });
    expect(r1).toBe(
      `${formatReviewRoundBanner({ roundNumber: 1, effectiveCap: 2, isFinalRound: false })}\n\n${prompt}`,
    );
    expect(r1).toContain("[Project Hub Review - Round 1/2 (Full Review):");
    expect(r1).toContain("where the fix is disproportionate");
    expect(
      prependReviewRoundBanner(r1, { roundNumber: 1, effectiveCap: 2, isFinalRound: false }),
    ).toBe(r1);

    const r2 = prependReviewRoundBanner(prompt, {
      roundNumber: 2,
      effectiveCap: 2,
      isFinalRound: true,
    });
    expect(r2).toBe(
      `${formatReviewRoundBanner({ roundNumber: 2, effectiveCap: 2, isFinalRound: true })}\n\n${prompt}`,
    );
    expect(r2).toContain("[Project Hub Review - Final Round R2/2 (Blocker Verification Only):");
    expect(
      prependReviewRoundBanner(r2, { roundNumber: 2, effectiveCap: 2, isFinalRound: true }),
    ).toBe(r2);

    // Single-round cap (1/1) uses Full Review since there are no prior fixes to verify.
    const singleRound = prependReviewRoundBanner(prompt, {
      roundNumber: 1,
      effectiveCap: 1,
      isFinalRound: true,
    });
    expect(singleRound).toContain("[Project Hub Review - Round 1/1 (Full Review):");
  });
});
