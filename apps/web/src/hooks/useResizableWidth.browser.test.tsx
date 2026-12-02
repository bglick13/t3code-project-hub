import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "./useResizableWidth";

const STORAGE_KEY = "test:responsive-panel-width";

function Panel({ defaultWidth }: { defaultWidth: number }) {
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth,
    minWidth: 160,
    maxWidth: 560,
    edge: "left",
  });
  return (
    <>
      <button onClick={() => setWidth(350)}>{width}</button>
      <div role="separator" style={{ width: 8, height: 40 }} {...handlers} />
    </>
  );
}

function WideBoundedPanel({ maxWidth }: { maxWidth: number }) {
  const { width } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth: 540,
    minWidth: 360,
    maxWidth,
    edge: "left",
  });
  return <span>{width}</span>;
}

function BoundedPanel({ maxWidth }: { maxWidth: number }) {
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth: 240,
    minWidth: 160,
    maxWidth,
    edge: "left",
  });
  return (
    <>
      <output>{width}</output>
      <button onClick={() => setWidth(width + 16)}>Grow</button>
      <button onClick={() => setWidth(width - 16)}>Shrink</button>
      <div role="separator" style={{ width: 8, height: 40 }} {...handlers} />
    </>
  );
}

async function withStoredWidth(stored: string | null, run: () => Promise<void>) {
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

describe("useResizableWidth", () => {
  it("follows a responsive default until the user saves a width", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={320} />, { router: false });
      expect(screen.container.textContent).toBe("320");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("200");

      await act(() => screen.container.querySelector("button")!.click());
      await screen.rerender(<Panel defaultWidth={180} />);
      expect(screen.container.textContent).toBe("350");

      await screen.unmount();
      await using restored = await render(<Panel defaultWidth={200} />, { router: false });
      expect(restored.container.textContent).toBe("350");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("keeps the default responsive after a stationary click and persists an actual drag", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={240} />, { router: false });
      await screen.getByRole("separator").click();
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
      await screen.rerender(<Panel defaultWidth={256} />);
      expect(screen.container.textContent).toBe("256");

      const handle = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      // Synthetic drag events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
      });
      await screen.rerender(<Panel defaultWidth={280} />);
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 500 }));
      });
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
      expect(screen.container.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("280px");

      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 450 }));
      });
      expect(localStorage.getItem(STORAGE_KEY)).toBe("330");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("330");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("returns to the saved width when the bounds widen again", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.setItem(STORAGE_KEY, "850");
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<WideBoundedPanel maxWidth={700} />, { router: false });
      expect(screen.container.textContent).toBe("700");
      await screen.rerender(<WideBoundedPanel maxWidth={640} />);
      expect(screen.container.textContent).toBe("640");
      await screen.rerender(<WideBoundedPanel maxWidth={1120} />);
      expect(screen.container.textContent).toBe("850");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("850");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("keeps a saved width the bounds are clamping when a resize changes nothing", () =>
    withStoredWidth("480", async () => {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<BoundedPanel maxWidth={200} />, { router: false });
      await expect.element(screen.getByRole("status")).toHaveTextContent("200");

      await screen.getByRole("button", { name: "Grow" }).click();
      const handle = screen.getByRole("separator").element() as HTMLElement;
      // Synthetic drag events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 420 }));
      });
      expect(localStorage.getItem(STORAGE_KEY)).toBe("480");
      expect(screen.container.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("200px");

      await screen.rerender(<BoundedPanel maxWidth={560} />);
      await expect.element(screen.getByRole("status")).toHaveTextContent("480");
    }));

  it("keeps a saved width when a drag ends at a bound that moved mid-drag", () =>
    withStoredWidth("700", async () => {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<BoundedPanel maxWidth={664} />, { router: false });
      await expect.element(screen.getByRole("status")).toHaveTextContent("664");
      const handle = screen.getByRole("separator").element() as HTMLElement;
      // Synthetic drag events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
      });
      await screen.rerender(<BoundedPanel maxWidth={684} />);
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 400 }));
      });
      expect(localStorage.getItem(STORAGE_KEY)).toBe("700");
      expect(screen.container.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("684px");

      await screen.rerender(<BoundedPanel maxWidth={760} />);
      await expect.element(screen.getByRole("status")).toHaveTextContent("700");
    }));

  it("saves a shrink from a clamped width and a later expand", () =>
    withStoredWidth("480", async () => {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<BoundedPanel maxWidth={200} />, { router: false });
      await screen.getByRole("button", { name: "Shrink" }).click();
      await expect.element(screen.getByRole("status")).toHaveTextContent("184");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("184");

      await screen.rerender(<BoundedPanel maxWidth={560} />);
      await expect.element(screen.getByRole("status")).toHaveTextContent("184");
      await screen.getByRole("button", { name: "Grow" }).click();
      await expect.element(screen.getByRole("status")).toHaveTextContent("200");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("200");
    }));

  it("falls back to the default for a malformed saved width and replaces it only on a real change", () =>
    withStoredWidth("not-a-width", async () => {
      using _logged = vi.spyOn(console, "error").mockImplementation(() => {});
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<BoundedPanel maxWidth={240} />, { router: false });
      await expect.element(screen.getByRole("status")).toHaveTextContent("240");

      await screen.getByRole("button", { name: "Grow" }).click();
      expect(localStorage.getItem(STORAGE_KEY)).toBe("not-a-width");

      await screen.getByRole("button", { name: "Shrink" }).click();
      await expect.element(screen.getByRole("status")).toHaveTextContent("224");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("224");
    }));
});
