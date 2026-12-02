import { describe, expect, it } from "@effect/vitest";

import {
  buildMemoryFileTree,
  expandMemoryAncestorFolders,
  filterMemoryFiles,
  flattenVisibleMemoryTree,
  getMemoryAncestorFolderIds,
  getMemoryFileBasename,
  isMemoryFolderCollapsedByDefault,
  isMemoryFolderExpanded,
  setMemoryFolderExpanded,
  sortMemoryFiles,
  toggleMemoryFolderExpanded,
  type MemoryTreeFileInput,
  type MemoryTreeFolderNode,
} from "./projectHubMemoryTree.ts";

function file(
  relPath: string,
  options?: { readonly pinned?: boolean; readonly summary?: string },
): MemoryTreeFileInput {
  return {
    relPath,
    pinned: options?.pinned ?? false,
    ...(options?.summary !== undefined ? { summary: options.summary } : {}),
  };
}

describe("projectHubMemoryTree", () => {
  it("keeps root files at top level with Laws and pinned files prominent", () => {
    const input = [
      file("topics/coordinator.md"),
      file("decisions.md"),
      file("MEMORY.md", { pinned: true }),
      file("INSTRUCTIONS.md", { pinned: true }),
      file("episodic/2026-11-28.md"),
      file("facts/2026-12-01.md"),
      file("decisions/001-v0-architecture.md"),
    ];

    const tree = buildMemoryFileTree(input);
    expect(
      tree.map((node) => (node.kind === "file" ? `file:${node.name}` : `folder:${node.name}`)),
    ).toEqual([
      "file:INSTRUCTIONS.md",
      "file:MEMORY.md",
      "file:decisions.md",
      "folder:decisions",
      "folder:facts",
      "folder:topics",
      "folder:episodic",
    ]);

    expect(sortMemoryFiles(input).map((entry) => entry.relPath)).toEqual([
      "INSTRUCTIONS.md",
      "MEMORY.md",
      "decisions.md",
      "decisions/001-v0-architecture.md",
      "facts/2026-12-01.md",
      "topics/coordinator.md",
      "episodic/2026-11-28.md",
    ]);
  });

  it("keeps INSTRUCTIONS.md above MEMORY.md even if unpinned, and sorts MEMORY.md before other equal-pin root files", () => {
    const input = [
      file("notes.md"),
      file("MEMORY.md"),
      file("alpha.md"),
      file("INSTRUCTIONS.md"),
      file("pinned-root.md", { pinned: true }),
    ];

    const tree = buildMemoryFileTree(input);
    expect(tree.map((node) => node.name)).toEqual([
      "INSTRUCTIONS.md",
      "pinned-root.md",
      "MEMORY.md",
      "alpha.md",
      "notes.md",
    ]);
  });

  it("groups arbitrarily nested subfolders with recursive and direct counts and clean basenames", () => {
    const input = [
      file("topics/overview.md"),
      file("topics/architecture/sync/v2.md"),
      file("topics/architecture/sync/v1.md"),
      file("topics/architecture/storage.md"),
      file("topics/archive/legacy.md"),
    ];

    const tree = buildMemoryFileTree(input);
    expect(tree).toHaveLength(1);
    const topics = tree[0] as MemoryTreeFolderNode;
    expect(topics.kind).toBe("folder");
    expect(topics.name).toBe("topics");
    expect(topics.path).toBe("topics");
    expect(topics.depth).toBe(0);
    expect(topics.fileCount).toBe(5);
    expect(topics.directFileCount).toBe(1);
    expect(topics.collapsedByDefault).toBe(false);

    expect(topics.children.map((child) => `${child.kind}:${child.name}`)).toEqual([
      "folder:architecture",
      "folder:archive",
      "file:overview.md",
    ]);

    const architecture = topics.children[0] as MemoryTreeFolderNode;
    expect(architecture.path).toBe("topics/architecture");
    expect(architecture.depth).toBe(1);
    expect(architecture.fileCount).toBe(3);
    expect(architecture.directFileCount).toBe(1);
    expect(architecture.children.map((child) => `${child.kind}:${child.name}`)).toEqual([
      "folder:sync",
      "file:storage.md",
    ]);

    const sync = architecture.children[0] as MemoryTreeFolderNode;
    expect(sync.path).toBe("topics/architecture/sync");
    expect(sync.depth).toBe(2);
    expect(sync.fileCount).toBe(2);
    expect(sync.children.map((child) => child.name)).toEqual(["v1.md", "v2.md"]);

    const archive = topics.children[1] as MemoryTreeFolderNode;
    expect(archive.collapsedByDefault).toBe(true);
    expect(archive.fileCount).toBe(1);
  });

  it("keeps nested pinned files visible at top level instead of hiding them inside collapsed folders", () => {
    const input = [
      file("INSTRUCTIONS.md", { pinned: true }),
      file("MEMORY.md", { pinned: true }),
      file("decisions.md"),
      file("episodic/pin.md", { pinned: true }),
      file("episodic/2026-11-28.md"),
      file("archive/only-pinned.md", { pinned: true }),
    ];

    const tree = buildMemoryFileTree(input);
    expect(
      tree.map((node) => (node.kind === "file" ? `file:${node.name}` : `folder:${node.name}`)),
    ).toEqual([
      "file:INSTRUCTIONS.md",
      "file:MEMORY.md",
      "file:archive/only-pinned.md",
      "file:episodic/pin.md",
      "file:decisions.md",
      "folder:episodic",
    ]);

    const rows = flattenVisibleMemoryTree(tree);
    expect(rows.map((row) => `${row.kind}:${row.node.name}`)).toEqual([
      "file:INSTRUCTIONS.md",
      "file:MEMORY.md",
      "file:archive/only-pinned.md",
      "file:episodic/pin.md",
      "file:decisions.md",
      "folder:episodic",
    ]);
    const episodicFolder = tree[tree.length - 1] as MemoryTreeFolderNode;
    expect(episodicFolder.fileCount).toBe(1);
  });

  it("normalizes redundant slashes, classifies tiers on normalized paths, and picks deterministic folder labels", () => {
    const forward = [
      file("/INSTRUCTIONS.md/"),
      file("./topics//first.md"),
      file("Topics/sub/second.md"),
      file("/facts/2026-12-01.md"),
    ];
    const reversed = [...forward].reverse();

    const forwardTree = buildMemoryFileTree(forward);
    const reversedTree = buildMemoryFileTree(reversed);

    expect(forwardTree.map((node) => `${node.kind}:${node.name}`)).toEqual([
      "file:INSTRUCTIONS.md",
      "folder:facts",
      "folder:topics",
    ]);
    expect(reversedTree.map((node) => `${node.kind}:${node.name}`)).toEqual([
      "file:INSTRUCTIONS.md",
      "folder:facts",
      "folder:topics",
    ]);

    const lawNode = forwardTree[0]!;
    expect(lawNode.kind).toBe("file");
    expect(lawNode.tier).toBe("laws");

    const facts = forwardTree[1] as MemoryTreeFolderNode;
    expect(facts.tier).toBe("facts");
    expect(facts.fileCount).toBe(1);

    const topicsForward = forwardTree[2] as MemoryTreeFolderNode;
    const topicsReversed = reversedTree[2] as MemoryTreeFolderNode;
    expect(topicsForward.id).toBe("topics");
    expect(topicsForward.name).toBe("topics");
    expect(topicsReversed.name).toBe("topics");
    expect(topicsForward.path).toBe("topics");
    expect(topicsReversed.path).toBe("topics");
    const subReversed = topicsReversed.children[0] as MemoryTreeFolderNode;
    expect(subReversed.path).toBe("topics/sub");
    expect(
      subReversed.children[0]?.kind === "file" ? subReversed.children[0].parentPath : null,
    ).toBe("topics/sub");
  });

  it("collapses episodic/archive folders by default while keeping active folders expanded", () => {
    expect(isMemoryFolderCollapsedByDefault("episodic")).toBe(true);
    expect(isMemoryFolderCollapsedByDefault("archive")).toBe(true);
    expect(isMemoryFolderCollapsedByDefault("decisions/archive")).toBe(true);
    expect(isMemoryFolderCollapsedByDefault("logs")).toBe(true);
    expect(isMemoryFolderCollapsedByDefault("topics")).toBe(false);
    expect(isMemoryFolderCollapsedByDefault("facts")).toBe(false);
    expect(isMemoryFolderCollapsedByDefault("decisions")).toBe(false);

    const tree = buildMemoryFileTree([
      file("MEMORY.md", { pinned: true }),
      file("topics/architecture.md"),
      file("facts/2026-12-01.md"),
      file("episodic/2026-11-28.md"),
      file("episodic/2026-11-29.md"),
    ]);

    const rows = flattenVisibleMemoryTree(tree);
    expect(
      rows.map((row) =>
        row.kind === "folder"
          ? `folder:${row.node.path}:${row.expanded ? "open" : "closed"}`
          : `file:${row.node.name}`,
      ),
    ).toEqual([
      "file:MEMORY.md",
      "folder:facts:open",
      "file:2026-12-01.md",
      "folder:topics:open",
      "file:architecture.md",
      "folder:episodic:closed",
    ]);
  });

  it("preserves manual expand/collapse toggles and auto-expands ancestors of selected files", () => {
    const tree = buildMemoryFileTree([
      file("MEMORY.md", { pinned: true }),
      file("topics/architecture.md"),
      file("episodic/2026/2026-11-28.md"),
    ]);

    const topicsFolder = tree.find(
      (node): node is MemoryTreeFolderNode => node.kind === "folder" && node.id === "topics",
    )!;
    const episodicFolder = tree.find(
      (node): node is MemoryTreeFolderNode => node.kind === "folder" && node.id === "episodic",
    )!;

    // Manually collapse topics and expand episodic.
    let overrides = toggleMemoryFolderExpanded({}, topicsFolder);
    overrides = toggleMemoryFolderExpanded(overrides, episodicFolder);
    expect(isMemoryFolderExpanded(topicsFolder, overrides)).toBe(false);
    expect(isMemoryFolderExpanded(episodicFolder, overrides)).toBe(true);

    // Selecting a deeply nested file expands all its ancestors without wiping unrelated overrides.
    const expanded = expandMemoryAncestorFolders(overrides, "episodic/2026/2026-11-28.md");
    expect(expanded).toEqual({
      topics: false,
      episodic: true,
      "episodic/2026": true,
    });

    const rows = flattenVisibleMemoryTree(tree, { overrides: expanded });
    expect(rows.map((row) => `${row.kind}:${row.node.name}`)).toEqual([
      "file:MEMORY.md",
      "folder:topics",
      "folder:episodic",
      "folder:2026",
      "file:2026-11-28.md",
    ]);

    // Explicit collapse via setMemoryFolderExpanded works even if file inside is selected.
    const collapsedAgain = setMemoryFolderExpanded(expanded, "episodic", false);
    expect(isMemoryFolderExpanded(episodicFolder, collapsedAgain)).toBe(false);
    expect(setMemoryFolderExpanded(collapsedAgain, "episodic", false)).toBe(collapsedAgain);
  });

  it("supports force-expanding folders during active search while still honoring per-search toggles", () => {
    const input = [
      file("MEMORY.md", { pinned: true, summary: "Index" }),
      file("episodic/2026-11-28.md", { summary: "Deploy notes" }),
      file("topics/architecture.md", { summary: "System design" }),
    ];

    const filtered = filterMemoryFiles(input, "deploy");
    expect(filtered.map((entry) => entry.relPath)).toEqual(["episodic/2026-11-28.md"]);

    const filteredTree = buildMemoryFileTree(filtered);
    const expandedRows = flattenVisibleMemoryTree(filteredTree, { forceExpandAll: true });
    expect(expandedRows.map((row) => `${row.kind}:${row.node.name}`)).toEqual([
      "folder:episodic",
      "file:2026-11-28.md",
    ]);

    const episodicFolder = filteredTree[0] as MemoryTreeFolderNode;
    const searchOverrides = toggleMemoryFolderExpanded({}, episodicFolder, true);
    const collapsedSearchRows = flattenVisibleMemoryTree(filteredTree, {
      overrides: searchOverrides,
      forceExpandAll: true,
    });
    expect(collapsedSearchRows.map((row) => `${row.kind}:${row.node.name}`)).toEqual([
      "folder:episodic",
    ]);
  });

  it("extracts ancestor folder ids and clean basenames", () => {
    expect(getMemoryAncestorFolderIds("MEMORY.md")).toEqual([]);
    expect(getMemoryAncestorFolderIds("episodic/2026-11-28.md")).toEqual(["episodic"]);
    expect(getMemoryAncestorFolderIds("Topics/Arch/Sync.md")).toEqual(["topics", "topics/arch"]);
    expect(getMemoryFileBasename("decisions/001-v0-architecture.md")).toBe(
      "001-v0-architecture.md",
    );
    expect(getMemoryFileBasename("MEMORY.md")).toBe("MEMORY.md");
  });
});
