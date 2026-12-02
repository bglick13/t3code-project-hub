import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { ConnectRelayNotice } from "./forkNotice";

it("names the environment's linked relay rather than the build's", async () => {
  await using screen = await render(
    <ConnectRelayNotice linkedRelayUrl="https://relay.selfhosted.example" />,
  );

  await expect
    .element(screen.getByText(/self-hosted relay \(relay\.selfhosted\.example\)/))
    .toBeVisible();
  await expect.element(screen.getByText(/T3 Tools, Inc/)).not.toBeInTheDocument();
});
