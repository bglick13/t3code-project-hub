import { describe, expect, it } from "@effect/vitest";

import * as Requests from "./ProjectMemoryRequests.ts";

const index = (requests: string) =>
  `# Project Memory Index\n\n## Current Focus\n- Ship v2\n\n## Open User Requests\n${requests}\n\n## Links\n- topics/a.md\n`;

describe("assignRequestIds", () => {
  it("tags untagged bullets in the requests section only, and keeps tagged ones", () => {
    const { content, assigned } = Requests.assignRequestIds(
      index(
        "- [ ] R-4 (2026-11-01) Already tagged\n- Add dark mode\n* [ ] Export CSV\n  - nested detail stays\n- [x] Old done thing\n- (none)",
      ),
      { today: "2026-11-30", lastNumber: 4 },
    );
    expect(assigned).toEqual(["R-5", "R-6", "R-7"]);
    expect(content).toContain("- [ ] R-4 (2026-11-01) Already tagged");
    expect(content).toContain("- [ ] R-5 (2026-11-30) Add dark mode");
    expect(content).toContain("- [ ] R-6 (2026-11-30) Export CSV");
    expect(content).toContain("  - nested detail stays");
    expect(content).toContain(
      "- [x] R-7 (2026-11-30) Old done thing (closed 2026-11-30: closed before request IDs)",
    );
    expect(content).toContain("- (none)");
    // Bullets outside the section are not requests.
    expect(content).toContain("## Current Focus\n- Ship v2");
    expect(content).toContain("## Links\n- topics/a.md");
  });

  it("leaves bullets inside a code fence alone and is idempotent", () => {
    const source = index("```\n- not a request\n```\n- Real request");
    const once = Requests.assignRequestIds(source, { today: "2026-11-30", lastNumber: 0 });
    expect(once.assigned).toEqual(["R-1"]);
    expect(once.content).toContain("```\n- not a request\n```");
    const twice = Requests.assignRequestIds(once.content, { today: "2026-12-01", lastNumber: 1 });
    expect(twice.assigned).toEqual([]);
    expect(twice.content).toBe(once.content);
  });
});

describe("droppedOpenRequests", () => {
  const before = index("- [ ] R-1 (2026-11-01) Keep me\n- [ ] R-2 (2026-11-02) And me");

  it("flags an open request removed, reworded or checked off by hand", () => {
    expect(Requests.droppedOpenRequests(before, index("- [ ] R-2 (2026-11-02) And me"))).toEqual([
      "R-1",
    ]);
    expect(
      Requests.droppedOpenRequests(
        before,
        index("- [ ] R-1 (2026-11-01) Keep me, reworded\n- [ ] R-2 (2026-11-02) And me"),
      ),
    ).toEqual(["R-1"]);
    expect(
      Requests.droppedOpenRequests(
        before,
        index("- [x] R-1 (2026-11-01) Keep me\n- [ ] R-2 (2026-11-02) And me"),
      ),
    ).toEqual(["R-1"]);
  });

  it("allows moving lines and editing the rest of the file", () => {
    const moved = `# Index\n\n## Open User Requests\n- [ ] R-2 (2026-11-02) And me\n- [ ] R-1 (2026-11-01) Keep me\n`;
    expect(Requests.droppedOpenRequests(before, moved)).toEqual([]);
  });

  it("does not count a request hidden in a code fence as kept", () => {
    const fenced = index("```\n- [ ] R-1 (2026-11-01) Keep me\n```\n- [ ] R-2 (2026-11-02) And me");
    expect(Requests.droppedOpenRequests(before, fenced)).toEqual(["R-1"]);
  });
});

describe("request guard edge cases", () => {
  it("protects bullets that have no ID yet, and lets them gain one", () => {
    const before = index("- Add CSV export\n- Fix login");
    expect(Requests.droppedOpenRequests(before, index("- Fix login"))).toEqual([
      '"Add CSV export"',
    ]);
    expect(
      Requests.droppedOpenRequests(
        before,
        index("- [ ] R-1 (2026-11-30) Add CSV export\n- [ ] R-2 (2026-11-30) Fix login"),
      ),
    ).toEqual([]);
  });

  it("does not count a request moved out of its section as kept", () => {
    const before = index("- [ ] R-1 (2026-11-01) Keep me");
    const smuggled = `# Index\n\n## Notes\n- [ ] R-1 (2026-11-01) Keep me\n\n## Open User Requests\n`;
    expect(Requests.droppedOpenRequests(before, smuggled)).toEqual(["R-1"]);
  });

  it("close and remove skip lines inside code fences", () => {
    const content = index("```\n- [ ] R-1 (2026-11-01) Example\n```\n- [ ] R-1 (2026-11-01) Real");
    const closed = Requests.closeRequest(content, {
      id: "R-1",
      evidence: "done",
      today: "2026-11-02",
    });
    expect(closed.ok && closed.line).toBe("- [x] R-1 (2026-11-01) Real (closed 2026-11-02: done)");
    expect(Requests.removeRequestLine(content, "R-1")?.line).toBe("- [ ] R-1 (2026-11-01) Real");
    expect(
      Requests.closeRequest("```\n- [ ] R-9 (2026-11-01) x\n```", {
        id: "R-9",
        evidence: "y",
        today: "2026-11-02",
      }).ok,
    ).toBe(false);
  });

  it("does not treat a fence marker with trailing non-whitespace text as a closing fence", () => {
    const before = index("- [ ] R-1 (2026-11-01) Real request");
    // Backtick fence containing ```ts and ```foo must stay open until a bare closing fence.
    const backtickTricky = index(
      [
        "```md",
        "```ts",
        "- [ ] R-1 (2026-11-01) Real request",
        "```foo",
        "- [ ] R-2 (2026-11-02) Still fenced",
        "```   \t",
      ].join("\n"),
    );
    expect(Requests.droppedOpenRequests(before, backtickTricky)).toEqual(["R-1"]);
    expect(Requests.parseRequests(backtickTricky, { sectionOnly: true })).toEqual([]);
    expect(
      Requests.closeRequest(backtickTricky, { id: "R-1", evidence: "done", today: "2026-11-03" })
        .ok,
    ).toBe(false);

    // Tilde fence containing ~~~ts / ~~~foo must stay open until a bare tilde closing fence.
    const tildeTricky = index(
      [
        "~~~md",
        "~~~ts",
        "- [ ] R-1 (2026-11-01) Real request",
        "~~~foo",
        "```",
        "- [ ] R-2 (2026-11-02) Still fenced",
        "~~~~  ",
        "- [ ] R-3 (2026-11-03) Outside after bare tilde close",
      ].join("\n"),
    );
    expect(Requests.droppedOpenRequests(before, tildeTricky)).toEqual(["R-1"]);
    expect(Requests.parseRequests(tildeTricky, { sectionOnly: true }).map((r) => r.id)).toEqual([
      "R-3",
    ]);

    // Inline backtick code spans like ```foo``` do not open a code fence.
    const inlineCodeThenRequest = index("```inline```\n- [ ] R-1 (2026-11-01) Real request");
    expect(Requests.droppedOpenRequests(before, inlineCodeThenRequest)).toEqual([]);
  });
});

describe("request lifecycle", () => {
  it("closes with evidence, archives after 7 days, and reopens", () => {
    const open = index("- [ ] R-3 (2026-10-01) Add export");
    expect(Requests.closeRequest(open, { id: "R-3", evidence: " ", today: "2026-11-01" })).toEqual({
      ok: false,
      reason: "closing a request needs evidence",
    });
    const closed = Requests.closeRequest(open, {
      id: "R-3",
      evidence: "Task #12 completed\nwith export",
      today: "2026-11-01",
    });
    expect(closed).toEqual({
      ok: true,
      line: "- [x] R-3 (2026-10-01) Add export (closed 2026-11-01: Task #12 completed with export)",
      content: expect.stringContaining("closed 2026-11-01"),
    });
    if (!closed.ok) return;
    expect(
      Requests.closeRequest(closed.content, { id: "R-3", evidence: "x", today: "2026-11-02" }),
    ).toMatchObject({ ok: false });

    expect(Requests.takeArchivableRequests(closed.content, "2026-11-07").archived).toEqual([]);
    const archived = Requests.takeArchivableRequests(closed.content, "2026-11-08");
    expect(archived.archived).toEqual([closed.line]);
    expect(archived.content).not.toContain("R-3");

    expect(Requests.reopenedLine(closed.line)).toBe("- [ ] R-3 (2026-10-01) Add export");
    const reopened = Requests.appendToRequestSection(
      archived.content,
      Requests.reopenedLine(closed.line),
    );
    expect(reopened).toContain(
      "## Open User Requests\n- [ ] R-3 (2026-10-01) Add export\n\n## Links",
    );
  });

  it("adds a requests section when a file has none", () => {
    expect(Requests.appendToRequestSection("# Index\n", "- [ ] R-1 (2026-11-01) x")).toBe(
      "# Index\n\n## Open User Requests\n- [ ] R-1 (2026-11-01) x\n",
    );
  });

  it("flags requests open over 30 days and never closed ones", () => {
    const content = index(
      "- [ ] R-1 (2026-10-01) Old\n- [ ] R-2 (2026-11-15) New\n- [x] R-3 (2026-09-01) Done (closed 2026-09-02: shipped)",
    );
    expect(Requests.staleRequestIds(content, "2026-11-30")).toEqual(["R-1"]);
    expect(Requests.maxRequestNumber(content, "- [ ] R-9 (2026-01-01) x")).toBe(9);
  });

  it("ignores request-shaped examples outside Open User Requests for lookup, close, remove, and archiving while keeping heading-free archive parsing", () => {
    const withOutsideExamples = [
      "# Project Memory Index",
      "",
      "## Conventions",
      "- [ ] R-3 (2026-01-01) Example open request outside section",
      "- [x] R-4 (2026-01-01) Example closed request outside section (closed 2026-01-02: example)",
      "",
      "## Open User Requests",
      "- [ ] R-3 (2026-11-01) Real open request",
      "- [x] R-5 (2026-11-01) Real old closed request (closed 2026-11-02: PR #5)",
      "",
      "## Links",
      "- topics/a.md",
      "",
    ].join("\n");

    expect(
      Requests.parseRequests(withOutsideExamples, { sectionOnly: true }).map((r) => r.id),
    ).toEqual(["R-3", "R-5"]);

    const closed = Requests.closeRequest(withOutsideExamples, {
      id: "R-3",
      evidence: "PR #30 merged",
      today: "2026-11-20",
    });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.content).toContain("- [ ] R-3 (2026-01-01) Example open request outside section");
    expect(closed.content).toContain(
      "- [x] R-3 (2026-11-01) Real open request (closed 2026-11-20: PR #30 merged)",
    );

    // An ID that only exists outside Open User Requests cannot be closed.
    const outsideOnly = Requests.closeRequest(
      "# Index\n\n## Notes\n- [ ] R-9 (2026-01-01) Example only\n\n## Open User Requests\n",
      { id: "R-9", evidence: "done", today: "2026-11-20" },
    );
    expect(outsideOnly).toEqual({
      ok: false,
      reason: "request R-9 is not under Open User Requests",
    });

    // removeRequestLine scoped to section skips the outside example and removes only the real line.
    const removed = Requests.removeRequestLine(withOutsideExamples, "R-3", { sectionOnly: true });
    expect(removed?.line).toBe("- [ ] R-3 (2026-11-01) Real open request");
    expect(removed?.content).toContain(
      "- [ ] R-3 (2026-01-01) Example open request outside section",
    );

    // takeArchivableRequests leaves closed examples outside the section untouched.
    const archived = Requests.takeArchivableRequests(withOutsideExamples, "2026-11-20");
    expect(archived.archived).toEqual([
      "- [x] R-5 (2026-11-01) Real old closed request (closed 2026-11-02: PR #5)",
    ]);
    expect(archived.content).toContain(
      "- [x] R-4 (2026-01-01) Example closed request outside section (closed 2026-01-02: example)",
    );

    // Heading-free archive format still parses and removes requests without sectionOnly.
    const archiveFile =
      "# Archived requests (2026)\n\n- [x] R-5 (2026-11-01) Real old closed request (closed 2026-11-02: PR #5)\n";
    expect(Requests.parseRequests(archiveFile).map((r) => r.id)).toEqual(["R-5"]);
    expect(Requests.removeRequestLine(archiveFile, "R-5")?.line).toBe(
      "- [x] R-5 (2026-11-01) Real old closed request (closed 2026-11-02: PR #5)",
    );
  });
});
