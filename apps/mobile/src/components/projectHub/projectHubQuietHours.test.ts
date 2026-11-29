import { describe, expect, it } from "vite-plus/test";

import { buildMobileQuietHoursPatch, formatQuietHour, stepQuietHour } from "./projectHubQuietHours";

describe("mobile Quiet Hours helpers", () => {
  it("wraps 24-hour stepper values cleanly across midnight", () => {
    expect(stepQuietHour(0, -1)).toBe(23);
    expect(stepQuietHour(23, 1)).toBe(0);
    expect(formatQuietHour(7)).toBe("07:00");
    expect(formatQuietHour(22)).toBe("22:00");
  });

  it("emits minimal field-only quietHours patches against the baseline snapshot policy", () => {
    const baseline = {
      enabled: true,
      startHour: 22,
      endHour: 7,
      timezone: "America/New_York",
    } as const;

    // Single-field startHour edit omits enabled, endHour, and timezone.
    expect(
      buildMobileQuietHoursPatch({
        baseline,
        enabled: true,
        startHour: 23,
        endHour: 7,
        timezoneDraft: "America/New_York",
      }),
    ).toEqual({
      quietHours: {
        startHour: 23,
      },
    });

    // Single-field endHour edit omits sibling fields.
    expect(
      buildMobileQuietHoursPatch({
        baseline,
        enabled: true,
        startHour: 22,
        endHour: 6,
        timezoneDraft: "America/New_York",
      }),
    ).toEqual({
      quietHours: {
        endHour: 6,
      },
    });

    // Single-field timezone update omits enabled/startHour/endHour.
    expect(
      buildMobileQuietHoursPatch({
        baseline: { enabled: true, startHour: 22, endHour: 7 },
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: " America/New_York ",
      }),
    ).toEqual({
      quietHours: {
        timezone: "America/New_York",
      },
    });

    // Clearing an existing timezone emits ONLY timezone: null without touching sibling fields.
    expect(
      buildMobileQuietHoursPatch({
        baseline,
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: "   ",
      }),
    ).toEqual({
      quietHours: {
        timezone: null,
      },
    });

    // Enabling against an unset baseline emits ONLY enabled: true when default hours are untouched.
    expect(
      buildMobileQuietHoursPatch({
        baseline: null,
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: "",
      }),
    ).toEqual({
      quietHours: {
        enabled: true,
      },
    });

    // No-op save (including whitespace when no timezone was previously set) returns null.
    expect(
      buildMobileQuietHoursPatch({
        baseline: { enabled: true, startHour: 22, endHour: 7 },
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: "   ",
      }),
    ).toBeNull();
  });

  it("rejects equal start/end hours when enabled and invalid IANA timezones", () => {
    expect(
      buildMobileQuietHoursPatch({
        baseline: { enabled: false, startHour: 22, endHour: 7 },
        enabled: true,
        startHour: 22,
        endHour: 22,
        timezoneDraft: "",
      }),
    ).toBeNull();
    expect(
      buildMobileQuietHoursPatch({
        baseline: { enabled: true, startHour: 22, endHour: 7 },
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneDraft: "Not/A_Real_Zone",
      }),
    ).toBeNull();
  });
});
