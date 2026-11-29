import { describe, expect, it } from "vite-plus/test";

import { buildMobileQuietHoursPatch, formatQuietHour, stepQuietHour } from "./projectHubQuietHours";

describe("mobile Quiet Hours helpers", () => {
  it("wraps 24-hour stepper values cleanly across midnight", () => {
    expect(stepQuietHour(0, -1)).toBe(23);
    expect(stepQuietHour(23, 1)).toBe(0);
    expect(formatQuietHour(7)).toBe("07:00");
    expect(formatQuietHour(22)).toBe("22:00");
  });

  it("builds partial quietHours patches and clears timezone only when previously set", () => {
    expect(
      buildMobileQuietHoursPatch({
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: "",
      }),
    ).toEqual({
      quietHours: {
        enabled: true,
        startHour: 22,
        endHour: 7,
      },
    });

    expect(
      buildMobileQuietHoursPatch({
        enabled: true,
        startHour: 23,
        endHour: 6,
        timezoneDraft: " America/New_York ",
      }),
    ).toEqual({
      quietHours: {
        enabled: true,
        startHour: 23,
        endHour: 6,
        timezone: "America/New_York",
      },
    });

    // Clearing an existing timezone emits timezone: null without touching other attentionPolicy keys.
    expect(
      buildMobileQuietHoursPatch({
        enabled: true,
        startHour: 23,
        endHour: 6,
        timezoneDraft: "   ",
        previousTimezone: "America/New_York",
      }),
    ).toEqual({
      quietHours: {
        enabled: true,
        startHour: 23,
        endHour: 6,
        timezone: null,
      },
    });
  });

  it("rejects equal start/end hours when enabled and invalid IANA timezones", () => {
    expect(
      buildMobileQuietHoursPatch({
        enabled: true,
        startHour: 22,
        endHour: 22,
        timezoneDraft: "",
      }),
    ).toBeNull();
    expect(
      buildMobileQuietHoursPatch({
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: "Not/A_Real_Zone",
      }),
    ).toBeNull();
  });
});
