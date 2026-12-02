import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";
import {
  selectWorkspaceDetail,
  setNativelyPoppingWorkspaceRoute,
  workspaceDetailLinkAction,
  workspaceDetailRouter,
  type WorkspaceDetail,
} from "./workspace-detail-selection";

const require = NodeModule.createRequire(import.meta.url);
const requireFromNative = NodeModule.createRequire(
  require.resolve("@react-navigation/native/package.json"),
);
const requireFromCore = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
);
const { CommonActions, StackActions, StackRouter } = requireFromCore(
  "@react-navigation/routers",
) as {
  readonly CommonActions: typeof import("@react-navigation/native").CommonActions;
  readonly StackActions: typeof import("@react-navigation/native").StackActions;
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};

const base = StackRouter({});
const router = { ...base, ...workspaceDetailRouter(base) };
const options = {
  routeNames: [
    "Home",
    "Thread",
    "ThreadFiles",
    "PullRequest",
    "PullRequestReviewers",
    "ProjectHub",
    "Settings",
    "SettingsAppearance",
    "GitOverview",
  ],
  routeParamList: {},
  routeGetIdList: {},
};
type State = ReturnType<typeof base.getInitialState>;
type RouterAction = Parameters<typeof base.getStateForAction>[1];

const threadA = { name: "Thread", params: { environmentId: "env", threadId: "a" } } as const;
const threadB = { name: "Thread", params: { environmentId: "env", threadId: "b" } } as const;
const pullRequest = {
  name: "PullRequest",
  params: { environmentId: "env", projectId: "p", repository: "o/r", number: 1, host: "h" },
} as const;
const projectHubPostLink = {
  name: "ProjectHub",
  params: {
    environmentId: "env",
    projectId: "proj-1",
    tab: "board",
    channelId: "chan-decisions",
    postId: "post-99",
  },
} as const;

function apply(state: State, action: Parameters<typeof base.getStateForAction>[1]) {
  const next = router.getStateForAction(state, action, options);
  if (!next) throw new Error(`Router rejected ${action.type}`);
  // React Navigation rehydrates every state a router returns, as a stale RESET needs.
  return base.getRehydratedState(next as State, options);
}

function select(
  state: State,
  detail: WorkspaceDetail,
  sheet?: Parameters<typeof selectWorkspaceDetail>[1],
) {
  return apply(state, selectWorkspaceDetail(detail, sheet) as unknown as RouterAction);
}

function push(state: State, name: string, params?: object) {
  return apply(state, StackActions.push(name, params));
}

function linkEventIdOf(route: State["routes"][number] | undefined): number | undefined {
  const params = route?.params as { readonly linkEventId?: unknown } | undefined;
  return typeof params?.linkEventId === "number" ? params.linkEventId : undefined;
}

const home = () => base.getInitialState(options);
const page = (state: State) => ({
  names: state.routes.map((route) => route.name),
  index: state.index,
});

describe("selectWorkspaceDetail", () => {
  it("swaps the open thread in place instead of pushing another", () => {
    const first = select(home(), threadA);
    const second = select(first, threadB);
    expect(page(second)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expect(second.routes[1]?.key).toBe(first.routes[1]?.key);
    expect(second.routes[1]?.params).toEqual(threadB.params);
  });

  it.each([
    ["a page drilled into from the thread", (state: State) => push(state, "ThreadFiles")],
    ["a linked thread", (state: State) => push(state, "Thread", threadB.params)],
    ["a pull request opened from the thread", (state: State) => push(state, "PullRequest")],
    ["a sheet", (state: State) => push(state, "GitOverview")],
  ])("leaves only the selection when %s is on top", (_, drillIn) => {
    const thread = select(home(), threadA);
    const selected = select(drillIn(thread), threadA);
    expect(page(selected)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expect(selected.routes[1]?.key).toBe(thread.routes[1]?.key);
  });

  it("replaces another tab's page and Settings with the selection", () => {
    const settings = push(push(select(home(), threadA), "Settings"), "SettingsAppearance");
    const selected = select(settings, pullRequest);
    expect(page(selected)).toEqual({ names: ["Home", "PullRequest"], index: 1 });
    expect(selected.routes[0]?.key).toBe(settings.routes[0]?.key);
  });

  it("puts Home under a cold-linked page and a sheet over the selection", () => {
    const cold = apply(home(), { type: "RESET", payload: { index: 0, routes: [pullRequest] } });
    const selected = select(cold, pullRequest, {
      name: "PullRequestReviewers",
      params: pullRequest.params,
    });
    expect(page(selected)).toEqual({
      names: ["Home", "PullRequest", "PullRequestReviewers"],
      index: 2,
    });
  });

  it("never reuses the page native Back is popping", () => {
    const thread = select(home(), threadA);
    setNativelyPoppingWorkspaceRoute(thread.routes[1]!.key);
    try {
      const selected = select(thread, threadA);
      expect(page(selected)).toEqual({ names: ["Home", "Thread"], index: 1 });
      expect(selected.routes[1]?.key).not.toBe(thread.routes[1]?.key);
    } finally {
      setNativelyPoppingWorkspaceRoute(null);
    }
  });

  it("reuses the mounted ProjectHub route key while stamping a fresh monotonic linkEventId on repeated identical links", () => {
    const first = select(home(), projectHubPostLink);
    const second = select(first, projectHubPostLink);

    expect(page(first)).toEqual({ names: ["Home", "ProjectHub"], index: 1 });
    expect(page(second)).toEqual({ names: ["Home", "ProjectHub"], index: 1 });
    expect(second.routes[1]?.key).toBe(first.routes[1]?.key);

    const firstId = linkEventIdOf(first.routes[1]);
    const secondId = linkEventIdOf(second.routes[1]);
    expect(first.routes[1]?.params).toMatchObject(projectHubPostLink.params);
    expect(second.routes[1]?.params).toMatchObject(projectHubPostLink.params);
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    expect(secondId!).toBeGreaterThan(firstId!);

    // Returning from a pushed screen via POP must preserve the existing linkEventId so prior
    // deep links do not re-trigger on Back navigation.
    const pushed = push(second, "ThreadFiles");
    const popped = apply(pushed, StackActions.pop());
    expect(page(popped)).toEqual({ names: ["Home", "ProjectHub"], index: 1 });
    expect(popped.routes[1]?.key).toBe(second.routes[1]?.key);
    expect(linkEventIdOf(popped.routes[1])).toBe(secondId);
  });

  it("stamps monotonic linkEventId for standalone NAVIGATE, PUSH, and REPLACE ProjectHub actions", () => {
    const first = apply(
      home(),
      CommonActions.navigate("ProjectHub", projectHubPostLink.params) as RouterAction,
    );
    const second = apply(
      first,
      CommonActions.navigate("ProjectHub", projectHubPostLink.params) as RouterAction,
    );

    expect(page(second)).toEqual({ names: ["Home", "ProjectHub"], index: 1 });
    expect(second.routes[1]?.key).toBe(first.routes[1]?.key);

    const firstId = linkEventIdOf(first.routes[1])!;
    const secondId = linkEventIdOf(second.routes[1])!;
    expect(secondId).toBeGreaterThan(firstId);

    const pushed = push(second, "ProjectHub", projectHubPostLink.params);
    const pushedId = linkEventIdOf(pushed.routes[2])!;
    expect(pushedId).toBeGreaterThan(secondId);

    const replaced = apply(
      pushed,
      StackActions.replace("ProjectHub", projectHubPostLink.params) as RouterAction,
    );
    const replacedId = linkEventIdOf(replaced.routes[2])!;
    expect(replacedId).toBeGreaterThan(pushedId);
  });
});

describe("workspaceDetailLinkAction", () => {
  it("selects a linked thread, pull request, or ProjectHub link, and leaves other links alone", () => {
    expect(workspaceDetailLinkAction({ routes: [{ name: "Home" }, threadA] })).toEqual(
      selectWorkspaceDetail(threadA),
    );
    expect(workspaceDetailLinkAction({ routes: [pullRequest] })).toEqual(
      selectWorkspaceDetail(pullRequest),
    );
    expect(workspaceDetailLinkAction({ routes: [{ name: "Home" }, projectHubPostLink] })).toEqual(
      selectWorkspaceDetail(projectHubPostLink),
    );
    expect(
      workspaceDetailLinkAction({
        routes: [{ name: "Home" }, { name: "Settings" }, { name: "SettingsAppearance" }],
      }),
    ).toBeUndefined();

    // Dispatching two identical ProjectHub link actions reuses the route key with distinct event ids.
    const linkAction1 = workspaceDetailLinkAction({
      routes: [{ name: "Home" }, projectHubPostLink],
    })!;
    const linkAction2 = workspaceDetailLinkAction({
      routes: [{ name: "Home" }, projectHubPostLink],
    })!;
    const first = apply(home(), linkAction1 as unknown as RouterAction);
    const second = apply(first, linkAction2 as unknown as RouterAction);
    expect(second.routes[1]?.key).toBe(first.routes[1]?.key);
    expect(linkEventIdOf(second.routes[1])!).toBeGreaterThan(linkEventIdOf(first.routes[1])!);
  });
});
