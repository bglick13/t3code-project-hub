import { useAtomValue } from "@effect/atom-react";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectHubAttentionMode,
  ProjectHubSnapshot,
  ProjectHubTimerKind,
  ProjectHubTimerSchedule,
  ProjectHubWorkerModelPreferences,
  ProjectId,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  BellIcon,
  CheckIcon,
  ClockIcon,
  CpuIcon,
  ExternalLinkIcon,
  InboxIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { resolveInboxStatusCounts } from "./projectHubAutomationLogic";
import {
  formatHubTimestamp,
  formatTimerSchedule,
  inboxStatusBadgeVariant,
  outboxLevelBadgeVariant,
} from "./projectHubUtils";

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string;
}> = [
  { value: "quiet", label: msg("Quiet", { $context: "Project Hub attention mode" }) },
  { value: "balanced", label: msg("Balanced", { $context: "Project Hub attention mode" }) },
  { value: "active", label: msg("Active", { $context: "Project Hub attention mode" }) },
];

type WorkerModelRole = keyof ProjectHubWorkerModelPreferences;

const WORKER_MODEL_ROLES: ReadonlyArray<{
  readonly role: WorkerModelRole;
  readonly title: string;
  readonly description: string;
  readonly pickerAriaLabel: string;
  readonly resetAriaLabel: string;
}> = [
  {
    role: "implementation",
    title: msg("Engineering / Implementation"),
    description: msg("Preferred model and reasoning level for delegated implementation workers."),
    pickerAriaLabel: msg("Implementation worker model"),
    resetAriaLabel: msg("Reset implementation worker model to default"),
  },
  {
    role: "review",
    title: msg("Code Review"),
    description: msg("Preferred model and reasoning level for delegated code review workers."),
    pickerAriaLabel: msg("Code review worker model"),
    resetAriaLabel: msg("Reset code review worker model to default"),
  },
];

const DEFAULT_WORKER_MODEL_PREFERENCES: ProjectHubWorkerModelPreferences = {
  implementation: null,
  review: null,
};

type TimerFormMode = "followup" | "interval" | "fixed_time";
type OutboxFilter = "unread" | "urgent" | "all";

export function ProjectHubOverviewTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate();
  const config = snapshot.config;
  const serverGoal = config?.goal ?? "";
  const serverAttentionMode: ProjectHubAttentionMode = config?.attentionPolicy.mode ?? "balanced";
  const workerModelPreferences: ProjectHubWorkerModelPreferences =
    config?.workerModelPreferences ?? DEFAULT_WORKER_MODEL_PREFERENCES;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const supportsProjectHubFederation =
    useServerConfigs().get(environmentId)?.environment.capabilities.projectHubFederation === true;
  const providersByEnvironment = useEnvironmentProviders();
  const rawProviders = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const providers = resolveProvidersForCwd(rawProviders, workspaceRoot ?? null);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const providerEntries = providerInstanceEntriesFor(providers, environmentSettings, projectId);
  const fallbackWorkerSelection =
    resolveProjectDefaultProviderModelSelection(providers, environmentSettings, projectId) ??
    (providerEntries[0]
      ? {
          instanceId: providerEntries[0].instanceId,
          model: providerEntries[0].models[0]?.slug ?? "",
        }
      : null);

  const [syncedGoal, setSyncedGoal] = useState(serverGoal);
  const [goalDraft, setGoalDraft] = useState(serverGoal);
  if (syncedGoal !== serverGoal) {
    setSyncedGoal(serverGoal);
    setGoalDraft(serverGoal);
  }

  const [savingGoal, setSavingGoal] = useState(false);
  const [savingCrossProject, setSavingCrossProject] = useState(false);
  const [busyWorkerRoles, setBusyWorkerRoles] = useState<ReadonlySet<WorkerModelRole>>(
    () => new Set(),
  );
  const [waking, setWaking] = useState(false);
  const [outboxFilter, setOutboxFilter] = useState<OutboxFilter>("unread");
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [busyTimerId, setBusyTimerId] = useState<string | null>(null);

  const [showTimerForm, setShowTimerForm] = useState(false);
  const [timerMode, setTimerMode] = useState<TimerFormMode>("followup");
  const [timerTitle, setTimerTitle] = useState("");
  const [timerPromptHint, setTimerPromptHint] = useState("");
  const [timerMinutes, setTimerMinutes] = useState("30");
  const [timerTimeOfDay, setTimerTimeOfDay] = useState("09:00");
  const [timerCancelKey, setTimerCancelKey] = useState("");
  const [creatingTimer, setCreatingTimer] = useState(false);

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig);
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake);
  const markOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkRead);
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss);
  const createTimer = useAtomCommand(serverEnvironment.projectHubTimerCreate);
  const cancelTimer = useAtomCommand(serverEnvironment.projectHubTimerCancel);

  const readyTaskCount = snapshot.tasks.filter((task) => task.status === "ready").length;
  const claimedTaskCount = snapshot.tasks.filter((task) => task.status === "claimed").length;
  const blockedTaskCount = snapshot.tasks.filter((task) => task.status === "blocked").length;
  const pendingInboxCount = resolveInboxStatusCounts(snapshot).pending;
  const memoryFileCount = snapshot.memoryFiles.length;
  const activeArtifactCount = snapshot.artifacts.filter((a) => a.archivedAt === null).length;

  const visibleOutbox =
    outboxFilter === "all"
      ? snapshot.outbox
      : outboxFilter === "urgent"
        ? snapshot.outbox.filter(
            (item) =>
              item.level === "urgent" &&
              item.status !== "suppressed" &&
              item.status !== "dismissed",
          )
        : snapshot.outbox.filter(
            (item) => item.status === "delivered" || item.status === "pending",
          );
  const unreadOutboxCount = snapshot.outbox.filter((item) => item.status === "delivered").length;
  const urgentUnreadCount = snapshot.outbox.filter(
    (item) => item.status === "delivered" && item.level === "urgent",
  ).length;
  const activeTimers = snapshot.timers.filter((timer) => timer.enabled);

  const goalDirty = goalDraft !== serverGoal;
  const allowCrossProjectMessages = config?.allowCrossProjectMessages ?? true;

  const handleCrossProjectMessagesChange = async (checked: boolean) => {
    if (!config || !canUpdateConfig) return;
    setSavingCrossProject(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        allowCrossProjectMessages: checked,
      },
    });
    setSavingCrossProject(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: checked
          ? gt("Cross-project messages enabled")
          : gt("Cross-project messages disabled"),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to update cross-project messaging"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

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
      toastManager.add({ type: "success", title: gt("Project goal updated") });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to update goal"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleAttentionModeChange = async (mode: ProjectHubAttentionMode) => {
    if (!config) return;
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: {
          ...config.attentionPolicy,
          mode,
        },
      },
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Attention policy set to {mode}", { mode }),
      });
    }
  };

  const handleWorkerModelChange = async (
    role: WorkerModelRole,
    nextSelection: ModelSelection | null,
  ) => {
    if (!config || !canUpdateConfig) return;
    setBusyWorkerRoles((prev) => {
      const next = new Set(prev);
      next.add(role);
      return next;
    });
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        workerModelPreferences: {
          [role]: nextSelection,
        },
      },
    });
    setBusyWorkerRoles((prev) => {
      const next = new Set(prev);
      next.delete(role);
      return next;
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          nextSelection === null
            ? role === "implementation"
              ? gt("Implementation worker model reset to default")
              : gt("Code review worker model reset to default")
            : role === "implementation"
              ? gt("Implementation worker model updated")
              : gt("Code review worker model updated"),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to update worker model preferences"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleWake = async () => {
    setWaking(true);
    const result = await wakeCoordinator({
      environmentId,
      input: {
        projectId,
        reason: "Manual wake from Project Hub UI",
      },
    });
    setWaking(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Coordinator wake queued"),
        description: gt("The coordinator will process pending context shortly."),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to wake coordinator"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleMarkRead = async (messageId: string) => {
    setBusyOutboxId(messageId);
    await markOutboxRead({ environmentId, input: { projectId, messageId } });
    setBusyOutboxId(null);
  };

  const handleDismiss = async (messageId: string) => {
    setBusyOutboxId(messageId);
    await dismissOutbox({ environmentId, input: { projectId, messageId } });
    setBusyOutboxId(null);
  };

  const handleCancelTimer = async (timerId: string) => {
    setBusyTimerId(timerId);
    const result = await cancelTimer({ environmentId, input: { projectId, timerId } });
    setBusyTimerId(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt("Timer canceled") });
    }
  };

  const handleCreateTimer = async () => {
    const trimmedTitle = timerTitle.trim();
    if (!trimmedTitle) {
      toastManager.add({ type: "error", title: gt("Enter a timer title") });
      return;
    }

    const parsedMinutes = Math.max(1, Number.parseInt(timerMinutes, 10) || 15);
    let schedule: ProjectHubTimerSchedule;
    let kind: ProjectHubTimerKind;
    if (timerMode === "followup") {
      kind = "followup";
      schedule = {
        type: "once",
        runAt: new Date(Date.now() + parsedMinutes * 60_000).toISOString(),
      };
    } else if (timerMode === "interval") {
      kind = "interval";
      schedule = {
        type: "interval",
        everyMs: parsedMinutes * 60_000,
      };
    } else {
      kind = "fixed_time";
      schedule = {
        type: "fixed_time",
        timeOfDay: timerTimeOfDay.trim() || "09:00",
      };
    }

    setCreatingTimer(true);
    const result = await createTimer({
      environmentId,
      input: {
        projectId,
        kind,
        title: trimmedTitle,
        promptHint: timerPromptHint.trim(),
        schedule,
        ...(timerCancelKey.trim() ? { cancelOnEventKey: timerCancelKey.trim() } : {}),
      },
    });
    setCreatingTimer(false);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt("Timer scheduled") });
      setTimerTitle("");
      setTimerPromptHint("");
      setTimerCancelKey("");
      setShowTimerForm(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to schedule timer"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const metrics: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly value: number;
  }> = [
    { key: "ready", label: gt("Ready Tasks"), value: readyTaskCount },
    { key: "claimed", label: gt("Claimed Tasks"), value: claimedTaskCount },
    { key: "blocked", label: gt("Blocked Tasks"), value: blockedTaskCount },
    { key: "inbox", label: gt("Pending Inbox"), value: pendingInboxCount },
    { key: "memory", label: gt("Memory Files"), value: memoryFileCount },
    { key: "artifacts", label: gt("Artifacts"), value: activeArtifactCount },
  ];

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
        <section
          aria-label={gt("Project metrics")}
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
        >
          {metrics.map((metric) => (
            <div
              key={metric.key}
              className="flex flex-col gap-1 rounded-lg border border-border bg-card p-3.5"
            >
              <span className="text-xs text-muted-foreground">{metric.label}</span>
              <span className="text-2xl font-semibold tabular-nums text-foreground">
                {metric.value}
              </span>
            </div>
          ))}
        </section>

        <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                <T>Project Goal & Coordinator</T>
              </h2>
              <p className="text-xs text-muted-foreground">
                <T>Shared objective guiding the always-on coordinator and worker threads.</T>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-36 shrink-0">
                <Select
                  value={serverAttentionMode}
                  onValueChange={(value) => {
                    if (value !== null) {
                      void handleAttentionModeChange(value as ProjectHubAttentionMode);
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt("Attention policy")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {ATTENTION_MODES.map((mode) => (
                      <SelectItem key={mode.value} value={mode.value}>
                        {resolveMessage(mode.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={waking}
                onClick={() => void handleWake()}
              >
                <ZapIcon />
                {waking ? <T>Waking...</T> : <T>Wake Coordinator</T>}
              </Button>
              {config?.coordinatorThreadId ? (
                <Button
                  size="sm"
                  variant="secondary"
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={{
                        environmentId,
                        threadId: config.coordinatorThreadId,
                      }}
                    />
                  }
                >
                  <ExternalLinkIcon />
                  <T>Open Coordinator Thread</T>
                </Button>
              ) : null}
            </div>
          </div>

          <Textarea
            rows={3}
            value={goalDraft}
            onChange={(event) => setGoalDraft(event.target.value)}
            placeholder={gt(
              "Describe what this project is aiming to achieve, milestones, and priorities...",
            )}
            aria-label={gt("Project goal")}
          />

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {config?.updatedAt
                ? gt("Updated {when}", {
                    when: formatHubTimestamp(config.updatedAt, resolveMessage),
                  })
                : ""}
            </span>
            <Button
              size="sm"
              disabled={!goalDirty || savingGoal}
              onClick={() => void handleSaveGoal()}
            >
              {savingGoal ? <T>Saving...</T> : <T>Save Goal</T>}
            </Button>
          </div>

          {supportsProjectHubFederation ? (
            <div className="flex items-center justify-between gap-3 border-t border-border/70 pt-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">
                  <T>Allow cross-project messages</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  <T>
                    Let Coordinators from other projects post updates and wake this project's
                    Coordinator.
                  </T>
                </span>
              </div>
              <Switch
                checked={allowCrossProjectMessages}
                disabled={savingCrossProject || config === null || !canUpdateConfig}
                aria-label={gt("Allow cross-project messages")}
                onCheckedChange={(checked) => void handleCrossProjectMessagesChange(checked)}
              />
            </div>
          ) : null}
        </section>

        <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <CpuIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Worker Model Preferences</T>
              </h2>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Choose preferred models and reasoning levels for delegated implementation and code
                review workers. Leave unset to inherit the default model.
              </T>
            </p>
          </div>

          <div className="flex flex-col gap-2">
            {WORKER_MODEL_ROLES.map((roleItem) => {
              const selection = workerModelPreferences[roleItem.role];
              const pickerSelection = selection ?? fallbackWorkerSelection;
              const activeEntry = pickerSelection
                ? (providerEntries.find(
                    (entry) => entry.instanceId === pickerSelection.instanceId,
                  ) ?? null)
                : null;
              const modelOptionsByInstance = pickerSelection
                ? getCustomModelOptionsByInstance(
                    environmentSettings,
                    providers,
                    pickerSelection.instanceId,
                    pickerSelection.model,
                  )
                : null;
              const isBusy = busyWorkerRoles.has(roleItem.role);
              const controlsDisabled = isBusy || config === null || !canUpdateConfig;

              return (
                <div
                  key={roleItem.role}
                  className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm font-medium text-foreground">
                      {resolveMessage(roleItem.title)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {resolveMessage(roleItem.description)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                    {pickerSelection && modelOptionsByInstance ? (
                      <>
                        <ProviderModelPicker
                          environmentId={environmentId}
                          workspaceCwd={workspaceRoot ?? null}
                          activeInstanceId={pickerSelection.instanceId}
                          model={pickerSelection.model}
                          lockedProvider={null}
                          instanceEntries={providerEntries}
                          modelOptionsByInstance={modelOptionsByInstance}
                          isComposerOwned={false}
                          disabled={controlsDisabled}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          triggerAriaLabel={resolveMessage(roleItem.pickerAriaLabel)}
                          {...(selection === null
                            ? {
                                triggerLabel: gt("Inherit default", {
                                  $context: "worker model preference unset",
                                }),
                              }
                            : {})}
                          onOpenProviderSetup={(instanceId) => {
                            void navigate({
                              to: "/settings/providers",
                              search: { environmentId, instanceId },
                            });
                          }}
                          onInstanceModelChange={(instanceId, model) => {
                            const nextSelection = pickModelSelection(selection, instanceId, model);
                            if (selection !== null && nextSelection === selection) return;
                            void handleWorkerModelChange(roleItem.role, nextSelection);
                          }}
                        />
                        {selection !== null && activeEntry !== null ? (
                          <TraitsPicker
                            provider={activeEntry.driverKind}
                            instanceId={selection.instanceId}
                            models={activeEntry.models}
                            model={selection.model}
                            modelOptions={selection.options ?? []}
                            allowPromptInjectedEffort={false}
                            disabled={controlsDisabled}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            onModelOptionsChange={(options) =>
                              void handleWorkerModelChange(
                                roleItem.role,
                                createModelSelection(
                                  selection.instanceId,
                                  selection.model,
                                  options,
                                ),
                              )
                            }
                          />
                        ) : null}
                        {selection !== null ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={controlsDisabled}
                            aria-label={resolveMessage(roleItem.resetAriaLabel)}
                            onClick={() => void handleWorkerModelChange(roleItem.role, null)}
                          >
                            <RotateCcwIcon />
                            <T context="clear model override">Clear</T>
                          </Button>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        <T>No providers available</T>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BellIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Outbox Notifications</T>
              </h2>
              {urgentUnreadCount > 0 ? (
                <Badge variant="destructive" size="sm">
                  <T>
                    <Var>{urgentUnreadCount}</Var> urgent
                  </T>
                </Badge>
              ) : null}
              {unreadOutboxCount > 0 ? (
                <Badge variant="warning" size="sm">
                  <T>
                    <Var>{unreadOutboxCount}</Var> unread
                  </T>
                </Badge>
              ) : null}
            </div>
            <ToggleGroup
              value={[outboxFilter]}
              onValueChange={(next) => {
                const picked = next[0];
                if (picked === "unread" || picked === "urgent" || picked === "all") {
                  setOutboxFilter(picked);
                }
              }}
              aria-label={gt("Filter outbox notifications")}
            >
              <Toggle value="unread">
                <T>Unread</T>
              </Toggle>
              <Toggle value="urgent">
                <T>Urgent</T>
              </Toggle>
              <Toggle value="all">
                <T>
                  All (<Var>{snapshot.outbox.length}</Var>)
                </T>
              </Toggle>
            </ToggleGroup>
          </div>

          {visibleOutbox.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {outboxFilter === "all" ? (
                <T>No outbox notifications yet.</T>
              ) : outboxFilter === "urgent" ? (
                <T>No urgent alerts.</T>
              ) : (
                <T>All caught up. No unread alerts.</T>
              )}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {visibleOutbox.map((message) => {
                const isUnread = message.status === "pending" || message.status === "delivered";
                const isBusy = busyOutboxId === message.id;
                return (
                  <div
                    key={message.id}
                    className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={outboxLevelBadgeVariant(message.level)} size="sm">
                          {message.level}
                        </Badge>
                        <span className="text-sm font-medium text-foreground">{message.title}</span>
                        <Badge variant="outline" size="sm">
                          {message.status}
                        </Badge>
                        <span className="text-xs text-muted-foreground">
                          {formatHubTimestamp(message.createdAt, resolveMessage)}
                        </span>
                        {message.status === "pending" && message.deliverAfter ? (
                          <span className="text-xs text-muted-foreground">
                            {gt("Deferred until {when}", {
                              when: formatHubTimestamp(message.deliverAfter, resolveMessage),
                            })}
                          </span>
                        ) : null}
                      </div>
                      {message.body ? (
                        <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                          {message.body}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {isUnread ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={isBusy}
                          onClick={() => void handleMarkRead(message.id)}
                        >
                          <CheckIcon />
                          <T>Mark Read</T>
                        </Button>
                      ) : null}
                      {message.status !== "dismissed" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => void handleDismiss(message.id)}
                        >
                          <XIcon />
                          <T>Dismiss</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ClockIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">
                  <T>Active Timers & Follow-ups</T>
                </h2>
                <Badge variant="secondary" size="sm">
                  {activeTimers.length}
                </Badge>
              </div>
              <Button size="xs" variant="outline" onClick={() => setShowTimerForm((prev) => !prev)}>
                <PlusIcon />
                {showTimerForm ? <T>Close</T> : <T>Add Timer</T>}
              </Button>
            </div>

            {showTimerForm ? (
              <div className="flex flex-col gap-2.5 rounded-md border border-border bg-background p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Select
                    value={timerMode}
                    onValueChange={(value) => {
                      if (value !== null) setTimerMode(value as TimerFormMode);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Timer type")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="followup">
                        <T>One-shot Follow-up</T>
                      </SelectItem>
                      <SelectItem value="interval">
                        <T>Interval Timer</T>
                      </SelectItem>
                      <SelectItem value="fixed_time">
                        <T>Daily Fixed Time</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                  {timerMode === "fixed_time" ? (
                    <Input
                      size="sm"
                      value={timerTimeOfDay}
                      onChange={(event) => setTimerTimeOfDay(event.target.value)}
                      placeholder={gt("HH:MM (e.g. 09:00)")}
                      aria-label={gt("Time of day")}
                    />
                  ) : (
                    <Input
                      size="sm"
                      type="number"
                      min={1}
                      value={timerMinutes}
                      onChange={(event) => setTimerMinutes(event.target.value)}
                      placeholder={
                        timerMode === "followup" ? gt("Delay (minutes)") : gt("Every (minutes)")
                      }
                      aria-label={gt("Minutes")}
                    />
                  )}
                </div>
                <Input
                  size="sm"
                  value={timerTitle}
                  onChange={(event) => setTimerTitle(event.target.value)}
                  placeholder={gt("Timer title (e.g. Check CI status)")}
                />
                <Textarea
                  rows={2}
                  size="sm"
                  value={timerPromptHint}
                  onChange={(event) => setTimerPromptHint(event.target.value)}
                  placeholder={gt("Prompt hint for the coordinator when this fires...")}
                />
                <Input
                  size="sm"
                  value={timerCancelKey}
                  onChange={(event) => setTimerCancelKey(event.target.value)}
                  placeholder={gt("Optional cancel-on-event key")}
                />
                <div className="flex justify-end gap-2">
                  <Button size="xs" variant="ghost" onClick={() => setShowTimerForm(false)}>
                    <T>Cancel</T>
                  </Button>
                  <Button
                    size="xs"
                    disabled={creatingTimer || !timerTitle.trim()}
                    onClick={() => void handleCreateTimer()}
                  >
                    {creatingTimer ? <T>Scheduling...</T> : <T>Schedule Timer</T>}
                  </Button>
                </div>
              </div>
            ) : null}

            {snapshot.timers.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                <T>No timers configured. Add a follow-up or recurring interval check.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {snapshot.timers.map((timer) => (
                  <div
                    key={timer.id}
                    className="flex items-start justify-between gap-2 rounded-md border border-border/70 bg-background p-3"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={timer.enabled ? "info" : "secondary"} size="sm">
                          {timer.kind}
                        </Badge>
                        <span className="truncate text-sm font-medium text-foreground">
                          {timer.title}
                        </span>
                      </div>
                      {timer.promptHint ? (
                        <p className="text-xs text-muted-foreground">{timer.promptHint}</p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span>{formatTimerSchedule(timer.schedule, resolveMessage)}</span>
                        {timer.nextFireAt && timer.enabled ? (
                          <span>
                            <T>
                              Next:{" "}
                              <Var>{formatHubTimestamp(timer.nextFireAt, resolveMessage)}</Var>
                            </T>
                          </span>
                        ) : null}
                        {!timer.enabled ? (
                          <span>
                            <T>Disabled</T>
                          </span>
                        ) : null}
                      </div>
                    </div>
                    {timer.enabled ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-destructive"
                        aria-label={gt("Cancel timer {title}", { title: timer.title })}
                        disabled={busyTimerId === timer.id}
                        onClick={() => void handleCancelTimer(timer.id)}
                      >
                        <Trash2Icon />
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
            <div className="flex items-center gap-2">
              <InboxIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Recent Event Inbox</T>
              </h2>
              <Badge variant="secondary" size="sm">
                {snapshot.recentInbox.length}
              </Badge>
            </div>

            {snapshot.recentInbox.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                <T>No inbox events recorded yet.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {snapshot.recentInbox.slice(0, 20).map((event) => {
                  const payloadRecord =
                    event.kind === "cross_project_message" &&
                    event.payload !== null &&
                    typeof event.payload === "object" &&
                    !Array.isArray(event.payload)
                      ? (event.payload as Readonly<Record<string, unknown>>)
                      : null;
                  const rawCrossProjectSource = payloadRecord?.sourceProjectTitle;
                  const crossProjectSource =
                    typeof rawCrossProjectSource === "string" &&
                    rawCrossProjectSource.trim().length > 0
                      ? rawCrossProjectSource.trim()
                      : null;
                  return (
                    <div
                      key={event.id}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <Badge variant={inboxStatusBadgeVariant(event.status)} size="sm">
                          {event.status}
                        </Badge>
                        {event.kind === "cross_project_message" ? (
                          <Badge variant="info" size="sm">
                            <T>Cross-project</T>
                          </Badge>
                        ) : null}
                        <span className="font-mono text-xs text-foreground">{event.kind}</span>
                        <span className="text-xs text-muted-foreground">
                          {crossProjectSource
                            ? gt("from {source}", { source: crossProjectSource })
                            : `(${event.sourceType})`}
                        </span>
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatHubTimestamp(event.createdAt, resolveMessage)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </ScrollArea>
  );
}
