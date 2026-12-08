import type { ProjectId } from "@t3tools/contracts";

import { truncateWithMarker } from "../projectHubUtils.ts";

export const MAX_SLACK_INBOUND_CHARS = 4000;

export const SLACK_APP_MANIFEST_YAML = `display_information:
  name: B3 Project Hub
  description: Bridge Slack mentions and DMs to B3 Project Hub Coordinators
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: B3 Hub
    always_online: true
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - im:history
      - reactions:write
      - channels:history
      - groups:history
      - users:read
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
      - message.channels
      - message.groups
  interactivity:
    is_enabled: false
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
`;

export function buildSlackCreateAppUrl(manifestYaml: string = SLACK_APP_MANIFEST_YAML): string {
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(manifestYaml)}`;
}

const SLACK_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SLACK_USER_ID_PATTERN = /^U[A-Z0-9]{6,24}$/;
const SLACK_CHANNEL_ID_PATTERN = /^[CDG][A-Z0-9]{6,24}$/;

const RESERVED_SLACK_HANDLES: ReadonlySet<string> = new Set(["help", "hubs", "home", "link"]);

const CONVERSATIONAL_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "are",
  "can",
  "check",
  "could",
  "did",
  "do",
  "does",
  "fix",
  "get",
  "hello",
  "hey",
  "hi",
  "how",
  "i",
  "is",
  "it",
  "just",
  "let",
  "list",
  "make",
  "no",
  "ok",
  "okay",
  "ping",
  "please",
  "pls",
  "run",
  "show",
  "status",
  "sure",
  "test",
  "thank",
  "thanks",
  "that",
  "the",
  "this",
  "update",
  "wait",
  "we",
  "what",
  "when",
  "where",
  "who",
  "why",
  "would",
  "yes",
  "yo",
  "you",
]);

export function normalizeSlackHandle(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (!SLACK_HANDLE_PATTERN.test(normalized)) return null;
  if (RESERVED_SLACK_HANDLES.has(normalized)) return null;
  return normalized;
}

export function isValidSlackUserId(raw: string): boolean {
  return SLACK_USER_ID_PATTERN.test(raw.trim());
}

export function isValidSlackChannelId(raw: string): boolean {
  return SLACK_CHANNEL_ID_PATTERN.test(raw.trim());
}

export function extractAppIdFromAppToken(appToken: string): string | null {
  const match = /^xapp-\d+-([A-Z0-9]+)-/i.exec(appToken.trim());
  return match?.[1] ? match[1].toUpperCase() : null;
}

export function maskTokenLast4(token: string | null | undefined): string | null {
  if (token === null || token === undefined) return null;
  const trimmed = token.trim();
  if (trimmed.length < 4) return null;
  return trimmed.slice(-4);
}

export function unwrapSlackMrkdwn(raw: string): string {
  // Unwrap Slack's <url|label>, <url>, and <mailto:addr|label> link tokens before decoding entities.
  const unwrapped = raw
    .replaceAll(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, "[$2]($1)")
    .replaceAll(/<(https?:\/\/[^|>\s]+)>/g, "$1")
    .replaceAll(/<mailto:([^|>\s]+)\|([^>]+)>/gi, "$2")
    .replaceAll(/<mailto:([^|>\s]+)>/gi, "$1")
    .replaceAll(/<#([CDG][A-Z0-9]+)\|([^>]+)>/g, "#$2")
    .replaceAll(/<#([CDG][A-Z0-9]+)>/g, "#$1")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
  return truncateWithMarker(unwrapped, MAX_SLACK_INBOUND_CHARS).text;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLeadingBotMention(
  rawText: string,
  botUserId: string,
): { readonly stripped: string; readonly mentionedBot: boolean } {
  const escapedId = escapeRegExp(botUserId);
  const mentionAnywhere = new RegExp(`<@${escapedId}(?:\\|[^>]*)?>`, "u");
  const mentionedBot = mentionAnywhere.test(rawText);
  const leadingMention = new RegExp(`^\\s*<@${escapedId}(?:\\|[^>]*)?>\\s*[:,]?\\s*`, "u");
  const stripped = rawText.replace(leadingMention, "").trim();
  return { stripped, mentionedBot };
}

/**
 * Inside a bound channel thread, a message directed at another human (`<@U_OTHER> ...`) that does
 * not mention the bot is treated as human-to-human side-chatter and ignored.
 */
export function isHumanSideChatterInBoundThread(rawText: string, botUserId: string): boolean {
  const trimmed = rawText.trimStart();
  const leadingUser = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/u.exec(trimmed);
  if (leadingUser === null) return false;
  const targetUserId = leadingUser[1];
  if (targetUserId === undefined || targetUserId === botUserId) return false;
  const { mentionedBot } = stripLeadingBotMention(rawText, botUserId);
  return !mentionedBot;
}

export function parseLinkCommand(rawText: string, botUserId: string): string | null {
  const { stripped } = stripLeadingBotMention(rawText, botUserId);
  const match = /^link\s+([A-Za-z0-9-]+)$/i.exec(stripped);
  return match?.[1] ? match[1].toUpperCase() : null;
}

export interface SlackEventsApiEnvelope {
  readonly team_id?: string | undefined;
  readonly api_app_id?: string | undefined;
  readonly event_id?: string | undefined;
  readonly is_ext_shared_channel?: boolean | undefined;
  readonly event?:
    | {
        readonly type?: string | undefined;
        readonly subtype?: string | undefined;
        readonly user?: string | undefined;
        readonly bot_id?: string | undefined;
        readonly bot_profile?: unknown;
        readonly text?: string | undefined;
        readonly channel?: string | undefined;
        readonly channel_type?: string | undefined;
        readonly ts?: string | undefined;
        readonly thread_ts?: string | undefined;
        readonly team?: string | undefined;
        readonly user_team?: string | undefined;
        readonly source_team?: string | undefined;
        readonly is_ext_shared_channel?: boolean | undefined;
      }
    | undefined;
}

export interface PinnedSlackWorkspaceIdentity {
  readonly teamId: string;
  readonly appId: string;
  readonly botUserId: string;
}

export interface ValidatedSlackInboundEvent {
  readonly eventType: "app_mention" | "message";
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
  readonly channelType: string;
  readonly isDm: boolean;
  readonly userId: string;
  readonly ts: string;
  readonly threadTs: string;
  readonly rawText: string;
}

export type SlackInboundValidationResult =
  | { readonly ok: true; readonly event: ValidatedSlackInboundEvent }
  | { readonly ok: false; readonly reason: string };

export function validateInboundSlackEvent(
  envelope: SlackEventsApiEnvelope,
  workspace: PinnedSlackWorkspaceIdentity,
): SlackInboundValidationResult {
  if (envelope.team_id !== workspace.teamId) {
    return { ok: false, reason: "team_mismatch" };
  }
  if (
    workspace.appId.length > 0 &&
    envelope.api_app_id !== undefined &&
    envelope.api_app_id !== workspace.appId
  ) {
    return { ok: false, reason: "app_mismatch" };
  }
  if (envelope.is_ext_shared_channel === true) {
    return { ok: false, reason: "external_shared_channel" };
  }
  const event = envelope.event;
  if (event === undefined) {
    return { ok: false, reason: "missing_event" };
  }
  if (event.type !== "app_mention" && event.type !== "message") {
    return { ok: false, reason: "unsupported_event_type" };
  }
  if (event.subtype !== undefined && event.subtype !== "") {
    return { ok: false, reason: "unsupported_subtype" };
  }
  if (
    (typeof event.bot_id === "string" && event.bot_id.length > 0) ||
    event.bot_profile !== undefined
  ) {
    return { ok: false, reason: "bot_message" };
  }
  if (typeof event.user !== "string" || event.user.length === 0) {
    return { ok: false, reason: "missing_user" };
  }
  if (event.user === workspace.botUserId) {
    return { ok: false, reason: "self_echo" };
  }
  if (event.is_ext_shared_channel === true) {
    return { ok: false, reason: "external_shared_channel" };
  }
  if (event.user_team !== undefined && event.user_team !== workspace.teamId) {
    return { ok: false, reason: "external_user_team" };
  }
  if (event.source_team !== undefined && event.source_team !== workspace.teamId) {
    return { ok: false, reason: "external_source_team" };
  }
  if (event.team !== undefined && event.team !== workspace.teamId) {
    return { ok: false, reason: "external_event_team" };
  }
  if (typeof event.channel !== "string" || event.channel.length === 0) {
    return { ok: false, reason: "missing_channel" };
  }
  if (typeof event.ts !== "string" || event.ts.length === 0) {
    return { ok: false, reason: "missing_ts" };
  }
  const channelType = event.channel_type ?? (event.channel.startsWith("D") ? "im" : "channel");
  const isDm = channelType === "im" || event.channel.startsWith("D");
  const threadTs =
    typeof event.thread_ts === "string" && event.thread_ts.length > 0 ? event.thread_ts : event.ts;

  return {
    ok: true,
    event: {
      eventType: event.type,
      teamId: workspace.teamId,
      appId: workspace.appId,
      channelId: event.channel,
      channelType,
      isDm,
      userId: event.user,
      ts: event.ts,
      threadTs,
      rawText: typeof event.text === "string" ? event.text : "",
    },
  };
}

export interface SlackRoutableHub {
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly handle: string | null;
  readonly homeChannelId: string | null;
}

export type SlackRouteDecision =
  | { readonly kind: "command"; readonly command: "help" | "hubs" | "home_off" | "home_show" }
  | { readonly kind: "command"; readonly command: "home_set"; readonly handle: string }
  | { readonly kind: "command"; readonly command: "link"; readonly code: string }
  | {
      readonly kind: "route";
      readonly projectId: ProjectId;
      readonly handle: string | null;
      readonly body: string;
      readonly matchedBy:
        | "bound_thread"
        | "explicit_colon"
        | "explicit_handle"
        | "channel_home"
        | "single_dm_hub";
    }
  | {
      readonly kind: "bound_thread_conflict";
      readonly boundProjectId: ProjectId;
      readonly boundHandle: string | null;
      readonly requestedHandle: string;
    }
  | {
      readonly kind: "bound_hub_disabled";
      readonly boundProjectId: ProjectId;
    }
  | {
      readonly kind: "unknown_handle";
      readonly requestedHandle: string;
      readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
    }
  | {
      readonly kind: "empty_message";
      readonly projectId: ProjectId;
      readonly handle: string | null;
    }
  | {
      readonly kind: "ambiguous";
      readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
    };

export function resolveSlackRoute(input: {
  readonly rawText: string;
  readonly botUserId: string;
  readonly channelId: string;
  readonly isDm: boolean;
  readonly boundProjectId: ProjectId | null;
  readonly enabledHubs: ReadonlyArray<SlackRoutableHub>;
}): SlackRouteDecision {
  const { stripped } = stripLeadingBotMention(input.rawText, input.botUserId);

  if (/^help$/i.test(stripped)) {
    return { kind: "command", command: "help" };
  }
  if (/^hubs$/i.test(stripped)) {
    return { kind: "command", command: "hubs" };
  }
  if (/^home\s+off$/i.test(stripped)) {
    return { kind: "command", command: "home_off" };
  }
  const homeSetMatch = /^home\s+([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})$/i.exec(stripped);
  if (homeSetMatch?.[1] !== undefined) {
    return { kind: "command", command: "home_set", handle: homeSetMatch[1].toLowerCase() };
  }
  if (/^home$/i.test(stripped)) {
    return { kind: "command", command: "home_show" };
  }
  const linkMatch = /^link\s+([A-Za-z0-9-]+)$/i.exec(stripped);
  if (linkMatch?.[1] !== undefined) {
    return { kind: "command", command: "link", code: linkMatch[1].toUpperCase() };
  }

  // Explicit `<alias>:` requires whitespace or end-of-string after `:` so URLs like `https://...` don't match.
  const explicitColonMatch = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,31}):(?:\s+([\s\S]*)|$)/.exec(stripped);
  const explicitColonHandle = explicitColonMatch?.[1]?.toLowerCase() ?? null;
  const explicitColonBody = explicitColonMatch?.[2] ?? "";

  // Precedence (1): Bound thread -> pinned project_id.
  if (input.boundProjectId !== null) {
    const boundHub = input.enabledHubs.find((hub) => hub.projectId === input.boundProjectId);
    if (boundHub === undefined) {
      return { kind: "bound_hub_disabled", boundProjectId: input.boundProjectId };
    }
    if (explicitColonHandle !== null) {
      if (boundHub.handle !== null && explicitColonHandle === boundHub.handle) {
        const body = unwrapSlackMrkdwn(explicitColonBody);
        if (body.length === 0) {
          return { kind: "empty_message", projectId: boundHub.projectId, handle: boundHub.handle };
        }
        return {
          kind: "route",
          projectId: boundHub.projectId,
          handle: boundHub.handle,
          body,
          matchedBy: "bound_thread",
        };
      }
      // Only treat `<word>:` as a conflict in a bound thread if `<word>` matches another enabled Hub;
      // everyday prefixes like "Also: ...", "FYI: ...", or "Note: ..." route normally to the bound Hub.
      const conflictingHub = input.enabledHubs.find(
        (hub) => hub.projectId !== boundHub.projectId && hub.handle === explicitColonHandle,
      );
      if (conflictingHub !== undefined) {
        return {
          kind: "bound_thread_conflict",
          boundProjectId: boundHub.projectId,
          boundHandle: boundHub.handle,
          requestedHandle: explicitColonHandle,
        };
      }
    }
    const body = unwrapSlackMrkdwn(stripped);
    if (body.length === 0) {
      return { kind: "empty_message", projectId: boundHub.projectId, handle: boundHub.handle };
    }
    return {
      kind: "route",
      projectId: boundHub.projectId,
      handle: boundHub.handle,
      body,
      matchedBy: "bound_thread",
    };
  }

  // Precedence (2a): Explicit `<handle>:` (trailing colon forces explicit alias match; typos error cleanly).
  if (explicitColonHandle !== null) {
    const matched = input.enabledHubs.find((hub) => hub.handle === explicitColonHandle);
    if (matched === undefined) {
      return {
        kind: "unknown_handle",
        requestedHandle: explicitColonHandle,
        enabledHubs: input.enabledHubs,
      };
    }
    const body = unwrapSlackMrkdwn(explicitColonBody);
    if (body.length === 0) {
      return { kind: "empty_message", projectId: matched.projectId, handle: matched.handle };
    }
    return {
      kind: "route",
      projectId: matched.projectId,
      handle: matched.handle,
      body,
      matchedBy: "explicit_colon",
    };
  }

  // Precedence (2b): Explicit bare `<handle>` prefix (exact case-insensitive match, excluding reserved & stopwords).
  const bareHandleMatch = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})(?:\s+([\s\S]*)|$)/.exec(stripped);
  if (bareHandleMatch?.[1] !== undefined) {
    const candidate = bareHandleMatch[1].toLowerCase();
    if (!RESERVED_SLACK_HANDLES.has(candidate) && !CONVERSATIONAL_STOPWORDS.has(candidate)) {
      const matched = input.enabledHubs.find((hub) => hub.handle === candidate);
      if (matched !== undefined) {
        const body = unwrapSlackMrkdwn(bareHandleMatch[2] ?? "");
        if (body.length === 0) {
          return { kind: "empty_message", projectId: matched.projectId, handle: matched.handle };
        }
        return {
          kind: "route",
          projectId: matched.projectId,
          handle: matched.handle,
          body,
          matchedBy: "explicit_handle",
        };
      }
    }
  }

  // Precedence (3): Channel default (`home`).
  const channelHomeHub = input.enabledHubs.find((hub) => hub.homeChannelId === input.channelId);
  if (channelHomeHub !== undefined) {
    const body = unwrapSlackMrkdwn(stripped);
    if (body.length === 0) {
      return {
        kind: "empty_message",
        projectId: channelHomeHub.projectId,
        handle: channelHomeHub.handle,
      };
    }
    return {
      kind: "route",
      projectId: channelHomeHub.projectId,
      handle: channelHomeHub.handle,
      body,
      matchedBy: "channel_home",
    };
  }

  // Precedence (4): Single enabled Hub in DM.
  if (input.isDm && input.enabledHubs.length === 1) {
    const onlyHub = input.enabledHubs[0]!;
    const body = unwrapSlackMrkdwn(stripped);
    if (body.length === 0) {
      return { kind: "empty_message", projectId: onlyHub.projectId, handle: onlyHub.handle };
    }
    return {
      kind: "route",
      projectId: onlyHub.projectId,
      handle: onlyHub.handle,
      body,
      matchedBy: "single_dm_hub",
    };
  }

  // Precedence (5): Stateless threaded hint listing enabled handles.
  return {
    kind: "ambiguous",
    enabledHubs: input.enabledHubs,
  };
}
