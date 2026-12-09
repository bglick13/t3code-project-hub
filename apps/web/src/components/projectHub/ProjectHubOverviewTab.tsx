import { useAtomValue } from "@effect/atom-react";
import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  subscribeProjectHubCatchUp,
} from "@t3tools/client-runtime/project-hub-catch-up";
import {
  buildOutboxSnapshotSignature,
  compareOutboxMessagesDesc,
  isLongOutboxBody,
  isProjectHubOutboxFilterTruncated,
  matchesProjectHubOutboxFilter,
  mergePagedOutboxMessages,
  overlayLocalOutboxUpdates,
  PROJECT_HUB_OUTBOX_PAGE_LIMIT,
  refreshPagedOutboxWindow,
  resolveProjectHubOutboxCounts,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  buildQuietHoursPatch,
  computeNextAttentionTransitionMs,
  evaluateAttentionSuppression,
  isValidIanaTimezone,
  projectHubTimerStatus,
  type EnvironmentId,
  type ModelSelection,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicy,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCatchUpBrief,
  type ProjectHubQuietHours,
  type ProjectHubSnapshot,
  type ProjectHubTimerKind,
  type ProjectHubTimerSchedule,
  type ProjectHubWorkerModelPreferences,
  type ProjectId,
  type ProjectOutboxMessage,
} from "@t3tools/contracts";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
} from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BellIcon,
  BellOffIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CpuIcon,
  ExternalLinkIcon,
  InboxIcon,
  Maximize2Icon,
  MessageSquareIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  PowerIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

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
import ChatMarkdown from "../ChatMarkdown";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  DEFAULT_ATTENTION_POLICY,
  formatCoordinatorModelLabel,
  formatHourLabel,
  formatQuietHoursWindow,
  isQuietHoursRangeValid,
  resolveInboxStatusCounts,
  serializeAttentionPolicy,
} from "./projectHubAutomationLogic";
import {
  boardPostKindLabel,
  formatHubTimestamp,
  formatTimerSchedule,
  inboxStatusBadgeVariant,
  outboxLevelBadgeVariant,
  outboxLevelLabel,
  timerKindLabel,
} from "./projectHubUtils";
import { OutboxQuestionChoices } from "./OutboxQuestion";

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string | Msg;
}> = [
  { value: "quiet", label: msg({ context: "Project Hub attention mode" })`Quiet` },
  { value: "balanced", label: msg({ context: "Project Hub attention mode" })`Balanced` },
  { value: "active", label: msg({ context: "Project Hub attention mode" })`Active` },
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

const QUIET_HOURS_OPTIONS: ReadonlyArray<number> = Array.from({ length: 24 }, (_, hour) => hour);
const OUTBOX_MARKDOWN_COMPACT_CLASS =
  "project-hub-board-markdown max-w-full text-xs leading-relaxed text-muted-foreground";
const OUTBOX_MARKDOWN_READER_CLASS = "max-w-full text-sm leading-relaxed text-foreground";

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function formatPrLinkLabel(url: string): string {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  return match ? `PR #${match[1]}` : "PR";
}

type TimerFormMode = "followup" | "interval" | "fixed_time";
type OutboxFilter = "unread" | "urgent" | "all";

export function ProjectHubOverviewTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
  catchUpBrief,
  onDismissCatchUpBrief,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly catchUpBrief?: ProjectHubCatchUpBrief | null | undefined;
  readonly onDismissCatchUpBrief?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate();
  const config = snapshot.config;
  const serverGoal = config?.goal ?? "";
  const serverAttention: ProjectHubAttentionPolicy =
    config?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY;
  const serverAttentionMode: ProjectHubAttentionMode = serverAttention.mode;
  const fixedTimeTimezone = serverAttention.quietHours?.timezone ?? snapshot.serverTimeZone;
  const serverAttentionKey = serializeAttentionPolicy(serverAttention);
  const workerModelPreferences: ProjectHubWorkerModelPreferences =
    config?.workerModelPreferences ?? DEFAULT_WORKER_MODEL_PREFERENCES;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canDisableHub = useAtomValue(
    serverEnvironment.projectHubDisable.permissionAtom(environmentId),
  );
  const canAcknowledgeVisit = useAtomValue(
    serverEnvironment.projectHubAcknowledgeVisit.permissionAtom(environmentId),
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

  const [syncedAttentionKey, setSyncedAttentionKey] = useState(serverAttentionKey);
  const [quietHoursBaseline, setQuietHoursBaseline] = useState<ProjectHubQuietHours | null>(
    serverAttention.quietHours ?? null,
  );
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(
    serverAttention.quietHours?.enabled ?? false,
  );
  const [quietStartHour, setQuietStartHour] = useState(serverAttention.quietHours?.startHour ?? 22);
  const [quietEndHour, setQuietEndHour] = useState(serverAttention.quietHours?.endHour ?? 7);
  const [quietTimezoneDraft, setQuietTimezoneDraft] = useState(
    serverAttention.quietHours?.timezone ?? "",
  );
  if (syncedAttentionKey !== serverAttentionKey) {
    setSyncedAttentionKey(serverAttentionKey);
    setQuietHoursBaseline(serverAttention.quietHours ?? null);
    setQuietHoursEnabled(serverAttention.quietHours?.enabled ?? false);
    setQuietStartHour(serverAttention.quietHours?.startHour ?? 22);
    setQuietEndHour(serverAttention.quietHours?.endHour ?? 7);
    setQuietTimezoneDraft(serverAttention.quietHours?.timezone ?? "");
  }

  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());
  const [savingAttention, setSavingAttention] = useState(false);
  const visitKey = `${environmentId}:${projectId}`;
  const storedCatchUpState = useSyncExternalStore(
    (listener) => subscribeProjectHubCatchUp(visitKey, listener),
    () => getProjectHubCatchUpState(visitKey),
    () => getProjectHubCatchUpState(visitKey),
  );
  const acknowledgedVisitKeyRef = useRef<string | null>(null);

  const [savingGoal, setSavingGoal] = useState(false);
  const [savingCrossProject, setSavingCrossProject] = useState(false);
  const [savingCoordinatorModel, setSavingCoordinatorModel] = useState(false);
  const [busyWorkerRoles, setBusyWorkerRoles] = useState<ReadonlySet<WorkerModelRole>>(
    () => new Set(),
  );
  const [waking, setWaking] = useState(false);
  const [outboxFilter, setOutboxFilter] = useState<OutboxFilter>("unread");
  const [outboxHistoryRetryNonce, setOutboxHistoryRetryNonce] = useState(0);
  const [pagedOutbox, setPagedOutbox] = useState<{
    readonly scopeKey: string;
    readonly requestKey: string;
    readonly syncedSnapshotSignature: string;
    readonly loadedPages: number;
    readonly messages: ReadonlyArray<ProjectOutboxMessage> | null;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalCount: number | null;
    readonly error: string | null;
  } | null>(null);
  const [loadingOlderOutbox, setLoadingOlderOutbox] = useState(false);
  const [loadOlderOutboxError, setLoadOlderOutboxError] = useState<string | null>(null);
  const loadOlderOutboxSeqRef = useRef(0);
  const reconcileOutboxSeqRef = useRef(0);
  const outboxMutationSeqRef = useRef(0);
  const localOutboxUpdatesRef = useRef(
    new Map<string, { readonly message: ProjectOutboxMessage; readonly seq: number }>(),
  );
  const activeOutboxScopeRef = useRef<string>("");
  const fetchedOutboxRequestKeyRef = useRef<string | null>(null);
  const reconciledOutboxKeyRef = useRef<string | null>(null);
  const reconciledOutboxSnapshotRef = useRef<ProjectHubSnapshot | null>(null);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [expandedOutboxIds, setExpandedOutboxIds] = useState<ReadonlySet<string>>(() => new Set());
  const [readingOutboxId, setReadingOutboxId] = useState<string | null>(null);
  const [busyTimerId, setBusyTimerId] = useState<string | null>(null);

  const [showTimerForm, setShowTimerForm] = useState(false);
  const [timerMode, setTimerMode] = useState<TimerFormMode>("followup");
  const [timerTitle, setTimerTitle] = useState("");
  const [timerPromptHint, setTimerPromptHint] = useState("");
  const [timerMinutes, setTimerMinutes] = useState("30");
  const [timerTimeOfDay, setTimerTimeOfDay] = useState("09:00");
  const [timerCancelKey, setTimerCancelKey] = useState("");
  const [creatingTimer, setCreatingTimer] = useState(false);
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);
  const [disablingHub, setDisablingHub] = useState(false);

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig);
  const disableHub = useAtomCommand(serverEnvironment.projectHubDisable, {
    reportFailure: false,
  });
  const acknowledgeVisit = useAtomCommand(serverEnvironment.projectHubAcknowledgeVisit, {
    reportFailure: false,
  });
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake);
  const listOutbox = useAtomCommand(serverEnvironment.projectHubOutboxList, {
    reportFailure: false,
  });
  const markOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkRead);
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss);
  const canMarkOutboxRead = useAtomValue(
    serverEnvironment.projectHubOutboxMarkRead.permissionAtom(environmentId),
  );
  const canDismissOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxDismiss.permissionAtom(environmentId),
  );
  const canResumeTimer = useAtomValue(
    serverEnvironment.projectHubTimerResume.permissionAtom(environmentId),
  );
  const createTimer = useAtomCommand(serverEnvironment.projectHubTimerCreate);
  const cancelTimer = useAtomCommand(serverEnvironment.projectHubTimerCancel);
  const resumeTimer = useAtomCommand(serverEnvironment.projectHubTimerResume, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one-shot window.setTimeout refreshes live DND / Quiet Hours status at the next quiet-hours boundary or pause expiry
  useEffect(() => {
    const nowMs = Date.now();
    const stateStatus = evaluateAttentionSuppression(
      policyNowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    const liveStatus = evaluateAttentionSuppression(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (
      stateStatus.suppressed !== liveStatus.suppressed ||
      stateStatus.activeReason !== liveStatus.activeReason ||
      stateStatus.paused !== liveStatus.paused ||
      stateStatus.pausedReason !== liveStatus.pausedReason ||
      stateStatus.inQuietHoursWindow !== liveStatus.inQuietHoursWindow
    ) {
      const immediateId = window.setTimeout(() => {
        setPolicyNowMs(Date.now());
      }, 0);
      return () => window.clearTimeout(immediateId);
    }
    const nextTransitionMs = computeNextAttentionTransitionMs(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (nextTransitionMs === null) return;
    const remainingMs = nextTransitionMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = window.setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => window.clearTimeout(timeoutId);
  }, [policyNowMs, serverAttention, snapshot.serverTimeZone]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges standalone Overview visit once per project session into shared store when not controlled by ProjectHubPage
  useEffect(() => {
    if (catchUpBrief !== undefined) return;
    if (!canAcknowledgeVisit || config === null || !config.enabled) return;
    if (acknowledgedVisitKeyRef.current === visitKey) return;
    acknowledgedVisitKeyRef.current = visitKey;
    void acknowledgeProjectHubVisit(visitKey, async () => {
      const result = await acknowledgeVisit({
        environmentId,
        input: { projectId },
      });
      if (result._tag !== "Success") {
        if (acknowledgedVisitKeyRef.current === visitKey) {
          acknowledgedVisitKeyRef.current = null;
        }
        return { ok: false };
      }
      return { ok: true, brief: result.value.brief };
    });
  }, [
    acknowledgeVisit,
    canAcknowledgeVisit,
    catchUpBrief,
    config,
    environmentId,
    projectId,
    visitKey,
  ]);

  const activeCatchUpBrief = catchUpBrief !== undefined ? catchUpBrief : storedCatchUpState.brief;
  const suppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );
  const trimmedTimezone = quietTimezoneDraft.trim();
  const timezoneValid = trimmedTimezone.length === 0 || isValidIanaTimezone(trimmedTimezone);
  const quietHoursRangeValid = isQuietHoursRangeValid(
    quietHoursEnabled,
    quietStartHour,
    quietEndHour,
  );
  const quietHoursPatch = buildQuietHoursPatch({
    baseline: quietHoursBaseline,
    enabled: quietHoursEnabled,
    startHour: quietStartHour,
    endHour: quietEndHour,
    timezoneDraft: quietTimezoneDraft,
  });
  const quietHoursDirty =
    quietHoursEnabled !== (quietHoursBaseline?.enabled ?? false) ||
    quietStartHour !== (quietHoursBaseline?.startHour ?? 22) ||
    quietEndHour !== (quietHoursBaseline?.endHour ?? 7) ||
    trimmedTimezone !== (quietHoursBaseline?.timezone ?? "");

  const readyTaskCount = snapshot.tasks.filter((task) => task.status === "ready").length;
  const claimedTaskCount = snapshot.tasks.filter(
    (task) => task.status === "claimed" && task.review === undefined,
  ).length;
  const blockedTaskCount = snapshot.tasks.filter((task) => task.status === "blocked").length;
  const pendingInboxCount = resolveInboxStatusCounts(snapshot).pending;
  const memoryFileCount = snapshot.memoryFiles.length;
  const activeArtifactCount = snapshot.artifacts.filter((a) => a.archivedAt === null).length;

  const outboxCounts = resolveProjectHubOutboxCounts(snapshot);
  const unreadOutboxCount = outboxCounts.unread;
  const urgentUnreadCount = outboxCounts.urgentUnread;
  const snapshotFilteredOutbox = snapshot.outbox.filter((item) =>
    matchesProjectHubOutboxFilter(item, outboxFilter),
  );
  const outboxScopeKey = JSON.stringify([environmentId, projectId, outboxFilter]);
  const outboxSnapshotSignature = buildOutboxSnapshotSignature(snapshot);
  const outboxSnapshotSignatureRef = useRef(outboxSnapshotSignature);
  const outboxNeedsPagedHistory = isProjectHubOutboxFilterTruncated(snapshot, outboxFilter);
  const activeOutboxRequestKey = outboxNeedsPagedHistory
    ? JSON.stringify([outboxScopeKey, outboxHistoryRetryNonce])
    : null;

  const [trackedOutboxScopeKey, setTrackedOutboxScopeKey] = useState(outboxScopeKey);
  let matchingPagedOutbox =
    pagedOutbox !== null && pagedOutbox.scopeKey === outboxScopeKey ? pagedOutbox : null;
  let mergedPagedOutbox: ReturnType<typeof mergePagedOutboxMessages> | null = null;
  if (trackedOutboxScopeKey !== outboxScopeKey) {
    setTrackedOutboxScopeKey(outboxScopeKey);
    matchingPagedOutbox = null;
    if (pagedOutbox !== null) {
      setPagedOutbox(null);
    }
    if (loadingOlderOutbox) {
      setLoadingOlderOutbox(false);
    }
    if (loadOlderOutboxError !== null) {
      setLoadOlderOutboxError(null);
    }
  } else if (activeOutboxRequestKey === null && matchingPagedOutbox !== null) {
    matchingPagedOutbox = null;
    setPagedOutbox(null);
    if (loadingOlderOutbox) {
      setLoadingOlderOutbox(false);
    }
    if (loadOlderOutboxError !== null) {
      setLoadOlderOutboxError(null);
    }
  } else if (matchingPagedOutbox !== null && matchingPagedOutbox.messages !== null) {
    const merged = mergePagedOutboxMessages({
      pagedMessages: matchingPagedOutbox.messages,
      snapshotMessages: snapshot.outbox,
      filter: outboxFilter,
      hasMore: matchingPagedOutbox.hasMore,
    });
    mergedPagedOutbox = merged;
    if (merged.changed) {
      setPagedOutbox({
        ...matchingPagedOutbox,
        messages: merged.messages,
        totalCount:
          matchingPagedOutbox.totalCount === null
            ? null
            : Math.max(
                merged.messages.length,
                matchingPagedOutbox.totalCount + merged.addedCount - merged.removedCount,
              ),
      });
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks the latest Outbox snapshot signature for in-flight initial page fetches without cancelling them.
  useEffect(() => {
    outboxSnapshotSignatureRef.current = outboxSnapshotSignature;
  }, [outboxSnapshotSignature]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidates in-flight Outbox pagination/reconciliation requests on scope change or unmount.
  useEffect(() => {
    activeOutboxScopeRef.current = outboxScopeKey;
    localOutboxUpdatesRef.current.clear();
    reconciledOutboxKeyRef.current = null;
    reconciledOutboxSnapshotRef.current = null;
    return () => {
      loadOlderOutboxSeqRef.current += 1;
      reconcileOutboxSeqRef.current += 1;
    };
  }, [outboxScopeKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches the first cursor-paginated Outbox page once per truncated scope/retry key when server outboxCounts exceed the bounded snapshot slice.
  useEffect(() => {
    if (activeOutboxRequestKey === null) {
      fetchedOutboxRequestKeyRef.current = null;
      return;
    }
    if (fetchedOutboxRequestKeyRef.current === activeOutboxRequestKey) return;
    fetchedOutboxRequestKeyRef.current = activeOutboxRequestKey;
    let cancelled = false;
    let settled = false;
    const scopeKey = outboxScopeKey;
    const requestKey = activeOutboxRequestKey;
    const snapshotSigAtStart = outboxSnapshotSignatureRef.current;
    const mutationSeqAtStart = outboxMutationSeqRef.current;

    void (async () => {
      const result = await listOutbox({
        environmentId,
        input: {
          projectId,
          ...(outboxFilter === "unread" ? { unreadOnly: true } : {}),
          ...(outboxFilter === "urgent" ? { urgentOnly: true } : {}),
          limit: PROJECT_HUB_OUTBOX_PAGE_LIMIT,
        },
      });
      if (cancelled) return;
      settled = true;
      if (result._tag === "Success") {
        const newerLocalUpdates: Array<ProjectOutboxMessage> = [];
        for (const [id, entry] of localOutboxUpdatesRef.current) {
          if (entry.seq > mutationSeqAtStart) {
            newerLocalUpdates.push(entry.message);
          } else {
            localOutboxUpdatesRef.current.delete(id);
          }
        }
        const overlaid = overlayLocalOutboxUpdates({
          messages: result.value.messages,
          localUpdates: newerLocalUpdates,
          filter: outboxFilter,
        });
        setPagedOutbox({
          scopeKey,
          requestKey,
          syncedSnapshotSignature: snapshotSigAtStart,
          loadedPages: 1,
          messages: overlaid.messages,
          nextCursor: result.value.nextCursor,
          hasMore: result.value.hasMore,
          totalCount: Math.max(
            overlaid.messages.length,
            result.value.totalCount - overlaid.removedCount,
          ),
          error: null,
        });
      } else {
        setPagedOutbox({
          scopeKey,
          requestKey,
          syncedSnapshotSignature: snapshotSigAtStart,
          loadedPages: 0,
          messages: null,
          nextCursor: null,
          hasMore: false,
          totalCount: null,
          error: formatEnvironmentQueryError(result.cause),
        });
      }
    })();

    return () => {
      cancelled = true;
      if (!settled && fetchedOutboxRequestKeyRef.current === requestKey) {
        fetchedOutboxRequestKeyRef.current = null;
      }
    };
  }, [listOutbox, environmentId, projectId, outboxFilter, outboxScopeKey, activeOutboxRequestKey]);

  const outboxLoadedCount = mergedPagedOutbox?.messages.length ?? 0;
  const outboxLoadedPages = matchingPagedOutbox?.loadedPages ?? 1;
  const needsOutboxReconcile =
    activeOutboxRequestKey !== null &&
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.requestKey === activeOutboxRequestKey &&
    matchingPagedOutbox.messages !== null &&
    matchingPagedOutbox.syncedSnapshotSignature !== outboxSnapshotSignature &&
    !loadingOlderOutbox;
  const activeOutboxReconcileKey = needsOutboxReconcile
    ? JSON.stringify([activeOutboxRequestKey, outboxSnapshotSignature])
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconciles loaded paged Outbox rows with the server whenever Outbox snapshot counts/rows change so cross-device updates outside the bounded snapshot window never stay stale.
  useEffect(() => {
    if (activeOutboxReconcileKey === null || activeOutboxRequestKey === null) {
      return;
    }
    if (
      reconciledOutboxKeyRef.current === activeOutboxReconcileKey &&
      reconciledOutboxSnapshotRef.current === snapshot
    ) {
      return;
    }
    reconciledOutboxKeyRef.current = activeOutboxReconcileKey;
    reconciledOutboxSnapshotRef.current = snapshot;
    const seq = reconcileOutboxSeqRef.current + 1;
    reconcileOutboxSeqRef.current = seq;
    let cancelled = false;
    let settled = false;
    const scopeKey = outboxScopeKey;
    const requestKey = activeOutboxRequestKey;
    const targetSnapshotSignature = outboxSnapshotSignature;
    const reconcileKey = activeOutboxReconcileKey;
    const mutationSeqAtStart = outboxMutationSeqRef.current;

    void (async () => {
      const refreshed = await refreshPagedOutboxWindow({
        loadedCount: outboxLoadedCount,
        loadedPages: outboxLoadedPages,
        fetchPage: ({ cursor, limit }) =>
          listOutbox({
            environmentId,
            input: {
              projectId,
              ...(outboxFilter === "unread" ? { unreadOnly: true } : {}),
              ...(outboxFilter === "urgent" ? { urgentOnly: true } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
              limit,
            },
          }),
        isCancelled: () =>
          cancelled ||
          reconcileOutboxSeqRef.current !== seq ||
          activeOutboxScopeRef.current !== scopeKey,
      });
      if (
        refreshed._tag === "Cancelled" ||
        cancelled ||
        reconcileOutboxSeqRef.current !== seq ||
        activeOutboxScopeRef.current !== scopeKey
      ) {
        return;
      }
      settled = true;
      if (refreshed._tag === "Success") {
        const newerLocalUpdates: Array<ProjectOutboxMessage> = [];
        for (const [id, entry] of localOutboxUpdatesRef.current) {
          if (entry.seq > mutationSeqAtStart) {
            newerLocalUpdates.push(entry.message);
          } else {
            localOutboxUpdatesRef.current.delete(id);
          }
        }
        const overlaid = overlayLocalOutboxUpdates({
          messages: refreshed.messages,
          localUpdates: newerLocalUpdates,
          filter: outboxFilter,
        });
        setPagedOutbox((prev) => {
          if (prev === null || prev.scopeKey !== scopeKey || prev.requestKey !== requestKey) {
            return prev;
          }
          return {
            ...prev,
            syncedSnapshotSignature: targetSnapshotSignature,
            loadedPages: Math.max(1, refreshed.pagesFetched),
            messages: overlaid.messages,
            nextCursor: refreshed.nextCursor,
            hasMore: refreshed.hasMore,
            totalCount: Math.max(
              overlaid.messages.length,
              refreshed.totalCount - overlaid.removedCount,
            ),
            error: null,
          };
        });
      }
    })();

    return () => {
      cancelled = true;
      if (!settled && reconciledOutboxKeyRef.current === reconcileKey) {
        reconciledOutboxKeyRef.current = null;
        reconciledOutboxSnapshotRef.current = null;
      }
    };
  }, [
    listOutbox,
    environmentId,
    projectId,
    outboxFilter,
    outboxScopeKey,
    activeOutboxRequestKey,
    outboxSnapshotSignature,
    activeOutboxReconcileKey,
    outboxLoadedCount,
    outboxLoadedPages,
    snapshot,
  ]);

  const visibleOutbox =
    mergedPagedOutbox !== null ? mergedPagedOutbox.messages : snapshotFilteredOutbox;
  const outboxNextCursor =
    matchingPagedOutbox !== null && matchingPagedOutbox.messages !== null
      ? matchingPagedOutbox.nextCursor
      : null;
  const outboxHasMore =
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.messages !== null &&
    matchingPagedOutbox.hasMore &&
    outboxNextCursor !== null;
  const outboxTotalCount =
    outboxFilter === "all"
      ? snapshot.outboxCounts !== undefined
        ? Math.max(visibleOutbox.length, outboxCounts.total)
        : matchingPagedOutbox?.totalCount != null
          ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
          : visibleOutbox.length
      : outboxFilter === "unread"
        ? snapshot.outboxCounts !== undefined
          ? Math.max(visibleOutbox.length, outboxCounts.unread)
          : matchingPagedOutbox?.totalCount != null
            ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
            : visibleOutbox.length
        : matchingPagedOutbox?.totalCount != null
          ? Math.max(
              visibleOutbox.length,
              matchingPagedOutbox.totalCount +
                (mergedPagedOutbox?.addedCount ?? 0) -
                (mergedPagedOutbox?.removedCount ?? 0),
            )
          : visibleOutbox.length;
  const outboxHistoryError =
    activeOutboxRequestKey !== null &&
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.requestKey === activeOutboxRequestKey
      ? matchingPagedOutbox.error
      : null;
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
        title: checked ? gt`Cross-project messages enabled` : gt`Cross-project messages disabled`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update cross-project messaging`,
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
      toastManager.add({ type: "success", title: gt`Project goal updated` });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update goal`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleConfirmDisableHub = async () => {
    if (!canDisableHub || disablingHub) return;
    setDisablingHub(true);
    const result = await disableHub({
      environmentId,
      input: { projectId },
    });
    setDisablingHub(false);
    if (result._tag === "Success") {
      setConfirmDisableOpen(false);
      toastManager.add({
        type: "success",
        title: gt`Project Hub turned off`,
        description: gt`Your Memory, Board, and Artifacts remain preserved.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to turn off Project Hub`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const saveAttentionPolicyPatch = async (
    policyPatch: ProjectHubAttentionPolicyPatch,
    successTitle: string,
  ): Promise<boolean> => {
    if (!config || !canUpdateConfig) return false;
    setSavingAttention(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: policyPatch,
      },
    });
    setSavingAttention(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: successTitle,
      });
      return true;
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update attention policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
      return false;
    }
  };

  const handleAttentionModeChange = async (mode: ProjectHubAttentionMode) => {
    if (!config || mode === serverAttentionMode) return;
    await saveAttentionPolicyPatch({ mode }, gt`Attention policy set to ${{ mode }}`);
  };

  const handleDndToggle = async (checked: boolean) => {
    if (!config || !canUpdateConfig) return;
    await saveAttentionPolicyPatch(
      checked ? { dndEnabled: true, dndPausedUntil: null } : { dndEnabled: false },
      checked ? gt`Do Not Disturb enabled` : gt`Do Not Disturb disabled`,
    );
  };

  const handleResumeSuppression = async () => {
    if (!config || !canUpdateConfig) return;
    await saveAttentionPolicyPatch(
      { dndPausedUntil: null },
      suppression.pausedReason === "quiet_hours"
        ? gt`Quiet hours re-enabled`
        : gt`Do Not Disturb re-enabled`,
    );
  };

  const handleQuietHoursToggle = async (checked: boolean) => {
    setQuietHoursEnabled(checked);
    if (!config || !canUpdateConfig) return;
    if (checked && !isQuietHoursRangeValid(true, quietStartHour, quietEndHour)) {
      return;
    }
    const saved = await saveAttentionPolicyPatch(
      {
        quietHours: {
          enabled: checked,
        },
      },
      checked ? gt`Quiet hours enabled` : gt`Quiet hours disabled`,
    );
    if (saved) {
      setQuietHoursBaseline((prev) => ({
        enabled: checked,
        startHour: prev?.startHour ?? 22,
        endHour: prev?.endHour ?? 7,
        ...(prev?.timezone !== undefined ? { timezone: prev.timezone } : {}),
      }));
    } else {
      setQuietHoursEnabled(quietHoursBaseline?.enabled ?? false);
    }
  };

  const handleSaveQuietHours = async () => {
    if (!config || !canUpdateConfig || !quietHoursRangeValid || !timezoneValid) return;
    if (quietHoursPatch === null || Object.keys(quietHoursPatch).length === 0) return;
    const saved = await saveAttentionPolicyPatch(
      {
        quietHours: quietHoursPatch,
      },
      gt`Quiet hours updated`,
    );
    if (saved) {
      setQuietHoursBaseline((prev) => {
        const nextTimezone =
          quietHoursPatch.timezone === undefined
            ? prev?.timezone
            : (quietHoursPatch.timezone ?? undefined);
        return {
          enabled: quietHoursPatch.enabled ?? prev?.enabled ?? false,
          startHour: quietHoursPatch.startHour ?? prev?.startHour ?? 22,
          endHour: quietHoursPatch.endHour ?? prev?.endHour ?? 7,
          ...(nextTimezone !== undefined ? { timezone: nextTimezone } : {}),
        };
      });
    }
  };

  const handleDismissCatchUpBrief = () => {
    if (onDismissCatchUpBrief) {
      onDismissCatchUpBrief();
    } else {
      void dismissProjectHubCatchUpBrief(
        visitKey,
        canAcknowledgeVisit
          ? async () => {
              const result = await acknowledgeVisit({
                environmentId,
                input: { projectId, dismissBrief: true },
              });
              return { ok: result._tag === "Success" };
            }
          : undefined,
      );
    }
  };

  const handleCoordinatorModelChange = async (
    nextSelection: ModelSelection | null,
    options?: { readonly mode?: "return_primary" | "cancel_fallback" },
  ) => {
    if (!config || !canUpdateConfig) return;
    setSavingCoordinatorModel(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        coordinatorModelSelection: nextSelection,
      },
    });
    setSavingCoordinatorModel(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          options?.mode === "return_primary"
            ? gt`Returning Coordinator to primary model`
            : options?.mode === "cancel_fallback"
              ? gt`Pending fallback switch canceled`
              : nextSelection === null
                ? gt`Coordinator model reset to default`
                : gt`Coordinator model updated`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update coordinator model`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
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
              ? gt`Implementation worker model reset to default`
              : gt`Code review worker model reset to default`
            : role === "implementation"
              ? gt`Implementation worker model updated`
              : gt`Code review worker model updated`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update worker model preferences`,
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
        title: gt`Coordinator wake queued`,
        description: gt`The coordinator will process pending context shortly.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to wake coordinator`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const applyOutboxMessageUpdate = (updated: ProjectOutboxMessage) => {
    outboxMutationSeqRef.current += 1;
    localOutboxUpdatesRef.current.set(updated.id, {
      message: updated,
      seq: outboxMutationSeqRef.current,
    });
    setPagedOutbox((prev) => {
      if (prev === null || prev.scopeKey !== outboxScopeKey || prev.messages === null) return prev;
      const nextMessages = matchesProjectHubOutboxFilter(updated, outboxFilter)
        ? prev.messages.map((item) => (item.id === updated.id ? updated : item))
        : prev.messages.filter((item) => item.id !== updated.id);
      const removed = nextMessages.length < prev.messages.length ? 1 : 0;
      return {
        ...prev,
        messages: nextMessages,
        totalCount:
          prev.totalCount === null
            ? null
            : Math.max(nextMessages.length, prev.totalCount - removed),
      };
    });
  };

  const handleLoadOlderOutbox = async () => {
    if (outboxNextCursor === null || loadingOlderOutbox) return;
    const seq = loadOlderOutboxSeqRef.current + 1;
    loadOlderOutboxSeqRef.current = seq;
    reconcileOutboxSeqRef.current += 1;
    reconciledOutboxKeyRef.current = null;
    reconciledOutboxSnapshotRef.current = null;
    const targetScopeKey = outboxScopeKey;
    const targetFilter = outboxFilter;

    setLoadingOlderOutbox(true);
    setLoadOlderOutboxError(null);
    const result = await listOutbox({
      environmentId,
      input: {
        projectId,
        ...(targetFilter === "unread" ? { unreadOnly: true } : {}),
        ...(targetFilter === "urgent" ? { urgentOnly: true } : {}),
        cursor: outboxNextCursor,
        limit: PROJECT_HUB_OUTBOX_PAGE_LIMIT,
      },
    });
    if (loadOlderOutboxSeqRef.current !== seq) return;
    setLoadingOlderOutbox(false);
    if (result._tag !== "Success") {
      setLoadOlderOutboxError(formatEnvironmentQueryError(result.cause, resolveMessage));
      return;
    }
    setPagedOutbox((prev) => {
      if (prev === null || prev.scopeKey !== targetScopeKey) return prev;
      const byId = new Map<string, ProjectOutboxMessage>();
      for (const item of prev.messages ?? []) {
        byId.set(item.id, item);
      }
      for (const item of result.value.messages) {
        if (!byId.has(item.id)) {
          byId.set(item.id, item);
        }
      }
      const nextMessages = [...byId.values()].sort(compareOutboxMessagesDesc);
      return {
        ...prev,
        loadedPages: prev.loadedPages + 1,
        messages: nextMessages,
        nextCursor: result.value.nextCursor,
        hasMore: result.value.hasMore,
        totalCount: Math.max(nextMessages.length, result.value.totalCount),
        error: null,
      };
    });
  };

  const handleMarkRead = async (messageId: string) => {
    if (!canMarkOutboxRead) return;
    setBusyOutboxId(messageId);
    const result = await markOutboxRead({ environmentId, input: { projectId, messageId } });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
    }
  };

  const handleDismiss = async (messageId: string) => {
    if (!canDismissOutbox) return;
    setBusyOutboxId(messageId);
    const result = await dismissOutbox({ environmentId, input: { projectId, messageId } });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
      if (readingOutboxId === messageId) {
        setReadingOutboxId(null);
      }
    }
  };

  const toggleOutboxExpanded = (messageId: string) => {
    setExpandedOutboxIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const readingOutboxMessage =
    readingOutboxId === null
      ? null
      : (visibleOutbox.find((item) => item.id === readingOutboxId) ??
        snapshot.outbox.find((item) => item.id === readingOutboxId) ??
        null);

  const handleCancelTimer = async (timerId: string) => {
    setBusyTimerId(timerId);
    const result = await cancelTimer({ environmentId, input: { projectId, timerId } });
    setBusyTimerId(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Timer canceled` });
    }
  };

  const handleResumeTimer = async (timerId: string) => {
    if (!canResumeTimer) return;
    setBusyTimerId(timerId);
    const result = await resumeTimer({ environmentId, input: { projectId, timerId } });
    setBusyTimerId(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Timer resumed` });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to resume timer`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleCreateTimer = async () => {
    const trimmedTitle = timerTitle.trim();
    if (!trimmedTitle) {
      toastManager.add({ type: "error", title: gt`Enter a timer title` });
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
      toastManager.add({ type: "success", title: gt`Timer scheduled` });
      setTimerTitle("");
      setTimerPromptHint("");
      setTimerCancelKey("");
      setShowTimerForm(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to schedule timer`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const metrics: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly value: number;
  }> = [
    { key: "ready", label: gt`Ready Tasks`, value: readyTaskCount },
    { key: "claimed", label: gt`Claimed Tasks`, value: claimedTaskCount },
    { key: "blocked", label: gt`Blocked Tasks`, value: blockedTaskCount },
    { key: "inbox", label: gt`Pending Inbox`, value: pendingInboxCount },
    { key: "memory", label: gt`Memory Files`, value: memoryFileCount },
    { key: "artifacts", label: gt`Artifacts`, value: activeArtifactCount },
  ];

  const catchUpBriefHasItems =
    activeCatchUpBrief !== null &&
    (activeCatchUpBrief.completedTasksTotal > 0 ||
      activeCatchUpBrief.blockedOrFailedTasksTotal > 0 ||
      activeCatchUpBrief.unreadOutboxTotal > 0 ||
      activeCatchUpBrief.recentDecisionsAndReviewsTotal > 0 ||
      activeCatchUpBrief.mergedPullRequestsTotal > 0);
  const currentQuietHoursSummary = formatQuietHoursWindow({
    enabled: quietHoursEnabled,
    startHour: quietStartHour,
    endHour: quietEndHour,
    ...(trimmedTimezone.length > 0 ? { timezone: trimmedTimezone } : {}),
  });

  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const coordinatorSession = snapshot.coordinatorSession ?? null;
  const coordinatorActiveModel = coordinatorSession?.activeModel ?? null;
  const coordinatorFallbackFor = coordinatorSession?.fallbackFor ?? null;
  const isCoordinatorOnFallback = coordinatorFallbackFor !== null;
  const isCoordinatorFallbackPending =
    !isCoordinatorOnFallback && coordinatorSession?.fallbackPending === true;
  const isCoordinatorSwitchPending =
    !isCoordinatorOnFallback &&
    !isCoordinatorFallbackPending &&
    coordinatorActiveModel !== null &&
    coordinatorModelSelection !== null &&
    !modelSelectionsEqual(coordinatorActiveModel, coordinatorModelSelection);
  const coordinatorPickerSelection = coordinatorModelSelection ?? fallbackWorkerSelection;
  const coordinatorActiveEntry = coordinatorPickerSelection
    ? (providerEntries.find(
        (entry) => entry.instanceId === coordinatorPickerSelection.instanceId,
      ) ?? null)
    : null;
  const coordinatorModelOptionsByInstance = coordinatorPickerSelection
    ? getCustomModelOptionsByInstance(
        environmentSettings,
        providers,
        coordinatorPickerSelection.instanceId,
        coordinatorPickerSelection.model,
      )
    : null;
  const coordinatorControlsDisabled = savingCoordinatorModel || config === null || !canUpdateConfig;
  const coordinatorActiveLabel = coordinatorActiveModel
    ? formatCoordinatorModelLabel(coordinatorActiveModel, providerEntries)
    : null;
  const coordinatorPrimaryTarget = coordinatorModelSelection ?? coordinatorFallbackFor;
  const coordinatorPrimaryLabel = coordinatorPrimaryTarget
    ? formatCoordinatorModelLabel(coordinatorPrimaryTarget, providerEntries)
    : null;
  const coordinatorConfiguredLabel = coordinatorModelSelection
    ? formatCoordinatorModelLabel(coordinatorModelSelection, providerEntries)
    : null;

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
        {activeCatchUpBrief !== null ? (
          <section
            aria-label={gt`Catch-Up Brief`}
            data-overview-section="catch-up-brief"
            className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ClockIcon className="size-4 text-primary" />
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Catch-Up Brief</T>
                  </h2>
                  {suppression.paused ? (
                    <Badge variant="info" size="sm">
                      {activeCatchUpBrief.triggeredBy === "quiet_hours" ? (
                        <T>Quiet hours paused for this session</T>
                      ) : activeCatchUpBrief.triggeredBy === "both" ? (
                        <T>DND & quiet hours paused for this session</T>
                      ) : (
                        <T>DND paused for this session</T>
                      )}
                    </Badge>
                  ) : suppression.suppressed ? (
                    <Badge variant="warning" size="sm">
                      {suppression.activeReason === "quiet_hours" ? (
                        <T>Quiet hours re-enabled</T>
                      ) : (
                        <T>DND re-enabled</T>
                      )}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">
                  {suppression.paused && suppression.pausedUntil ? (
                    <T>
                      Activity since{" "}
                      <Var>{formatHubTimestamp(activeCatchUpBrief.since, resolveMessage)}</Var> ·
                      alerts active until{" "}
                      <Var>{formatHubTimestamp(suppression.pausedUntil, resolveMessage)}</Var>.
                    </T>
                  ) : (
                    <T>
                      Activity since{" "}
                      <Var>{formatHubTimestamp(activeCatchUpBrief.since, resolveMessage)}</Var>.
                    </T>
                  )}
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {suppression.paused && canUpdateConfig ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={savingAttention || config === null}
                    onClick={() => void handleResumeSuppression()}
                  >
                    <BellOffIcon />
                    {suppression.pausedReason === "quiet_hours" ? (
                      <T>Re-enable Quiet Hours</T>
                    ) : (
                      <T>Re-enable DND</T>
                    )}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={handleDismissCatchUpBrief}
                  aria-label={gt`Dismiss catch-up brief`}
                >
                  <XIcon />
                  <T>Dismiss</T>
                </Button>
              </div>
            </div>

            {!catchUpBriefHasItems ? (
              <p className="rounded-md border border-border/60 bg-background px-3 py-2.5 text-xs text-muted-foreground">
                <T>All quiet since your last visit. No new task, outbox, or board updates.</T>
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {activeCatchUpBrief.completedTasksTotal > 0 ? (
                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <CheckCircle2Icon className="size-3.5 text-muted-foreground" />
                        <T>Completed Tasks</T>
                      </span>
                      <Badge variant="success" size="sm">
                        {activeCatchUpBrief.completedTasksTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.completedTasks.map((task) => (
                        <div key={task.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              #{task.seq} {task.title}
                            </span>
                            {isSafeHttpUrl(task.linkedPrUrl) ? (
                              <a
                                href={task.linkedPrUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 text-primary hover:underline"
                              >
                                {formatPrLinkLabel(task.linkedPrUrl)}
                                <ExternalLinkIcon className="size-3" />
                              </a>
                            ) : null}
                          </div>
                          {task.resultSummary ? (
                            <span className="line-clamp-2 text-muted-foreground">
                              {task.resultSummary}
                            </span>
                          ) : null}
                        </div>
                      ))}
                      {activeCatchUpBrief.completedTasksTotal >
                      activeCatchUpBrief.completedTasks.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.completedTasksTotal -
                                activeCatchUpBrief.completedTasks.length}
                            </Var>{" "}
                            more completed
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.blockedOrFailedTasksTotal > 0 ? (
                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <AlertTriangleIcon className="size-3.5 text-destructive-foreground" />
                        <T>Blocked & Failed Tasks</T>
                      </span>
                      <Badge variant="destructive" size="sm">
                        {activeCatchUpBrief.blockedOrFailedTasksTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.blockedOrFailedTasks.map((task) => (
                        <div key={task.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              #{task.seq} {task.title}
                            </span>
                            <Badge
                              variant={task.status === "failed" ? "destructive" : "warning"}
                              size="sm"
                            >
                              {task.status}
                            </Badge>
                          </div>
                          {task.resultSummary ? (
                            <span className="line-clamp-2 text-muted-foreground">
                              {task.resultSummary}
                            </span>
                          ) : null}
                        </div>
                      ))}
                      {activeCatchUpBrief.blockedOrFailedTasksTotal >
                      activeCatchUpBrief.blockedOrFailedTasks.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.blockedOrFailedTasksTotal -
                                activeCatchUpBrief.blockedOrFailedTasks.length}
                            </Var>{" "}
                            more needing attention
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.unreadOutboxTotal > 0 ? (
                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <BellIcon className="size-3.5 text-muted-foreground" />
                        <T>Unread Outbox & Digests</T>
                      </span>
                      <Badge variant="warning" size="sm">
                        {activeCatchUpBrief.unreadOutboxTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.unreadOutbox.map((item) => (
                        <div key={item.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={outboxLevelBadgeVariant(item.level)} size="sm">
                              {outboxLevelLabel(item.level, resolveMessage)}
                            </Badge>
                            <span className="font-medium text-foreground">{item.title}</span>
                          </div>
                          {item.body ? (
                            <span className="line-clamp-2 text-muted-foreground">{item.body}</span>
                          ) : null}
                        </div>
                      ))}
                      {activeCatchUpBrief.unreadOutboxTotal >
                      activeCatchUpBrief.unreadOutbox.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.unreadOutboxTotal -
                                activeCatchUpBrief.unreadOutbox.length}
                            </Var>{" "}
                            more unread alerts
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.recentDecisionsAndReviewsTotal > 0 ? (
                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <MessageSquareIcon className="size-3.5 text-muted-foreground" />
                        <T>Recent Decisions & Reviews</T>
                      </span>
                      <Badge variant="secondary" size="sm">
                        {activeCatchUpBrief.recentDecisionsAndReviewsTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.recentDecisionsAndReviews.map((post) => (
                        <div key={post.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" size="sm">
                              {boardPostKindLabel(post.kind, resolveMessage)}
                            </Badge>
                            <span className="font-medium text-foreground">{post.authorLabel}</span>
                          </div>
                          <span className="line-clamp-2 text-muted-foreground">{post.body}</span>
                        </div>
                      ))}
                      {activeCatchUpBrief.recentDecisionsAndReviewsTotal >
                      activeCatchUpBrief.recentDecisionsAndReviews.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.recentDecisionsAndReviewsTotal -
                                activeCatchUpBrief.recentDecisionsAndReviews.length}
                            </Var>{" "}
                            more posts
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.mergedPullRequestsTotal > 0 ? (
                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <PullRequestGlyph.merged className="size-3.5 text-muted-foreground" />
                        <T>Merged Pull Requests</T>
                      </span>
                      <Badge variant="success" size="sm">
                        {activeCatchUpBrief.mergedPullRequestsTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.mergedPullRequests.map((pr) => {
                        const prHeading =
                          pr.number !== null && pr.title
                            ? `#${pr.number} ${pr.title}`
                            : (pr.title ?? (pr.number !== null ? `#${pr.number}` : pr.prKey));
                        const metaParts = [
                          pr.baseBranch ? `→ ${pr.baseBranch}` : null,
                          pr.mergedBy ? `@${pr.mergedBy}` : null,
                        ].filter((part): part is string => part !== null);
                        return (
                          <div key={pr.id} className="flex flex-col gap-0.5 text-xs">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {isSafeHttpUrl(pr.url) ? (
                                <a
                                  href={pr.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                                >
                                  <span>{prHeading}</span>
                                  <ExternalLinkIcon className="size-3 shrink-0" />
                                </a>
                              ) : (
                                <span className="font-medium text-foreground">{prHeading}</span>
                              )}
                            </div>
                            {metaParts.length > 0 ? (
                              <span className="text-muted-foreground">{metaParts.join(" · ")}</span>
                            ) : null}
                          </div>
                        );
                      })}
                      {activeCatchUpBrief.mergedPullRequestsTotal >
                      activeCatchUpBrief.mergedPullRequests.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.mergedPullRequestsTotal -
                                activeCatchUpBrief.mergedPullRequests.length}
                            </Var>{" "}
                            more merged
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </section>
        ) : null}

        <section
          aria-label={gt`Project metrics`}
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
            placeholder={gt`Describe what this project is aiming to achieve, milestones, and priorities...`}
            aria-label={gt`Project goal`}
          />

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {config?.updatedAt
                ? gt`Updated ${{ when: formatHubTimestamp(config.updatedAt, resolveMessage) }}`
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
                aria-label={gt`Allow cross-project messages`}
                onCheckedChange={(checked) => void handleCrossProjectMessagesChange(checked)}
              />
            </div>
          ) : null}
        </section>

        <section
          aria-label={gt`Politeness & Quiet Hours`}
          data-overview-section="politeness-dnd"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {suppression.suppressed ? (
                <BellOffIcon className="size-4 text-muted-foreground" />
              ) : (
                <MoonIcon className="size-4 text-muted-foreground" />
              )}
              <h2 className="text-sm font-semibold text-foreground">
                <T>Politeness & Quiet Hours</T>
              </h2>
              {suppression.suppressed ? (
                <Badge variant="warning" size="sm">
                  {suppression.activeReason === "quiet_hours" ? (
                    <T>Quiet hours active</T>
                  ) : (
                    <T>DND active</T>
                  )}
                </Badge>
              ) : suppression.paused ? (
                <Badge variant="info" size="sm">
                  <T>Paused for session</T>
                </Badge>
              ) : null}
            </div>
            {suppression.paused && canUpdateConfig ? (
              <Button
                size="xs"
                variant="outline"
                disabled={savingAttention || config === null}
                onClick={() => void handleResumeSuppression()}
              >
                <BellOffIcon />
                {suppression.pausedReason === "quiet_hours" ? (
                  <T>Re-enable Quiet Hours</T>
                ) : (
                  <T>Re-enable DND</T>
                )}
              </Button>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="flex flex-col justify-between gap-2 rounded-md border border-border/70 bg-background p-3">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Politeness level</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  <T>Controls digest cadence and proactive notifications.</T>
                </span>
              </div>
              <ToggleGroup
                value={[serverAttentionMode]}
                onValueChange={(next) => {
                  const picked = next[0];
                  if (picked === "quiet" || picked === "balanced" || picked === "active") {
                    void handleAttentionModeChange(picked);
                  }
                }}
                aria-label={gt`Politeness level`}
              >
                {ATTENTION_MODES.map((mode) => (
                  <Toggle
                    key={mode.value}
                    value={mode.value}
                    disabled={savingAttention || config === null || !canUpdateConfig}
                  >
                    {resolveMessage(mode.label)}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-background p-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Do Not Disturb</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  {suppression.paused && suppression.pausedUntil ? (
                    <T>
                      Paused until{" "}
                      <Var>{formatHubTimestamp(suppression.pausedUntil, resolveMessage)}</Var> for
                      this session.
                    </T>
                  ) : (
                    <T>
                      Defer non-urgent alerts; auto-pauses with a catch-up brief when you visit.
                    </T>
                  )}
                </span>
              </div>
              <Switch
                checked={suppression.manualDndEnabled}
                disabled={savingAttention || config === null || !canUpdateConfig}
                aria-label={gt`Do Not Disturb`}
                onCheckedChange={(checked) => void handleDndToggle(Boolean(checked))}
              />
            </div>
          </div>

          <div className="flex flex-col gap-2.5 rounded-md border border-border/70 bg-background p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Quiet hours</T>
                  </span>
                  {quietHoursEnabled ? (
                    <Badge variant="outline" size="sm">
                      {currentQuietHoursSummary}
                    </Badge>
                  ) : null}
                </div>
                <span className="text-xs text-muted-foreground">
                  <T>
                    Defer non-urgent alerts outside working hours and summarize on your next visit.
                  </T>
                </span>
              </div>
              <Switch
                checked={quietHoursEnabled}
                disabled={savingAttention || config === null || !canUpdateConfig}
                aria-label={gt`Enable quiet hours`}
                onCheckedChange={(checked) => void handleQuietHoursToggle(Boolean(checked))}
              />
            </div>

            {quietHoursEnabled ? (
              <div className="flex flex-col gap-2 pt-1">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">
                      <T>Start hour</T>
                    </span>
                    <Select
                      value={String(quietStartHour)}
                      onValueChange={(value) => {
                        if (value !== null) setQuietStartHour(Number.parseInt(value, 10));
                      }}
                      disabled={savingAttention || config === null || !canUpdateConfig}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Quiet hours start`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {QUIET_HOURS_OPTIONS.map((hour) => (
                          <SelectItem key={hour} value={String(hour)}>
                            {formatHourLabel(hour)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">
                      <T>End hour</T>
                    </span>
                    <Select
                      value={String(quietEndHour)}
                      onValueChange={(value) => {
                        if (value !== null) setQuietEndHour(Number.parseInt(value, 10));
                      }}
                      disabled={savingAttention || config === null || !canUpdateConfig}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Quiet hours end`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {QUIET_HOURS_OPTIONS.map((hour) => (
                          <SelectItem key={hour} value={String(hour)}>
                            {formatHourLabel(hour)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">
                      <T>Timezone (optional)</T>
                    </span>
                    <Input
                      size="sm"
                      value={quietTimezoneDraft}
                      disabled={savingAttention || config === null || !canUpdateConfig}
                      onChange={(event) => setQuietTimezoneDraft(event.target.value)}
                      placeholder={snapshot.serverTimeZone ?? gt`Server local`}
                      aria-label={gt`Quiet hours timezone`}
                    />
                  </div>
                </div>
                {!quietHoursRangeValid ? (
                  <p className="text-xs text-destructive-foreground">
                    <T>Start and end hours must be different when quiet hours are enabled.</T>
                  </p>
                ) : null}
                {!timezoneValid ? (
                  <p className="text-xs text-destructive-foreground">
                    <T>Enter a valid IANA timezone (for example, America/New_York or UTC).</T>
                  </p>
                ) : null}
                {quietHoursDirty ? (
                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      disabled={
                        savingAttention ||
                        !quietHoursRangeValid ||
                        !timezoneValid ||
                        config === null ||
                        !canUpdateConfig
                      }
                      onClick={() => void handleSaveQuietHours()}
                    >
                      {savingAttention ? <T>Saving...</T> : <T>Save quiet hours</T>}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>

        <section
          aria-label={gt`Coordinator Model`}
          data-overview-section="coordinator-model"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <CpuIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Coordinator Model</T>
              </h2>
              {isCoordinatorOnFallback ? (
                <Badge variant="warning" size="sm">
                  <T>On fallback</T>
                </Badge>
              ) : isCoordinatorFallbackPending ? (
                <Badge variant="info" size="sm">
                  <T>Fallback pending</T>
                </Badge>
              ) : isCoordinatorSwitchPending ? (
                <Badge variant="info" size="sm">
                  <T>Switch pending</T>
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Choose the primary model and reasoning level for the Project Coordinator. Saving a
                change starts a fresh Coordinator session once any active turn finishes. Leave unset
                to inherit the default model.
              </T>
            </p>
          </div>

          <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">
                <T>Primary model</T>
              </span>
              <span className="text-xs text-muted-foreground">
                {coordinatorConfiguredLabel !== null ? (
                  <T>Used for Coordinator sessions and future rotations.</T>
                ) : (
                  <T>Inherits the default model for this project.</T>
                )}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
              {coordinatorPickerSelection && coordinatorModelOptionsByInstance ? (
                <>
                  <ProviderModelPicker
                    environmentId={environmentId}
                    workspaceCwd={workspaceRoot ?? null}
                    activeInstanceId={coordinatorPickerSelection.instanceId}
                    model={coordinatorPickerSelection.model}
                    lockedProvider={null}
                    instanceEntries={providerEntries}
                    modelOptionsByInstance={coordinatorModelOptionsByInstance}
                    isComposerOwned={false}
                    disabled={coordinatorControlsDisabled}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt`Coordinator model`}
                    {...(coordinatorModelSelection === null
                      ? {
                          triggerLabel: gt({
                            context: "coordinator model preference unset",
                          })`Inherit default`,
                        }
                      : {})}
                    onOpenProviderSetup={(instanceId) => {
                      void navigate({
                        to: "/settings/providers",
                        search: { environmentId, instanceId },
                      });
                    }}
                    onInstanceModelChange={(instanceId, model) => {
                      const nextSelection = pickModelSelection(
                        coordinatorModelSelection,
                        instanceId,
                        model,
                      );
                      if (
                        !isCoordinatorOnFallback &&
                        !isCoordinatorFallbackPending &&
                        coordinatorModelSelection !== null &&
                        nextSelection === coordinatorModelSelection
                      ) {
                        return;
                      }
                      void handleCoordinatorModelChange(nextSelection);
                    }}
                  />
                  {coordinatorModelSelection !== null && coordinatorActiveEntry !== null ? (
                    <TraitsPicker
                      provider={coordinatorActiveEntry.driverKind}
                      instanceId={coordinatorModelSelection.instanceId}
                      models={coordinatorActiveEntry.models}
                      model={coordinatorModelSelection.model}
                      modelOptions={coordinatorModelSelection.options ?? []}
                      allowPromptInjectedEffort={false}
                      disabled={coordinatorControlsDisabled}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(options) =>
                        void handleCoordinatorModelChange(
                          createModelSelection(
                            coordinatorModelSelection.instanceId,
                            coordinatorModelSelection.model,
                            options,
                          ),
                        )
                      }
                    />
                  ) : null}
                  {coordinatorModelSelection !== null ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={coordinatorControlsDisabled}
                      aria-label={gt`Reset coordinator model to default`}
                      onClick={() => void handleCoordinatorModelChange(null)}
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

          {isCoordinatorOnFallback ? (
            <div
              data-coordinator-fallback-banner="active"
              className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
                <p className="text-xs text-foreground">
                  {coordinatorActiveLabel && coordinatorPrimaryLabel ? (
                    <T>
                      Currently running on fallback model <Var>{coordinatorActiveLabel}</Var>{" "}
                      instead of <Var>{coordinatorPrimaryLabel}</Var>.
                    </T>
                  ) : coordinatorPrimaryLabel ? (
                    <T>
                      Currently running on a fallback model instead of{" "}
                      <Var>{coordinatorPrimaryLabel}</Var>.
                    </T>
                  ) : (
                    <T>Currently running on a fallback model.</T>
                  )}
                </p>
              </div>
              {canUpdateConfig && coordinatorPrimaryTarget !== null ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={coordinatorControlsDisabled}
                  onClick={() =>
                    void handleCoordinatorModelChange(coordinatorPrimaryTarget, {
                      mode: "return_primary",
                    })
                  }
                >
                  <RotateCcwIcon />
                  <T>Return to primary</T>
                </Button>
              ) : null}
            </div>
          ) : isCoordinatorFallbackPending ? (
            <div
              data-coordinator-fallback-banner="pending"
              className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <p className="text-xs text-muted-foreground">
                <T>
                  A switch to the fallback model is queued and will take effect once the current
                  turn finishes.
                </T>
              </p>
              {canUpdateConfig ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={coordinatorControlsDisabled}
                  onClick={() =>
                    void handleCoordinatorModelChange(coordinatorModelSelection, {
                      mode: "cancel_fallback",
                    })
                  }
                >
                  <XIcon />
                  <T>Cancel fallback</T>
                </Button>
              ) : null}
            </div>
          ) : isCoordinatorSwitchPending && coordinatorActiveLabel && coordinatorConfiguredLabel ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Active session is running on <Var>{coordinatorActiveLabel}</Var>; switching to{" "}
                <Var>{coordinatorConfiguredLabel}</Var> after the current turn finishes.
              </T>
            </p>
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
                                triggerLabel: gt({
                                  context: "worker model preference unset",
                                })`Inherit default`,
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
              aria-label={gt`Filter outbox notifications`}
            >
              <Toggle value="unread">
                <T>Unread</T>
              </Toggle>
              <Toggle value="urgent">
                <T>Urgent</T>
              </Toggle>
              <Toggle value="all">
                <T>
                  All (<Var>{outboxCounts.total}</Var>)
                </T>
              </Toggle>
            </ToggleGroup>
          </div>

          {outboxHistoryError !== null ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              <span className="min-w-0 flex-1 wrap-anywhere">{outboxHistoryError}</span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setOutboxHistoryRetryNonce((nonce) => nonce + 1)}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}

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
                const trimmedBody = message.body.trim();
                const isLongBody = isLongOutboxBody(trimmedBody);
                const isExpanded = expandedOutboxIds.has(message.id);
                return (
                  <div
                    key={message.id}
                    className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <Badge variant={outboxLevelBadgeVariant(message.level)} size="sm">
                          {outboxLevelLabel(message.level, resolveMessage)}
                        </Badge>
                        <span className="text-sm font-medium text-foreground">{message.title}</span>
                        {message.status === "pending" && message.deliverAfter ? (
                          <Badge variant="outline" size="sm">
                            <T>Deferred</T>
                          </Badge>
                        ) : message.status === "suppressed" ? (
                          <Badge variant="outline" size="sm">
                            <T>Suppressed</T>
                          </Badge>
                        ) : message.status === "dismissed" ? (
                          <Badge variant="outline" size="sm">
                            <T>Dismissed</T>
                          </Badge>
                        ) : isUnread && outboxFilter === "all" ? (
                          <Badge variant="info" size="sm">
                            <T>Unread</T>
                          </Badge>
                        ) : null}
                        <span className="text-xs text-muted-foreground">
                          {formatHubTimestamp(message.createdAt, resolveMessage)}
                        </span>
                        {message.status === "pending" && message.deliverAfter ? (
                          <span className="text-xs text-muted-foreground">
                            {gt`Deferred until ${{ when: formatHubTimestamp(message.deliverAfter, resolveMessage) }}`}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {isUnread && canMarkOutboxRead ? (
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
                        {message.status !== "dismissed" && canDismissOutbox ? (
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

                    {trimmedBody.length > 0 ? (
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <div
                          className={
                            isLongBody && !isExpanded
                              ? "relative max-h-36 min-w-0 overflow-hidden"
                              : "min-w-0 overflow-hidden"
                          }
                        >
                          <ChatMarkdown
                            text={message.body}
                            cwd={workspaceRoot}
                            environmentId={environmentId}
                            lineBreaks
                            headingLevelOffset={3}
                            className={OUTBOX_MARKDOWN_COMPACT_CLASS}
                          />
                          {isLongBody && !isExpanded ? (
                            <div
                              aria-hidden
                              className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent"
                            />
                          ) : null}
                        </div>
                        {isLongBody ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <Button
                              size="xs"
                              variant="ghost"
                              aria-expanded={isExpanded}
                              onClick={() => toggleOutboxExpanded(message.id)}
                            >
                              {isExpanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
                              {isExpanded ? <T>Show less</T> : <T>Read more</T>}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => setReadingOutboxId(message.id)}
                            >
                              <Maximize2Icon />
                              <T>Read full brief</T>
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <OutboxQuestionChoices
                      environmentId={environmentId}
                      message={message}
                      supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                      onAnswered={applyOutboxMessageUpdate}
                    />
                  </div>
                );
              })}

              {loadOlderOutboxError !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">{loadOlderOutboxError}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loadingOlderOutbox}
                    onClick={() => void handleLoadOlderOutbox()}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}

              {outboxHasMore || outboxTotalCount > visibleOutbox.length ? (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-xs text-muted-foreground">
                    {gt`Showing ${{ shown: visibleOutbox.length }} of ${{ total: outboxTotalCount }}`}
                  </span>
                  {outboxHasMore ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={loadingOlderOutbox}
                      onClick={() => void handleLoadOlderOutbox()}
                    >
                      {loadingOlderOutbox ? <T>Loading older…</T> : <T>Load older</T>}
                    </Button>
                  ) : null}
                </div>
              ) : null}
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
                    <SelectTrigger size="sm" aria-label={gt`Timer type`}>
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
                      placeholder={gt`HH:MM (e.g. 09:00)`}
                      aria-label={gt`Time of day`}
                    />
                  ) : (
                    <Input
                      size="sm"
                      type="number"
                      min={1}
                      value={timerMinutes}
                      onChange={(event) => setTimerMinutes(event.target.value)}
                      placeholder={
                        timerMode === "followup" ? gt`Delay (minutes)` : gt`Every (minutes)`
                      }
                      aria-label={gt`Minutes`}
                    />
                  )}
                </div>
                {timerMode === "fixed_time" ? (
                  <p className="text-xs text-muted-foreground">
                    {fixedTimeTimezone === undefined
                      ? gt`Runs daily in the server's local timezone`
                      : gt`Runs daily in ${{ timezone: fixedTimeTimezone }}`}
                  </p>
                ) : null}
                <Input
                  size="sm"
                  value={timerTitle}
                  onChange={(event) => setTimerTitle(event.target.value)}
                  placeholder={gt`Timer title (e.g. Check CI status)`}
                />
                <Textarea
                  rows={2}
                  size="sm"
                  value={timerPromptHint}
                  onChange={(event) => setTimerPromptHint(event.target.value)}
                  placeholder={gt`Prompt hint for the coordinator when this fires...`}
                />
                <Input
                  size="sm"
                  value={timerCancelKey}
                  onChange={(event) => setTimerCancelKey(event.target.value)}
                  placeholder={gt`Optional cancel-on-event key`}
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
                {snapshot.timers.map((timer) => {
                  const status = projectHubTimerStatus(timer);
                  const isNightlyDreamTimer = timer.id === snapshot.nightlyDreamTimerId;
                  return (
                    <div
                      key={timer.id}
                      className="flex items-start justify-between gap-2 rounded-md border border-border/70 bg-background p-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={timer.enabled ? "info" : "secondary"} size="sm">
                            {timerKindLabel(timer.kind, resolveMessage)}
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
                          {status === "paused" ? (
                            <span>
                              <T>Paused</T>
                            </span>
                          ) : status === "fired" ? (
                            <span>
                              <T>Fired</T>
                            </span>
                          ) : status === "canceled" ? (
                            <span>
                              <T>Canceled</T>
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {status === "active" ? (
                        <Button
                          size="icon-xs"
                          variant="ghost-destructive"
                          aria-label={gt`Cancel timer ${{ title: timer.title }}`}
                          disabled={busyTimerId === timer.id}
                          onClick={() => void handleCancelTimer(timer.id)}
                        >
                          <Trash2Icon />
                        </Button>
                      ) : status === "paused" && !isNightlyDreamTimer ? (
                        <Button
                          size="xs"
                          variant="outline"
                          aria-label={gt`Resume timer ${{ title: timer.title }}`}
                          disabled={busyTimerId === timer.id || !canResumeTimer}
                          onClick={() => void handleResumeTimer(timer.id)}
                        >
                          <PlayIcon />
                          <T>Resume</T>
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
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
                            ? gt`from ${{ source: crossProjectSource }}`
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

        {canDisableHub ? (
          <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <PowerIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">
                  <T>Turn off Project Hub</T>
                </h2>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Stop Coordinator wakes and scheduled timers for this project. All Memory, Board,
                  Artifacts, and settings stay intact so you can turn it back on anytime.
                </T>
              </p>
            </div>
            <div className="flex shrink-0 items-center">
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={disablingHub}
                onClick={() => setConfirmDisableOpen(true)}
              >
                <PowerIcon />
                <T>Turn off Hub</T>
              </Button>
            </div>
          </section>
        ) : null}
      </div>

      <AlertDialog
        open={confirmDisableOpen}
        onOpenChange={(open) => {
          if (!open && !disablingHub) {
            setConfirmDisableOpen(false);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Turn off Project Hub?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Turning the Hub off stops Coordinator wakes and scheduled timers. All Memory, Board,
                and Artifact data stays intact so you can re-enable the Hub anytime.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="ghost" disabled={disablingHub}>
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button
              variant="destructive"
              disabled={disablingHub}
              onClick={() => void handleConfirmDisableHub()}
            >
              {disablingHub ? <T>Turning off...</T> : <T>Turn off Hub</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <Dialog
        open={readingOutboxMessage !== null}
        onOpenChange={(open) => {
          if (!open) setReadingOutboxId(null);
        }}
      >
        <DialogPopup className="sm:max-w-3xl">
          {readingOutboxMessage !== null ? (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center gap-2 pe-8">
                  <Badge variant={outboxLevelBadgeVariant(readingOutboxMessage.level)} size="sm">
                    {readingOutboxMessage.level}
                  </Badge>
                  <Badge variant="outline" size="sm">
                    {readingOutboxMessage.status}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {formatHubTimestamp(readingOutboxMessage.createdAt, resolveMessage)}
                  </span>
                </div>
                <DialogTitle>{readingOutboxMessage.title}</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                {readingOutboxMessage.body.trim().length > 0 ? (
                  <ChatMarkdown
                    text={readingOutboxMessage.body}
                    cwd={workspaceRoot}
                    environmentId={environmentId}
                    lineBreaks
                    className={OUTBOX_MARKDOWN_READER_CLASS}
                  />
                ) : null}
                <OutboxQuestionChoices
                  environmentId={environmentId}
                  message={readingOutboxMessage}
                  supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                  onAnswered={applyOutboxMessageUpdate}
                />
              </DialogPanel>
              <DialogFooter>
                {(readingOutboxMessage.status === "pending" ||
                  readingOutboxMessage.status === "delivered") &&
                canMarkOutboxRead ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busyOutboxId === readingOutboxMessage.id}
                    onClick={() => void handleMarkRead(readingOutboxMessage.id)}
                  >
                    <CheckIcon />
                    <T>Mark Read</T>
                  </Button>
                ) : null}
                {readingOutboxMessage.status !== "dismissed" && canDismissOutbox ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyOutboxId === readingOutboxMessage.id}
                    onClick={() => void handleDismiss(readingOutboxMessage.id)}
                  >
                    <XIcon />
                    <T>Dismiss</T>
                  </Button>
                ) : null}
                <Button size="sm" variant="secondary" onClick={() => setReadingOutboxId(null)}>
                  <T>Close</T>
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </ScrollArea>
  );
}
