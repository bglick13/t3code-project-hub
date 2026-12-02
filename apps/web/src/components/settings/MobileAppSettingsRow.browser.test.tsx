import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { MOBILE_APP_URL } from "../../branding";
import { MobileAppSettingsRow } from "./MobileAppSettingsRow";

it("links to the B3 Project Hub setup guide instead of official T3 store listings", async () => {
  await using screen = await render(<MobileAppSettingsRow />);

  await expect.element(screen.getByRole("button", { name: /App Store/i })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Google Play/i }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Phone setup" }).click();

  const link = page.getByRole("link", { name: "Open setup guide" });
  await expect.element(link).toHaveAttribute("href", MOBILE_APP_URL);
  expect(MOBILE_APP_URL).toBe("https://b3hub.dev/start");
});
