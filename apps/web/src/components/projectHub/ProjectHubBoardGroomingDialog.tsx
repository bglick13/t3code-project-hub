import {
  buildSelectedBoardGroomingActions,
  groupBoardGroomingSuggestions,
  selectAllBoardGroomingSuggestions,
  toggleBoardGroomingSelection,
} from "@t3tools/client-runtime/project-hub-board-grooming";
import type {
  EnvironmentId,
  ProjectBoardGroomingCategory,
  ProjectBoardGroomingReport,
  ProjectBoardGroomingSuggestion,
  ProjectId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ArrowRightIcon, CheckCircle2Icon, ListChecksIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const CATEGORY_TITLES: Record<ProjectBoardGroomingCategory, string> = {
  close_stale_parent: msg("Stale parent tasks", { $context: "board grooming category heading" }),
  merge_duplicate_label: msg("Duplicate or typo labels", {
    $context: "board grooming category heading",
  }),
  archive_stale_waiting: msg("Stale waiting tasks", {
    $context: "board grooming category heading",
  }),
  reprioritize_stale: msg("Stale high-priority tasks", {
    $context: "board grooming category heading",
  }),
};

export function ProjectHubBoardGroomingDialog({
  environmentId,
  projectId,
  open,
  onOpenChange,
  report,
  loading,
  error,
  onRetryPreview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly report: ProjectBoardGroomingReport | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetryPreview: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const applyGrooming = useAtomCommand(serverEnvironment.projectHubBoardGroomApply, {
    reportFailure: false,
  });

  const [selectedIds, setSelectedIds] = useState<ReadonlyArray<string>>([]);
  const [trackedReportKey, setTrackedReportKey] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const applySeqRef = useRef(0);

  const reportKey =
    report === null
      ? null
      : `${report.detectedAt}:${report.suggestions.map((item) => item.id).join(",")}`;
  if (trackedReportKey !== reportKey) {
    setTrackedReportKey(reportKey);
    setSelectedIds(report === null ? [] : selectAllBoardGroomingSuggestions(report.suggestions));
  }

  const suggestions = report?.suggestions ?? [];
  const groups = groupBoardGroomingSuggestions(suggestions);
  const selectedSet = new Set(selectedIds);
  const selectedCount = suggestions.filter((item) => selectedSet.has(item.id)).length;
  const allSelected = suggestions.length > 0 && selectedCount === suggestions.length;

  const handleToggleSuggestion = (suggestionId: string) => {
    setSelectedIds((prev) => toggleBoardGroomingSelection(prev, suggestionId));
  };

  const handleApplySelected = async () => {
    if (applying || selectedCount === 0) return;
    const actions = buildSelectedBoardGroomingActions(suggestions, selectedIds);
    if (actions.length === 0) return;

    const seq = ++applySeqRef.current;
    setApplying(true);
    const result = await applyGrooming({
      environmentId,
      input: { projectId, actions },
    });
    if (applySeqRef.current !== seq) return;
    setApplying(false);

    if (result._tag === "Success") {
      const { appliedCount, skippedCount } = result.value;
      if (appliedCount > 0 && skippedCount === 0) {
        toastManager.add({
          type: "success",
          title: gt(
            "{count, plural, one {Applied {count} Board cleanup} other {Applied {count} Board cleanups}}",
            { count: appliedCount },
          ),
        });
      } else if (appliedCount > 0 && skippedCount > 0) {
        toastManager.add({
          type: "info",
          title: gt("Applied {applied}, skipped {skipped} that changed concurrently", {
            applied: appliedCount,
            skipped: skippedCount,
          }),
        });
      } else {
        toastManager.add({
          type: "info",
          title: gt(
            "{skipped, plural, one {Skipped {skipped} cleanup that changed concurrently} other {Skipped {skipped} cleanups that changed concurrently}}",
            {
              skipped: skippedCount,
            },
          ),
        });
      }
      onOpenChange(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Board grooming failed"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const renderSuggestionDiff = (suggestion: ProjectBoardGroomingSuggestion) => {
    switch (suggestion.category) {
      case "close_stale_parent":
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs text-muted-foreground">#{suggestion.taskSeq}</span>
              <span className="text-sm font-medium text-foreground">{suggestion.taskTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" size="sm">
                {suggestion.currentStatus}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="success" size="sm">
                {suggestion.targetStatus}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{suggestion.reason}</p>
          </div>
        );

      case "merge_duplicate_label":
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" size="sm">
                {suggestion.fromLabel}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="info" size="sm">
                {suggestion.toLabel}
              </Badge>
              <span className="text-muted-foreground">
                {gt("({count, plural, one {{count} task} other {{count} tasks}})", {
                  count: suggestion.tasks.length,
                })}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {suggestion.tasks.map((task) => `#${task.seq}`).join(", ")}: {suggestion.reason}
            </p>
          </div>
        );

      case "archive_stale_waiting":
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs text-muted-foreground">#{suggestion.taskSeq}</span>
              <span className="text-sm font-medium text-foreground">{suggestion.taskTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" size="sm">
                {suggestion.currentStatus}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="secondary" size="sm">
                {suggestion.targetStatus}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{suggestion.reason}</p>
          </div>
        );

      case "reprioritize_stale":
        return (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-xs text-muted-foreground">#{suggestion.taskSeq}</span>
              <span className="text-sm font-medium text-foreground">{suggestion.taskTitle}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="warning" size="sm">
                P{suggestion.fromPriority}
              </Badge>
              <ArrowRightIcon className="size-3 text-muted-foreground" />
              <Badge variant="secondary" size="sm">
                P{suggestion.toPriority}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{suggestion.reason}</p>
          </div>
        );
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <ListChecksIcon className="size-4 text-muted-foreground" />
              <T>Groom Board</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Review suggested cleanups before applying. Nothing changes until you confirm the
              selected items.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Spinner />
              <T>Scanning Board for cleanup suggestions…</T>
            </div>
          ) : error !== null ? (
            <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-card p-4">
              <p className="text-sm text-destructive">{error}</p>
              <Button size="xs" variant="outline" onClick={onRetryPreview}>
                <RefreshCwIcon />
                <T>Retry</T>
              </Button>
            </div>
          ) : suggestions.length === 0 ? (
            <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
              <CheckCircle2Icon className="size-4 shrink-0 text-muted-foreground" />
              <T>Board looks clean. No grooming suggestions right now.</T>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  <T>
                    <Var>{selectedCount}</Var> of <Var>{suggestions.length}</Var> selected
                  </T>
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={allSelected || applying}
                    onClick={() => setSelectedIds(selectAllBoardGroomingSuggestions(suggestions))}
                  >
                    <T>Select all</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={selectedCount === 0 || applying}
                    onClick={() => setSelectedIds([])}
                  >
                    <T>Select none</T>
                  </Button>
                </div>
              </div>

              {groups.map((group) => (
                <div key={group.category} className="flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {resolveMessage(CATEGORY_TITLES[group.category])}
                    </h3>
                    <Badge variant="secondary" size="sm">
                      {group.suggestions.length}
                    </Badge>
                  </div>
                  <div className="flex flex-col gap-2">
                    {group.suggestions.map((suggestion) => {
                      const isChecked = selectedSet.has(suggestion.id);
                      return (
                        <label
                          key={suggestion.id}
                          data-grooming-suggestion-id={suggestion.id}
                          className="flex cursor-pointer items-start gap-3 rounded-md border border-border/70 bg-card p-3 hover:bg-accent/40"
                        >
                          <div className="pt-0.5">
                            <Checkbox
                              checked={isChecked}
                              disabled={applying}
                              aria-label={
                                suggestion.category === "merge_duplicate_label"
                                  ? gt("Merge label {from} to {to}", {
                                      from: suggestion.fromLabel,
                                      to: suggestion.toLabel,
                                    })
                                  : gt("Select task #{seq}", { seq: suggestion.taskSeq })
                              }
                              onCheckedChange={() => handleToggleSuggestion(suggestion.id)}
                            />
                          </div>
                          <div className="min-w-0 flex-1">{renderSuggestionDiff(suggestion)}</div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" disabled={applying} onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <DialogAction
            disabled={loading || applying || selectedCount === 0}
            onClick={() => void handleApplySelected()}
          >
            {applying ? gt("Applying…") : gt("Apply selected ({count})", { count: selectedCount })}
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
