import { describe, expect, it } from "vite-plus/test";

import { CoordinatorThreadViewToggle } from "../components/projectHub/CoordinatorThreadViewToggle";
import { render } from "../../test/render";
import { useCoordinatorThreadViewMode } from "./useCoordinatorThreadViewMode";

const STORAGE_KEY = "t3code:project-hub:coordinator-thread-view-mode";

function CoordinatorViewModeHarness() {
  const [mode, setMode] = useCoordinatorThreadViewMode();
  return <CoordinatorThreadViewToggle mode={mode} onChange={setMode} />;
}

async function withStoredMode(stored: string | null, run: () => Promise<void>) {
  const previous = localStorage.getItem(STORAGE_KEY);
  if (stored === null) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, stored);
  try {
    await run();
  } finally {
    if (previous === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, previous);
  }
}

describe("useCoordinatorThreadViewMode", () => {
  it("defaults to For me without writing storage, persists switching to All activity, and restores explicit choice", () =>
    withStoredMode(null, async () => {
      {
        await using screen = await render(<CoordinatorViewModeHarness />, { router: false });
        const toggleGroup = screen.getByTestId("coordinator-view-filter");
        await expect.element(toggleGroup).toHaveAttribute("data-coordinator-view-mode", "for_me");

        const buttons = Array.from(toggleGroup.element().querySelectorAll("button")).map((button) =>
          button.textContent?.trim(),
        );
        expect(buttons).toEqual(["For me", "All activity"]);
        expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

        await screen.getByRole("button", { name: "All activity" }).click();
        await expect.element(toggleGroup).toHaveAttribute("data-coordinator-view-mode", "all");
        expect(localStorage.getItem(STORAGE_KEY)).toBe('"all"');
      }

      // Explicit preference survives remount.
      {
        await using screen = await render(<CoordinatorViewModeHarness />, { router: false });
        await expect
          .element(screen.getByTestId("coordinator-view-filter"))
          .toHaveAttribute("data-coordinator-view-mode", "all");

        await screen.getByRole("button", { name: "For me" }).click();
        await expect
          .element(screen.getByTestId("coordinator-view-filter"))
          .toHaveAttribute("data-coordinator-view-mode", "for_me");
        expect(localStorage.getItem(STORAGE_KEY)).toBe('"for_me"');
      }
    }));
});
