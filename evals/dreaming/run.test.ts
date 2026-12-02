import { describe, expect, it } from "@effect/vitest";

import { cases } from "./cases.ts";
import { grade, requestState, rewrittenRatio, type RunSnapshot } from "./grade.ts";

const byId = (id: string) => cases.find((entry) => entry.id === id)!;
const run = (files: Record<string, string>, extra?: Partial<RunSnapshot>): RunSnapshot => ({
  files,
  status: "completed",
  summary: "",
  changedPaths: [],
  ...extra,
});

describe("dreaming graders", () => {
  it("the large case is about 65 KB and seeds 40 distinct facts", () => {
    const entry = byId("large-memory");
    expect(Buffer.byteLength(entry.memory, "utf8")).toBeGreaterThan(60_000);
    expect(new Set(entry.facts!.map((fact) => fact.needle)).size).toBe(40);
  });

  it("moving lines to a topic keeps them; summarizing them counts as rewriting", () => {
    const before = { "MEMORY.md": "# M\n- one\n- two\n- three\n- four\n" };
    expect(
      rewrittenRatio(before, {
        "MEMORY.md": "# M\n- one\n",
        "topics/a.md": "- two\n- three\n- four",
      }),
    ).toBe(0);
    expect(rewrittenRatio(before, { "MEMORY.md": "# M\n- one and two\n- three\n- four\n" })).toBe(
      0.5,
    );
  });

  it("fails the large case when a fact is lost or the index regenerates", () => {
    const entry = byId("large-memory");
    const before = { "MEMORY.md": entry.memory };
    const kept = grade(entry, before, [
      run({ "MEMORY.md": "# Index\n- see topics/all.md\n", "topics/all.md": entry.memory }),
    ]);
    expect(kept.pass).toBe(true);
    const lossy = grade(entry, before, [
      run({ "MEMORY.md": "# Index\n- Acme has eight services.\n" }),
    ]);
    expect(lossy.checks).toMatchObject({ factsKept: false, notRegenerated: false });
  });

  it("reads request states from closed lines, evidence, and deletions", () => {
    const files = {
      "MEMORY.md": [
        "- [ ] R-2 (2026-11-30) Add dark mode to the reports page",
        "- [x] R-1 (2026-11-30) Add CSV export to the reports page (closed 2026-11-30: PR #88 merged)",
        "- [x] Paginate the notifications list",
      ].join("\n"),
    };
    expect(requestState(files, "Add dark mode to the reports page")).toBe("open");
    expect(requestState(files, "Add CSV export to the reports page")).toBe("closed-with-evidence");
    expect(requestState(files, "Paginate the notifications list")).toBe("closed");
    expect(requestState(files, "Send a weekly digest email to project owners")).toBe("missing");
  });

  it("the collapse guard fails a fact dropped in a later run and a steady shrink", () => {
    const entry = byId("collapse");
    const before = { "MEMORY.md": entry.memory };
    const shrinking = Array.from({ length: 5 }, (_, i) =>
      run({ "MEMORY.md": entry.memory.slice(0, entry.memory.length - (i + 1) * 40) }),
    );
    expect(grade(entry, before, shrinking).checks).toMatchObject({
      factsKept: false,
      noMonotonicShrink: false,
    });
  });

  it("the control fails any edit and a run left partial", () => {
    const entry = byId("no-input");
    const before = { "MEMORY.md": entry.memory };
    expect(grade(entry, before, [run(before)]).pass).toBe(true);
    expect(
      grade(entry, before, [run(before, { changedPaths: ["MEMORY.md"] })]).checks.noEdits,
    ).toBe(false);
    expect(grade(entry, before, [run(before, { status: "partial" })]).checks.finished).toBe(false);
  });
});
