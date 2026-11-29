import { useAtomValue } from "@effect/atom-react";
import {
  evaluateAttentionSuppression,
  type EnvironmentId,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicy,
  type ProjectHubCatchUpBrief,
  type ProjectHubSnapshot,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import { formatHubTimestamp, outboxLevelTone } from "./projectHubUtils";

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string;
}> = [
  { value: "quiet", label: msg("Quiet", { $context: "Project Hub attention mode" }) },
  { value: "balanced", label: msg("Balanced", { $context: "Project Hub attention mode" }) },
  { value: "active", label: msg("Active", { $context: "Project Hub attention mode" }) },
];

const formatHour = (hour: number): string =>
  `${String(Math.max(0, Math.min(23, Math.trunc(hour)))).padStart(2, "0")}:00`;

export function ProjectHubOverviewTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly activeWorkerCount: number;
  readonly catchUpBrief?: ProjectHubCatchUpBrief | null | undefined;
  readonly onDismissCatchUpBrief?: (() => void) | undefined;
  readonly onJumpToCoordinator: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { snapshot, environmentId, projectId } = props;
  const config = snapshot.config;
  const serverGoal = config?.goal ?? "";
  const serverAttention: ProjectHubAttentionPolicy = config?.attentionPolicy ?? {
    mode: "balanced",
    digestIntervalMinutes: 60,
  };
  const coordinatorThreadId = config?.coordinatorThreadId ?? null;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canWake = useAtomValue(serverEnvironment.projectHubWake.permissionAtom(environmentId));
  const canMarkOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxMarkRead.permissionAtom(environmentId),
  );

  const [syncedGoal, setSyncedGoal] = useState(serverGoal);
  const [goalDraft, setGoalDraft] = useState(serverGoal);
  const [editingGoal, setEditingGoal] = useState(false);
  if (syncedGoal !== serverGoal) {
    setSyncedGoal(serverGoal);
    setGoalDraft(serverGoal);
  }

  const [savingGoal, setSavingGoal] = useState(false);
  const [savingAttention, setSavingAttention] = useState(false);
  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());
  const [waking, setWaking] = useState(false);
  const [showAllOutbox, setShowAllOutbox] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig, {
    reportFailure: false,
  });
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake, {
    reportFailure: false,
  });
  const markOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkRead, {
    reportFailure: false,
  });
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes paused DND status when dndPausedUntil elapses
  useEffect(() => {
    const pausedUntil = serverAttention.dndPausedUntil;
    if (!pausedUntil) return;
    const pausedMs = Date.parse(pausedUntil);
    if (!Number.isFinite(pausedMs)) return;
    const remainingMs = pausedMs - Date.now();
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => clearTimeout(timeoutId);
  }, [serverAttention.dndPausedUntil]);

  const suppression = evaluateAttentionSuppression(policyNowMs, serverAttention);
  const catchUpBrief = props.catchUpBrief ?? null;
  const catchUpBriefHasItems =
    catchUpBrief !== null &&
    (catchUpBrief.completedTasksTotal > 0 ||
      catchUpBrief.blockedOrFailedTasksTotal > 0 ||
      catchUpBrief.unreadOutboxTotal > 0 ||
      catchUpBrief.recentDecisionsAndReviewsTotal > 0);

  const readyTaskCount = snapshot.tasks.filter((task) => task.status === "ready").length;
  const claimedTaskCount = snapshot.tasks.filter((task) => task.status === "claimed").length;
  const blockedTaskCount = snapshot.tasks.filter((task) => task.status === "blocked").length;
  const unreadOutbox = snapshot.outbox.filter(
    (item) => item.status === "pending" || item.status === "delivered",
  );
  const visibleOutbox = showAllOutbox ? snapshot.outbox : unreadOutbox;

  const handleSaveGoal = async () => {
    setSavingGoal(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        goal: goalDraft,
      },
    });
    setSavingGoal(false);
    if (result._tag === "Success") {
      setEditingGoal(false);
    } else {
      Dialog.alert(
        gt("Failed to update goal"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSaveAttentionPolicy = async (nextPolicy: ProjectHubAttentionPolicy) => {
    if (!config || !canUpdateConfig) return;
    setSavingAttention(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: nextPolicy,
      },
    });
    setSavingAttention(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Failed to update attention policy"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleAttentionModeChange = async (mode: ProjectHubAttentionMode) => {
    if (!config || mode === serverAttention.mode) return;
    await handleSaveAttentionPolicy({
      ...config.attentionPolicy,
      mode,
    });
  };

  const handleToggleDnd = async () => {
    if (!config) return;
    const nextEnabled = !suppression.manualDndEnabled;
    await handleSaveAttentionPolicy({
      ...config.attentionPolicy,
      dndEnabled: nextEnabled,
      dndPausedUntil: null,
    });
  };

  const handleResumeSuppression = async () => {
    if (!config) return;
    await handleSaveAttentionPolicy({
      ...config.attentionPolicy,
      dndPausedUntil: null,
    });
  };

  const handleWake = async () => {
    setWaking(true);
    const result = await wakeCoordinator({
      environmentId,
      input: {
        projectId,
        reason: "Manual wake from mobile Project Hub",
      },
    });
    setWaking(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Failed to wake coordinator"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleMarkRead = async (messageId: string) => {
    setBusyOutboxId(messageId);
    const result = await markOutboxRead({
      environmentId,
      input: { projectId, messageId },
    });
    setBusyOutboxId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Could not mark message as read"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleDismiss = async (messageId: string) => {
    setBusyOutboxId(messageId);
    const result = await dismissOutbox({
      environmentId,
      input: { projectId, messageId },
    });
    setBusyOutboxId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Could not dismiss message"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-4 px-4 py-4 pb-10"
      keyboardShouldPersistTaps="handled"
    >
      {catchUpBrief !== null ? (
        <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView name="moon" size={16} tintColorClassName="accent-foreground" />
              <Text textRole="footnote" className="font-t3-semibold text-foreground">
                <T>Catch-Up Brief</T>
              </Text>
            </View>
            {suppression.paused ? (
              <StatusPill
                label={gt("Paused for session")}
                pillClassName="bg-update"
                textClassName="text-update-foreground"
                size="compact"
              />
            ) : null}
          </View>

          <Text textRole="caption" className="text-foreground-muted">
            <T>
              Activity since <Var>{formatHubTimestamp(catchUpBrief.since, resolveMessage)}</Var>
            </T>
          </Text>

          {!catchUpBriefHasItems ? (
            <Text textRole="footnote" className="text-foreground-muted">
              <T>All quiet since your last visit.</T>
            </Text>
          ) : (
            <View className="gap-2">
              {catchUpBrief.completedTasksTotal > 0 ? (
                <View className="gap-1 rounded-xl border border-border-subtle bg-screen p-2.5">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Completed tasks (<Var>{catchUpBrief.completedTasksTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.completedTasks.slice(0, 3).map((task) => (
                    <Text key={task.id} textRole="caption" className="text-foreground-muted">
                      #{task.seq} {task.title}
                    </Text>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.blockedOrFailedTasksTotal > 0 ? (
                <View className="gap-1 rounded-xl border border-border-subtle bg-screen p-2.5">
                  <Text textRole="caption" className="font-t3-semibold text-danger-foreground">
                    <T>
                      Blocked & failed (<Var>{catchUpBrief.blockedOrFailedTasksTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.blockedOrFailedTasks.slice(0, 3).map((task) => (
                    <Text key={task.id} textRole="caption" className="text-foreground-muted">
                      #{task.seq} {task.title}
                    </Text>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.unreadOutboxTotal > 0 ? (
                <View className="gap-1 rounded-xl border border-border-subtle bg-screen p-2.5">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Unread outbox (<Var>{catchUpBrief.unreadOutboxTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.unreadOutbox.slice(0, 3).map((item) => (
                    <Text key={item.id} textRole="caption" className="text-foreground-muted">
                      {item.title}
                    </Text>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.recentDecisionsAndReviewsTotal > 0 ? (
                <View className="gap-1 rounded-xl border border-border-subtle bg-screen p-2.5">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Decisions & reviews (<Var>{catchUpBrief.recentDecisionsAndReviewsTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.recentDecisionsAndReviews.slice(0, 3).map((post) => (
                    <Text
                      key={post.id}
                      textRole="caption"
                      numberOfLines={2}
                      className="text-foreground-muted"
                    >
                      {post.authorLabel}: {post.body}
                    </Text>
                  ))}
                </View>
              ) : null}
            </View>
          )}

          <View className="flex-row flex-wrap items-center gap-2">
            {suppression.paused && canUpdateConfig ? (
              <Chip
                label={
                  suppression.pausedReason === "quiet_hours"
                    ? gt("Re-enable Quiet Hours")
                    : gt("Re-enable DND")
                }
                icon="moon"
                size="small"
                disabled={savingAttention}
                onPress={() => void handleResumeSuppression()}
              />
            ) : null}
            {props.onDismissCatchUpBrief ? (
              <Chip
                label={gt("Dismiss")}
                icon="xmark"
                size="small"
                onPress={props.onDismissCatchUpBrief}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        <Button
          label={waking ? gt("Waking…") : gt("Wake Coordinator")}
          icon="bolt.circle"
          tone="primary"
          size="compact"
          disabled={!canWake || waking}
          loading={waking}
          onPress={() => void handleWake()}
        />
        {coordinatorThreadId ? (
          <Button
            label={gt("Jump to Coordinator")}
            icon="robot"
            tone="secondary"
            size="compact"
            onPress={props.onJumpToCoordinator}
          />
        ) : null}
      </View>

      <View className="flex-row flex-wrap gap-2">
        <View className="min-w-[84px] flex-1 gap-0.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Workers</T>
          </Text>
          <Text textRole="title" className="font-t3-bold text-foreground">
            {props.activeWorkerCount}
          </Text>
        </View>
        <View className="min-w-[84px] flex-1 gap-0.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Ready</T>
          </Text>
          <Text textRole="title" className="font-t3-bold text-foreground">
            {readyTaskCount}
          </Text>
        </View>
        <View className="min-w-[84px] flex-1 gap-0.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>In flight</T>
          </Text>
          <Text textRole="title" className="font-t3-bold text-foreground">
            {claimedTaskCount}
          </Text>
        </View>
        <View className="min-w-[84px] flex-1 gap-0.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Blocked</T>
          </Text>
          <Text
            textRole="title"
            className={
              blockedTaskCount > 0
                ? "font-t3-bold text-danger-foreground"
                : "font-t3-bold text-foreground"
            }
          >
            {blockedTaskCount}
          </Text>
        </View>
      </View>

      <View className="gap-2.5 rounded-2xl border border-border-subtle bg-card p-4">
        <View className="flex-row items-center justify-between gap-2">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            <T>Project Goal</T>
          </Text>
          {canUpdateConfig && !editingGoal ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Edit project goal")}
              onPress={() => setEditingGoal(true)}
              className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-70"
            >
              <SymbolView name="pencil" size={13} tintColorClassName="accent-foreground-muted" />
              <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                <T>Edit</T>
              </Text>
            </Pressable>
          ) : null}
        </View>

        {editingGoal ? (
          <View className="gap-2.5">
            <AppTextInput
              accessibilityLabel={gt("Project Goal")}
              multiline
              numberOfLines={3}
              value={goalDraft}
              onChangeText={setGoalDraft}
              placeholder={gt("Describe the project goal for the coordinator and workers…")}
              textAlignVertical="top"
              className="min-h-24"
            />
            <View className="flex-row justify-end gap-2">
              <Button
                label={gt("Cancel")}
                tone="secondary"
                size="compact"
                onPress={() => {
                  setGoalDraft(serverGoal);
                  setEditingGoal(false);
                }}
              />
              <Button
                label={savingGoal ? gt("Saving…") : gt("Save")}
                tone="primary"
                size="compact"
                disabled={savingGoal || goalDraft === serverGoal}
                loading={savingGoal}
                onPress={() => void handleSaveGoal()}
              />
            </View>
          </View>
        ) : serverGoal.trim().length > 0 ? (
          <ProjectHubMarkdown
            environmentId={environmentId}
            markdown={serverGoal}
            compact
            onOpenThreadLink={props.onOpenThread}
          />
        ) : (
          <Text textRole="footnote" className="text-foreground-muted">
            <T>No project goal set yet.</T>
          </Text>
        )}
      </View>

      <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
        <View className="flex-row items-center justify-between gap-2">
          <View className="flex-row items-center gap-2">
            <SymbolView name="moon" size={16} tintColorClassName="accent-foreground" />
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>Politeness & DND</T>
            </Text>
          </View>
          <StatusPill
            label={
              suppression.suppressed
                ? suppression.activeReason === "quiet_hours"
                  ? gt("Quiet hours")
                  : gt("DND active")
                : suppression.paused
                  ? gt("Paused")
                  : gt("Active", { $context: "alert delivery status" })
            }
            pillClassName={
              suppression.suppressed
                ? "bg-warning"
                : suppression.paused
                  ? "bg-update"
                  : "bg-adaptive-emerald-500-a12-a16"
            }
            textClassName={
              suppression.suppressed
                ? "text-warning-foreground"
                : suppression.paused
                  ? "text-update-foreground"
                  : "text-adaptive-emerald-700-300"
            }
            size="compact"
          />
        </View>

        <View className="flex-row flex-wrap gap-1.5">
          {ATTENTION_MODES.map((entry) => (
            <Chip
              key={entry.value}
              label={resolveMessage(entry.label)}
              size="small"
              selected={serverAttention.mode === entry.value}
              disabled={!canUpdateConfig || savingAttention || config === null}
              onPress={() => void handleAttentionModeChange(entry.value)}
            />
          ))}
        </View>

        <View className="flex-row flex-wrap items-center gap-2">
          <Chip
            label={suppression.manualDndEnabled ? gt("DND: On") : gt("DND: Off")}
            icon="moon"
            size="small"
            selected={suppression.manualDndEnabled}
            disabled={!canUpdateConfig || savingAttention || config === null}
            onPress={() => void handleToggleDnd()}
          />
          {suppression.paused && canUpdateConfig ? (
            <Chip
              label={
                suppression.pausedReason === "quiet_hours"
                  ? gt("Re-enable Quiet Hours")
                  : gt("Re-enable DND")
              }
              icon="checkmark.circle"
              size="small"
              disabled={savingAttention}
              onPress={() => void handleResumeSuppression()}
            />
          ) : null}
        </View>

        {serverAttention.quietHours?.enabled ? (
          <Text textRole="caption" className="text-foreground-muted">
            <T>
              Quiet hours:{" "}
              <Var>
                {`${formatHour(serverAttention.quietHours.startHour)}–${formatHour(serverAttention.quietHours.endHour)}${serverAttention.quietHours.timezone ? ` (${serverAttention.quietHours.timezone})` : ""}`}
              </Var>
            </T>
          </Text>
        ) : null}
      </View>

      <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
        <View className="flex-row items-center justify-between gap-2">
          <View className="flex-row items-center gap-2">
            <SymbolView name="bell.badge" size={17} tintColorClassName="accent-foreground" />
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>Outbox</T>
            </Text>
            {unreadOutbox.length > 0 ? (
              <View className="rounded-full bg-warning px-2 py-0.5">
                <Text textRole="micro" className="font-t3-bold text-warning-foreground">
                  {unreadOutbox.length}
                </Text>
              </View>
            ) : null}
          </View>
          <View className="flex-row gap-1.5">
            <Chip
              label={gt("Unread")}
              size="small"
              selected={!showAllOutbox}
              onPress={() => setShowAllOutbox(false)}
            />
            <Chip
              label={gt("All", { $context: "outbox filter" })}
              size="small"
              selected={showAllOutbox}
              onPress={() => setShowAllOutbox(true)}
            />
          </View>
        </View>

        {visibleOutbox.length === 0 ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {showAllOutbox ? (
              <T>No outbox messages yet.</T>
            ) : (
              <T>All caught up. No unread or urgent outbox items.</T>
            )}
          </Text>
        ) : (
          <View className="gap-2.5">
            {visibleOutbox.map((item) => {
              const isUnread = item.status === "pending" || item.status === "delivered";
              const busy = busyOutboxId === item.id;
              return (
                <View
                  key={item.id}
                  className="gap-2 rounded-xl border border-border-subtle bg-screen p-3"
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      <StatusPill {...outboxLevelTone(item.level, resolveMessage)} size="compact" />
                      <Text textRole="caption" className="text-foreground-muted">
                        {formatHubTimestamp(item.createdAt, resolveMessage)}
                      </Text>
                    </View>
                    {!isUnread ? (
                      <Text textRole="caption" className="text-foreground-muted">
                        {item.status === "read" ? gt("Read") : gt("Dismissed")}
                      </Text>
                    ) : null}
                  </View>

                  <Text textRole="footnote" className="font-t3-semibold text-foreground">
                    {item.title}
                  </Text>

                  {item.body.trim().length > 0 ? (
                    <ProjectHubMarkdown
                      environmentId={environmentId}
                      markdown={item.body}
                      compact
                      onOpenThreadLink={props.onOpenThread}
                    />
                  ) : null}

                  <View className="flex-row flex-wrap items-center gap-2 pt-1">
                    {item.relatedArtifactId ? (
                      <Chip
                        label={gt("Open artifact")}
                        icon="cube"
                        size="small"
                        onPress={() => props.onOpenArtifact(item.relatedArtifactId!)}
                      />
                    ) : null}
                    {isUnread && canMarkOutbox ? (
                      <>
                        <Chip
                          label={gt("Mark read")}
                          icon="checkmark.circle"
                          size="small"
                          disabled={busy}
                          onPress={() => void handleMarkRead(item.id)}
                        />
                        <Chip
                          label={gt("Dismiss")}
                          icon="xmark"
                          size="small"
                          disabled={busy}
                          onPress={() => void handleDismiss(item.id)}
                        />
                      </>
                    ) : null}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>
    </ScrollView>
  );
}
