import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { formatHubTimestamp, formatTimerSchedule } from "./projectHubUtils";

describe("projectHubUtils (web)", () => {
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

  it("interpolates timer schedule labels without literal braces", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-02T12:00:00.000Z"));

    expect(formatTimerSchedule({ type: "once", runAt: "2026-12-02T14:00:00.000Z" })).toBe(
      "Once (in 2h)",
    );
    expect(formatTimerSchedule({ type: "interval", everyMs: 15 * 60_000 })).toBe("Every 15m");
    expect(formatTimerSchedule({ type: "interval", everyMs: 90 * 60_000 })).toBe("Every 1.5h");
    expect(
      formatTimerSchedule({
        type: "fixed_time",
        timeOfDay: "03:00",
        timezone: "America/New_York",
      }),
    ).toBe("Daily at 03:00 (America/New_York)");
    expect(formatTimerSchedule({ type: "fixed_time", timeOfDay: "03:00" })).toBe("Daily at 03:00");
  });
});
