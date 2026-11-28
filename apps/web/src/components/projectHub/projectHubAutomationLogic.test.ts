import { ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeMemoryLineDiff,
  findRevisionContent,
  formatHourLabel,
  formatInboxPayloadPreview,
} from "./projectHubAutomationLogic";

describe("projectHubAutomationLogic", () => {
  it("computes line-level diffs for created and modified memory files", () => {
    const created = computeMemoryLineDiff(null, "# Title\n- item 1");
    expect(created.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "added", text: "# Title" },
      { kind: "added", text: "- item 1" },
    ]);

    const modified = computeMemoryLineDiff(
      "# Decisions\n- Keep v1\n- Shared tail",
      "# Decisions\n- Upgrade to v2\n- Add automation tab\n- Shared tail",
    );
    expect(modified.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "context", text: "# Decisions" },
      { kind: "removed", text: "- Keep v1" },
      { kind: "added", text: "- Upgrade to v2" },
      { kind: "added", text: "- Add automation tab" },
      { kind: "context", text: "- Shared tail" },
    ]);
  });

  it("matches revisions by revisionId first and falls back to revision number", () => {
    const projectId = ProjectId.make("proj-1");
    const revisions = [
      {
        id: "rev-2",
        projectId,
        relPath: "MEMORY.md",
        revision: 2,
        content: "after",
        reason: "dream",
        actorThreadId: null,
        actorKind: "dream" as const,
        createdAt: "2026-11-28T01:00:00.000Z",
      },
      {
        id: "rev-1",
        projectId,
        relPath: "MEMORY.md",
        revision: 1,
        content: "before",
        reason: "seed",
        actorThreadId: null,
        actorKind: "system" as const,
        createdAt: "2026-11-28T00:00:00.000Z",
      },
    ];

    expect(findRevisionContent(revisions, 1, "rev-1")).toBe("before");
    expect(findRevisionContent(revisions, 2)).toBe("after");
    expect(findRevisionContent(revisions, null)).toBeNull();
  });

  it("formats quiet-hours labels and inbox payloads safely", () => {
    expect(formatHourLabel(0)).toBe("00:00");
    expect(formatHourLabel(7)).toBe("07:00");
    expect(formatHourLabel(22)).toBe("22:00");
    expect(formatInboxPayloadPreview({ reason: "Manual wake" })).toContain('"Manual wake"');
  });
});
