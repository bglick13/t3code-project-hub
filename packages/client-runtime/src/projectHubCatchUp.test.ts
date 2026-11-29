import type { ProjectHubCatchUpBrief } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  markProjectHubCatchUpBriefAutoFocused,
  resetProjectHubCatchUpStoreForTests,
  subscribeProjectHubCatchUp,
  type ProjectHubVisitAckOutcome,
} from "./projectHubCatchUp.ts";

function makeBrief(generatedAt = "2026-11-28T14:00:00.000Z"): ProjectHubCatchUpBrief {
  return {
    since: "2026-11-28T02:00:00.000Z",
    generatedAt,
    triggeredBy: "quiet_hours",
    pausedUntil: "2026-11-28T18:00:00.000Z",
    completedTasks: [],
    completedTasksTotal: 0,
    blockedOrFailedTasks: [],
    blockedOrFailedTasksTotal: 0,
    unreadOutbox: [],
    unreadOutboxTotal: 0,
    recentDecisionsAndReviews: [],
    recentDecisionsAndReviewsTotal: 0,
    mergedPullRequests: [],
    mergedPullRequestsTotal: 0,
  };
}

describe("projectHubCatchUp store", () => {
  beforeEach(() => {
    resetProjectHubCatchUpStoreForTests();
  });

  it("deduplicates concurrent in-flight visit acknowledgements and preserves the brief across unsubscribe/resubscribe", async () => {
    const key = "env-1:proj-1";
    let resolveRpc!: (outcome: ProjectHubVisitAckOutcome) => void;
    const rpcSpy = vi.fn(
      () =>
        new Promise<ProjectHubVisitAckOutcome>((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const listener1 = vi.fn();
    const unsub1 = subscribeProjectHubCatchUp(key, listener1);
    const first = acknowledgeProjectHubVisit(key, rpcSpy);
    // Simulate React Strict Mode cleanup + remount while RPC is pending.
    unsub1();
    const listener2 = vi.fn();
    const unsub2 = subscribeProjectHubCatchUp(key, listener2);
    const second = acknowledgeProjectHubVisit(key, rpcSpy);

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    const brief = makeBrief();
    resolveRpc({ ok: true, brief });
    await first;

    expect(listener1).not.toHaveBeenCalled();
    expect(listener2).toHaveBeenCalledTimes(1);
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief,
      autoFocusedGeneratedAt: null,
    });

    markProjectHubCatchUpBriefAutoFocused(key, brief.generatedAt);
    expect(getProjectHubCatchUpState(key).autoFocusedGeneratedAt).toBe(brief.generatedAt);

    dismissProjectHubCatchUpBrief(key);
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief: null,
      autoFocusedGeneratedAt: null,
    });
    unsub2();
  });

  it("allows retry after a failed acknowledgeVisit call without swallowing future briefs", async () => {
    const key = "env-1:proj-retry";
    const failedOutcome = await acknowledgeProjectHubVisit(key, async () => ({ ok: false }));
    expect(failedOutcome).toEqual({ ok: false });
    expect(getProjectHubCatchUpState(key).brief).toBeNull();

    const brief = makeBrief("2026-11-28T15:00:00.000Z");
    const retryOutcome = await acknowledgeProjectHubVisit(key, async () => ({
      ok: true,
      brief,
    }));
    expect(retryOutcome).toEqual({ ok: true, brief });
    expect(getProjectHubCatchUpState(key).brief).toEqual(brief);
  });
});
