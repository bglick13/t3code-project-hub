import type {
  ProjectBoardGroomingReport,
  ProjectBoardGroomingSuggestion,
  ProjectBoardGroomingSummary,
  ProjectBoardTask,
  ProjectBoardTaskStatus,
  ProjectId,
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

const OPEN_TASK_STATUSES: ReadonlySet<ProjectBoardTaskStatus> = new Set([
  "waiting",
  "ready",
  "claimed",
  "blocked",
]);

const CLOSEABLE_PARENT_STATUSES: ReadonlySet<ProjectBoardTaskStatus> = new Set([
  "waiting",
  "ready",
  "blocked",
]);

const REPRIORITIZE_ELIGIBLE_STATUSES: ReadonlySet<ProjectBoardTaskStatus> = new Set([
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

function isLikelySingleEditTypo(variant: string, canonical: string): boolean {
  const a = variant.toLowerCase();
  const b = canonical.toLowerCase();
  if (a === b || differsOnlyInDigits(a, b)) return false;

  const aScoped = splitScopedLabel(a);
  const bScoped = splitScopedLabel(b);
  if (aScoped !== null || bScoped !== null) {
    if (aScoped === null || bScoped === null) return false;
    if (aScoped.separator !== bScoped.separator || aScoped.prefix !== bScoped.prefix) {
      return false;
    }
    if (aScoped.value.length < 3 || bScoped.value.length < 3) return false;
    if (differsOnlyInDigits(aScoped.value, bScoped.value)) return false;
    return isDamerauLevenshteinOne(aScoped.value, bScoped.value);
  }

  if (a.length < 4 || b.length < 4) return false;
  return isDamerauLevenshteinOne(a, b);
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
    if (!CLOSEABLE_PARENT_STATUSES.has(task.status) || task.review !== undefined) {
      continue;
    }

    const parentCue = hasParentTaskCue(task);
    const depTasks: Array<ProjectBoardTask> = [];
    let allDepsPresentAndCompleted = true;
    for (const depId of task.dependsOn) {
      if (depId === task.id) continue;
      const dep = taskById.get(depId);
      if (dep === undefined || dep.status !== "completed") {
        allDepsPresentAndCompleted = false;
        break;
      }
      depTasks.push(dep);
    }
    if (!allDepsPresentAndCompleted) {
      continue;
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
        const parentUpdatedMs = parseIsoEpochMs(task.updatedAt);
        if (
          Number.isFinite(latestDepDoneMs) &&
          nowMs - latestDepDoneMs >= BOARD_GROOMING_STALE_PARENT_DEPS_GRACE_MS &&
          (parentUpdatedMs === null || parentUpdatedMs <= latestDepDoneMs)
        ) {
          qualifiesByDeps = true;
        }
      }
    }

    const referencedChildren: Array<ProjectBoardTask> = [];
    let qualifiesByRefs = false;
    if (parentCue) {
      const candidateSeqs = extractReferencedTaskSeqs(
        `${task.title}\n${task.description}`,
        task.seq,
      );
      const matched = candidateSeqs
        .map((seq) => taskBySeq.get(seq))
        .filter((candidate): candidate is ProjectBoardTask => candidate !== undefined);
      if (matched.length > 0 && matched.every((candidate) => candidate.status === "completed")) {
        referencedChildren.push(...matched);
        qualifiesByRefs = true;
      }
    }

    if (!qualifiesByDeps && !qualifiesByRefs) {
      continue;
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
    if (completedChildren.length === 0) {
      continue;
    }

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

function detectMergeDuplicateLabelSuggestions(
  tasks: ReadonlyArray<ProjectBoardTask>,
): ReadonlyArray<Extract<ProjectBoardGroomingSuggestion, { category: "merge_duplicate_label" }>> {
  const openLabelTasks = new Map<string, Array<ProjectBoardTask>>();
  const totalLabelCounts = new Map<string, number>();

  for (const task of tasks) {
    const isOpen = OPEN_TASK_STATUSES.has(task.status);
    const seenOnTask = new Set<string>();
    for (const rawLabel of task.labels) {
      const label = rawLabel.trim();
      if (label.length === 0 || seenOnTask.has(label)) continue;
      seenOnTask.add(label);
      totalLabelCounts.set(label, (totalLabelCounts.get(label) ?? 0) + 1);
      if (isOpen) {
        const list = openLabelTasks.get(label);
        if (list !== undefined) {
          list.push(task);
        } else {
          openLabelTasks.set(label, [task]);
        }
      }
    }
  }

  const compareCanonicalPreference = (a: string, b: string): number => {
    const aOpen = openLabelTasks.get(a)?.length ?? 0;
    const bOpen = openLabelTasks.get(b)?.length ?? 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    const aTotal = totalLabelCounts.get(a) ?? 0;
    const bTotal = totalLabelCounts.get(b) ?? 0;
    if (aTotal !== bTotal) return bTotal - aTotal;
    const aLower = a === a.toLowerCase() ? 1 : 0;
    const bLower = b === b.toLowerCase() ? 1 : 0;
    if (aLower !== bLower) return bLower - aLower;
    return a.localeCompare(b);
  };

  const mappings = new Map<
    string,
    { readonly toLabel: string; readonly canonicalUsageCount: number; readonly reason: string }
  >();
  const canonicalTargets = new Set<string>();

  const byLower = new Map<string, Array<string>>();
  for (const label of openLabelTasks.keys()) {
    const lower = label.toLowerCase();
    const list = byLower.get(lower);
    if (list !== undefined) {
      list.push(label);
    } else {
      byLower.set(lower, [label]);
    }
  }

  for (const variants of byLower.values()) {
    if (variants.length < 2) continue;
    const sorted = [...variants].sort(compareCanonicalPreference);
    const canonical = sorted[0];
    if (canonical === undefined) continue;
    const canonicalUsageCount = openLabelTasks.get(canonical)?.length ?? 1;
    canonicalTargets.add(canonical);
    for (const variant of sorted.slice(1)) {
      mappings.set(variant, {
        toLabel: canonical,
        canonicalUsageCount,
        reason: `Case variant of "${canonical}" (${canonicalUsageCount} open task(s)).`,
      });
    }
  }

  const remainingLabels = Array.from(openLabelTasks.keys()).filter((label) => !mappings.has(label));
  const sortedCandidates = [...remainingLabels].sort(compareCanonicalPreference);

  for (const variant of remainingLabels) {
    if (canonicalTargets.has(variant)) continue;
    const variantCount = openLabelTasks.get(variant)?.length ?? 0;
    if (variantCount === 0) continue;

    let bestCanonical: string | null = null;
    for (const candidate of sortedCandidates) {
      if (candidate === variant || mappings.has(candidate)) continue;
      const candidateCount = openLabelTasks.get(candidate)?.length ?? 0;
      if (candidateCount < Math.max(2, variantCount * 2)) continue;
      if (isLikelySingleEditTypo(variant, candidate)) {
        bestCanonical = candidate;
        break;
      }
    }

    if (bestCanonical !== null) {
      const canonicalUsageCount = openLabelTasks.get(bestCanonical)?.length ?? 1;
      canonicalTargets.add(bestCanonical);
      mappings.set(variant, {
        toLabel: bestCanonical,
        canonicalUsageCount,
        reason: `Near-duplicate typo of "${bestCanonical}" (${canonicalUsageCount} open task(s)).`,
      });
    }
  }

  const suggestions: Array<
    Extract<ProjectBoardGroomingSuggestion, { category: "merge_duplicate_label" }>
  > = [];
  for (const [fromLabel, target] of mappings.entries()) {
    const affected = [...(openLabelTasks.get(fromLabel) ?? [])].sort((a, b) => a.seq - b.seq);
    if (affected.length === 0) continue;
    suggestions.push({
      id: `merge_duplicate_label:${fromLabel}=>${target.toLabel}`,
      category: "merge_duplicate_label",
      fromLabel,
      toLabel: target.toLabel,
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
    if (task.status !== "waiting" || task.review !== undefined || excludedTaskIds.has(task.id)) {
      continue;
    }

    const hasOpenDependency = task.dependsOn.some((depId) => {
      const dep = taskById.get(depId);
      return dep !== undefined && OPEN_TASK_STATUSES.has(dep.status);
    });
    if (hasOpenDependency) {
      continue;
    }

    const lastTouchedMs = parseIsoEpochMs(task.updatedAt) ?? parseIsoEpochMs(task.createdAt);
    if (lastTouchedMs === null) continue;
    const ageMs = nowMs - lastTouchedMs;
    if (ageMs < 0) continue;

    const isDreamProposed = task.labels.some(
      (label) => label.trim().toLowerCase() === BOARD_GROOMING_DREAM_PROPOSED_LABEL,
    );
    const thresholdMs = isDreamProposed
      ? BOARD_GROOMING_STALE_DREAM_WAITING_MS
      : BOARD_GROOMING_STALE_WAITING_MS;
    if (ageMs < thresholdMs) {
      continue;
    }

    const staleDays = Math.floor(ageMs / 86_400_000);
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
  excludedTaskIds: ReadonlySet<string>,
  nowMs: number,
): ReadonlyArray<Extract<ProjectBoardGroomingSuggestion, { category: "reprioritize_stale" }>> {
  const suggestions: Array<
    Extract<ProjectBoardGroomingSuggestion, { category: "reprioritize_stale" }>
  > = [];

  for (const task of tasks) {
    if (
      !REPRIORITIZE_ELIGIBLE_STATUSES.has(task.status) ||
      task.review !== undefined ||
      excludedTaskIds.has(task.id)
    ) {
      continue;
    }
    if (task.priority > BOARD_GROOMING_HIGH_PRIORITY_THRESHOLD) {
      continue;
    }

    const lastTouchedMs = parseIsoEpochMs(task.updatedAt) ?? parseIsoEpochMs(task.createdAt);
    if (lastTouchedMs === null) continue;
    const ageMs = nowMs - lastTouchedMs;
    if (ageMs < BOARD_GROOMING_STALE_HIGH_PRIORITY_MS) {
      continue;
    }

    const staleDays = Math.floor(ageMs / 86_400_000);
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
