import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  boardPostKindLabel,
  formatHubTimestamp,
  formatTimerSchedule,
  getTaskLeaseAlert,
  outboxLevelLabel,
  parseProjectHubTab,
  PROJECT_HUB_TABS,
  timerKindLabel,
} from "./projectHubUtils";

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

  it("humanizes outbox levels, timer kinds, and board post kinds without raw enum strings", () => {
    expect(outboxLevelLabel("urgent")).toBe("Urgent");
    expect(outboxLevelLabel("attention")).toBe("Action needed");
    expect(outboxLevelLabel("digest")).toBe("Digest");
    expect(outboxLevelLabel("silent")).toBe("Silent");

    expect(timerKindLabel("fixed_time")).toBe("Daily");
    expect(timerKindLabel("interval")).toBe("Repeating");
    expect(timerKindLabel("followup")).toBe("One-time");
    expect(timerKindLabel("dream")).toBe("Dream");
  });

  it("places Inbox first in PROJECT_HUB_TABS and aliases legacy overview tab links to inbox", () => {
    expect(PROJECT_HUB_TABS.map((tab) => tab.value)).toEqual([
      "inbox",
      "threads",
      "board",
      "memory",
      "artifacts",
      "automation",
    ]);
    expect(parseProjectHubTab("inbox")).toBe("inbox");
    expect(parseProjectHubTab("overview")).toBe("inbox");
    expect(parseProjectHubTab("automation")).toBe("automation");
    expect(parseProjectHubTab("unknown")).toBeUndefined();

    expect(boardPostKindLabel("decision")).toBe("Decision");
    expect(boardPostKindLabel("handoff")).toBe("Handoff");
    expect(boardPostKindLabel("review")).toBe("Review");
    expect(boardPostKindLabel("system_event")).toBe("System event");
  });

  it("only flags task leases that are expired or expiring within 5 minutes", () => {
    const now = Date.parse("2026-12-09T03:00:00.000Z");
    expect(getTaskLeaseAlert(null, now)).toBeNull();
    expect(getTaskLeaseAlert("2026-12-09T03:18:00.000Z", now)).toBeNull();
    expect(getTaskLeaseAlert("2026-12-09T03:05:00.000Z", now)).toBeNull();
    expect(getTaskLeaseAlert("2026-12-09T03:04:59.000Z", now)).toBe("expiring_soon");
    expect(getTaskLeaseAlert("2026-12-09T03:00:00.000Z", now)).toBe("expired");
    expect(getTaskLeaseAlert("2026-12-09T02:55:00.000Z", now)).toBe("expired");
  });
});
