import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { ResizablePane, SPLIT_MIN_TRAVEL, useSplitFits } from "./ResizablePane";

const STORAGE_KEY = "test:resizable-pane-right";

function Row() {
  return (
    <div style={{ display: "flex", width: 900, height: 200 }}>
      <ResizablePane
        resizable
        storageKey={STORAGE_KEY}
        edge="right"
        defaultWidth={300}
        minWidth={200}
        maxWidth={700}
        contentMinWidth={400}
        resizeLabel="Resize list"
      >
        List
      </ResizablePane>
      <div style={{ flex: 1 }}>Detail</div>
    </div>
  );
}

function SplitProbe({ width }: { width: number }) {
  const { fits, observeRow } = useSplitFits(780);
  return (
    <div ref={observeRow} style={{ width }}>
      {fits ? "split" : "stacked"}
    </div>
  );
}

describe("useSplitFits", () => {
  it("stacks a row that fits both minimums but leaves the divider no room to move", async () => {
    // This layout has no navigation or links.
    await using screen = await render(<SplitProbe width={780} />, { router: false });
    await expect.element(screen.getByText("stacked")).toBeInTheDocument();
    await screen.rerender(<SplitProbe width={780 + SPLIT_MIN_TRAVEL - 1} />);
    await expect.element(screen.getByText("stacked")).toBeInTheDocument();
    await screen.rerender(<SplitProbe width={780 + SPLIT_MIN_TRAVEL} />);
    await expect.element(screen.getByText("split")).toBeInTheDocument();
  });
});

describe("ResizablePane", () => {
  it("grows a right-edge pane by dragging or arrowing right and keeps the content reserve", async () => {
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This layout has no navigation or links.
      await using screen = await render(<Row />, { router: false });
      const handle = screen.getByRole("separator", { name: "Resize list" });
      await expect.element(handle).toHaveAttribute("aria-valuenow", "300");
      // The 900px row keeps 400px for the detail, under the 700px cap.
      await expect.element(handle).toHaveAttribute("aria-valuemax", "500");

      const node = handle.element() as HTMLElement;
      // Synthetic drag events have no active browser pointer to capture.
      using _capture = vi.spyOn(node, "setPointerCapture").mockImplementation(() => {});
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      await act(() => {
        node.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 300 }));
        node.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 340 }));
      });
      await expect.element(handle).toHaveAttribute("aria-valuenow", "340");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("340");

      await act(() => node.focus());
      await userEvent.keyboard("{ArrowRight}");
      await expect.element(handle).toHaveAttribute("aria-valuenow", "356");
      await userEvent.keyboard("{End}");
      await expect.element(handle).toHaveAttribute("aria-valuenow", "500");
      await userEvent.keyboard("{ArrowLeft}{Home}");
      await expect.element(handle).toHaveAttribute("aria-valuenow", "200");

      await screen.unmount();
      await using restored = await render(<Row />, { router: false });
      await expect
        .element(restored.getByRole("separator", { name: "Resize list" }))
        .toHaveAttribute("aria-valuenow", "200");
    } finally {
      localStorage.removeItem(STORAGE_KEY);
    }
  });
});
