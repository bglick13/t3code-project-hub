import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
// The environment variable shape builds released before secret references decode.

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.

describe("agentFeedback defaults", () => {
  it("defaults to auto when unset while preserving explicit off and on-request modes", () => {
    expect(DEFAULT_SERVER_SETTINGS.agentFeedback).toEqual({ mode: "auto" });
    expect(decodeServerSettings({}).agentFeedback).toEqual({ mode: "auto" });
    expect(decodeServerSettings({ agentFeedback: {} }).agentFeedback).toEqual({ mode: "auto" });
    expect(decodeServerSettings({ agentFeedback: { mode: "off" } }).agentFeedback).toEqual({
      mode: "off",
    });
    expect(decodeServerSettings({ agentFeedback: { mode: "on-request" } }).agentFeedback).toEqual({
      mode: "on-request",
    });
  });
});
