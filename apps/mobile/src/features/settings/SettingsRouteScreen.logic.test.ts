import { describe, expect, it, vi } from "vite-plus/test";

import { buildSettingsConnectionRows } from "./SettingsRouteScreen.logic";

describe("buildSettingsConnectionRows", () => {
  it("exposes Notifications alongside Environments when cloud config is absent (Tailscale-only mode)", () => {
    const rows = buildSettingsConnectionRows({
      cloudConfigured: false,
      environmentCount: 2,
      labels: {
        environments: "Environments",
        notifications: "Notifications",
      },
    });

    expect(rows.map((row) => row.id)).toEqual(["SettingsEnvironments", "SettingsNotifications"]);
    expect(rows[0]).toMatchObject({
      id: "SettingsEnvironments",
      label: "Environments",
      value: "2",
      valuePosition: "trailing",
      target: "SettingsEnvironments",
    });
    expect(rows[1]).toEqual({
      id: "SettingsNotifications",
      icon: "bell.badge",
      label: "Notifications",
      target: "SettingsNotifications",
    });
  });

  it("preserves T3 Account, Environments, and Notifications when cloud config is enabled", () => {
    const onPressAccount = vi.fn();
    const rows = buildSettingsConnectionRows({
      cloudConfigured: true,
      environmentCount: 1,
      labels: {
        account: "T3 Account",
        environments: "Environments",
        notifications: "Notifications",
      },
      account: {
        value: "user@example.com",
        disabled: false,
        onPress: onPressAccount,
      },
    });

    expect(rows.map((row) => row.id)).toEqual([
      "account",
      "SettingsEnvironments",
      "SettingsNotifications",
    ]);
    expect(rows[0]).toMatchObject({
      id: "account",
      icon: "person.crop.circle",
      label: "T3 Account",
      value: "user@example.com",
      disabled: false,
    });
    rows[0]?.onPress?.();
    expect(onPressAccount).toHaveBeenCalledTimes(1);
  });
});
