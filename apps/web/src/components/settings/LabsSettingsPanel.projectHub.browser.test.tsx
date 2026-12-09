import { render } from "../../../test/render";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  mixed: false,
  artifactLiveData: undefined as "auto" | "on" | "off" | undefined,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    artifactLiveData: state.artifactLiveData,
  })) as never,
  useScopedSettingsMixed: () => state.mixed,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control }) => <div>{control}</div>,
}));

import { ArtifactLiveDataRow } from "./LabsSettingsPanel";

describe("ArtifactLiveDataRow", () => {
  it("offers Automatic only on a server whose settings include the mode", async () => {
    state.mixed = false;
    state.artifactLiveData = "auto";
    state.updateSettings.mockReset();
    {
      await using _screen = await render(<ArtifactLiveDataRow />, { router: false });
      await userEvent.click(page.getByRole("combobox", { name: "Live data in artifacts" }));
      await userEvent.click(page.getByRole("option", { name: "Automatic" }));
      expect(state.updateSettings).toHaveBeenLastCalledWith({
        artifactLiveData: "auto",
        artifactLiveDataEnabled: false,
      });
    }

    // A server from before modes would store Automatic as off, so it gets its old switch.
    state.artifactLiveData = undefined;
    state.updateSettings.mockReset();
    await using _screen = await render(<ArtifactLiveDataRow />, { router: false });
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("switch", { name: "Live data in artifacts" }));
    expect(state.updateSettings).toHaveBeenCalledWith({ artifactLiveDataEnabled: true });
  });
});
