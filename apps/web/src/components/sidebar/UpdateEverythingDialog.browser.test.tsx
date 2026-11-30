import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { APP_VERSION } from "~/branding";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";

const thisApp = {
  environmentId: null,
  label: "This app",
  app: "this-app",
  skipped: null,
  providers: [],
} as const;

const renderTrackSwitch = (localVersion: string | null) =>
  render(
    <UpdateEverythingDialog
      open
      onOpenChange={() => {}}
      title="Switch to Stable?"
      // The npm release the switch checked, which a fork's own Stable 0.1.13-hub.2 sorts below.
      version="0.1.13"
      localVersion={localVersion}
      providerCount={0}
      rows={[thisApp]}
      restarts={[]}
      onConfirm={() => {}}
    />,
  );

describe("UpdateEverythingDialog track switch", () => {
  it("shows the build this app's feed offers, not the checked npm release", async () => {
    await using _screen = await renderTrackSwitch("0.1.13-hub.2");

    const row = page.getByRole("table").getByRole("row", { name: /This app/ });
    await expect
      .element(
        row.getByRole("cell", { name: `${APP_VERSION} → 0.1.13-hub.2 restarts last`, exact: true }),
      )
      .toBeVisible();
  });

  it("shows no version until this app's feed offers one", async () => {
    await using _screen = await renderTrackSwitch(null);

    const row = page.getByRole("table").getByRole("row", { name: /This app/ });
    await expect
      .element(row.getByRole("cell", { name: "This app restarts last", exact: true }))
      .toBeVisible();
    await expect.element(row.getByText("0.1.13", { exact: false })).not.toBeInTheDocument();
  });
});
