const PROJECT_HUB_TABS: ReadonlySet<string> = new Set(["overview", "board", "memory", "artifacts"]);

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

export function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

export function encodeProjectHubDeepLink(input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tab?: string | undefined;
}): string | null {
  if (input.environmentId.length === 0 || input.projectId.length === 0) {
    return null;
  }
  const tab = input.tab ?? "overview";
  if (!PROJECT_HUB_TABS.has(tab)) {
    return null;
  }
  try {
    return `/project-hub/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.projectId)}/${tab}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

function normalizeProjectHubDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if ((parts.length !== 4 && parts.length !== 5) || parts[0] !== "" || parts[1] !== "project-hub") {
    return null;
  }

  try {
    return encodeProjectHubDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      projectId: decodeURIComponent(parts[3] ?? ""),
      tab: parts[4] ?? "overview",
    });
  } catch {
    return null;
  }
}

export function threadDeepLinkOnScreen(pathname: string): string | null {
  const cleanPathname = pathname.split(/[?#]/)[0] ?? "";
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(cleanPathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return `/threads/${match[1]}/${match[2]}`;
}

export function projectHubDeepLinkOnScreen(pathname: string): string | null {
  const cleanPathname = pathname.split(/[?#]/)[0] ?? "";
  const match = /^\/project-hub\/([^/]+)\/([^/]+)(?:\/([^/]+))?(?:\/|$)/.exec(cleanPathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const tab = match[3] ?? "overview";
  if (!PROJECT_HUB_TABS.has(tab)) {
    return null;
  }
  return `/project-hub/${match[1]}/${match[2]}/${tab}`;
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink =
      normalizeThreadDeepLink(deepLink) ?? normalizeProjectHubDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const projectId = data?.projectId;
  const threadId = data?.threadId;
  if (
    typeof environmentId === "string" &&
    typeof projectId === "string" &&
    (data?.kind === "project-hub-outbox" || typeof threadId !== "string")
  ) {
    return encodeProjectHubDeepLink({
      environmentId,
      projectId,
      tab: typeof data?.tab === "string" ? data.tab : "overview",
    });
  }

  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
  /** Acts on the tapped button, after the navigation; runs once per response like it. */
  readonly onResponse?: (response: unknown) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
  input.onResponse?.(input.response);
}
