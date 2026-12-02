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
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";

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

export function ProjectHubBoardGroomingSheet({
  environmentId,
  projectId,
  visible,
  onClose,
  report,
  loading,
  error,
  onRetryPreview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly report: ProjectBoardGroomingReport | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetryPreview: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const insets = useSafeAreaInsets();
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
      if (result.value.skippedCount > 0) {
        Dialog.alert(
          gt("Board grooming completed"),
          gt("Applied {applied}, skipped {skipped} that changed concurrently.", {
            applied: result.value.appliedCount,
            skipped: result.value.skippedCount,
          }),
        );
      }
      onClose();
    } else {
      Dialog.alert(
        gt("Board grooming failed"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const renderSuggestionSummary = (suggestion: ProjectBoardGroomingSuggestion) => {
    switch (suggestion.category) {
      case "close_stale_parent":
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              #{suggestion.taskSeq} {suggestion.taskTitle}
            </Text>
            <Text textRole="caption" className="font-t3-medium text-primary">
              {suggestion.currentStatus} → {suggestion.targetStatus}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {suggestion.reason}
            </Text>
          </View>
        );
      case "merge_duplicate_label":
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              {gt('"{from}" → "{to}" ({count, plural, one {{count} task} other {{count} tasks}})', {
                from: suggestion.fromLabel,
                to: suggestion.toLabel,
                count: suggestion.tasks.length,
              })}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {suggestion.tasks.map((task) => `#${task.seq}`).join(", ")}: {suggestion.reason}
            </Text>
          </View>
        );
      case "archive_stale_waiting":
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              #{suggestion.taskSeq} {suggestion.taskTitle}
            </Text>
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              {suggestion.currentStatus} → {suggestion.targetStatus}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {suggestion.reason}
            </Text>
          </View>
        );
      case "reprioritize_stale":
        return (
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              #{suggestion.taskSeq} {suggestion.taskTitle}
            </Text>
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              P{suggestion.fromPriority} → P{suggestion.toPriority}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {suggestion.reason}
            </Text>
          </View>
        );
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={() => {
        if (!applying) onClose();
      }}
    >
      <View
        className="flex-1 bg-screen"
        style={{
          paddingTop: Math.max(16, insets.top),
          paddingBottom: Math.max(16, insets.bottom),
        }}
      >
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 pb-3">
          <View className="min-w-0 flex-1">
            <Text textRole="headline" className="font-t3-semibold text-foreground">
              <T>Groom Board</T>
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              <T>Review suggested cleanups before applying.</T>
            </Text>
          </View>
          <Button
            label={gt("Close", { $context: "close board grooming sheet" })}
            size="compact"
            disabled={applying}
            onPress={onClose}
          />
        </View>

        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-4 px-4 py-4"
        >
          {loading ? (
            <View className="flex-row items-center justify-center gap-2 py-8">
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Scanning Board for cleanup suggestions…</T>
              </Text>
            </View>
          ) : error !== null ? (
            <View className="items-start gap-3 rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-destructive">
                {error}
              </Text>
              <Chip
                label={gt("Retry")}
                icon="arrow.clockwise"
                size="small"
                onPress={onRetryPreview}
              />
            </View>
          ) : suggestions.length === 0 ? (
            <View className="flex-row items-center gap-2 rounded-2xl border border-border-subtle bg-card p-4">
              <SymbolView name="checkmark.circle" size={16} tintColorClassName="accent-primary" />
              <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
                <T>Board looks clean. No grooming suggestions right now.</T>
              </Text>
            </View>
          ) : (
            <>
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text textRole="caption" className="text-foreground-muted">
                  <T>
                    <Var>{selectedCount}</Var> of <Var>{suggestions.length}</Var> selected
                  </T>
                </Text>
                <View className="flex-row items-center gap-1.5">
                  <Chip
                    label={gt("Select all")}
                    size="small"
                    disabled={allSelected || applying}
                    onPress={() => setSelectedIds(selectAllBoardGroomingSuggestions(suggestions))}
                  />
                  <Chip
                    label={gt("Select none")}
                    size="small"
                    disabled={selectedCount === 0 || applying}
                    onPress={() => setSelectedIds([])}
                  />
                </View>
              </View>

              {groups.map((group) => (
                <View key={group.category} className="gap-2">
                  <Text
                    textRole="caption"
                    className="font-t3-semibold uppercase tracking-wide text-foreground-muted"
                  >
                    {resolveMessage(CATEGORY_TITLES[group.category])} ({group.suggestions.length})
                  </Text>
                  {group.suggestions.map((suggestion) => {
                    const isChecked = selectedSet.has(suggestion.id);
                    const accessibilityLabel =
                      suggestion.category === "merge_duplicate_label"
                        ? gt("Merge label {from} to {to}", {
                            from: suggestion.fromLabel,
                            to: suggestion.toLabel,
                          })
                        : gt("Select task #{seq}", { seq: suggestion.taskSeq });
                    return (
                      <Pressable
                        key={suggestion.id}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: isChecked, disabled: applying }}
                        accessibilityLabel={accessibilityLabel}
                        disabled={applying}
                        onPress={() => handleToggleSuggestion(suggestion.id)}
                        className={
                          isChecked
                            ? "flex-row items-start gap-3 rounded-2xl border border-primary bg-card p-3.5"
                            : "flex-row items-start gap-3 rounded-2xl border border-border-subtle bg-card p-3.5"
                        }
                      >
                        <View className="pt-0.5">
                          <SymbolView
                            name={isChecked ? "checkmark.circle.fill" : "circle"}
                            size={18}
                            tintColorClassName={
                              isChecked ? "accent-primary" : "accent-foreground-muted"
                            }
                          />
                        </View>
                        {renderSuggestionSummary(suggestion)}
                      </Pressable>
                    );
                  })}
                </View>
              ))}
            </>
          )}
        </ScrollView>

        <View className="flex-row items-center justify-end gap-2 border-t border-border-subtle px-4 pt-3">
          <Button label={gt("Cancel")} size="compact" disabled={applying} onPress={onClose} />
          <Button
            label={
              applying ? gt("Applying…") : gt("Apply selected ({count})", { count: selectedCount })
            }
            tone="primary"
            size="compact"
            loading={applying}
            disabled={loading || applying || selectedCount === 0}
            onPress={() => void handleApplySelected()}
          />
        </View>
      </View>
    </Modal>
  );
}
