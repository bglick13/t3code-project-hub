import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Yaml from "yaml";

import {
  buildSlackCreateAppUrl,
  isHumanSideChatterInBoundThread,
  MAX_SLACK_INBOUND_CHARS,
  normalizeSlackHandle,
  parseLinkCommand,
  resolveSlackRoute,
  SLACK_APP_MANIFEST_YAML,
  type SlackRoutableHub,
  unwrapSlackMrkdwn,
  validateInboundSlackEvent,
} from "./SlackRouting.ts";

const BOT_ID = "U01BOTUSER";
const WORKSPACE = {
  teamId: "T01TEAM",
  appId: "A01APP",
  botUserId: BOT_ID,
} as const;

const HUB_ALPHA: SlackRoutableHub = {
  projectId: ProjectId.make("project-alpha"),
  projectTitle: "Alpha",
  handle: "alpha",
  homeChannelId: "C01ALPHA",
};

const HUB_BETA: SlackRoutableHub = {
  projectId: ProjectId.make("project-beta"),
  projectTitle: "Beta",
  handle: "beta",
  homeChannelId: null,
};

describe("SlackRouting", () => {
  it("builds a valid pre-filled Create Slack App URL with Option C scopes, events, and writable DMs", () => {
    expect(SLACK_APP_MANIFEST_YAML).toContain("app_mentions:read");
    expect(SLACK_APP_MANIFEST_YAML).toContain("channels:history");
    expect(SLACK_APP_MANIFEST_YAML).toContain("groups:history");
    expect(SLACK_APP_MANIFEST_YAML).toContain("users:read");
    expect(SLACK_APP_MANIFEST_YAML).toContain("message.channels");
    expect(SLACK_APP_MANIFEST_YAML).toContain("message.groups");
    expect(SLACK_APP_MANIFEST_YAML).toContain("socket_mode_enabled: true");

    const parsed = Yaml.parse(SLACK_APP_MANIFEST_YAML) as {
      readonly features?: {
        readonly app_home?: {
          readonly home_tab_enabled?: boolean;
          readonly messages_tab_enabled?: boolean;
          readonly messages_tab_read_only_enabled?: boolean;
        };
      };
      readonly oauth_config?: {
        readonly scopes?: {
          readonly bot?: ReadonlyArray<string>;
        };
      };
      readonly settings?: {
        readonly interactivity?: {
          readonly is_enabled?: boolean;
        };
      };
    };
    expect(parsed.oauth_config?.scopes?.bot).toContain("users:read");
    expect(parsed.settings?.interactivity?.is_enabled).toBe(true);
    expect(parsed.features?.app_home).toEqual({
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });

    const url = buildSlackCreateAppUrl();
    expect(url).toMatch(/^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_yaml=/);
    const decodedYaml = decodeURIComponent(new URL(url).searchParams.get("manifest_yaml") ?? "");
    const decodedParsed = Yaml.parse(decodedYaml) as typeof parsed;
    expect(decodedParsed.oauth_config?.scopes?.bot).toContain("users:read");
    expect(decodedParsed.settings?.interactivity?.is_enabled).toBe(true);
    expect(decodedParsed.features?.app_home).toEqual({
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });
  });

  it("normalizes valid handles and rejects reserved commands", () => {
    expect(normalizeSlackHandle("  T3Code_App ")).toBe("t3code_app");
    expect(normalizeSlackHandle("help")).toBeNull();
    expect(normalizeSlackHandle("hubs")).toBeNull();
    expect(normalizeSlackHandle("home")).toBeNull();
    expect(normalizeSlackHandle("link")).toBeNull();
    expect(normalizeSlackHandle("bad handle!")).toBeNull();
  });

  it("unwraps Slack mrkdwn links, decodes entities, and caps at 4,000 chars", () => {
    const raw =
      "Check <https://example.com/pr/42|PR #42> &amp; <https://docs.example.com> &lt;ok&gt; in <#C01ENG|eng>";
    expect(unwrapSlackMrkdwn(raw)).toBe(
      "Check [PR #42](https://example.com/pr/42) & https://docs.example.com <ok> in #eng",
    );

    const oversized = "a".repeat(MAX_SLACK_INBOUND_CHARS + 500);
    const capped = unwrapSlackMrkdwn(oversized);
    expect(capped.length).toBeLessThanOrEqual(MAX_SLACK_INBOUND_CHARS);
    expect(capped).toContain("[truncated]");
  });

  it("detects human-to-human side-chatter in bound threads without blocking bot mentions", () => {
    expect(isHumanSideChatterInBoundThread("<@U01ALICE> what do you think?", BOT_ID)).toBe(true);
    expect(
      isHumanSideChatterInBoundThread(`<@U01ALICE> loop in <@${BOT_ID}> on this`, BOT_ID),
    ).toBe(false);
    expect(isHumanSideChatterInBoundThread(`<@${BOT_ID}> follow up please`, BOT_ID)).toBe(false);
    expect(isHumanSideChatterInBoundThread("Looks good, ship it", BOT_ID)).toBe(false);
  });

  it("parses DM link commands case-insensitively", () => {
    expect(parseLinkCommand("link abcd-1234", BOT_ID)).toBe("ABCD-1234");
    expect(parseLinkCommand(`<@${BOT_ID}> LINK xy99-zz11`, BOT_ID)).toBe("XY99-ZZ11");
    expect(parseLinkCommand("hello there", BOT_ID)).toBeNull();
  });

  it("fails closed on invalid team, app, bot, self-echo, subtype, and Slack Connect events", () => {
    const base = {
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event: {
        type: "app_mention",
        user: "U01ALICE",
        channel: "C01ALPHA",
        ts: "1733659200.000100",
        text: `<@${BOT_ID}> hello`,
      },
    };
    expect(validateInboundSlackEvent(base, WORKSPACE).ok).toBe(true);
    expect(validateInboundSlackEvent({ ...base, team_id: "T99OTHER" }, WORKSPACE)).toEqual({
      ok: false,
      reason: "team_mismatch",
    });
    expect(validateInboundSlackEvent({ ...base, api_app_id: "A99OTHER" }, WORKSPACE)).toEqual({
      ok: false,
      reason: "app_mismatch",
    });
    expect(
      validateInboundSlackEvent({ ...base, event: { ...base.event, bot_id: "B01BOT" } }, WORKSPACE),
    ).toEqual({ ok: false, reason: "bot_message" });
    expect(
      validateInboundSlackEvent({ ...base, event: { ...base.event, user: BOT_ID } }, WORKSPACE),
    ).toEqual({ ok: false, reason: "self_echo" });
    expect(
      validateInboundSlackEvent(
        { ...base, event: { ...base.event, subtype: "message_changed" } },
        WORKSPACE,
      ),
    ).toEqual({ ok: false, reason: "unsupported_subtype" });
    expect(
      validateInboundSlackEvent(
        { ...base, event: { ...base.event, user_team: "T99EXT" } },
        WORKSPACE,
      ),
    ).toEqual({ ok: false, reason: "external_user_team" });
    expect(
      validateInboundSlackEvent(
        { ...base, event: { ...base.event, is_ext_shared_channel: true } },
        WORKSPACE,
      ),
    ).toEqual({ ok: false, reason: "external_shared_channel" });
  });

  it.each([
    {
      name: "operator command: help",
      rawText: `<@${BOT_ID}> help`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "help" },
    },
    {
      name: "operator command: hubs",
      rawText: `<@${BOT_ID}> hubs`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "hubs" },
    },
    {
      name: "operator command: home <handle>",
      rawText: `<@${BOT_ID}> home Beta`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "home_set", handle: "beta" },
    },
    {
      name: "operator command: home off",
      rawText: `<@${BOT_ID}> home off`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "home_off" },
    },
    {
      name: "precedence (1): bound thread routes tag-free follow-ups",
      rawText: "run the migration tests next",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "run the migration tests next",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): bound thread routes everyday Word: prefixes to the bound Hub",
      rawText: "Also: add tests for the edge case",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "Also: add tests for the edge case",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): bound thread strips own <handle>: prefix when repeated",
      rawText: "beta: re-run CI",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "re-run CI",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): conflicting explicit alias in bound thread errors cleanly",
      rawText: `<@${BOT_ID}> alpha: switch over`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "bound_thread_conflict",
        boundProjectId: HUB_BETA.projectId,
        boundHandle: "beta",
        requestedHandle: "alpha",
      },
    },
    {
      name: "precedence (2a): explicit <handle>: routes and strips handle",
      rawText: `<@${BOT_ID}> BETA: check nightly build`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "check nightly build",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "precedence (2a): typo with trailing colon errors instead of falling through to channel home",
      rawText: `<@${BOT_ID}> betaa: check nightly build`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "unknown_handle",
        requestedHandle: "betaa",
        enabledHubs: [HUB_ALPHA, HUB_BETA],
      },
    },
    {
      name: "precedence (2b): bare handle prefix routes case-insensitively",
      rawText: `<@${BOT_ID}> beta check CI`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "check CI",
        matchedBy: "explicit_handle",
      },
    },
    {
      name: "precedence (3): channel home default routes when no explicit handle is given",
      rawText: `<@${BOT_ID}> check https://example.com/status`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_ALPHA.projectId,
        handle: "alpha",
        body: "check https://example.com/status",
        matchedBy: "channel_home",
      },
    },
    {
      name: "precedence (4): single enabled Hub in DM routes automatically",
      rawText: "what is on the board today?",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_ALPHA],
      expected: {
        kind: "route",
        projectId: HUB_ALPHA.projectId,
        handle: "alpha",
        body: "what is on the board today?",
        matchedBy: "single_dm_hub",
      },
    },
    {
      name: "precedence (5): multiple enabled Hubs in DM without handle returns stateless hint",
      rawText: "what is on the board today?",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "ambiguous",
        enabledHubs: [HUB_ALPHA, HUB_BETA],
      },
    },
  ])("resolveSlackRoute: $name", ({ rawText, channelId, isDm, boundProjectId, hubs, expected }) => {
    expect(
      resolveSlackRoute({
        rawText,
        botUserId: BOT_ID,
        channelId,
        isDm,
        boundProjectId,
        enabledHubs: hubs,
      }),
    ).toEqual(expected);
  });
});
