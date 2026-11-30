import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  clipRelayHeadline,
  RelayAgentActivityPublishRequest,
  RelayAgentActivityState,
  RelayDeviceRegistrationRequest,
  relayChoiceNotificationBody,
} from "./relay.ts";

const decodeDevice = Schema.decodeUnknownExit(RelayDeviceRegistrationRequest);
const device = {
  deviceId: "device",
  label: "Phone",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

describe("mobile device platforms", () => {
  it("rejects missing platform versions and Apple activity tokens on Android", () => {
    expect(decodeDevice({ ...device, platform: "ios" })._tag).toBe("Failure");
    expect(decodeDevice({ ...device, platform: "android" })._tag).toBe("Failure");
    expect(
      decodeDevice({
        ...device,
        platform: "android",
        androidApiLevel: 36,
        pushToStartToken: "apple-token",
      })._tag,
    ).toBe("Failure");
  });
});

const decodeStateExit = Schema.decodeUnknownExit(RelayAgentActivityState);
const decodeState = Schema.decodeUnknownSync(RelayAgentActivityState);
// A relay deployed before actions existed decodes with these.
const {
  actions: _actions,
  actionTarget: _actionTarget,
  ...legacyFields
} = RelayAgentActivityState.fields;
const LegacyState = Schema.Struct(legacyFields);
const decodeLegacyState = Schema.decodeUnknownSync(LegacyState);
const decodeLegacyRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    ...RelayAgentActivityPublishRequest.fields,
    state: Schema.NullOr(LegacyState),
  }),
);

describe("agent activity actions", () => {
  const plain = {
    environmentId: "env",
    threadId: "thread",
    projectTitle: "Project",
    threadTitle: "Coordinator · Project",
    phase: "waiting_for_input",
    headline: "Ship it?",
    modelTitle: "model",
    updatedAt: "2026-11-30T00:00:00.000Z",
    deepLink: "/project-hub/env/project/overview",
  };
  const withActions = {
    ...plain,
    actions: [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ],
    actionTarget: { projectId: "project", outboxId: "outbox-1", revision: 0 },
  };

  it("decodes rows from servers that predate actions", () => {
    expect(decodeState(plain)).toEqual(plain);
  });

  it("accepts two to four actions only", () => {
    expect(decodeState(withActions)).toEqual(withActions);
    for (const count of [1, 5]) {
      const actions = Array.from({ length: count }, (_, index) => ({
        id: `x${index}`,
        label: "X",
      }));
      expect(decodeStateExit({ ...withActions, actions })._tag).toBe("Failure");
    }
  });

  it("still verifies on a relay that predates actions", () => {
    // The relay compares the signed proof's state with the request's, each decoded on its side.
    const request = decodeLegacyRequest({ state: withActions, proof: "jwt" });
    expect(request.state).toEqual(plain);
    expect(decodeLegacyState(withActions)).toEqual(request.state);
  });
});

describe("relayChoiceNotificationBody", () => {
  it("letters each option under the headline, shortening long text", () => {
    expect(relayChoiceNotificationBody("Ship it?", ["Yes", "No"])).toBe("Ship it?\nA. Yes\nB. No");
    const body = relayChoiceNotificationBody(clipRelayHeadline("Q".repeat(300), ""), [
      `1${"x".repeat(199)}`,
      "No",
    ]);
    expect(body?.split("\n").map((line) => line.length)).toEqual([120, 63, 5]);
  });

  it("keeps each option on its own line, so a label cannot pass for another letter", () => {
    expect(relayChoiceNotificationBody("Ship\nit?", ["Yes\nB. Delete prod", "No\r\n"])).toBe(
      "Ship it?\nA. Yes B. Delete prod\nB. No",
    );
  });

  it("refuses options that read the same once shortened, and counts it cannot letter", () => {
    const prefix = "Deploy the release candidate after the migration finishes to ";
    expect(relayChoiceNotificationBody("Where?", [`${prefix}production`, `${prefix}staging`])).toBe(
      null,
    );
    expect(relayChoiceNotificationBody("Pick", ["only"])).toBeNull();
    expect(relayChoiceNotificationBody("Pick", ["a", "b", "c", "d", "e"])).toBeNull();
  });
});
