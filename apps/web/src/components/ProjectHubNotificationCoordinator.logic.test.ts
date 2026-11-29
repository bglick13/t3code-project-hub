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
  urgentUnreadCount = alerts.length,
): ProjectHubSummary => ({
  projectId,
  enabled,
  goal: "Ship Hub",
  coordinatorThreadId: null,
  unreadOutboxCount: urgentUnreadCount,
  urgentUnreadCount,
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
      ]).delivered,
    ).toEqual([]);

    // New urgent alert at exact same millisecond fires once (even when id sorts earlier).
    const second = gate.observe(ENV_A, [
      makeSummary([
        makeAlert("msg-old", "Urgent alert", "2026-11-28T01:00:00.000Z", 1),
        makeAlert("msg-new", "Deploy failed", "2026-11-28T01:00:00.000Z", 2),
      ]),
    ]).delivered;
    expect(second.map((d) => d.alert.id)).toEqual(["msg-new"]);

    // Simulated reconnect / duplicate snapshot with the same alerts never re-fires.
    expect(
      gate.observe(ENV_A, [
        makeSummary([
          makeAlert("msg-old", "Urgent alert", "2026-11-28T01:00:00.000Z", 1),
          makeAlert("msg-new", "Deploy failed", "2026-11-28T01:00:00.000Z", 2),
        ]),
      ]).delivered,
    ).toEqual([]);

    // Another new alert after reconnect fires once.
    const fourth = gate.observe(ENV_A, [
      makeSummary([
        makeAlert("msg-new", "Deploy failed", "2026-11-28T01:00:00.000Z", 2),
        makeAlert("msg-after-reconnect", "Urgent alert", "2026-11-28T01:05:00.000Z", 3),
      ]),
    ]).delivered;
    expect(fourth.map((d) => d.alert.id)).toEqual(["msg-after-reconnect"]);
  });

  it("never replays 11 preexisting alerts in the exact same millisecond when one is acknowledged (even if truncated or exposed later)", () => {
    const sameMs = "2026-11-28T01:00:00.000Z";

    // Case 1: With monotonic seq, even if the initial snapshot was truncated to top 10 (hiding seq 1).
    const seqGate = createProjectHubUrgentNotificationGate();
    const sameMsAlerts = Array.from({ length: 11 }, (_, idx) => {
      const seq = idx + 1; // 1 .. 11
      return makeAlert(`msg-${String(seq).padStart(2, "0")}`, `Alert ${seq}`, sameMs, seq);
    });

    // Initial snapshot exposes seq 2..11 of 11 unread (hiding seq 1 at the exact same ms).
    expect(
      seqGate.observe(ENV_A, [makeSummary(sameMsAlerts.slice(1), true, PROJ_1, 11)]).delivered,
    ).toEqual([]);

    // User acknowledges msg-11 -> msg-01 is now exposed in the snapshot alongside msg-02..msg-10.
    // It sat below the truncated window, so it must NEVER fire!
    expect(seqGate.observe(ENV_A, [makeSummary(sameMsAlerts.slice(0, 10))]).delivered).toEqual([]);

    // Truly new 12th alert at the exact same millisecond with seq 12 fires once.
    const msg12 = makeAlert("msg-12", "Alert 12", sameMs, 12);
    const fresh = seqGate.observe(ENV_A, [
      makeSummary([...sameMsAlerts.slice(0, 10), msg12]),
    ]).delivered;
    expect(fresh.map((d) => d.alert.id)).toEqual(["msg-12"]);
    expect(
      seqGate.observe(ENV_A, [makeSummary([...sameMsAlerts.slice(0, 10), msg12])]).delivered,
    ).toEqual([]);

    // Case 2: Fallback without seq uses strict total order on (deliveredAtMs, id).
    const fallbackGate = createProjectHubUrgentNotificationGate();
    const noSeqAlerts = Array.from({ length: 11 }, (_, idx) => {
      const n = idx + 1;
      return makeAlert(`alert-${String(n).padStart(2, "0")}`, `Alert ${n}`, sameMs);
    });
    // Initial snapshot has top-10 by id DESC (alert-11 .. alert-02), hiding alert-01.
    expect(
      fallbackGate.observe(ENV_A, [makeSummary(noSeqAlerts.slice(1).reverse(), true, PROJ_1, 11)])
        .delivered,
    ).toEqual([]);
    // Acknowledge alert-11 -> alert-01 appears; ("alert-01" < "alert-02") so it NEVER fires.
    expect(
      fallbackGate.observe(ENV_A, [makeSummary(noSeqAlerts.slice(0, 10).reverse())]).delivered,
    ).toEqual([]);
  });

  it("fires ALL alerts in a burst of >10 fresh urgent alerts without skipping any", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const baseMs = Date.parse("2026-11-28T01:00:00.000Z");

    // Seed with one preexisting alert.
    const seed = makeAlert("msg-01", "Seed", new Date(baseMs).toISOString(), 1);
    expect(gate.observe(ENV_A, [makeSummary([seed])]).delivered).toEqual([]);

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

    const delivered = gate.observe(ENV_A, [makeSummary([seed, ...burst])]).delivered;
    expect(delivered).toHaveLength(15);
    expect(delivered.map((d) => d.alert.id)).toEqual(burst.map((a) => a.id));

    // Re-observing the same burst never replays any alert.
    expect(gate.observe(ENV_A, [makeSummary([seed, ...burst])]).delivered).toEqual([]);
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
    expect(gate.observe(ENV_A, [makeSummary(alerts.slice(0, 10))]).delivered).toEqual([]);

    // User acknowledges msg-11 -> top-10 window slides to msg-10 .. msg-1.
    // msg-1 is older than watermark (msg-11) and must NOT be replayed as new.
    expect(gate.observe(ENV_A, [makeSummary(alerts.slice(1, 11))]).delivered).toEqual([]);

    // Truly new alerts arriving in DESC order both fire once, advancing the watermark.
    const msg12 = makeAlert("msg-12", "Alert 12", new Date(baseMs + 12 * 60_000).toISOString(), 12);
    const msg13 = makeAlert("msg-13", "Alert 13", new Date(baseMs + 13 * 60_000).toISOString(), 13);
    const fresh = gate.observe(ENV_A, [
      makeSummary([msg13, msg12, ...alerts.slice(1, 9)]),
    ]).delivered;
    expect(fresh.map((d) => d.alert.id)).toEqual(["msg-13", "msg-12"]);

    // Repeating the same snapshot never replays.
    expect(
      gate.observe(ENV_A, [makeSummary([msg13, msg12, ...alerts.slice(1, 9)])]).delivered,
    ).toEqual([]);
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

    expect(gate.observe(ENV_A, summaries).delivered).toEqual([]);
    expect(gate.observe(ENV_A, summaries).delivered).toEqual([]);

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
    expect(sameMsGate.observe(ENV_A, sameMsSummaries).delivered).toEqual([]);
    expect(sameMsGate.observe(ENV_A, sameMsSummaries).delivered).toEqual([]);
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
    ]).delivered;
    expect(deliveries.map((d) => [d.alert.id, d.level])).toEqual([
      ["msg-urgent", "urgent"],
      ["msg-question", "attention"],
    ]);
  });

  it("emits a quiet-hours release that shares its delivery time with an urgent alert already seen", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const releasedAt = "2026-11-28T07:00:00.000Z";
    gate.observe(ENV_A, [makeSummary([])]);

    // Urgent row 2 broke through quiet hours and was seen at the release instant.
    const urgent = makeAlert("msg-urgent", "Deploy failed", releasedAt, 2);
    expect(gate.observe(ENV_A, [makeSummary([urgent])]).delivered).toHaveLength(1);

    // Attention row 1 was inserted earlier and is promoted at the same instant.
    const released = gate.observe(ENV_A, [
      {
        ...makeSummary([urgent]),
        unreadAttentionOutbox: [makeAlert("msg-question", "Which region?", releasedAt, 1)],
      },
    ]).delivered;
    expect(released.map((d) => [d.alert.id, d.level])).toEqual([["msg-question", "attention"]]);
  });

  it("catches up after a reconnect without replaying alerts it already showed", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const seen = makeAlert("msg-seen", "Seen", "2026-11-28T01:00:00.000Z", 1);
    gate.observe(ENV_A, [makeSummary([])]);
    expect(gate.observe(ENV_A, [makeSummary([seen])]).delivered).toHaveLength(1);

    gate.disconnect(ENV_A);
    const missed = makeAlert("msg-missed", "Missed", "2026-11-28T01:02:00.000Z", 2);
    const afterReconnect = gate.observe(ENV_A, [makeSummary([seen, missed])]);
    expect(afterReconnect.delivered.map((d) => d.alert.id)).toEqual(["msg-missed"]);
    expect(afterReconnect.retired).toEqual([]);
  });

  it("retires an alert once it is read, but not when newer attention alerts push it past the preview cap", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const at = (minute: number) => `2026-11-28T01:${String(minute).padStart(2, "0")}:00.000Z`;
    const question = (n: number) => makeAlert(`q${n}`, `Question ${n}`, at(n), n);
    const attention = (alerts: ReadonlyArray<ProjectOutboxUrgentAlert>, count = alerts.length) => ({
      ...makeSummary([]),
      attentionUnreadCount: count,
      unreadAttentionOutbox: alerts,
    });
    gate.observe(ENV_A, [attention([])]);
    gate.observe(ENV_A, [attention([question(1), question(2)])]);

    const read = gate.observe(ENV_A, [attention([question(2)])]);
    expect(read.retired.map((d) => d.alert.id)).toEqual(["q1"]);

    // Ten newer questions push q2 out of the preview window while it stays unread.
    const newer = Array.from({ length: 10 }, (_, idx) => question(idx + 3));
    const pushed = gate.observe(ENV_A, [attention(newer, 11)]);
    expect(pushed.delivered).toHaveLength(10);
    expect(pushed.retired).toEqual([]);

    // Answering q12 slides q2 back into view: still not new, and nothing else is retired.
    const slid = gate.observe(ENV_A, [attention([question(2), ...newer.slice(0, 9)])]);
    expect(slid.delivered).toEqual([]);
    expect(slid.retired.map((d) => d.alert.id)).toEqual(["q12"]);
  });

  it("never fires an attention alert hidden below a truncated window released in one instant", () => {
    const gate = createProjectHubUrgentNotificationGate();
    const releasedAt = "2026-11-28T07:00:00.000Z";
    const released = Array.from({ length: 12 }, (_, idx) =>
      makeAlert(`q${idx + 1}`, `Question ${idx + 1}`, releasedAt, idx + 1),
    );
    const attention = (alerts: ReadonlyArray<ProjectOutboxUrgentAlert>, count: number) => ({
      ...makeSummary([]),
      attentionUnreadCount: count,
      unreadAttentionOutbox: alerts,
    });
    gate.observe(ENV_A, [attention([], 0)]);

    // The server previews the newest 10 of the 12 released questions.
    expect(gate.observe(ENV_A, [attention(released.slice(2), 12)]).delivered).toHaveLength(10);
    // Reading q12 exposes q2, which was hidden rather than delivered after the user looked.
    expect(gate.observe(ENV_A, [attention(released.slice(1, 11), 11)]).delivered).toEqual([]);
  });

  it("ignores disabled projects and produces compact notification tags", () => {
    const gate = createProjectHubUrgentNotificationGate();
    gate.observe(ENV_A, []);

    expect(
      gate.observe(ENV_A, [
        makeSummary([makeAlert("msg-disabled", "Urgent", "2026-11-28T01:00:00.000Z", 1)], false),
      ]).delivered,
    ).toEqual([]);

    const tag = projectHubOutboxNotificationTag(ENV_A, "very-long-outbox-message-uuid-1234567890");
    expect(tag).toMatch(/^hub-[0-9a-f]{16}$/);
    expect(tag.length).toBeLessThanOrEqual(24);
  });
});
