import {
  EnvironmentId,
  ProjectId,
  type ProjectHubSummary,
  type ProjectOutboxUrgentAlert,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createProjectHubUrgentNotificationGate,
  projectHubOutboxNotificationTag,
} from "./ProjectHubNotificationCoordinator.logic";

const ENV_A = EnvironmentId.make("env-a");
const PROJ_1 = ProjectId.make("proj-1");

const makeAlert = (
  id: string,
  title = "Urgent alert",
  deliveredAt = "2026-11-28T01:00:00.000Z",
): ProjectOutboxUrgentAlert => ({
  id,
  title,
  body: "Check immediately",
  createdAt: deliveredAt,
  deliveredAt,
});

const makeSummary = (
  alerts: ReadonlyArray<ProjectOutboxUrgentAlert>,
  enabled = true,
  projectId: ProjectId = PROJ_1,
): ProjectHubSummary => ({
  projectId,
  enabled,
  goal: "Ship Hub",
  coordinatorThreadId: null,
  unreadOutboxCount: alerts.length,
  urgentUnreadCount: alerts.length,
  unreadUrgentOutbox: alerts,
  readyTaskCount: 0,
  claimedTaskCount: 0,
  blockedTaskCount: 0,
  pendingInboxCount: 0,
});

describe("createProjectHubUrgentNotificationGate", () => {
  it("seeds initial urgent alerts without notifying, then emits only new IDs across reconnects", () => {
    const gate = createProjectHubUrgentNotificationGate();

    // Initial snapshot seeds pre-existing urgent alert without firing.
    expect(gate.observe(ENV_A, [makeSummary([makeAlert("msg-old")])])).toEqual([]);
    expect(gate.getWatermarkMs(ENV_A)).toBe(Date.parse("2026-11-28T01:00:00.000Z"));

    // New urgent alert at same millisecond fires once via tie-breaker ID set.
    const second = gate.observe(ENV_A, [
      makeSummary([makeAlert("msg-new", "Deploy failed"), makeAlert("msg-old")]),
    ]);
    expect(second.map((d) => d.alert.id)).toEqual(["msg-new"]);

    // Simulated reconnect / duplicate snapshot with the same IDs never re-fires.
    expect(
      gate.observe(ENV_A, [makeSummary([makeAlert("msg-new"), makeAlert("msg-old")])]),
    ).toEqual([]);

    // Another new alert after reconnect fires once.
    const fourth = gate.observe(ENV_A, [
      makeSummary([
        makeAlert("msg-after-reconnect", "Urgent alert", "2026-11-28T01:05:00.000Z"),
        makeAlert("msg-new"),
      ]),
    ]);
    expect(fourth.map((d) => d.alert.id)).toEqual(["msg-after-reconnect"]);
    expect(gate.getWatermarkMs(ENV_A)).toBe(Date.parse("2026-11-28T01:05:00.000Z"));
  });

  it("never replays an 11th older alert when acknowledging one of 10 unread alerts", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const baseMs = Date.parse("2026-11-28T01:00:00.000Z");
    const alerts = Array.from({ length: 11 }, (_, idx) => {
      const seq = 11 - idx; // 11 down to 1 (newest first)
      const ts = new Date(baseMs + seq * 60_000).toISOString();
      return makeAlert(`msg-${seq}`, `Alert ${seq}`, ts);
    });

    // Initial snapshot carries top 10 (msg-11 .. msg-2).
    expect(gate.observe(ENV_A, [makeSummary(alerts.slice(0, 10))])).toEqual([]);

    // User acknowledges msg-11 -> top-10 window slides to msg-10 .. msg-1.
    // msg-1 is older than watermark (msg-11) and must NOT be replayed as new.
    expect(gate.observe(ENV_A, [makeSummary(alerts.slice(1, 11))])).toEqual([]);

    // Truly new alerts arriving in DESC order both fire once, advancing the watermark.
    const msg12 = makeAlert("msg-12", "Alert 12", new Date(baseMs + 12 * 60_000).toISOString());
    const msg13 = makeAlert("msg-13", "Alert 13", new Date(baseMs + 13 * 60_000).toISOString());
    const fresh = gate.observe(ENV_A, [makeSummary([msg13, msg12, ...alerts.slice(1, 9)])]);
    expect(fresh.map((d) => d.alert.id)).toEqual(["msg-13", "msg-12"]);

    // Repeating the same snapshot never replays.
    expect(gate.observe(ENV_A, [makeSummary([msg13, msg12, ...alerts.slice(1, 9)])])).toEqual([]);
  });

  it("never replays identical snapshots containing more than 500 alerts", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const baseMs = Date.parse("2026-11-28T02:00:00.000Z");

    // 51 projects x 10 alerts = 510 alerts (exceeding old 500-ID LRU cap).
    const summaries = Array.from({ length: 51 }, (_, projectIdx) => {
      const projectId = ProjectId.make(`proj-${projectIdx}`);
      const alerts = Array.from({ length: 10 }, (_, alertIdx) =>
        makeAlert(
          `p${projectIdx}-a${alertIdx}`,
          "Urgent",
          new Date(baseMs + (projectIdx * 10 + alertIdx) * 1_000).toISOString(),
        ),
      );
      return makeSummary(alerts, true, projectId);
    });

    expect(gate.observe(ENV_A, summaries)).toEqual([]);
    expect(gate.observe(ENV_A, summaries)).toEqual([]);

    // Same-millisecond 510-alert snapshot also never replays.
    const sameMsGate = createProjectHubUrgentNotificationGate();
    const sameMsSummaries = Array.from({ length: 51 }, (_, projectIdx) => {
      const projectId = ProjectId.make(`proj-tie-${projectIdx}`);
      const alerts = Array.from({ length: 10 }, (_, alertIdx) =>
        makeAlert(`p${projectIdx}-t${alertIdx}`, "Urgent", "2026-11-28T03:00:00.000Z"),
      );
      return makeSummary(alerts, true, projectId);
    });
    expect(sameMsGate.observe(ENV_A, sameMsSummaries)).toEqual([]);
    expect(sameMsGate.observe(ENV_A, sameMsSummaries)).toEqual([]);
  });

  it("ignores disabled projects and produces compact notification tags", () => {
    const gate = createProjectHubUrgentNotificationGate();
    gate.observe(ENV_A, []);

    expect(gate.observe(ENV_A, [makeSummary([makeAlert("msg-disabled")], false)])).toEqual([]);

    const tag = projectHubOutboxNotificationTag(ENV_A, "very-long-outbox-message-uuid-1234567890");
    expect(tag).toMatch(/^hub-[0-9a-f]{16}$/);
    expect(tag.length).toBeLessThanOrEqual(24);
  });
});
