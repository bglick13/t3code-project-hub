import {
  isValidIanaTimezone,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubQuietHours,
} from "@t3tools/contracts";

export function formatQuietHour(hour: number): string {
  return `${String(Math.max(0, Math.min(23, Math.trunc(hour)))).padStart(2, "0")}:00`;
}

export function stepQuietHour(hour: number, delta: number): number {
  return (hour + delta + 24) % 24;
}

export function serializeQuietHours(quietHours: ProjectHubQuietHours | null | undefined): string {
  return JSON.stringify({
    enabled: quietHours?.enabled ?? false,
    startHour: quietHours?.startHour ?? 22,
    endHour: quietHours?.endHour ?? 7,
    timezone: quietHours?.timezone ?? "",
  });
}

export function buildMobileQuietHoursPatch(input: {
  readonly enabled: boolean;
  readonly startHour: number;
  readonly endHour: number;
  readonly timezoneDraft: string;
  readonly previousTimezone?: string | undefined;
}): ProjectHubAttentionPolicyPatch | null {
  const trimmedTimezone = input.timezoneDraft.trim();
  if (trimmedTimezone.length > 0 && !isValidIanaTimezone(trimmedTimezone)) {
    return null;
  }
  if (input.enabled && input.startHour === input.endHour) {
    return null;
  }
  return {
    quietHours: {
      enabled: input.enabled,
      startHour: input.startHour,
      endHour: input.endHour,
      ...(trimmedTimezone.length > 0
        ? { timezone: trimmedTimezone }
        : input.previousTimezone !== undefined
          ? { timezone: null }
          : {}),
    },
  };
}
