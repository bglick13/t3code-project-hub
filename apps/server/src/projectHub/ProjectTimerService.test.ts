import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { computeNextFireAt } from "./ProjectTimerService.ts";

const nextFire = (
  schedule: { timeOfDay: string; weekdays?: number[]; timezone?: string },
  fromIso: string,
  fallbackTimeZone?: string,
) => computeNextFireAt({ type: "fixed_time", ...schedule }, Date.parse(fromIso), fallbackTimeZone);

it.effect("fixed_time fires at its time of day in the schedule's zone, across DST", () =>
  Effect.gen(function* () {
    expect(yield* nextFire({ timeOfDay: "03:00" }, "2026-11-30T01:00:00.000Z", "UTC")).toBe(
      "2026-11-30T03:00:00.000Z",
    );
    expect(yield* nextFire({ timeOfDay: "03:00" }, "2026-11-30T05:00:00.000Z", "UTC")).toBe(
      "2026-12-01T03:00:00.000Z",
    );

    // Schedule zone wins over the fallback; New York leaves EDT (UTC-4) for EST (UTC-5) on 2026-11-01.
    const newYork = { timeOfDay: "03:00", timezone: "America/New_York" };
    expect(yield* nextFire(newYork, "2026-10-31T12:00:00.000Z", "Asia/Tokyo")).toBe(
      "2026-11-01T08:00:00.000Z",
    );
    expect(yield* nextFire(newYork, "2026-10-30T12:00:00.000Z", "Asia/Tokyo")).toBe(
      "2026-10-31T07:00:00.000Z",
    );
    // 02:30 does not exist on 2026-03-08 in New York; it resolves to 03:30 EDT.
    expect(
      yield* nextFire(
        { timeOfDay: "02:30", timezone: "America/New_York" },
        "2026-03-08T05:00:00.000Z",
      ),
    ).toBe("2026-03-08T07:30:00.000Z");

    // Weekdays are the schedule zone's calendar days: Monday 2026-11-30 07:00 in Tokyo is Sunday in UTC.
    expect(
      yield* nextFire(
        { timeOfDay: "07:00", weekdays: [1] },
        "2026-11-28T00:00:00.000Z",
        "Asia/Tokyo",
      ),
    ).toBe("2026-11-29T22:00:00.000Z");
  }),
);

it.effect("fixed_time keeps a weekly slot that a DST gap pushes past midnight", () =>
  Effect.gen(function* () {
    // Nuuk skips Saturday 23:00-24:00 on 2026-03-28, so Saturday 23:30 lands on Sunday 00:30 (01:30Z).
    expect(
      yield* nextFire(
        { timeOfDay: "23:30", weekdays: [6], timezone: "America/Nuuk" },
        "2026-03-29T01:00:00.000Z",
      ),
    ).toBe("2026-03-29T01:30:00.000Z");
  }),
);
