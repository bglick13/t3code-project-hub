import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ConnectRelayNotice,
  HUB_SERVER_SWITCH_COMMAND,
  isUpstreamNonHubServer,
  UpstreamServerUpgradeNotice,
} from "./forkNotice";

it("names the environment's linked relay rather than the build's", async () => {
  await using screen = await render(
    <ConnectRelayNotice linkedRelayUrl="https://relay.selfhosted.example" />,
  );

  await expect
    .element(screen.getByText(/self-hosted relay \(relay\.selfhosted\.example\)/))
    .toBeVisible();
  await expect.element(screen.getByText(/T3 Tools, Inc/)).not.toBeInTheDocument();
});

describe("UpstreamServerUpgradeNotice", () => {
  it("detects connected servers without the projectHub capability", () => {
    const base = {
      environmentId: EnvironmentId.make("env-1"),
      label: "devbox",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.1.10",
      capabilities: { repositoryIdentity: true },
    };
    expect(isUpstreamNonHubServer(null)).toBe(false);
    expect(isUpstreamNonHubServer(undefined)).toBe(false);
    expect(isUpstreamNonHubServer({ environment: base })).toBe(true);
    expect(
      isUpstreamNonHubServer({
        environment: { ...base, capabilities: { repositoryIdentity: true, projectHub: false } },
      }),
    ).toBe(true);
    expect(
      isUpstreamNonHubServer({
        environment: { ...base, capabilities: { repositoryIdentity: true, projectHub: true } },
      }),
    ).toBe(false);
  });

  it("renders the upstream server notice and copies the B3 Project Hub upgrade command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      await using screen = await render(
        <UpstreamServerUpgradeNotice serverLabel="devbox" serverVersion="0.1.10" />,
      );

      await expect.element(screen.getByText(/Running upstream T3 Code \(0\.1\.10\)/)).toBeVisible();
      await expect
        .element(screen.getByText(/Switch devbox to B3 Project Hub to enable Project Hub/))
        .toBeVisible();
      await expect.element(screen.getByText(HUB_SERVER_SWITCH_COMMAND)).toBeVisible();

      await page.getByRole("button", { name: "Copy" }).click();
      expect(writeText).toHaveBeenCalledWith(HUB_SERVER_SWITCH_COMMAND);
      await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
