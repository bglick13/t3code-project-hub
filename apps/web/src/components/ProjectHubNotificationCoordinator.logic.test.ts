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
  seq?: number,
): ProjectOutboxUrgentAlert => ({
  id,
  ...(seq === undefined ? {} : { seq }),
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
  it("seeds initial urgent alerts without notifying, then emits only new alerts across reconnects", () => {
    const gate = createProjectHubUrgentNotificationGate();

    // Initial snapshot seeds pre-existing urgent alert without firing.
    expect(
      gate.observe(ENV_A, [
        makeSummary([makeAlert("msg-old", "Urgent alert", "2026-11-28T01:00:00.000Z", 1)]),
      ]),
    ).toEqual([]);
    expect(gate.getWatermarkMs(ENV_A)).toBe(Date.parse("2026-11-28T01:00:00.000Z"));
    expect(gate.getWatermark(ENV_A)?.seq).toBe(1);

    // New urgent alert at exact same millisecond fires once via monotonic seq (even when id sorts earlier).
    const second = gate.observe(ENV_A, [
      makeSummary([
        makeAlert("msg-old", "Urgent alert", "2026-11-28T01:00:00.000Z", 1),
        makeAlert("msg-new", "Deploy failed", "2026-11-28T01:00:00.000Z", 2),
      ]),
    ]);
    expect(second.map((d) => d.alert.id)).toEqual(["msg-new"]);
    expect(gate.getWatermark(ENV_A)?.seq).toBe(2);

    // Simulated reconnect / duplicate snapshot with the same alerts never re-fires.
    expect(
      gate.observe(ENV_A, [
        makeSummary([
          makeAlert("msg-old", "Urgent alert", "2026-11-28T01:00:00.000Z", 1),
          makeAlert("msg-new", "Deploy failed", "2026-11-28T01:00:00.000Z", 2),
        ]),
      ]),
    ).toEqual([]);

    // Another new alert after reconnect fires once.
    const fourth = gate.observe(ENV_A, [
      makeSummary([
        makeAlert("msg-new", "Deploy failed", "2026-11-28T01:00:00.000Z", 2),
        makeAlert("msg-after-reconnect", "Urgent alert", "2026-11-28T01:05:00.000Z", 3),
      ]),
    ]);
    expect(fourth.map((d) => d.alert.id)).toEqual(["msg-after-reconnect"]);
    expect(gate.getWatermarkMs(ENV_A)).toBe(Date.parse("2026-11-28T01:05:00.000Z"));
    expect(gate.getWatermark(ENV_A)?.seq).toBe(3);
  });

  it("never replays 11 preexisting alerts in the exact same millisecond when one is acknowledged (even if truncated or exposed later)", () => {
    const sameMs = "2026-11-28T01:00:00.000Z";

    // Case 1: With monotonic seq, even if the initial snapshot was truncated to top 10 (hiding seq 1).
    const seqGate = createProjectHubUrgentNotificationGate();
    const sameMsAlerts = Array.from({ length: 11 }, (_, idx) => {
      const seq = idx + 1; // 1 .. 11
      return makeAlert(`msg-${String(seq).padStart(2, "0")}`, `Alert ${seq}`, sameMs, seq);
    });

    // Initial snapshot exposes seq 2..11 (hiding seq 1 at the exact same ms).
    expect(seqGate.observe(ENV_A, [makeSummary(sameMsAlerts.slice(1))])).toEqual([]);
    expect(seqGate.getWatermark(ENV_A)).toEqual({
      deliveredAtMs: Date.parse(sameMs),
      seq: 11,
      id: "msg-11",
    });

    // User acknowledges msg-11 -> msg-01 is now exposed in the snapshot alongside msg-02..msg-10.
    // Because (sameMs, seq=1) < (sameMs, seq=11), msg-01 must NEVER fire!
    expect(seqGate.observe(ENV_A, [makeSummary(sameMsAlerts.slice(0, 10))])).toEqual([]);

    // Truly new 12th alert at the exact same millisecond with seq 12 fires once.
    const msg12 = makeAlert("msg-12", "Alert 12", sameMs, 12);
    const fresh = seqGate.observe(ENV_A, [makeSummary([...sameMsAlerts.slice(0, 10), msg12])]);
    expect(fresh.map((d) => d.alert.id)).toEqual(["msg-12"]);
    expect(seqGate.observe(ENV_A, [makeSummary([...sameMsAlerts.slice(0, 10), msg12])])).toEqual(
      [],
    );

    // Case 2: Fallback without seq uses strict total order on (deliveredAtMs, id).
    const fallbackGate = createProjectHubUrgentNotificationGate();
    const noSeqAlerts = Array.from({ length: 11 }, (_, idx) => {
      const n = idx + 1;
      return makeAlert(`alert-${String(n).padStart(2, "0")}`, `Alert ${n}`, sameMs);
    });
    // Initial snapshot has top-10 by id DESC (alert-11 .. alert-02), hiding alert-01.
    expect(fallbackGate.observe(ENV_A, [makeSummary(noSeqAlerts.slice(1).reverse())])).toEqual([]);
    // Acknowledge alert-11 -> alert-01 appears; ("alert-01" < "alert-11") so it NEVER fires.
    expect(fallbackGate.observe(ENV_A, [makeSummary(noSeqAlerts.slice(0, 10).reverse())])).toEqual(
      [],
    );
  });

  it("fires ALL alerts in a burst of >10 fresh urgent alerts without skipping any", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const baseMs = Date.parse("2026-11-28T01:00:00.000Z");

    // Seed with one preexisting alert.
    const seed = makeAlert("msg-01", "Seed", new Date(baseMs).toISOString(), 1);
    expect(gate.observe(ENV_A, [makeSummary([seed])])).toEqual([]);

    // Burst of 15 fresh urgent alerts (first 8 share exact same ms as seed, next 7 advance).
    const burst = Array.from({ length: 15 }, (_, idx) => {
      const seq = idx + 2; // 2 .. 16
      const ts = idx < 8 ? baseMs : baseMs + (idx - 7) * 1_000;
      return makeAlert(
        `msg-${String(seq).padStart(2, "0")}`,
        `Burst alert ${seq}`,
        new Date(ts).toISOString(),
        seq,
      );
    });

    const delivered = gate.observe(ENV_A, [makeSummary([seed, ...burst])]);
    expect(delivered).toHaveLength(15);
    expect(delivered.map((d) => d.alert.id)).toEqual(burst.map((a) => a.id));

    // Re-observing the same burst never replays any alert.
    expect(gate.observe(ENV_A, [makeSummary([seed, ...burst])])).toEqual([]);
  });

  it("never replays an 11th older alert when acknowledging one of 10 unread alerts", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const baseMs = Date.parse("2026-11-28T01:00:00.000Z");
    const alerts = Array.from({ length: 11 }, (_, idx) => {
      const seq = 11 - idx; // 11 down to 1 (newest first)
      const ts = new Date(baseMs + seq * 60_000).toISOString();
      return makeAlert(`msg-${seq}`, `Alert ${seq}`, ts, seq);
    });

    // Initial snapshot carries top 10 (msg-11 .. msg-2).
    expect(gate.observe(ENV_A, [makeSummary(alerts.slice(0, 10))])).toEqual([]);

    // User acknowledges msg-11 -> top-10 window slides to msg-10 .. msg-1.
    // msg-1 is older than watermark (msg-11) and must NOT be replayed as new.
    expect(gate.observe(ENV_A, [makeSummary(alerts.slice(1, 11))])).toEqual([]);

    // Truly new alerts arriving in DESC order both fire once, advancing the watermark.
    const msg12 = makeAlert("msg-12", "Alert 12", new Date(baseMs + 12 * 60_000).toISOString(), 12);
    const msg13 = makeAlert("msg-13", "Alert 13", new Date(baseMs + 13 * 60_000).toISOString(), 13);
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
      const alerts = Array.from({ length: 10 }, (_, alertIdx) => {
        const seq = projectIdx * 10 + alertIdx + 1;
        return makeAlert(
          `p${projectIdx}-a${alertIdx}`,
          "Urgent",
          new Date(baseMs + seq * 1_000).toISOString(),
          seq,
        );
      });
      return makeSummary(alerts, true, projectId);
    });

    expect(gate.observe(ENV_A, summaries)).toEqual([]);
    expect(gate.observe(ENV_A, summaries)).toEqual([]);

    // Same-millisecond 510-alert snapshot also never replays.
    const sameMsGate = createProjectHubUrgentNotificationGate();
    const sameMsSummaries = Array.from({ length: 51 }, (_, projectIdx) => {
      const projectId = ProjectId.make(`proj-tie-${projectIdx}`);
      const alerts = Array.from({ length: 10 }, (_, alertIdx) =>
        makeAlert(
          `p${projectIdx}-t${alertIdx}`,
          "Urgent",
          "2026-11-28T03:00:00.000Z",
          projectIdx * 10 + alertIdx + 1,
        ),
      );
      return makeSummary(alerts, true, projectId);
    });
    expect(sameMsGate.observe(ENV_A, sameMsSummaries)).toEqual([]);
    expect(sameMsGate.observe(ENV_A, sameMsSummaries)).toEqual([]);
  });

  it("emits new attention alerts beside urgent ones, tagged with their level", () => {
    const gate = createProjectHubUrgentNotificationGate();
    gate.observe(ENV_A, [makeSummary([])]);

    const deliveries = gate.observe(ENV_A, [
      {
        ...makeSummary([makeAlert("msg-urgent", "Deploy failed", "2026-11-28T01:00:00.000Z", 1)]),
        unreadAttentionOutbox: [
          makeAlert("msg-question", "Which region?", "2026-11-28T01:00:01.000Z", 2),
        ],
      },
    ]);
    expect(deliveries.map((d) => [d.alert.id, d.level])).toEqual([
      ["msg-urgent", "urgent"],
      ["msg-question", "attention"],
    ]);
  });

  it("ignores disabled projects and produces compact notification tags", () => {
    const gate = createProjectHubUrgentNotificationGate();
    gate.observe(ENV_A, []);

    expect(
      gate.observe(ENV_A, [
        makeSummary([makeAlert("msg-disabled", "Urgent", "2026-11-28T01:00:00.000Z", 1)], false),
      ]),
    ).toEqual([]);

    const tag = projectHubOutboxNotificationTag(ENV_A, "very-long-outbox-message-uuid-1234567890");
    expect(tag).toMatch(/^hub-[0-9a-f]{16}$/);
    expect(tag.length).toBeLessThanOrEqual(24);
  });
});
