import {
  PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH,
  PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS,
  PROJECT_BOARD_TASK_MAX_PRIORITY,
  type ProjectBoardGroomingLabelMatchKind,
  type ProjectBoardGroomingReport,
  type ProjectBoardGroomingSuggestion,
  type ProjectBoardGroomingSummary,
  type ProjectBoardTask,
  type ProjectBoardTaskStatus,
  type ProjectId,
} from "@t3tools/contracts";

import { isoFromEpochMs, parseIsoEpochMs } from "./projectHubUtils.ts";

export const BOARD_GROOMING_DREAM_PROPOSED_LABEL = "proposed-by=dream";
const BOARD_GROOMING_STALE_DREAM_WAITING_MS = 7 * 86_400_000;
const BOARD_GROOMING_STALE_WAITING_MS = 14 * 86_400_000;
const BOARD_GROOMING_STALE_HIGH_PRIORITY_MS = 14 * 86_400_000;
const BOARD_GROOMING_STALE_PARENT_DEPS_GRACE_MS = 24 * 60 * 60 * 1000;
const BOARD_GROOMING_HIGH_PRIORITY_THRESHOLD = 10;
export const BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY = 50;
const BOARD_GROOMING_MAX_SUGGESTIONS = 50;
export const BOARD_GROOMING_MAX_FUZZY_DISTINCT_LABELS = 200;
const BOARD_GROOMING_MAX_FUZZY_LABEL_LENGTH = 64;
const BOARD_GROOMING_MIN_FUZZY_LENGTH = 5;
const BOARD_GROOMING_MAX_FUZZY_BUCKET_SIZE = 4;

const OPEN_TASK_STATUSES: ReadonlySet<ProjectBoardTaskStatus> = new Set([
  "waiting",
  "ready",
  "claimed",
  "blocked",
]);

const MUTABLE_GROOMING_STATUSES: ReadonlySet<ProjectBoardTaskStatus> = new Set([
  "waiting",
  "ready",
  "blocked",
]);

const PARENT_LABELS: ReadonlySet<string> = new Set([
  "epic",
  "umbrella",
  "parent",
  "meta",
  "tracking",
  "rollup",
  "roll-up",
]);

const PARENT_CUE_PATTERN =
  /\b(parent|umbrella|epic|tracking|roll[- ]?up|sub[- ]?tasks?|children|tracks)\b/i;

const CHECKLIST_TASK_REF_PATTERN = /^\s*[-*]\s*\[[ xX]\]\s+.*(?:^|[\s([,:;-])(?:task:)?#(\d+)\b/gm;
const TASK_REF_PATTERN = /(?:^|[\s([,:;-])(?:task:)?#(\d+)\b/gi;
const NON_TASK_HASH_PREFIX_PATTERN = /\b(?:pr|pull|pull\s+request|issue|issues|mr|commit)\s*$/i;

export function isTaskMutableByGrooming(
  task: Pick<ProjectBoardTask, "status" | "review">,
): boolean {
  return MUTABLE_GROOMING_STATUSES.has(task.status) && task.review === undefined;
}

export function isValidGroomingDemotePriority(priority: number): boolean {
  return (
    Number.isInteger(priority) &&
    priority > BOARD_GROOMING_HIGH_PRIORITY_THRESHOLD &&
    priority <= PROJECT_BOARD_TASK_MAX_PRIORITY
  );
}

function normalizeExactDuplicateLabelKey(label: string): string {
  return label.trim().toLowerCase().replace(/[_-]+/g, "-");
}

function isDamerauLevenshteinOne(a: string, b: string): boolean {
  if (a === b) return false;
  const lenDiff = a.length - b.length;
  if (Math.abs(lenDiff) > 1) return false;

  if (lenDiff === 0) {
    let i = 0;
    while (i < a.length && a[i] === b[i]) {
      i += 1;
    }
    if (a.slice(i + 1) === b.slice(i + 1)) {
      return true;
    }
    return (
      i + 1 < a.length &&
      a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2)
    );
  }

  const shorter = lenDiff < 0 ? a : b;
  const longer = lenDiff < 0 ? b : a;
  let i = 0;
  while (i < shorter.length && shorter[i] === longer[i]) {
    i += 1;
  }
  return shorter.slice(i) === longer.slice(i + 1);
}

function splitScopedLabel(label: string): {
  readonly prefix: string;
  readonly separator: "=" | ":";
  readonly value: string;
} | null {
  const eqIndex = label.indexOf("=");
  const colonIndex = label.indexOf(":");
  const sepIndex =
    eqIndex >= 0 && colonIndex >= 0 ? Math.min(eqIndex, colonIndex) : Math.max(eqIndex, colonIndex);
  if (sepIndex <= 0) return null;
  const separator = label[sepIndex] === "=" ? "=" : ":";
  return {
    prefix: label.slice(0, sepIndex),
    separator,
    value: label.slice(sepIndex + 1),
  };
}

function differsOnlyInDigits(a: string, b: string): boolean {
  return a.replace(/\d/g, "") === b.replace(/\d/g, "");
}

function extractFuzzyTarget(label: string): {
  readonly namespace: string;
  readonly token: string;
} | null {
  const lower = label.trim().toLowerCase();
  const scoped = splitScopedLabel(lower);
  if (scoped !== null) {
    if (
      scoped.value.length < BOARD_GROOMING_MIN_FUZZY_LENGTH ||
      scoped.value.length > BOARD_GROOMING_MAX_FUZZY_LABEL_LENGTH
    ) {
      return null;
    }
    return {
      namespace: `${scoped.prefix}${scoped.separator}\x01`,
      token: scoped.value,
    };
  }
  if (
    lower.length < BOARD_GROOMING_MIN_FUZZY_LENGTH ||
    lower.length > BOARD_GROOMING_MAX_FUZZY_LABEL_LENGTH
  ) {
    return null;
  }
  return {
    namespace: "\x02",
    token: lower,
  };
}

function isLikelySingleEditTypo(variant: string, canonical: string): boolean {
  const a = variant.trim().toLowerCase();
  const b = canonical.trim().toLowerCase();
  if (a === b || differsOnlyInDigits(a, b)) return false;

  const aScoped = splitScopedLabel(a);
  const bScoped = splitScopedLabel(b);
  if (aScoped !== null || bScoped !== null) {
    if (aScoped === null || bScoped === null) return false;
    if (aScoped.separator !== bScoped.separator || aScoped.prefix !== bScoped.prefix) {
      return false;
    }
    if (
      aScoped.value.length < BOARD_GROOMING_MIN_FUZZY_LENGTH ||
      bScoped.value.length < BOARD_GROOMING_MIN_FUZZY_LENGTH
    ) {
      return false;
    }
    if (differsOnlyInDigits(aScoped.value, bScoped.value)) return false;
    return isDamerauLevenshteinOne(aScoped.value, bScoped.value);
  }

  if (a.length < BOARD_GROOMING_MIN_FUZZY_LENGTH || b.length < BOARD_GROOMING_MIN_FUZZY_LENGTH) {
    return false;
  }
  return isDamerauLevenshteinOne(a, b);
}

export function classifyGroomingLabelMerge(
  fromLabel: string,
  toLabel: string,
): ProjectBoardGroomingLabelMatchKind | null {
  const from = fromLabel.trim();
  const to = toLabel.trim();
  if (from.length === 0 || to.length === 0 || from === to) return null;
  if (normalizeExactDuplicateLabelKey(from) === normalizeExactDuplicateLabelKey(to)) {
    return "exact";
  }
  if (isLikelySingleEditTypo(from, to)) {
    return "fuzzy";
  }
  return null;
}

function extractReferencedTaskSeqs(text: string, selfSeq: number): ReadonlyArray<number> {
  const seqs = new Set<number>();
  TASK_REF_PATTERN.lastIndex = 0;
  let match = TASK_REF_PATTERN.exec(text);
  while (match !== null) {
    const rawNumber = match[1];
    const hashIndex = match.index + match[0].lastIndexOf("#");
    const prefixSlice = text.slice(Math.max(0, hashIndex - 20), hashIndex);
    if (rawNumber !== undefined && !NON_TASK_HASH_PREFIX_PATTERN.test(prefixSlice)) {
      const seq = Number.parseInt(rawNumber, 10);
      if (Number.isInteger(seq) && seq > 0 && seq !== selfSeq) {
        seqs.add(seq);
      }
    }
    match = TASK_REF_PATTERN.exec(text);
  }
  return Array.from(seqs).sort((a, b) => a - b);
}

function hasParentTaskCue(task: ProjectBoardTask): boolean {
  if (task.labels.some((label) => PARENT_LABELS.has(label.trim().toLowerCase()))) {
    return true;
  }
  if (PARENT_CUE_PATTERN.test(task.title) || PARENT_CUE_PATTERN.test(task.description)) {
    return true;
  }
  CHECKLIST_TASK_REF_PATTERN.lastIndex = 0;
  return CHECKLIST_TASK_REF_PATTERN.test(task.description);
}

function hasIncompleteDependency(
  task: Pick<ProjectBoardTask, "id" | "dependsOn">,
  taskById: ReadonlyMap<string, Pick<ProjectBoardTask, "status">>,
): boolean {
  return task.dependsOn.some((depId) => {
    if (depId === task.id) return false;
    const dep = taskById.get(depId);
    return dep === undefined || dep.status !== "completed";
  });
}

export function evaluateCloseStaleParentCandidate(input: {
  readonly task: ProjectBoardTask;
  readonly taskById: ReadonlyMap<string, ProjectBoardTask>;
  readonly taskBySeq: ReadonlyMap<number, ProjectBoardTask>;
  readonly nowMs: number;
  readonly stalenessUpdatedAt?: string | undefined;
}): { readonly completedChildren: ReadonlyArray<ProjectBoardTask> } | null {
  const { task, taskById, taskBySeq, nowMs } = input;
  if (!isTaskMutableByGrooming(task) || task.linkedBranch !== null) {
    return null;
  }

  const parentCue = hasParentTaskCue(task);
  const depTasks: Array<ProjectBoardTask> = [];
  for (const depId of task.dependsOn) {
    if (depId === task.id) continue;
    const dep = taskById.get(depId);
    if (dep === undefined || dep.status !== "completed") {
      return null;
    }
    depTasks.push(dep);
  }

  const referencedChildren: Array<ProjectBoardTask> = [];
  if (parentCue) {
    const candidateSeqs = extractReferencedTaskSeqs(`${task.title}\n${task.description}`, task.seq);
    for (const seq of candidateSeqs) {
      const candidate = taskBySeq.get(seq);
      if (candidate === undefined) continue;
      if (candidate.status !== "completed") {
        return null;
      }
      referencedChildren.push(candidate);
    }
  }

  let qualifiesByDeps = false;
  if (depTasks.length > 0) {
    if (parentCue) {
      qualifiesByDeps = true;
    } else if (depTasks.length >= 2) {
      let latestDepDoneMs = -Infinity;
      for (const dep of depTasks) {
        const doneMs = parseIsoEpochMs(dep.completedAt ?? dep.updatedAt);
        if (doneMs !== null && doneMs > latestDepDoneMs) {
          latestDepDoneMs = doneMs;
        }
      }
      const parentUpdatedMs = parseIsoEpochMs(input.stalenessUpdatedAt ?? task.updatedAt);
      if (
        Number.isFinite(latestDepDoneMs) &&
        nowMs - latestDepDoneMs >= BOARD_GROOMING_STALE_PARENT_DEPS_GRACE_MS &&
        (parentUpdatedMs === null || parentUpdatedMs <= latestDepDoneMs)
      ) {
        qualifiesByDeps = true;
      }
    }
  }

  const qualifiesByRefs = referencedChildren.length > 0;
  if (!qualifiesByDeps && !qualifiesByRefs) {
    return null;
  }

  const completedChildrenById = new Map<string, ProjectBoardTask>();
  for (const child of depTasks) {
    completedChildrenById.set(child.id, child);
  }
  for (const child of referencedChildren) {
    completedChildrenById.set(child.id, child);
  }
  const completedChildren = Array.from(completedChildrenById.values()).sort(
    (a, b) => a.seq - b.seq,
  );
  if (
    completedChildren.length === 0 ||
    completedChildren.length > PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS
  ) {
    return null;
  }

  return { completedChildren };
}

export function evaluateArchiveStaleWaitingCandidate(input: {
  readonly task: ProjectBoardTask;
  readonly taskById: ReadonlyMap<string, ProjectBoardTask>;
  readonly nowMs: number;
  readonly stalenessUpdatedAt?: string | undefined;
}): { readonly staleDays: number; readonly isDreamProposed: boolean } | null {
  const { task, taskById, nowMs } = input;
  if (task.status !== "waiting" || task.review !== undefined) {
    return null;
  }
  if (hasIncompleteDependency(task, taskById)) {
    return null;
  }

  const lastTouchedMs =
    parseIsoEpochMs(input.stalenessUpdatedAt ?? task.updatedAt) ?? parseIsoEpochMs(task.createdAt);
  if (lastTouchedMs === null) return null;
  const ageMs = nowMs - lastTouchedMs;
  if (ageMs < 0) return null;

  const isDreamProposed = task.labels.some(
    (label) => label.trim().toLowerCase() === BOARD_GROOMING_DREAM_PROPOSED_LABEL,
  );
  const thresholdMs = isDreamProposed
    ? BOARD_GROOMING_STALE_DREAM_WAITING_MS
    : BOARD_GROOMING_STALE_WAITING_MS;
  if (ageMs < thresholdMs) {
    return null;
  }

  return {
    staleDays: Math.floor(ageMs / 86_400_000),
    isDreamProposed,
  };
}

export function evaluateReprioritizeStaleCandidate(input: {
  readonly task: ProjectBoardTask;
  readonly taskById: ReadonlyMap<string, ProjectBoardTask>;
  readonly nowMs: number;
  readonly stalenessUpdatedAt?: string | undefined;
}): { readonly staleDays: number } | null {
  const { task, taskById, nowMs } = input;
  if (task.status !== "ready" || task.review !== undefined) {
    return null;
  }
  if (hasIncompleteDependency(task, taskById)) {
    return null;
  }
  if (task.priority < 0 || task.priority > BOARD_GROOMING_HIGH_PRIORITY_THRESHOLD) {
    return null;
  }

  const lastTouchedMs =
    parseIsoEpochMs(input.stalenessUpdatedAt ?? task.updatedAt) ?? parseIsoEpochMs(task.createdAt);
  if (lastTouchedMs === null) return null;
  const ageMs = nowMs - lastTouchedMs;
  if (ageMs < BOARD_GROOMING_STALE_HIGH_PRIORITY_MS) {
    return null;
  }

  return {
    staleDays: Math.floor(ageMs / 86_400_000),
  };
}

function detectCloseStaleParentSuggestions(
  tasks: ReadonlyArray<ProjectBoardTask>,
  taskById: ReadonlyMap<string, ProjectBoardTask>,
  taskBySeq: ReadonlyMap<number, ProjectBoardTask>,
  nowMs: number,
): ReadonlyArray<Extract<ProjectBoardGroomingSuggestion, { category: "close_stale_parent" }>> {
  const suggestions: Array<
    Extract<ProjectBoardGroomingSuggestion, { category: "close_stale_parent" }>
  > = [];

  for (const task of tasks) {
    const evaluated = evaluateCloseStaleParentCandidate({
      task,
      taskById,
      taskBySeq,
      nowMs,
    });
    if (evaluated === null) {
      continue;
    }

    const { completedChildren } = evaluated;
    const seqList = completedChildren.map((child) => `#${child.seq}`).join(", ");
    suggestions.push({
      id: `close_stale_parent:${task.id}`,
      category: "close_stale_parent",
      taskId: task.id,
      taskSeq: task.seq,
      taskTitle: task.title,
      currentStatus: task.status,
      targetStatus: "completed",
      completedChildSeqs: completedChildren.map((child) => child.seq),
      expectedCompletedTaskIds: completedChildren.map((child) => child.id),
      expectedUpdatedAt: task.updatedAt,
      reason: `All ${completedChildren.length} child task(s) (${seqList}) are completed.`,
    });
  }

  return suggestions.sort((a, b) => a.taskSeq - b.taskSeq);
}

function addBoundedIndexEntry(index: Map<string, Array<string>>, key: string, label: string): void {
  const bucket = index.get(key);
  if (bucket === undefined) {
    index.set(key, [label]);
    return;
  }
  if (bucket.length < BOARD_GROOMING_MAX_FUZZY_BUCKET_SIZE) {
    bucket.push(label);
  }
}

function detectMergeDuplicateLabelSuggestions(
  tasks: ReadonlyArray<ProjectBoardTask>,
): ReadonlyArray<Extract<ProjectBoardGroomingSuggestion, { category: "merge_duplicate_label" }>> {
  const openLabelCounts = new Map<string, number>();
  const mutableLabelTasks = new Map<string, Array<ProjectBoardTask>>();
  const totalLabelCounts = new Map<string, number>();

  for (const task of tasks) {
    const isOpen = OPEN_TASK_STATUSES.has(task.status);
    const isMutable = isTaskMutableByGrooming(task);
    const seenOnTask = new Set<string>();
    for (const rawLabel of task.labels) {
      const label = rawLabel.trim();
      if (
        label.length === 0 ||
        label.length > PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH ||
        seenOnTask.has(label)
      ) {
        continue;
      }
      seenOnTask.add(label);
      totalLabelCounts.set(label, (totalLabelCounts.get(label) ?? 0) + 1);
      if (isOpen) {
        openLabelCounts.set(label, (openLabelCounts.get(label) ?? 0) + 1);
      }
      if (isMutable) {
        const list = mutableLabelTasks.get(label);
        if (list !== undefined) {
          list.push(task);
        } else {
          mutableLabelTasks.set(label, [task]);
        }
      }
    }
  }

  const compareCanonicalPreference = (a: string, b: string): number => {
    const aOpen = openLabelCounts.get(a) ?? 0;
    const bOpen = openLabelCounts.get(b) ?? 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    const aTotal = totalLabelCounts.get(a) ?? 0;
    const bTotal = totalLabelCounts.get(b) ?? 0;
    if (aTotal !== bTotal) return bTotal - aTotal;
    const aLower = a === a.toLowerCase() ? 1 : 0;
    const bLower = b === b.toLowerCase() ? 1 : 0;
    if (aLower !== bLower) return bLower - aLower;
    const aHyphen = a.includes("_") ? 0 : 1;
    const bHyphen = b.includes("_") ? 0 : 1;
    if (aHyphen !== bHyphen) return bHyphen - aHyphen;
    return a.localeCompare(b);
  };

  const mappings = new Map<
    string,
    {
      readonly toLabel: string;
      readonly matchKind: ProjectBoardGroomingLabelMatchKind;
      readonly canonicalUsageCount: number;
      readonly reason: string;
    }
  >();
  const canonicalTargets = new Set<string>();

  // Pass 1: O(L) exact case/separator-normalized duplicate grouping.
  const byExactKey = new Map<string, Array<string>>();
  for (const label of openLabelCounts.keys()) {
    const key = normalizeExactDuplicateLabelKey(label);
    const list = byExactKey.get(key);
    if (list !== undefined) {
      list.push(label);
    } else {
      byExactKey.set(key, [label]);
    }
  }

  for (const variants of byExactKey.values()) {
    if (variants.length < 2) continue;
    const sorted = [...variants].sort(compareCanonicalPreference);
    const canonical = sorted[0];
    if (canonical === undefined) continue;
    const canonicalUsageCount = openLabelCounts.get(canonical) ?? 1;
    for (const variant of sorted.slice(1)) {
      if ((mutableLabelTasks.get(variant)?.length ?? 0) === 0) continue;
      canonicalTargets.add(canonical);
      mappings.set(variant, {
        toLabel: canonical,
        matchKind: "exact",
        canonicalUsageCount,
        reason: `Case or separator variant of "${canonical}" (${canonicalUsageCount} open task(s)).`,
      });
    }
  }

  // Pass 2: Bounded O(L * k) indexed single-edit fuzzy typo scan (skipped beyond distinct-label cap).
  const remainingLabels = Array.from(openLabelCounts.keys()).filter(
    (label) => !mappings.has(label),
  );
  if (remainingLabels.length <= BOARD_GROOMING_MAX_FUZZY_DISTINCT_LABELS) {
    const sortedCandidates = [...remainingLabels].sort(compareCanonicalPreference);
    const candidateRank = new Map<string, number>();
    const exactIndex = new Map<string, Array<string>>();
    const deletionIndex = new Map<string, Array<string>>();
    const maskIndex = new Map<string, Array<string>>();
    const transposeIndex = new Map<string, Array<string>>();
    const fuzzyTargets = new Map<string, { readonly namespace: string; readonly token: string }>();

    for (let rank = 0; rank < sortedCandidates.length; rank += 1) {
      const label = sortedCandidates[rank]!;
      candidateRank.set(label, rank);
      const target = extractFuzzyTarget(label);
      if (target === null) continue;
      fuzzyTargets.set(label, target);

      const { namespace, token } = target;
      addBoundedIndexEntry(exactIndex, `${namespace}${token}`, label);
      for (let i = 0; i < token.length; i += 1) {
        const deleted = `${namespace}${token.slice(0, i)}${token.slice(i + 1)}`;
        addBoundedIndexEntry(deletionIndex, deleted, label);
        const masked = `${namespace}${token.slice(0, i)}\0${token.slice(i + 1)}`;
        addBoundedIndexEntry(maskIndex, masked, label);
        if (i + 1 < token.length) {
          const ch0 = token[i]!;
          const ch1 = token[i + 1]!;
          if (ch0 !== ch1) {
            const pair = ch0 < ch1 ? `${ch0}${ch1}` : `${ch1}${ch0}`;
            const transposed = `${namespace}${token.slice(0, i)}\0${pair}\0${token.slice(i + 2)}`;
            addBoundedIndexEntry(transposeIndex, transposed, label);
          }
        }
      }
    }

    for (const variant of sortedCandidates) {
      if (canonicalTargets.has(variant)) continue;
      if ((mutableLabelTasks.get(variant)?.length ?? 0) === 0) continue;
      const variantCount = openLabelCounts.get(variant) ?? 0;
      if (variantCount === 0) continue;
      const target = fuzzyTargets.get(variant);
      if (target === null || target === undefined) continue;

      const minCanonicalCount = Math.max(2, variantCount * 2);
      let bestCanonical: string | null = null;
      let bestRank = Infinity;

      const considerBucket = (bucket: ReadonlyArray<string> | undefined) => {
        if (bucket === undefined) return;
        for (const candidate of bucket) {
          if (candidate === variant || mappings.has(candidate)) continue;
          const rank = candidateRank.get(candidate) ?? Infinity;
          if (rank >= bestRank) continue;
          const candidateCount = openLabelCounts.get(candidate) ?? 0;
          if (candidateCount < minCanonicalCount) continue;
          if (isLikelySingleEditTypo(variant, candidate)) {
            bestCanonical = candidate;
            bestRank = rank;
          }
        }
      };

      const { namespace, token } = target;
      // Longer canonical (1 char deleted from canonical equals variant):
      considerBucket(deletionIndex.get(`${namespace}${token}`));
      for (let i = 0; i < token.length; i += 1) {
        const deleted = `${namespace}${token.slice(0, i)}${token.slice(i + 1)}`;
        // Shorter canonical (1 char deleted from variant equals canonical):
        considerBucket(exactIndex.get(deleted));
        // Same-length substitution:
        considerBucket(maskIndex.get(`${namespace}${token.slice(0, i)}\0${token.slice(i + 1)}`));
        // Same-length adjacent transposition:
        if (i + 1 < token.length) {
          const ch0 = token[i]!;
          const ch1 = token[i + 1]!;
          if (ch0 !== ch1) {
            const pair = ch0 < ch1 ? `${ch0}${ch1}` : `${ch1}${ch0}`;
            considerBucket(
              transposeIndex.get(
                `${namespace}${token.slice(0, i)}\0${pair}\0${token.slice(i + 2)}`,
              ),
            );
          }
        }
      }

      if (bestCanonical !== null) {
        const canonicalUsageCount = openLabelCounts.get(bestCanonical) ?? 1;
        canonicalTargets.add(bestCanonical);
        mappings.set(variant, {
          toLabel: bestCanonical,
          matchKind: "fuzzy",
          canonicalUsageCount,
          reason: `Near-duplicate typo of "${bestCanonical}" (${canonicalUsageCount} open task(s)).`,
        });
      }
    }
  }

  const suggestions: Array<
    Extract<ProjectBoardGroomingSuggestion, { category: "merge_duplicate_label" }>
  > = [];
  for (const [fromLabel, target] of mappings.entries()) {
    const affected = [...(mutableLabelTasks.get(fromLabel) ?? [])]
      .sort((a, b) => a.seq - b.seq)
      .slice(0, PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS);
    if (affected.length === 0) continue;
    suggestions.push({
      id: `merge_duplicate_label:${fromLabel}=>${target.toLabel}`,
      category: "merge_duplicate_label",
      fromLabel,
      toLabel: target.toLabel,
      matchKind: target.matchKind,
      tasks: affected.map((task) => ({
        taskId: task.id,
        seq: task.seq,
        title: task.title,
        expectedUpdatedAt: task.updatedAt,
      })),
      canonicalUsageCount: target.canonicalUsageCount,
      reason: target.reason,
    });
  }

  return suggestions.sort((a, b) => {
    const byTarget = a.toLabel.localeCompare(b.toLabel);
    if (byTarget !== 0) return byTarget;
    return a.fromLabel.localeCompare(b.fromLabel);
  });
}

function detectArchiveStaleWaitingSuggestions(
  tasks: ReadonlyArray<ProjectBoardTask>,
  taskById: ReadonlyMap<string, ProjectBoardTask>,
  excludedTaskIds: ReadonlySet<string>,
  nowMs: number,
): ReadonlyArray<Extract<ProjectBoardGroomingSuggestion, { category: "archive_stale_waiting" }>> {
  const suggestions: Array<
    Extract<ProjectBoardGroomingSuggestion, { category: "archive_stale_waiting" }>
  > = [];

  for (const task of tasks) {
    if (excludedTaskIds.has(task.id)) {
      continue;
    }
    const evaluated = evaluateArchiveStaleWaitingCandidate({ task, taskById, nowMs });
    if (evaluated === null) {
      continue;
    }

    const { staleDays, isDreamProposed } = evaluated;
    suggestions.push({
      id: `archive_stale_waiting:${task.id}`,
      category: "archive_stale_waiting",
      taskId: task.id,
      taskSeq: task.seq,
      taskTitle: task.title,
      currentStatus: "waiting",
      targetStatus: "canceled",
      staleDays,
      isDreamProposed,
      expectedUpdatedAt: task.updatedAt,
      reason: isDreamProposed
        ? `Dream-proposed waiting task untouched for ${staleDays}d.`
        : `Waiting task with no active blockers untouched for ${staleDays}d.`,
    });
  }

  return suggestions.sort((a, b) => a.taskSeq - b.taskSeq);
}

function detectReprioritizeStaleSuggestions(
  tasks: ReadonlyArray<ProjectBoardTask>,
  taskById: ReadonlyMap<string, ProjectBoardTask>,
  excludedTaskIds: ReadonlySet<string>,
  nowMs: number,
): ReadonlyArray<Extract<ProjectBoardGroomingSuggestion, { category: "reprioritize_stale" }>> {
  const suggestions: Array<
    Extract<ProjectBoardGroomingSuggestion, { category: "reprioritize_stale" }>
  > = [];

  for (const task of tasks) {
    if (excludedTaskIds.has(task.id)) {
      continue;
    }
    const evaluated = evaluateReprioritizeStaleCandidate({ task, taskById, nowMs });
    if (evaluated === null) {
      continue;
    }

    const { staleDays } = evaluated;
    suggestions.push({
      id: `reprioritize_stale:${task.id}`,
      category: "reprioritize_stale",
      taskId: task.id,
      taskSeq: task.seq,
      taskTitle: task.title,
      currentStatus: task.status,
      fromPriority: task.priority,
      toPriority: BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY,
      staleDays,
      expectedUpdatedAt: task.updatedAt,
      reason: `High-priority (P${task.priority}) task untouched for ${staleDays}d; demote to normal priority (P${BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY}).`,
    });
  }

  return suggestions.sort((a, b) => a.taskSeq - b.taskSeq);
}

export function detectBoardGrooming(input: {
  readonly projectId: ProjectId;
  readonly tasks: ReadonlyArray<ProjectBoardTask>;
  readonly nowMs: number;
}): ProjectBoardGroomingReport {
  const taskById = new Map<string, ProjectBoardTask>();
  const taskBySeq = new Map<number, ProjectBoardTask>();
  for (const task of input.tasks) {
    taskById.set(task.id, task);
    taskBySeq.set(task.seq, task);
  }

  const closeParent = detectCloseStaleParentSuggestions(
    input.tasks,
    taskById,
    taskBySeq,
    input.nowMs,
  );
  const closeParentTaskIds = new Set(closeParent.map((item) => item.taskId));
  const mergeLabels = detectMergeDuplicateLabelSuggestions(input.tasks);
  const staleWaiting = detectArchiveStaleWaitingSuggestions(
    input.tasks,
    taskById,
    closeParentTaskIds,
    input.nowMs,
  );
  const reprioritizeStale = detectReprioritizeStaleSuggestions(
    input.tasks,
    taskById,
    closeParentTaskIds,
    input.nowMs,
  );

  const suggestions = [...closeParent, ...mergeLabels, ...staleWaiting, ...reprioritizeStale].slice(
    0,
    BOARD_GROOMING_MAX_SUGGESTIONS,
  );

  return {
    projectId: input.projectId,
    detectedAt: isoFromEpochMs(input.nowMs),
    suggestionCount: suggestions.length,
    suggestions,
  };
}

export function summarizeBoardGrooming(
  report: Pick<ProjectBoardGroomingReport, "suggestionCount" | "detectedAt">,
): ProjectBoardGroomingSummary {
  return {
    suggestionCount: report.suggestionCount,
    detectedAt: report.detectedAt,
  };
}
