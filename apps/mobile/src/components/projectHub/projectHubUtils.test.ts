import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { boardTaskSortLabel, formatHubTimestamp } from "./projectHubUtils";

describe("formatHubTimestamp (mobile)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("interpolates past and future relative timestamps without literal braces", () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-02T12:00:00.000Z");
    vi.setSystemTime(now);

    expect(formatHubTimestamp("2026-12-02T11:59:45.000Z")).toBe("just now");
    expect(formatHubTimestamp("2026-12-02T12:00:15.000Z")).toBe("in <1m");
    expect(formatHubTimestamp("2026-12-02T11:48:00.000Z")).toBe("12m ago");
    expect(formatHubTimestamp("2026-12-02T12:15:00.000Z")).toBe("in 15m");
    expect(formatHubTimestamp("2026-12-02T06:00:00.000Z")).toBe("6h ago");
    expect(formatHubTimestamp("2026-12-02T15:00:00.000Z")).toBe("in 3h");
    expect(formatHubTimestamp("2026-11-29T12:00:00.000Z")).toBe("3d ago");
    expect(formatHubTimestamp("2026-12-06T12:00:00.000Z")).toBe("in 4d");
  });

  it("humanizes board task sort labels without #seq jargon", () => {
    expect(boardTaskSortLabel("seq_desc")).toBe("Newest");
    expect(boardTaskSortLabel("seq_asc")).toBe("Oldest");
  });
});
