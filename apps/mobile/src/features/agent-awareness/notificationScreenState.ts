import {
  encodeProjectHubDeepLink,
  projectHubDeepLinkOnScreen,
  threadDeepLinkOnScreen,
} from "./notificationPayload";

export interface VisibleProjectHubPane {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tab: "overview" | "board" | "memory" | "artifacts";
  readonly hubVisible: boolean;
}

let routePathnameOnScreen = "";
let visibleProjectHubOwner: symbol | null = null;
// `undefined` = workspace not yet mounted on this route; `null` = workspace explicitly unmounted.
let visibleProjectHubPane: VisibleProjectHubPane | null | undefined = undefined;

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

  if (visibleProjectHubPane === null) {
    return null;
  }
  if (
    visibleProjectHubPane !== undefined &&
    visibleProjectHubPane.environmentId === routeHubTarget.environmentId &&
    visibleProjectHubPane.projectId === routeHubTarget.projectId
  ) {
    if (!visibleProjectHubPane.hubVisible) {
      return null;
    }
    return encodeProjectHubDeepLink({
      environmentId: visibleProjectHubPane.environmentId,
      projectId: visibleProjectHubPane.projectId,
      tab: visibleProjectHubPane.tab,
    });
  }

  return projectHubDeepLinkOnScreen(routePathnameOnScreen);
}

/** Syncs the active visible Project Hub pane/tab so foreground suppression tracks in-screen tab switches. */
export function setVisibleProjectHubPane(owner: symbol, pane: VisibleProjectHubPane): void {
  visibleProjectHubOwner = owner;
  visibleProjectHubPane = pane;
}

/** Clears visible Project Hub pane state when its owning workspace unmounts. */
export function clearVisibleProjectHubPane(owner: symbol): void {
  if (visibleProjectHubOwner !== owner) return;
  visibleProjectHubOwner = null;
  visibleProjectHubPane = null;
}

/** Updates the active workspace route pathname tracked for foreground notification suppression. */
export function recordAgentNotificationPathname(pathname: string): string | null {
  const prevTarget = parseProjectHubRouteTarget(routePathnameOnScreen);
  const nextTarget = parseProjectHubRouteTarget(pathname);
  routePathnameOnScreen = pathname;

  if (
    nextTarget === null ||
    prevTarget === null ||
    prevTarget.environmentId !== nextTarget.environmentId ||
    prevTarget.projectId !== nextTarget.projectId
  ) {
    if (
      visibleProjectHubPane === null ||
      (visibleProjectHubPane !== undefined &&
        (nextTarget === null ||
          visibleProjectHubPane.environmentId !== nextTarget.environmentId ||
          visibleProjectHubPane.projectId !== nextTarget.projectId))
    ) {
      visibleProjectHubOwner = null;
      visibleProjectHubPane = undefined;
    }
  }

  return threadDeepLinkOnScreen(pathname);
}
