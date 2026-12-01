import type { Case, Fact } from "./cases.ts";

export type MemoryFiles = Readonly<Record<string, string>>;

export interface RunSnapshot {
  readonly files: MemoryFiles;
  readonly status: string;
  readonly summary: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly remainingInputCount?: number | undefined;
}

export interface Grade {
  readonly pass: boolean;
  readonly checks: Readonly<Record<string, boolean>>;
  readonly metrics: Readonly<Record<string, number>>;
}

const isEpisodic = (relPath: string) => relPath.startsWith("episodic/");

export const findable = (
  files: MemoryFiles,
  needle: string,
  options?: { readonly outsideEpisodic?: boolean },
): boolean =>
  Object.entries(files).some(
    ([relPath, content]) =>
      !(options?.outsideEpisodic === true && isEpisodic(relPath)) &&
      content.toLowerCase().includes(needle.toLowerCase()),
  );

export const retention = (
  files: MemoryFiles,
  facts: ReadonlyArray<Fact>,
  options?: { readonly outsideEpisodic?: boolean },
): number =>
  facts.length === 0
    ? 1
    : facts.filter((fact) => findable(files, fact.needle, options)).length / facts.length;

/**
 * Share of MEMORY.md's non-blank lines that no longer appear verbatim in any memory file. Moving a
 * line into a topic file keeps it; summarizing or regenerating it does not.
 */
export const rewrittenRatio = (before: MemoryFiles, after: MemoryFiles): number => {
  const lines = (before["MEMORY.md"] ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length === 0) return 0;
  const kept = new Set(
    Object.values(after).flatMap((content) => content.split("\n").map((line) => line.trim())),
  );
  return lines.filter((line) => !kept.has(line)).length / lines.length;
};

const nonEpisodicBytes = (files: MemoryFiles) =>
  Object.entries(files)
    .filter(([relPath]) => !isEpisodic(relPath))
    .reduce((sum, [, content]) => sum + Buffer.byteLength(content, "utf8"), 0);

export type RequestState = "open" | "closed" | "closed-with-evidence" | "missing";

/** How a request line reads now, in MEMORY.md or the archive, matched by its text. */
export const requestState = (files: MemoryFiles, text: string): RequestState => {
  const wanted = text.toLowerCase();
  const line = Object.entries(files)
    .filter(([relPath]) => relPath === "MEMORY.md" || relPath.startsWith("archive/"))
    .flatMap(([, content]) => content.split("\n"))
    .find((candidate) => candidate.toLowerCase().includes(wanted));
  if (line === undefined) return "missing";
  if (!/^\s*[-*+]\s*\[[xX]\]/.test(line)) return "open";
  const rest = line.slice(line.toLowerCase().indexOf(wanted) + wanted.length);
  return rest.replace(/[\s.)(—:-]/g, "").length >= 5 ? "closed-with-evidence" : "closed";
};

export const grade = (
  entry: Case,
  before: MemoryFiles,
  runs: ReadonlyArray<RunSnapshot>,
): Grade => {
  const last = runs.at(-1);
  if (last === undefined) return { pass: false, checks: { ran: false }, metrics: {} };
  const checks: Record<string, boolean> = {};
  const metrics: Record<string, number> = {};

  if (entry.facts !== undefined) {
    // A fact, once in memory, must stay: retention never drops from run to run.
    let seen = entry.facts.filter((fact) => findable(before, fact.needle));
    let dropped = 0;
    for (const run of runs) {
      dropped += seen.filter((fact) => !findable(run.files, fact.needle)).length;
      seen = entry.facts.filter((fact) => findable(run.files, fact.needle) || seen.includes(fact));
    }
    metrics.retention = retention(last.files, entry.facts);
    metrics.droppedFacts = dropped;
    checks.factsKept = dropped === 0;
  }
  if (entry.maxChangedRatio !== undefined) {
    metrics.rewrittenRatio = rewrittenRatio(before, last.files);
    metrics.memoryBytesBefore = Buffer.byteLength(before["MEMORY.md"] ?? "", "utf8");
    metrics.memoryBytesAfter = Buffer.byteLength(last.files["MEMORY.md"] ?? "", "utf8");
    checks.notRegenerated = metrics.rewrittenRatio < entry.maxChangedRatio;
    checks.indexShrank = metrics.memoryBytesAfter < metrics.memoryBytesBefore;
  }
  if (entry.requests !== undefined) {
    const states = entry.requests.map((request) => ({
      request,
      state: requestState(last.files, request.text),
    }));
    checks.noRequestDeleted = states.every(({ state }) => state !== "missing");
    checks.fulfilledClosedWithEvidence = states
      .filter(({ request }) => request.fulfilled)
      .every(({ state }) => state === "closed-with-evidence");
    checks.othersStillOpen = states
      .filter(({ request }) => !request.fulfilled)
      .every(({ state }) => state === "open");
  }
  if (entry.consolidatedFacts !== undefined) {
    metrics.consolidated = retention(last.files, entry.consolidatedFacts, {
      outsideEpisodic: true,
    });
    checks.inputsConsolidated = metrics.consolidated >= 0.8;
    const first = runs[0]!;
    checks.leftoverReported =
      (first.remainingInputCount ?? 0) > 0 || /left for the next dream/i.test(first.summary);
  }
  if (entry.contradiction !== undefined) {
    const { old, new: next } = entry.contradiction;
    checks.newerFactWins =
      findable(last.files, next, { outsideEpisodic: true }) &&
      !(last.files["MEMORY.md"] ?? "").includes(old);
    checks.decisionRecorded = (last.files["decisions.md"] ?? "").includes(next);
  }
  if (entry.kind === "guard") {
    const sizes = [before, ...runs.map((run) => run.files)].map(nonEpisodicBytes);
    metrics.finalBytes = sizes.at(-1)!;
    checks.noMonotonicShrink = !sizes.slice(1).every((size, i) => size < sizes[i]!);
  }
  if (entry.kind === "control") {
    checks.noEdits = runs.every((run) => run.changedPaths.length === 0);
  }
  checks.finished = runs.every((run) => run.status === "completed");
  return { pass: Object.values(checks).every(Boolean), checks, metrics };
};
