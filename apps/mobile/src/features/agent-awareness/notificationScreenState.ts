import {
  encodeProjectHubDeepLink,
  encodeThreadDeepLink,
  projectHubDeepLinkOnScreen,
  threadDeepLinkOnScreen,
} from "./notificationPayload";

export interface VisibleProjectHubPane {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tab: "overview" | "threads" | "board" | "memory" | "artifacts";
  readonly hubVisible: boolean;
}

export interface AgentNotificationRouteTarget {
  readonly workspacePathname: string;
  readonly topRouteName?: string | undefined;
  readonly topRouteParams?: Readonly<Record<string, unknown>> | undefined;
  readonly topRouteIsOverlay?: boolean | undefined;
  readonly topRouteIsFullscreenModal?: boolean | undefined;
}

let routePathnameOnScreen = "";
// Keyed by workspace owner symbol so mounted ProjectHubWorkspace state survives push/pop
// and stacked workspaces without erasing live tab/pane selections until actual unmount.
const mountedProjectHubPanes = new Map<symbol, VisibleProjectHubPane>();

function parseProjectHubRouteTarget(
  pathname: string,
): { readonly environmentId: string; readonly projectId: string } | null {
  const normalized = projectHubDeepLinkOnScreen(pathname);
  if (!normalized) return null;
  const parts = normalized.split("/");
  if (parts.length !== 5) return null;
  try {
    return {
      environmentId: decodeURIComponent(parts[2] ?? ""),
      projectId: decodeURIComponent(parts[3] ?? ""),
    };
  } catch {
    return null;
  }
}

function findMountedProjectHubPane(
  environmentId: string,
  projectId: string,
): VisibleProjectHubPane | null {
  let matched: VisibleProjectHubPane | null = null;
  for (const pane of mountedProjectHubPanes.values()) {
    if (pane.environmentId === environmentId && pane.projectId === projectId) {
      matched = pane;
    }
  }
  return matched;
}

/** Resolves the effective foreground screen pathname, accounting for modals and overlays above the workspace. */
export function resolveAgentNotificationPathname(
  target: string | AgentNotificationRouteTarget,
): string {
  if (typeof target === "string") {
    return target;
  }

  const {
    workspacePathname,
    topRouteName,
    topRouteParams,
    topRouteIsOverlay,
    topRouteIsFullscreenModal,
  } = target;

  if (topRouteIsOverlay || topRouteIsFullscreenModal) {
    if (topRouteName === "ThreadInspectorFullscreen") {
      const environmentId = topRouteParams?.environmentId;
      const threadId = topRouteParams?.threadId;
      if (typeof environmentId === "string" && typeof threadId === "string") {
        return encodeThreadDeepLink({ environmentId, threadId }) ?? "";
      }
      return "";
    }
    if (topRouteIsFullscreenModal || projectHubDeepLinkOnScreen(workspacePathname) !== null) {
      return "";
    }
    return workspacePathname;
  }

  if (
    topRouteName !== undefined &&
    topRouteName !== "ProjectHub" &&
    projectHubDeepLinkOnScreen(workspacePathname) !== null
  ) {
    return "";
  }

  return workspacePathname;
}

/** Resolves the currently visible screen deep link for foreground notification suppression. */
export function getAgentNotificationDeepLinkOnScreen(): string | null {
  const threadOnScreen = threadDeepLinkOnScreen(routePathnameOnScreen);
  if (threadOnScreen !== null) {
    return threadOnScreen;
  }

  const routeHubTarget = parseProjectHubRouteTarget(routePathnameOnScreen);
  if (routeHubTarget === null) {
    return null;
  }

  const mountedPane = findMountedProjectHubPane(
    routeHubTarget.environmentId,
    routeHubTarget.projectId,
  );
  if (mountedPane === null || !mountedPane.hubVisible) {
    return null;
  }

  return encodeProjectHubDeepLink({
    environmentId: mountedPane.environmentId,
    projectId: mountedPane.projectId,
    tab: mountedPane.tab,
  });
}

/** Syncs the active visible Project Hub pane/tab so foreground suppression tracks in-screen tab switches. */
export function setVisibleProjectHubPane(owner: symbol, pane: VisibleProjectHubPane): void {
  mountedProjectHubPanes.delete(owner);
  mountedProjectHubPanes.set(owner, pane);
}

/** Clears visible Project Hub pane state when its owning workspace unmounts. */
export function clearVisibleProjectHubPane(owner: symbol): void {
  mountedProjectHubPanes.delete(owner);
}

/** Updates the active foreground route tracked for foreground notification suppression. */
export function recordAgentNotificationPathname(
  target: string | AgentNotificationRouteTarget,
): string | null {
  routePathnameOnScreen = resolveAgentNotificationPathname(target);
  return threadDeepLinkOnScreen(routePathnameOnScreen);
}
