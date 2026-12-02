import type { NotificationResponse } from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import {
  clearVisibleProjectHubPane,
  getAgentNotificationDeepLinkOnScreen,
  recordAgentNotificationPathname,
  setVisibleProjectHubPane,
} from "./notificationScreenState";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  encodeProjectHubDeepLink,
  extractAgentNotificationDeepLink,
  projectHubDeepLinkOnScreen,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  recordAgentNotificationPathname("/");
  vi.restoreAllMocks();
});

describe("consumeLastAgentNotificationResponse", () => {
  it("reports routing failures before clearing the response", async () => {
    const cause = new Error("notification routing unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({}, "notification-route") as NotificationResponse;
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: () => {
        throw cause;
      },
    });

    expect(clearLastResponse).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "NotificationNavigationError",
        operation: "route",
        notificationId: "notification-route",
      }),
    );
  });
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("falls back to ids when explicit deep link is not an agent thread route", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/",
          environmentId: "env",
          threadId: "thread",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("extracts Project Hub Overview deep links and ignores invalid Project Hub tabs", () => {
    expect(
      encodeProjectHubDeepLink({ environmentId: "env 1", projectId: "proj/2", tab: "overview" }),
    ).toBe("/project-hub/env%201/proj%2F2/overview");

    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          kind: "project-hub-outbox",
          environmentId: "env-devbox",
          projectId: "proj-1",
          tab: "overview",
          deepLink: "/project-hub/env-devbox/proj-1/overview",
        }),
      ),
    ).toBe("/project-hub/env-devbox/proj-1/overview");

    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          kind: "project-hub-outbox",
          environmentId: "env-devbox",
          projectId: "proj-1",
        }),
      ),
    ).toBe("/project-hub/env-devbox/proj-1/overview");

    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/project-hub/env-devbox/proj-1/invalid-tab",
        }),
      ),
    ).toBeNull();
  });

  it("suppresses foreground banners only when already viewing that Project Hub Overview screen", () => {
    const notification = responseWithData({
      kind: "project-hub-outbox",
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      deepLink: "/project-hub/env-devbox/proj-1/overview",
    }).notification as Parameters<typeof foregroundNotificationBehavior>[0];

    expect(projectHubDeepLinkOnScreen("/project-hub/env-devbox/proj-1?linkEventId=2")).toBe(
      "/project-hub/env-devbox/proj-1/overview",
    );
    expect(
      foregroundNotificationBehavior(
        notification,
        projectHubDeepLinkOnScreen("/project-hub/env-devbox/proj-1"),
      ).shouldShowBanner,
    ).toBe(false);
    expect(
      foregroundNotificationBehavior(
        notification,
        projectHubDeepLinkOnScreen("/project-hub/env-devbox/proj-1/board"),
      ).shouldShowBanner,
    ).toBe(true);
  });

  it("tracks manual Project Hub Overview <-> Board switches, compact pane visibility, and workspace unmount for foreground suppression", () => {
    const overviewAlert = responseWithData({
      kind: "project-hub-outbox",
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      deepLink: "/project-hub/env-devbox/proj-1/overview",
    }).notification as Parameters<typeof foregroundNotificationBehavior>[0];
    const ownerA = Symbol("workspace-a");
    const ownerB = Symbol("workspace-b");

    // 1. Open on Overview, then switch manually to Board while route pathname stays at Overview.
    recordAgentNotificationPathname("/project-hub/env-devbox/proj-1/overview");
    setVisibleProjectHubPane(ownerA, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      hubVisible: true,
    });
    expect(getAgentNotificationDeepLinkOnScreen()).toBe("/project-hub/env-devbox/proj-1/overview");
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(false);

    setVisibleProjectHubPane(ownerA, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "board",
      hubVisible: true,
    });
    expect(getAgentNotificationDeepLinkOnScreen()).toBe("/project-hub/env-devbox/proj-1/board");
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(true);

    // 2. Open on Board, then switch manually to Overview -> suppresses urgent banners.
    recordAgentNotificationPathname("/project-hub/env-devbox/proj-1/board");
    setVisibleProjectHubPane(ownerA, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "board",
      hubVisible: true,
    });
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(true);

    setVisibleProjectHubPane(ownerA, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      hubVisible: true,
    });
    expect(getAgentNotificationDeepLinkOnScreen()).toBe("/project-hub/env-devbox/proj-1/overview");
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(false);

    // 3. On compact screens, hiding the Hub pane (switching to Thread pane) stops suppressing Overview alerts.
    setVisibleProjectHubPane(ownerA, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      hubVisible: false,
    });
    expect(getAgentNotificationDeepLinkOnScreen()).toBeNull();
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(true);

    // 4. Pushing another screen over Project Hub respects the foreground route.
    setVisibleProjectHubPane(ownerA, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      hubVisible: true,
    });
    recordAgentNotificationPathname("/threads/env-devbox/thread-9");
    expect(getAgentNotificationDeepLinkOnScreen()).toBe("/threads/env-devbox/thread-9");
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(true);

    // 5. Out-of-order unmount of an older workspace never clobbers a newer mounted workspace, and unmount clears suppression.
    recordAgentNotificationPathname("/project-hub/env-devbox/proj-1/overview");
    setVisibleProjectHubPane(ownerB, {
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      hubVisible: true,
    });
    clearVisibleProjectHubPane(ownerA);
    expect(getAgentNotificationDeepLinkOnScreen()).toBe("/project-hub/env-devbox/proj-1/overview");

    clearVisibleProjectHubPane(ownerB);
    expect(getAgentNotificationDeepLinkOnScreen()).toBeNull();
    expect(
      foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
        .shouldShowBanner,
    ).toBe(true);
  });

  it("preserves mounted Board tab state across pushing a Thread route and popping Back", () => {
    const overviewAlert = responseWithData({
      kind: "project-hub-outbox",
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      deepLink: "/project-hub/env-devbox/proj-1/overview",
    }).notification as Parameters<typeof foregroundNotificationBehavior>[0];
    const owner = Symbol("workspace-board-back");

    try {
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ProjectHub",
        topRouteIsOverlay: false,
      });
      setVisibleProjectHubPane(owner, {
        environmentId: "env-devbox",
        projectId: "proj-1",
        tab: "overview",
        hubVisible: true,
      });
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(false);

      // Switch to Board (route URL remains initial Overview path).
      setVisibleProjectHubPane(owner, {
        environmentId: "env-devbox",
        projectId: "proj-1",
        tab: "board",
        hubVisible: true,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBe("/project-hub/env-devbox/proj-1/board");

      // Push Thread page over still-mounted ProjectHubWorkspace (workspace does NOT unmount).
      recordAgentNotificationPathname({
        workspacePathname: "/threads/env-devbox/thread-9",
        topRouteName: "Thread",
        topRouteIsOverlay: false,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBe("/threads/env-devbox/thread-9");
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(true);

      // Pop Back to ProjectHub: workspace effect does not rerun, yet Board remains active.
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ProjectHub",
        topRouteIsOverlay: false,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBe("/project-hub/env-devbox/proj-1/board");
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(true);
    } finally {
      clearVisibleProjectHubPane(owner);
    }
  });

  it("preserves mounted compact Thread pane state (hubVisible: false) across pushing a Thread route and popping Back", () => {
    const overviewAlert = responseWithData({
      kind: "project-hub-outbox",
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      deepLink: "/project-hub/env-devbox/proj-1/overview",
    }).notification as Parameters<typeof foregroundNotificationBehavior>[0];
    const owner = Symbol("workspace-compact-back");

    try {
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ProjectHub",
        topRouteIsOverlay: false,
      });
      setVisibleProjectHubPane(owner, {
        environmentId: "env-devbox",
        projectId: "proj-1",
        tab: "overview",
        hubVisible: false,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBeNull();

      // Push Thread route and pop Back without remounting ProjectHubWorkspace.
      recordAgentNotificationPathname({
        workspacePathname: "/threads/env-devbox/thread-11",
        topRouteName: "Thread",
        topRouteIsOverlay: false,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBe("/threads/env-devbox/thread-11");

      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ProjectHub",
        topRouteIsOverlay: false,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBeNull();
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(true);
    } finally {
      clearVisibleProjectHubPane(owner);
    }
  });

  it("does not suppress Project Hub Overview alerts while a fullscreen thread modal or overlay covers it, and restores suppression when closed", () => {
    const overviewAlert = responseWithData({
      kind: "project-hub-outbox",
      environmentId: "env-devbox",
      projectId: "proj-1",
      tab: "overview",
      deepLink: "/project-hub/env-devbox/proj-1/overview",
    }).notification as Parameters<typeof foregroundNotificationBehavior>[0];
    const fullscreenThreadAlert = responseWithData({
      environmentId: "env-devbox",
      threadId: "thread-fullscreen",
    }).notification as Parameters<typeof foregroundNotificationBehavior>[0];
    const owner = Symbol("workspace-fullscreen-modal");

    try {
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ProjectHub",
        topRouteIsOverlay: false,
        topRouteIsFullscreenModal: false,
      });
      setVisibleProjectHubPane(owner, {
        environmentId: "env-devbox",
        projectId: "proj-1",
        tab: "overview",
        hubVisible: true,
      });
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(false);

      // Open fullscreen thread modal over ProjectHub (workspacePathname stays ProjectHub).
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ThreadInspectorFullscreen",
        topRouteParams: {
          environmentId: "env-devbox",
          threadId: "thread-fullscreen",
        },
        topRouteIsOverlay: true,
        topRouteIsFullscreenModal: true,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBe("/threads/env-devbox/thread-fullscreen");
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(true);
      expect(
        foregroundNotificationBehavior(
          fullscreenThreadAlert,
          getAgentNotificationDeepLinkOnScreen(),
        ).shouldShowBanner,
      ).toBe(false);

      // Non-thread fullscreen modal over ProjectHub also leaves Overview alerts unsuppressed.
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "LinkedThreadFullscreen",
        topRouteIsOverlay: true,
        topRouteIsFullscreenModal: true,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBeNull();
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(true);

      // Close modal back to Overview -> suppression resumes cleanly.
      recordAgentNotificationPathname({
        workspacePathname: "/project-hub/env-devbox/proj-1/overview",
        topRouteName: "ProjectHub",
        topRouteIsOverlay: false,
        topRouteIsFullscreenModal: false,
      });
      expect(getAgentNotificationDeepLinkOnScreen()).toBe(
        "/project-hub/env-devbox/proj-1/overview",
      );
      expect(
        foregroundNotificationBehavior(overviewAlert, getAgentNotificationDeepLinkOnScreen())
          .shouldShowBanner,
      ).toBe(false);
    } finally {
      clearVisibleProjectHubPane(owner);
    }
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/thread");
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("opens the Hub and hands a button tap to its handler once, cold start included", async () => {
    const response = {
      actionIdentifier: "hub-choice-option-1",
      ...responseWithData({ deepLink: "/project-hub/env/proj/overview" }, "choice-push"),
    } as unknown as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    const onResponse = vi.fn();
    const handleResponse = (response: unknown) =>
      routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate, onResponse });

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse: () => Promise.resolve(),
      handleResponse,
    });
    // The live listener reports the same cold-start tap again.
    handleResponse(response);

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/project-hub/env/proj/overview");
    expect(onResponse).toHaveBeenCalledExactlyOnceWith(response);
    expect(navigate.mock.invocationCallOrder[0]).toBeLessThan(
      onResponse.mock.invocationCallOrder[0]!,
    );
  });

  it("discards malformed destination ids without leaving the response pending", async () => {
    const response = responseWithData({
      environmentId: "env",
      threadId: "\ud800",
    }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: (response) =>
        routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(clearLastResponse).toHaveBeenCalledOnce();
    expect(handledResponseIds.has("notification-1")).toBe(true);
  });

  it("does not navigate twice when the initial and listener responses refer to one notification", () => {
    const handledResponseIds = new Set<string>();
    const navigations: Array<string> = [];
    const response = responseWithData({
      environmentId: "env",
      threadId: "thread",
    });

    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });

    expect(navigations).toEqual(["/threads/env/thread"]);
  });
});
