import { describe, expect, it } from "vite-plus/test";

import {
  FORK_RELEASE_REPOSITORY,
  relayNoticeText,
  shouldShowHubServerSwitchNotice,
} from "./forkNotice.ts";

const T3_NOTICE =
  "Uses the T3 Connect relay run by T3 Tools, Inc. B3 Project Hub is not affiliated with T3 Tools.";

describe("relayNoticeText", () => {
  it.each(["https://relay.t3.codes", "https://RELAY.t3.codes.:8443", "https://t3.codes"])(
    "names T3 Connect for T3's relay %s",
    (relayUrl) => {
      expect(relayNoticeText(relayUrl)).toBe(T3_NOTICE);
    },
  );

  it("names the host of a self-hosted relay and keeps the disclaimer", () => {
    expect(relayNoticeText("https://relay.b3hub.dev")).toBe(
      "Uses a self-hosted relay (relay.b3hub.dev). B3 Project Hub is not affiliated with T3 Tools.",
    );
    expect(relayNoticeText("https://relay.example.test:8443")).toBe(
      "Uses a self-hosted relay (relay.example.test:8443). B3 Project Hub is not affiliated with T3 Tools.",
    );
  });

  it("does not treat a lookalike domain as T3's", () => {
    expect(relayNoticeText("https://relay.t3.codes.example.test")).toContain("self-hosted relay");
    expect(relayNoticeText("https://nott3.codes")).toContain("self-hosted relay");
  });

  it.each([null, undefined, "", "not a url"])("says nothing without a relay (%s)", (relayUrl) => {
    expect(relayNoticeText(relayUrl)).toBeNull();
  });
});

describe("shouldShowHubServerSwitchNotice", () => {
  const standaloneLinuxDevbox = {
    environment: {
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.1.10",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "remote-reachable" as const,
      bootstrapMethods: ["one-time-token" as const],
    },
  };

  it("shows the switch command for standalone Linux and macOS hosts without Project Hub", () => {
    expect(shouldShowHubServerSwitchNotice(standaloneLinuxDevbox)).toBe(true);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          platform: { os: "darwin", arch: "arm64" },
          releaseRepository: "pingdotgg/t3code",
          capabilities: {
            repositoryIdentity: true,
            serverSelfUpdate: "boot-service",
            projectHub: false,
          },
        },
      }),
    ).toBe(true);
  });

  it("hides the switch command for Hub builds and legacy Hub builds identified by provenance or version", () => {
    expect(shouldShowHubServerSwitchNotice(null)).toBe(false);
    expect(shouldShowHubServerSwitchNotice(undefined)).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          capabilities: { repositoryIdentity: true, projectHub: true },
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          capabilities: { repositoryIdentity: true, projectHubFederation: true },
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          releaseRepository: FORK_RELEASE_REPOSITORY,
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          releaseRepository: FORK_RELEASE_REPOSITORY.toUpperCase(),
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          releaseRepository: "bglick13/t3code-project-hub",
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          serverVersion: "0.1.10-hub.1",
        },
      }),
    ).toBe(false);
  });

  it("excludes desktop-managed, local Electron desktop, and non-POSIX hosts", () => {
    expect(
      shouldShowHubServerSwitchNotice(standaloneLinuxDevbox, { isLocalDesktopBackend: true }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          capabilities: { repositoryIdentity: true, desktopAppUpdate: true },
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        auth: { policy: "desktop-managed-local", bootstrapMethods: ["desktop-bootstrap"] },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["desktop-bootstrap", "one-time-token"],
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          platform: { os: "windows", arch: "x64" },
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          platform: { os: "darwin", arch: "x64" },
        },
      }),
    ).toBe(false);
    expect(
      shouldShowHubServerSwitchNotice({
        ...standaloneLinuxDevbox,
        environment: {
          ...standaloneLinuxDevbox.environment,
          platform: { os: "linux", arch: "other" },
        },
      }),
    ).toBe(false);
  });
});
