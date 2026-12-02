import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";

import {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  agentActivityWidgetTimeline,
} from "./agentActivityWidgetTimeline";

const now = Date.parse("2026-10-18T10:00:00.000Z");

type Row = RelayAgentActivityAggregateState["activities"][number];

function row(phase: Row["phase"], status: string): Row {
  return {
    environmentId: "env-1" as EnvironmentId,
    threadId: `thread-${phase}` as ThreadId,
    projectTitle: "t3code",
    threadTitle: `Thread ${phase}`,
    modelTitle: "GPT-5.5",
    phase,
    status,
    updatedAt: "2026-10-18T09:59:00.000Z",
    deepLink: `/threads/env-1/thread-${phase}`,
  };
}

function aggregate(activities: ReadonlyArray<Row>): RelayAgentActivityAggregateState {
  return {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activities.length,
    updatedAt: "2026-10-18T09:59:00.000Z",
    activities,
  };
}

describe("agentActivityWidgetTimeline", () => {
  it("marks unfinished rows out of date once the widget can no longer vouch for them", () => {
    const timeline = agentActivityWidgetTimeline(
      {
        kind: "snapshot",
        aggregate: aggregate([row("running", "Working"), row("completed", "Done")]),
      },
      now,
    );

    expect(timeline.map((entry) => entry.date.getTime())).toEqual([
      now,
      now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
    ]);
    expect(timeline[0]?.props.activities.map((entry) => entry.phase)).toEqual([
      "running",
      "completed",
    ]);
    expect(timeline[1]?.props.activities.map((entry) => [entry.phase, entry.status])).toEqual([
      ["stale", "Out of date"],
      ["completed", "Done"],
    ]);
  });

  it("keeps finished outcomes on a single entry", () => {
    const timeline = agentActivityWidgetTimeline(
      { kind: "snapshot", aggregate: aggregate([row("failed", "Failed")]) },
      now,
    );

    expect(timeline).toHaveLength(1);
    expect(timeline[0]?.props.activities[0]?.phase).toBe("failed");
  });

  it("populates translated childrenLabels and clears children on the stale entry", () => {
    const withChildren: Row = {
      ...row("running", "Working"),
      children: {
        activeCount: 3,
        titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
        waitingCount: 1,
      },
    };
    const timeline = agentActivityWidgetTimeline(
      { kind: "snapshot", aggregate: aggregate([withChildren]) },
      now,
    );
    expect(timeline).toHaveLength(2);
    expect(timeline[0]?.props.text?.childrenLabels).toEqual({
      "3:1": "3 agents · 1 waiting",
    });
    expect(timeline[0]?.props.text?.childrenTemplates).toMatchObject({
      locale: "en",
      working: {
        one: "{count} agent working",
        other: "{count} agents working",
      },
      waiting: {
        one: "{count} agent waiting",
        other: "{count} agents waiting",
      },
      mixed: {
        "other:one": "{activeCount} agents · {waitingCount} waiting",
      },
    });
    expect(timeline[0]?.props.activities[0]?.children).toEqual(withChildren.children);
    expect(timeline[1]?.props.activities[0]?.children).toBeUndefined();
  });
});
