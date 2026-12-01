// @effect-diagnostics nodeBuiltinImport:off - each test gets its own temporary memory directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const testLayer = () =>
  ProjectHubLayer.layerTest(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-memory-"))).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

const setup = Effect.fn("test.setup")(function* () {
  yield* TestClock.setTime(Date.parse("2026-11-01T12:00:00.000Z"));
  const hub = yield* ProjectHubService.ProjectHubService;
  const projectId = ProjectId.make("proj-memory");
  yield* hub.enable({ projectId, coordinatorModelSelection: null, createCoordinatorThread: false });
  const memory = yield* ProjectMemoryService.ProjectMemoryService;
  const index = yield* memory.read(projectId, "MEMORY.md");
  yield* memory.write({
    projectId,
    relPath: "MEMORY.md",
    content: `${index.content}\n## Open User Requests\n- Add CSV export\n- Fix login\n`,
    expectedRevision: index.revision,
    actorKind: "user",
  });
  return { projectId, memory };
});

const failure = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) ? String(exit.cause) : "");

it.effect("edit replaces text that matches exactly once at the expected revision", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const file = yield* memory.read(projectId, "decisions.md");
    const edit = (oldStr: string, expectedRevision = file.revision) =>
      Effect.exit(
        memory.edit({
          projectId,
          relPath: "decisions.md",
          oldStr,
          newStr: "Record every decision.",
          expectedRevision,
          actorKind: "worker",
        }),
      );
    expect(failure(yield* edit("no such text"))).toContain("not found");
    expect(failure(yield* edit("d"))).toContain("include more surrounding text");
    expect(failure(yield* edit("Record durable", file.revision + 1))).toContain(
      `expected revision ${file.revision + 1}`,
    );
    const done = yield* edit("Record durable decisions with date and rationale.");
    expect(Exit.isSuccess(done)).toBe(true);
    expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
      "Record every decision.",
    );
  }).pipe(Effect.provide(testLayer())),
);

it.effect("agents must pass expectedRevision to replace an existing file", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const blind = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "decisions.md",
        content: "# Gone\n",
        actorKind: "coordinator",
      }),
    );
    expect(failure(blind)).toContain("expectedRevision");
    const created = yield* Effect.exit(
      memory.write({ projectId, relPath: "topics/new.md", content: "# New\n", actorKind: "dream" }),
    );
    expect(Exit.isSuccess(created)).toBe(true);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("open requests survive agent writes and close only with evidence", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const index = yield* memory.read(projectId, "MEMORY.md");
    expect(index.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
    expect(index.content).toContain("- [ ] R-2 (2026-11-01) Fix login");

    const dropped = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: index.content.replace("- [ ] R-2 (2026-11-01) Fix login\n", ""),
        expectedRevision: index.revision,
        actorKind: "dream",
      }),
    );
    expect(failure(dropped)).toContain("open request R-2");
    const ticked = yield* Effect.exit(
      memory.edit({
        projectId,
        relPath: "MEMORY.md",
        oldStr: "- [ ] R-2",
        newStr: "- [x] R-2",
        expectedRevision: index.revision,
        actorKind: "coordinator",
      }),
    );
    expect(failure(ticked)).toContain("open request R-2");

    // A new bullet from an agent gets the next ID.
    const added = yield* memory.append({
      projectId,
      relPath: "MEMORY.md",
      text: "- Dark mode",
      actorKind: "coordinator",
    });
    expect(added.content).toContain("- [ ] R-3 (2026-11-01) Dark mode");

    const closed = yield* memory.closeRequest({
      projectId,
      requestId: "R-2",
      evidence: "Task #7 fixed login",
      actorKind: "dream",
    });
    expect(closed.content).toContain(
      "- [x] R-2 (2026-11-01) Fix login (closed 2026-11-01: Task #7 fixed login)",
    );
    // The user may edit their own list.
    const userEdit = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: closed.content.replace("- [ ] R-1 (2026-11-01) Add CSV export\n", ""),
        expectedRevision: closed.revision,
        actorKind: "user",
      }),
    );
    expect(Exit.isSuccess(userEdit)).toBe(true);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("closed requests move to the read-only archive after 7 days and can be reopened", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    yield* memory.closeRequest({
      projectId,
      requestId: "R-1",
      evidence: "Shipped in v2",
      actorKind: "coordinator",
    });
    yield* TestClock.adjust("6 days");
    expect((yield* memory.maintainRequests({ projectId })).archived).toEqual([]);
    yield* TestClock.adjust("1 day");
    const maintained = yield* memory.maintainRequests({ projectId });
    expect(maintained.archived).toEqual(["R-1"]);
    expect((yield* memory.read(projectId, "MEMORY.md")).content).not.toContain("R-1");
    const archive = yield* memory.read(projectId, "archive/requests-2026.md");
    expect(archive.content).toContain("R-1 (2026-11-01) Add CSV export (closed 2026-11-01");

    const edited = yield* Effect.exit(
      memory.append({ projectId, relPath: archive.relPath, text: "- x", actorKind: "coordinator" }),
    );
    expect(failure(edited)).toContain("archive/ is kept by the server");

    const reopened = yield* memory.reopenRequest({
      projectId,
      requestId: "R-1",
      actorKind: "coordinator",
    });
    expect(reopened.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
    expect((yield* memory.read(projectId, archive.relPath)).content).not.toContain("R-1 ");
    // New requests never reuse an archived ID.
    const added = yield* memory.append({
      projectId,
      relPath: "MEMORY.md",
      text: "- Another",
      actorKind: "coordinator",
    });
    expect(added.content).toContain("R-3 (2026-11-08) Another");
  }).pipe(Effect.provide(testLayer())),
);

it("paged reads cut long files into line pages or a heading's section", () => {
  const content = Array.from({ length: 1_000 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n");
  const first = ProjectMemoryService.pageMemoryContent(content, {});
  expect(first.ok && first.page).toEqual({
    offset: 0,
    limit: 400,
    totalLines: 1_000,
    nextOffset: 400,
  });
  const last = ProjectMemoryService.pageMemoryContent(content, { offset: 900 });
  expect(last.ok && last.page?.nextOffset).toBeNull();
  const small = ProjectMemoryService.pageMemoryContent("# A\nshort", {});
  expect(small).toEqual({ ok: true, content: "# A\nshort", page: null });
  const section = ProjectMemoryService.pageMemoryContent("# A\none\n## B\ntwo\nthree\n## C\nfour", {
    section: "## B",
  });
  expect(section.ok && section.content).toBe("## B\ntwo\nthree");
  expect(ProjectMemoryService.pageMemoryContent("# A", { section: "Z" }).ok).toBe(false);
});

it.effect(
  "reopenRequest is atomic across archive and MEMORY.md when MEMORY.md exceeds MAX_MEMORY_FILE_BYTES, and skips request-shaped examples outside Open User Requests",
  () =>
    Effect.gen(function* () {
      const { projectId, memory } = yield* setup();
      yield* memory.closeRequest({
        projectId,
        requestId: "R-1",
        evidence: "Shipped in v2",
        actorKind: "coordinator",
      });
      yield* TestClock.adjust("8 days");
      const maintained = yield* memory.maintainRequests({ projectId });
      expect(maintained.archived).toEqual(["R-1"]);
      const archivePath = "archive/requests-2026.md";
      const archiveBefore = yield* memory.read(projectId, archivePath);
      expect(archiveBefore.content).toContain("R-1 (2026-11-01) Add CSV export");

      // Fill MEMORY.md right up to MAX_MEMORY_FILE_BYTES so reopening R-1 pushes it over the limit.
      const indexBefore = yield* memory.read(projectId, "MEMORY.md");
      const fillerLen =
        ProjectMemoryService.MAX_MEMORY_FILE_BYTES -
        Buffer.byteLength(indexBefore.content, "utf8") -
        4;
      yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: `${indexBefore.content}\n${"x".repeat(Math.max(0, fillerLen))}`,
        expectedRevision: indexBefore.revision,
        actorKind: "user",
      });

      const failed = yield* Effect.exit(
        memory.reopenRequest({
          projectId,
          requestId: "R-1",
          actorKind: "coordinator",
        }),
      );
      expect(failure(failed)).toContain("exceeds maximum memory file size");

      // The archived request MUST remain intact in both DB and disk (no partial removal).
      const archiveAfterFailure = yield* memory.read(projectId, archivePath);
      expect(archiveAfterFailure.revision).toBe(archiveBefore.revision);
      expect(archiveAfterFailure.content).toBe(archiveBefore.content);

      // Shrink MEMORY.md and place an example `- [ ] R-1` outside Open User Requests:
      // reopenRequest must ignore the outside example and reopen R-1 from the archive cleanly.
      const bloated = yield* memory.read(projectId, "MEMORY.md");
      yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: [
          "# Project Memory Index",
          "",
          "## Conventions",
          "- [ ] R-1 (2026-01-01) Example outside section",
          "",
          "## Open User Requests",
          "- [ ] R-2 (2026-11-01) Keep login working",
          "",
        ].join("\n"),
        expectedRevision: bloated.revision,
        actorKind: "user",
      });

      const reopened = yield* memory.reopenRequest({
        projectId,
        requestId: "R-1",
        actorKind: "coordinator",
      });
      expect(reopened.content).toContain("- [ ] R-1 (2026-01-01) Example outside section");
      expect(reopened.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
      expect((yield* memory.read(projectId, archivePath)).content).not.toContain(
        "R-1 (2026-11-01)",
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "reopenRequest returns success and reconciles the disk mirror when the second disk rename fails after SQLite commit",
  () =>
    Effect.gen(function* () {
      const rootDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-memory-reopen-rename-"),
      );
      let failMemoryIndexRenameRemaining = 0;
      const faultFsLayer = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) => {
              if (failMemoryIndexRenameRemaining > 0 && newPath.endsWith("MEMORY.md")) {
                failMemoryIndexRenameRemaining -= 1;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    description: "simulated post-commit rename failure",
                  }),
                );
              }
              return realFs.rename(oldPath, newPath);
            },
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      const layer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, faultFsLayer)),
      );

      yield* Effect.gen(function* () {
        const { projectId, memory } = yield* setup();
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memoryDir = db.memoryDir(projectId);

        // Close and archive both R-1 and R-2 so we can test transient and persistent rename faults.
        yield* memory.closeRequest({
          projectId,
          requestId: "R-1",
          evidence: "Shipped CSV",
          actorKind: "coordinator",
        });
        yield* memory.closeRequest({
          projectId,
          requestId: "R-2",
          evidence: "Fixed login",
          actorKind: "coordinator",
        });
        yield* TestClock.adjust("8 days");
        const maintained = yield* memory.maintainRequests({ projectId });
        expect(maintained.archived).toEqual(["R-1", "R-2"]);

        // 1. Transient failure on the 2nd rename (MEMORY.md): reopenRequest succeeds and immediate
        //    post-commit reconciliation heals MEMORY.md on disk.
        failMemoryIndexRenameRemaining = 1;
        const reopenedFirst = yield* memory.reopenRequest({
          projectId,
          requestId: "R-1",
          actorKind: "coordinator",
        });
        expect(reopenedFirst.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "MEMORY.md"), "utf8")).toBe(
          reopenedFirst.content,
        );
        expect(
          NodeFS.readFileSync(NodePath.join(memoryDir, "archive/requests-2026.md"), "utf8"),
        ).not.toContain("R-1 (2026-11-01)");

        // 2. Persistent failure (fails both the batch rename and immediate reconcile): reopenRequest
        //    still returns success because SQLite committed, and a subsequent write heals the disk.
        failMemoryIndexRenameRemaining = 2;
        const reopenedSecond = yield* memory.reopenRequest({
          projectId,
          requestId: "R-2",
          actorKind: "coordinator",
        });
        expect(reopenedSecond.content).toContain("- [ ] R-2 (2026-11-01) Fix login");
        // Disk mirror is momentarily stale on MEMORY.md until the next write/reconcile succeeds.
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "MEMORY.md"), "utf8")).not.toContain(
          "R-2 (2026-11-01)",
        );
        // Once the disk fault clears, the next memory write triggers deferred disk reconciliation.
        yield* memory.write({
          projectId,
          relPath: "topics/reconcile-trigger.md",
          content: "# Reconcile trigger\n",
          actorKind: "worker",
        });
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "MEMORY.md"), "utf8")).toBe(
          reopenedSecond.content,
        );
      }).pipe(Effect.provide(layer));
    }),
);
