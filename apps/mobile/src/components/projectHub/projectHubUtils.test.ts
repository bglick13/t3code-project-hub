import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  boardTaskSortLabel,
  formatHubTimestamp,
  formatHubTimestampWithDate,
  isHabitReconfirmedAfterCreation,
} from "./projectHubUtils";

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

  it("formats suggested rule timestamps with relative age and calendar date without duplication", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const dec7 = new Date("2026-12-07T12:00:00.000Z").toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
    const nov20 = new Date("2026-11-20T12:00:00.000Z").toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });

    expect(formatHubTimestampWithDate("2026-12-07T12:00:00.000Z", undefined, now)).toBe(
      `3d ago · ${dec7}`,
    );
    expect(formatHubTimestampWithDate("2026-11-20T12:00:00.000Z", undefined, now)).toBe(nov20);
    expect(formatHubTimestampWithDate(null, undefined, now)).toBe("");

    expect(
      isHabitReconfirmedAfterCreation("2026-12-07T12:00:00.000Z", "2026-12-07T12:30:00.000Z"),
    ).toBe(false);
    expect(
      isHabitReconfirmedAfterCreation("2026-12-07T12:00:00.000Z", "2026-12-08T12:00:00.000Z"),
    ).toBe(true);
  });
});
