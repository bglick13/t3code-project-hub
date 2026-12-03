import { useAtomValue } from "@effect/atom-react";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  buildQuietHoursPatch,
  computeNextAttentionTransitionMs,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  evaluateAttentionSuppression,
  isValidIanaTimezone,
  MAX_ATTENTION_WINDOW_MINUTES,
  MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  MAX_PROJECT_HUB_REVIEW_ROUNDS,
  MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  PROJECT_HUB_NIGHTLY_DREAM_TIME,
  projectHubTimerStatus,
  type EnvironmentId,
  type ModelSelection,
  type ProjectDreamErrorCategory,
  type ProjectDreamErrorDiagnostic,
  type ProjectDreamRun,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCircuitBreakerState,
  type ProjectHubDreamConfig,
  type ProjectHubDreamConfigPatch,
  type ProjectHubSnapshot,
  type ProjectHubTimer,
  type ProjectHubTimerKind,
  type ProjectId,
  type ProjectInboxEventStatus,
  type ProjectMemoryRevision,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  BellIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  InboxIcon,
  MessageSquareIcon,
  MoonIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useNowAfter } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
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
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  buildValidatedTimerSchedule,
  DEFAULT_ATTENTION_POLICY,
  formatCircuitBreakerAutoResumeEta,
  formatCoordinatorModelLabel,
  formatHourLabel,
  formatInboxPayloadPreview,
  isCircuitBreakerActivelyTripped,
  isQuietHoursRangeValid,
  isValidTimeOfDay,
  MAX_TIMER_MINUTES,
  parseMaxWakesPerHourDraft,
  resolveDreamRevisionDiff,
  resolveInboxStatusCounts,
  serializeAttentionPolicy,
  totalInboxCount,
  type MemoryDiffLine,
  type TimerScheduleValidationError,
} from "./projectHubAutomationLogic";
import {
  dreamRunStatusBadgeVariant,
  formatHubTimestamp,
  formatTimerSchedule,
  inboxStatusBadgeVariant,
} from "./projectHubUtils";

type InboxStatusFilter = "all" | ProjectInboxEventStatus;
type TimerStatusFilter = "all" | "active" | "paused" | "ended";
type DreamScheduleKind = "interval" | "fixed_time";

const INBOX_STATUS_FILTERS: ReadonlyArray<{
  readonly value: InboxStatusFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "inbox event filter" })`All` },
  { value: "pending", label: msg({ context: "inbox event status" })`Pending` },
  { value: "processing", label: msg({ context: "inbox event status" })`Processing` },
  { value: "completed", label: msg({ context: "inbox event status" })`Completed` },
  { value: "failed", label: msg({ context: "inbox event status" })`Failed` },
  { value: "superseded", label: msg({ context: "inbox event status" })`Superseded` },
];

const DREAM_ERROR_CATEGORY_LABELS: Readonly<Record<ProjectDreamErrorCategory, string | Msg>> = {
  auth: msg({ context: "dream error category" })`Authentication`,
  schema: msg({ context: "dream error category" })`Invalid output`,
  timeout: msg({ context: "dream error category" })`Timeout`,
  rate_limit: msg({ context: "dream error category" })`Rate limit`,
  model_unavailable: msg({ context: "dream error category" })`Model unavailable`,
  provider_unavailable: msg({ context: "dream error category" })`Provider unavailable`,
  network: msg({ context: "dream error category" })`Network error`,
  write_conflict: msg({ context: "dream error category" })`Write conflict`,
  validation: msg({ context: "dream error category" })`Validation error`,
  interrupted: msg({ context: "dream error category" })`Interrupted`,
  unknown: msg({ context: "dream error category" })`Unknown error`,
};

const DREAM_ERROR_STAGE_LABELS: Readonly<Record<string, string | Msg>> = {
  llm_generation: msg({ context: "dream error stage" })`Model generation`,
  worker: msg({ context: "dream error stage" })`Dream worker`,
  memory_write: msg({ context: "dream error stage" })`Memory write`,
  path_validation: msg({ context: "dream error stage" })`Path validation`,
  interrupted: msg({ context: "dream error stage" })`Interrupted`,
  consolidation: msg({ context: "dream error stage" })`Consolidation`,
};

const DREAM_ERROR_HINT_LABELS: Readonly<Record<ProjectDreamErrorCategory, string | Msg>> = {
  auth: msg({
    context: "dream error hint",
  })`Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.`,
  schema: msg({
    context: "dream error hint",
  })`Model output failed the strict consolidation JSON schema. Try a model with structured output support or switch to Deterministic mode.`,
  timeout: msg({
    context: "dream error hint",
  })`Provider request timed out. Retry manually or choose a faster consolidation model.`,
  rate_limit: msg({
    context: "dream error hint",
  })`Provider rate limit or quota reached. Wait for the window to reset or pick another model.`,
  model_unavailable: msg({
    context: "dream error hint",
  })`Selected model is unavailable for this provider. Pick an active model in Dreaming settings.`,
  provider_unavailable: msg({
    context: "dream error hint",
  })`Configured provider is unavailable or turned off. Enable it in Settings -> Providers or clear the Dream model override.`,
  network: msg({
    context: "dream error hint",
  })`Network or upstream provider outage. Retry when connectivity recovers.`,
  write_conflict: msg({
    context: "dream error hint",
  })`Memory changed while the dream ran. Dream Now to retry against the latest revision.`,
  validation: msg({ context: "dream error hint" })`The dream tried an invalid memory path.`,
  interrupted: msg({
    context: "dream error hint",
  })`The dream stopped before finishing. Any edits it made were kept; revert the run if you don't want them, or Dream Now to continue.`,
  unknown: msg({
    context: "dream error hint",
  })`The dream failed. Inspect the error detail and the dream's thread.`,
};

const formatDreamErrorCategory = (
  category: ProjectDreamErrorCategory,
  resolveMessage: ReturnType<typeof useMessages>,
): string => resolveMessage(DREAM_ERROR_CATEGORY_LABELS[category]);

const formatDreamErrorStage = (
  stage: string,
  resolveMessage: ReturnType<typeof useMessages>,
): string => {
  const message = DREAM_ERROR_STAGE_LABELS[stage];
  return message !== undefined ? resolveMessage(message) : stage;
};

const formatDreamErrorHint = (
  diagnostic: ProjectDreamErrorDiagnostic,
  resolveMessage: ReturnType<typeof useMessages>,
): string => resolveMessage(DREAM_ERROR_HINT_LABELS[diagnostic.category]);

const TIMER_STATUS_FILTERS: ReadonlyArray<{
  readonly value: TimerStatusFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "timer status filter" })`All` },
  { value: "active", label: msg({ context: "timer status filter" })`Active` },
  { value: "paused", label: msg({ context: "timer status filter" })`Paused` },
  { value: "ended", label: msg({ context: "timer status filter" })`Ended` },
];

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    value: "quiet",
    label: msg({ context: "Project Hub attention mode" })`Quiet`,
    description: msg("Deliver urgent and attention alerts only; suppress digest rollups."),
  },
  {
    value: "balanced",
    label: msg({ context: "Project Hub attention mode" })`Balanced`,
    description: msg("Batch digest updates on schedule while surfacing attention alerts promptly."),
  },
  {
    value: "active",
    label: msg({ context: "Project Hub attention mode" })`Active`,
    description: msg("Proactive updates with full digest and attention notifications."),
  },
];

const QUIET_HOURS_OPTIONS: ReadonlyArray<number> = Array.from({ length: 24 }, (_, hour) => hour);

const DEFAULT_DREAM_CONFIG: ProjectHubDreamConfig = {
  enabled: false,
  modelSelection: null,
  idleMinutes: 30,
  minEvents: 5,
  lastDreamAt: null,
};

interface DreamRevisionDiffEntry {
  readonly relPath: string;
  readonly revisionId: string;
  readonly beforeRevision: number | null;
  readonly afterRevision: number;
  readonly lines: ReadonlyArray<MemoryDiffLine>;
  readonly unavailableReason: "missing_history" | "missing_after" | "missing_before" | null;
}

interface DreamDiffState {
  readonly loading: boolean;
  readonly error: string | null;
  readonly entries: ReadonlyArray<DreamRevisionDiffEntry>;
}

function serializeDreamConfig(dreamConfig: ProjectHubDreamConfigPatch): string {
  return JSON.stringify({
    enabled: dreamConfig.enabled,
    modelSelection: dreamConfig.modelSelection,
    idleMinutes: dreamConfig.idleMinutes,
    minEvents: dreamConfig.minEvents,
  });
}

function formatIntervalMinutes(everyMs: number): string {
  return String(Math.round(everyMs / 60_000));
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function CircuitBreakerTrippedNotice({
  breaker,
  statusNowMs,
}: {
  readonly breaker: ProjectHubCircuitBreakerState;
  readonly statusNowMs: number;
}) {
  const tickNowMs = useNowSecond();
  const breakerAutoResumeEta = formatCircuitBreakerAutoResumeEta(
    breaker.cooldownUntil,
    Math.max(statusNowMs, tickNowMs),
  );
  const displayedRapidWakes =
    breaker.rapidWakesInWindow !== undefined && breaker.rapidWakesInWindow > 0
      ? breaker.rapidWakesInWindow
      : 5;
  const displayedConsecutiveFailures =
    breaker.consecutiveFailures !== undefined && breaker.consecutiveFailures > 0
      ? breaker.consecutiveFailures
      : 5;

  return (
    <p className="pt-1 text-xs text-destructive-foreground">
      {breaker.tripReason === "tight_loop" ? (
        breakerAutoResumeEta !== null ? (
          <T>
            Paused by tight-loop guard (<Var>{displayedRapidWakes}</Var> rapid repeated wakes).
            Auto-resumes in <Var>{breakerAutoResumeEta.remainingLabel}</Var> (at{" "}
            <Var>{breakerAutoResumeEta.exactTimeLabel}</Var>).
          </T>
        ) : (
          <T>
            Paused by tight-loop guard (<Var>{displayedRapidWakes}</Var> rapid repeated wakes).
          </T>
        )
      ) : breaker.tripReason === "consecutive_failures" ? (
        breakerAutoResumeEta !== null ? (
          <T>
            Paused after <Var>{displayedConsecutiveFailures}</Var> consecutive wake failures.
            Auto-resumes in <Var>{breakerAutoResumeEta.remainingLabel}</Var> (at{" "}
            <Var>{breakerAutoResumeEta.exactTimeLabel}</Var>).
          </T>
        ) : (
          <T>
            Paused after <Var>{displayedConsecutiveFailures}</Var> consecutive wake failures.
          </T>
        )
      ) : breakerAutoResumeEta !== null ? (
        <T>
          Autonomous wakeups are paused. Auto-resumes in{" "}
          <Var>{breakerAutoResumeEta.remainingLabel}</Var> (at{" "}
          <Var>{breakerAutoResumeEta.exactTimeLabel}</Var>).
        </T>
      ) : (
        <T>Autonomous wakeups are paused until the hourly window cools down.</T>
      )}
    </p>
  );
}

export function ProjectHubAutomationTab({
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
  const breaker = snapshot.circuitBreaker;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canResetBreaker = useAtomValue(
    serverEnvironment.projectHubResetCircuitBreaker.permissionAtom(environmentId),
  );
  const canCreateTimer = useAtomValue(
    serverEnvironment.projectHubTimerCreate.permissionAtom(environmentId),
  );
  const canUpdateTimer = useAtomValue(
    serverEnvironment.projectHubTimerUpdate.permissionAtom(environmentId),
  );
  const canCancelTimer = useAtomValue(
    serverEnvironment.projectHubTimerCancel.permissionAtom(environmentId),
  );
  const canResumeTimer = useAtomValue(
    serverEnvironment.projectHubTimerResume.permissionAtom(environmentId),
  );
  const canTriggerDream = useAtomValue(
    serverEnvironment.projectHubDreamTrigger.permissionAtom(environmentId),
  );
  const canRevertDream = useAtomValue(
    serverEnvironment.projectHubDreamRevert.permissionAtom(environmentId),
  );

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig, {
    reportFailure: false,
  });
  const resetCircuitBreaker = useAtomCommand(serverEnvironment.projectHubResetCircuitBreaker, {
    reportFailure: false,
  });
  const createTimer = useAtomCommand(serverEnvironment.projectHubTimerCreate, {
    reportFailure: false,
  });
  const updateTimer = useAtomCommand(serverEnvironment.projectHubTimerUpdate, {
    reportFailure: false,
  });
  const cancelTimer = useAtomCommand(serverEnvironment.projectHubTimerCancel, {
    reportFailure: false,
  });
  const resumeTimer = useAtomCommand(serverEnvironment.projectHubTimerResume, {
    reportFailure: false,
  });
  const triggerDream = useAtomCommand(serverEnvironment.projectHubDreamTrigger, {
    reportFailure: false,
  });
  const revertDreamRun = useAtomCommand(serverEnvironment.projectHubDreamRevert, {
    reportFailure: false,
  });
  const loadMemoryHistory = useAtomCommand(serverEnvironment.projectHubMemoryHistory, {
    reportFailure: false,
  });

  const providersByEnvironment = useEnvironmentProviders();
  const rawProviders = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const providers = resolveProvidersForCwd(rawProviders, workspaceRoot ?? null);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const providerEntries = providerInstanceEntriesFor(providers, environmentSettings, projectId);
  const fallbackModelSelection =
    resolveProjectDefaultProviderModelSelection(providers, environmentSettings, projectId) ??
    (providerEntries[0]
      ? {
          instanceId: providerEntries[0].instanceId,
          model: providerEntries[0].models[0]?.slug ?? "",
        }
      : null);

  const [resettingBreaker, setResettingBreaker] = useState(false);
  const breakerCooldownMs =
    breaker.tripped && breaker.cooldownUntil !== null ? Date.parse(breaker.cooldownUntil) : null;
  const validBreakerCooldownMs =
    breakerCooldownMs !== null && Number.isFinite(breakerCooldownMs) ? breakerCooldownMs : null;
  const breakerStatusNowMs = useNowAfter(validBreakerCooldownMs);
  const breakerTripped = isCircuitBreakerActivelyTripped(breaker, breakerStatusNowMs);

  const serverMaxWakes = config?.maxWakesPerHour ?? breaker.maxWakesPerHour;
  const [syncedMaxWakes, setSyncedMaxWakes] = useState(serverMaxWakes);
  const [maxWakesDraft, setMaxWakesDraft] = useState(String(serverMaxWakes));
  const [savingMaxWakes, setSavingMaxWakes] = useState(false);

  if (syncedMaxWakes !== serverMaxWakes) {
    setSyncedMaxWakes(serverMaxWakes);
    setMaxWakesDraft(String(serverMaxWakes));
  }

  const parsedMaxWakes = parseMaxWakesPerHourDraft(maxWakesDraft);
  const maxWakesDirty = parsedMaxWakes !== null ? parsedMaxWakes !== serverMaxWakes : true;

  const serverReviewPolicy = config?.reviewPolicy ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY;
  const serverReviewPolicyKey = `${serverReviewPolicy.maxRounds}:${serverReviewPolicy.escalateUnresolvedP1}`;
  const [syncedReviewPolicyKey, setSyncedReviewPolicyKey] = useState(serverReviewPolicyKey);
  const [maxReviewRoundsDraft, setMaxReviewRoundsDraft] = useState(
    String(serverReviewPolicy.maxRounds),
  );
  const [escalateUnresolvedP1, setEscalateUnresolvedP1] = useState(
    serverReviewPolicy.escalateUnresolvedP1,
  );
  const [savingReviewPolicy, setSavingReviewPolicy] = useState(false);

  if (syncedReviewPolicyKey !== serverReviewPolicyKey) {
    setSyncedReviewPolicyKey(serverReviewPolicyKey);
    setMaxReviewRoundsDraft(String(serverReviewPolicy.maxRounds));
    setEscalateUnresolvedP1(serverReviewPolicy.escalateUnresolvedP1);
  }

  const parsedMaxReviewRounds = parseBoundedInt(
    maxReviewRoundsDraft,
    1,
    MAX_PROJECT_HUB_REVIEW_ROUNDS,
  );
  const reviewPolicyDirty =
    parsedMaxReviewRounds !== null
      ? parsedMaxReviewRounds !== serverReviewPolicy.maxRounds ||
        escalateUnresolvedP1 !== serverReviewPolicy.escalateUnresolvedP1
      : true;

  const serverAttention = config?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY;
  const serverAttentionKey = serializeAttentionPolicy(serverAttention);
  const [syncedAttentionKey, setSyncedAttentionKey] = useState(serverAttentionKey);
  const [attentionMode, setAttentionMode] = useState<ProjectHubAttentionMode>(serverAttention.mode);
  const [digestIntervalDraft, setDigestIntervalDraft] = useState(
    String(serverAttention.digestIntervalMinutes),
  );
  const [dedupeWindowDraft, setDedupeWindowDraft] = useState(
    String(serverAttention.dedupeWindowMinutes ?? 60),
  );
  const [dndEnabled, setDndEnabled] = useState(serverAttention.dndEnabled === true);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(
    serverAttention.quietHours?.enabled ?? false,
  );
  const [quietStartHour, setQuietStartHour] = useState(serverAttention.quietHours?.startHour ?? 22);
  const [quietEndHour, setQuietEndHour] = useState(serverAttention.quietHours?.endHour ?? 7);
  const [quietTimezoneDraft, setQuietTimezoneDraft] = useState(
    serverAttention.quietHours?.timezone ?? "",
  );
  const [savingAttention, setSavingAttention] = useState(false);
  const [resumingSuppression, setResumingSuppression] = useState(false);
  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());

  if (syncedAttentionKey !== serverAttentionKey) {
    setSyncedAttentionKey(serverAttentionKey);
    setAttentionMode(serverAttention.mode);
    setDigestIntervalDraft(String(serverAttention.digestIntervalMinutes));
    setDedupeWindowDraft(String(serverAttention.dedupeWindowMinutes ?? 60));
    setDndEnabled(serverAttention.dndEnabled === true);
    setQuietHoursEnabled(serverAttention.quietHours?.enabled ?? false);
    setQuietStartHour(serverAttention.quietHours?.startHour ?? 22);
    setQuietEndHour(serverAttention.quietHours?.endHour ?? 7);
    setQuietTimezoneDraft(serverAttention.quietHours?.timezone ?? "");
  }

  const attentionSuppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );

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

  const serverDream = config?.dreamConfig ?? DEFAULT_DREAM_CONFIG;
  const serverDreamKey = serializeDreamConfig(serverDream);
  const [syncedDreamKey, setSyncedDreamKey] = useState(serverDreamKey);
  const [dreamEnabled, setDreamEnabled] = useState(serverDream.enabled);
  const [dreamModelSelection, setDreamModelSelection] = useState<ModelSelection | null>(
    serverDream.modelSelection,
  );
  const [dreamIdleDraft, setDreamIdleDraft] = useState(String(serverDream.idleMinutes));
  const [dreamMinEventsDraft, setDreamMinEventsDraft] = useState(String(serverDream.minEvents));
  const [savingDreamConfig, setSavingDreamConfig] = useState(false);
  const [triggeringDream, setTriggeringDream] = useState(false);
  const [expandedDreamIds, setExpandedDreamIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dreamDiffsById, setDreamDiffsById] = useState<ReadonlyMap<string, DreamDiffState>>(
    () => new Map(),
  );
  const [pendingRevertRun, setPendingRevertRun] = useState<ProjectDreamRun | null>(null);
  const [revertingDreamId, setRevertingDreamId] = useState<string | null>(null);

  if (syncedDreamKey !== serverDreamKey) {
    setSyncedDreamKey(serverDreamKey);
    setDreamEnabled(serverDream.enabled);
    setDreamModelSelection(serverDream.modelSelection);
    setDreamIdleDraft(String(serverDream.idleMinutes));
    setDreamMinEventsDraft(String(serverDream.minEvents));
  }

  const nightlyDreamTimer =
    snapshot.timers.find((timer) => timer.id === snapshot.nightlyDreamTimerId) ?? null;
  const inheritedTimeZone = serverAttention.quietHours?.timezone ?? snapshot.serverTimeZone;
  const serverNightlyTime =
    nightlyDreamTimer?.schedule.type === "fixed_time"
      ? nightlyDreamTimer.schedule.timeOfDay
      : PROJECT_HUB_NIGHTLY_DREAM_TIME;
  const nightlyTimeZone =
    nightlyDreamTimer?.schedule.type === "fixed_time"
      ? (nightlyDreamTimer.schedule.timezone ?? inheritedTimeZone)
      : inheritedTimeZone;
  const [syncedNightlyTime, setSyncedNightlyTime] = useState(serverNightlyTime);
  const [nightlyTimeDraft, setNightlyTimeDraft] = useState(serverNightlyTime);
  if (syncedNightlyTime !== serverNightlyTime) {
    setSyncedNightlyTime(serverNightlyTime);
    setNightlyTimeDraft(serverNightlyTime);
  }

  const [timerFilter, setTimerFilter] = useState<TimerStatusFilter>("all");
  const [showTimerForm, setShowTimerForm] = useState(false);
  const [timerKind, setTimerKind] = useState<ProjectHubTimerKind>("followup");
  const [dreamScheduleKind, setDreamScheduleKind] = useState<DreamScheduleKind>("interval");
  const [timerTitle, setTimerTitle] = useState("");
  const [timerPromptHint, setTimerPromptHint] = useState("");
  const [timerMinutes, setTimerMinutes] = useState("30");
  const [timerTimeOfDay, setTimerTimeOfDay] = useState("09:00");
  const [timerTimezone, setTimerTimezone] = useState("");
  const [editingTimer, setEditingTimer] = useState<ProjectHubTimer | null>(null);
  const [timerCancelKey, setTimerCancelKey] = useState("");
  const [creatingTimer, setCreatingTimer] = useState(false);
  const [busyTimerId, setBusyTimerId] = useState<string | null>(null);

  const [inboxFilter, setInboxFilter] = useState<InboxStatusFilter>("all");
  const [expandedEventIds, setExpandedEventIds] = useState<ReadonlySet<string>>(() => new Set());

  const wakeRatioPercent = Math.min(
    100,
    Math.round((breaker.wakesInWindow / Math.max(1, breaker.maxWakesPerHour)) * 100),
  );

  const parsedDigestInterval = parseBoundedInt(
    digestIntervalDraft,
    1,
    MAX_ATTENTION_WINDOW_MINUTES,
  );
  const parsedDedupeWindow = parseBoundedInt(dedupeWindowDraft, 1, MAX_ATTENTION_WINDOW_MINUTES);
  const trimmedTimezone = quietTimezoneDraft.trim();
  const timezoneValid = trimmedTimezone.length === 0 || isValidIanaTimezone(trimmedTimezone);
  const quietHoursRangeValid = isQuietHoursRangeValid(
    quietHoursEnabled,
    quietStartHour,
    quietEndHour,
  );
  const attentionValid =
    parsedDigestInterval !== null &&
    parsedDedupeWindow !== null &&
    timezoneValid &&
    quietHoursRangeValid;

  const serverDndEnabled = serverAttention.dndEnabled === true;
  const serverDedupeWindow = serverAttention.dedupeWindowMinutes ?? 60;
  const serverQuietHours = serverAttention.quietHours ?? null;
  const quietHoursPatch = buildQuietHoursPatch({
    baseline: serverQuietHours,
    enabled: quietHoursEnabled,
    startHour: quietStartHour,
    endHour: quietEndHour,
    timezoneDraft: quietTimezoneDraft,
  });
  const hasQuietHoursPatch = quietHoursPatch !== null && Object.keys(quietHoursPatch).length > 0;

  const attentionPatch: ProjectHubAttentionPolicyPatch | null =
    parsedDigestInterval !== null &&
    parsedDedupeWindow !== null &&
    timezoneValid &&
    quietHoursRangeValid
      ? {
          ...(attentionMode !== serverAttention.mode ? { mode: attentionMode } : {}),
          ...(parsedDigestInterval !== serverAttention.digestIntervalMinutes
            ? { digestIntervalMinutes: parsedDigestInterval }
            : {}),
          ...(parsedDedupeWindow !== serverDedupeWindow
            ? { dedupeWindowMinutes: parsedDedupeWindow }
            : {}),
          ...(dndEnabled !== serverDndEnabled
            ? dndEnabled
              ? { dndEnabled: true, dndPausedUntil: null }
              : { dndEnabled: false }
            : {}),
          ...(hasQuietHoursPatch ? { quietHours: quietHoursPatch } : {}),
        }
      : null;

  const attentionDirty = attentionPatch !== null ? Object.keys(attentionPatch).length > 0 : true;

  const parsedDreamIdle = parseBoundedInt(dreamIdleDraft, 1, MAX_ATTENTION_WINDOW_MINUTES);
  const parsedDreamMinEvents = parseBoundedInt(dreamMinEventsDraft, 1, 10_000);
  const dreamValid =
    parsedDreamIdle !== null && parsedDreamMinEvents !== null && isValidTimeOfDay(nightlyTimeDraft);

  // lastDreamAt is the server's watermark: shown, never sent back.
  const dreamDraftConfig: ProjectHubDreamConfigPatch | null =
    parsedDreamIdle !== null && parsedDreamMinEvents !== null
      ? {
          enabled: dreamEnabled,
          modelSelection: dreamModelSelection,
          idleMinutes: parsedDreamIdle,
          minEvents: parsedDreamMinEvents,
        }
      : null;

  const nightlyTimeValid = isValidTimeOfDay(nightlyTimeDraft);
  const nightlyDirty = nightlyTimeValid && nightlyTimeDraft.trim() !== serverNightlyTime;
  const dreamConfigDirty =
    dreamDraftConfig !== null ? serializeDreamConfig(dreamDraftConfig) !== serverDreamKey : true;
  const dreamDirty = dreamConfigDirty || nightlyDirty;

  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const inheritedCoordinatorModelLabel = coordinatorModelSelection
    ? formatCoordinatorModelLabel(coordinatorModelSelection, providerEntries)
    : null;
  const dreamPickerSelection =
    dreamModelSelection ?? coordinatorModelSelection ?? fallbackModelSelection;
  const dreamActiveProviderEntry = dreamPickerSelection
    ? (providerEntries.find((entry) => entry.instanceId === dreamPickerSelection.instanceId) ??
      null)
    : null;
  const dreamModelOptionsByInstance = dreamPickerSelection
    ? getCustomModelOptionsByInstance(
        environmentSettings,
        providers,
        dreamPickerSelection.instanceId,
        dreamPickerSelection.model,
      )
    : null;

  // The nightly dream's timer is edited in the Dreaming section, not listed with the others.
  const listedTimers = snapshot.timers.filter((t) => t.id !== nightlyDreamTimer?.id);
  const activeTimersCount = listedTimers.filter((t) => t.enabled).length;
  const pausedTimersCount = listedTimers.filter(
    (t) => projectHubTimerStatus(t) === "paused",
  ).length;
  const visibleTimers =
    timerFilter === "all"
      ? listedTimers
      : timerFilter === "active"
        ? listedTimers.filter((t) => t.enabled)
        : timerFilter === "paused"
          ? listedTimers.filter((t) => projectHubTimerStatus(t) === "paused")
          : listedTimers.filter((t) => {
              const status = projectHubTimerStatus(t);
              return status === "fired" || status === "canceled";
            });

  const inboxCounts = resolveInboxStatusCounts(snapshot);
  const totalInboxEvents = totalInboxCount(inboxCounts);
  const visibleInboxEvents =
    inboxFilter === "all"
      ? snapshot.recentInbox
      : snapshot.recentInbox.filter((ev) => ev.status === inboxFilter);

  const timerSchedulePreview = buildValidatedTimerSchedule({
    kind: timerKind,
    dreamScheduleKind,
    minutesRaw: timerMinutes,
    timeOfDayRaw: timerTimeOfDay,
    timezoneRaw: timerTimezone,
    nowMs: 0,
  });

  const formatTimerScheduleError = (error: TimerScheduleValidationError): string => {
    switch (error) {
      case "invalid_minutes":
        return gt`Enter a positive whole number of minutes`;
      case "minutes_out_of_range":
        return gt`Enter a value between 1 and ${{ max: MAX_TIMER_MINUTES }} minutes`;
      case "invalid_time_of_day":
        return gt`Enter a valid 24-hour time in HH:MM format (00:00-23:59)`;
      case "invalid_timezone":
        return gt`Enter a valid IANA timezone (for example, America/New_York or UTC).`;
    }
  };

  const selectedAttentionModeMeta =
    ATTENTION_MODES.find((entry) => entry.value === attentionMode) ?? ATTENTION_MODES[1]!;

  const handleResetBreaker = async () => {
    if (!canResetBreaker) return;
    setResettingBreaker(true);
    const result = await resetCircuitBreaker({
      environmentId,
      input: { projectId },
    });
    setResettingBreaker(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: result.value.resumedDrain
          ? gt`Circuit breaker reset and inbox drain resumed`
          : gt`Circuit breaker counters reset`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to reset circuit breaker`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveMaxWakes = async () => {
    if (!config || !canUpdateConfig || parsedMaxWakes === null) return;
    setSavingMaxWakes(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        maxWakesPerHour: parsedMaxWakes,
      },
    });
    setSavingMaxWakes(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Circuit breaker limit saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save circuit breaker limit`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveReviewPolicy = async () => {
    if (!config || !canUpdateConfig || parsedMaxReviewRounds === null) return;
    setSavingReviewPolicy(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        reviewPolicy: {
          maxRounds: parsedMaxReviewRounds,
          escalateUnresolvedP1,
        },
      },
    });
    setSavingReviewPolicy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Review policy saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save review policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleResumeSuppression = async () => {
    if (!config || !canUpdateConfig) return;
    setResumingSuppression(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: {
          dndPausedUntil: null,
        },
      },
    });
    setResumingSuppression(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          attentionSuppression.pausedReason === "quiet_hours"
            ? gt`Quiet hours re-enabled`
            : gt`Do Not Disturb re-enabled`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to re-enable suppression`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveAttentionPolicy = async () => {
    if (
      !config ||
      !canUpdateConfig ||
      attentionPatch === null ||
      Object.keys(attentionPatch).length === 0
    ) {
      return;
    }
    setSavingAttention(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: attentionPatch,
      },
    });
    setSavingAttention(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Attention policy saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save attention policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveDreamConfig = async () => {
    if (!config || !canUpdateConfig || dreamDraftConfig === null) return;
    setSavingDreamConfig(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        ...(dreamConfigDirty ? { dreamConfig: dreamDraftConfig } : {}),
        ...(nightlyDirty ? { nightlyDreamTime: nightlyTimeDraft.trim() } : {}),
      },
    });
    setSavingDreamConfig(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Dreaming configuration saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save dreaming configuration`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleTriggerDream = async () => {
    if (!canTriggerDream) return;
    setTriggeringDream(true);
    const result = await triggerDream({
      environmentId,
      input: {
        projectId,
        reason: "Manual Dream trigger from Automation tab",
      },
    });
    setTriggeringDream(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          result.value.status === "running" ? gt`Dream started` : gt`Dream consolidation completed`,
        description:
          result.value.status === "running"
            ? gt`A dream worker is consolidating memory. Its run appears below.`
            : result.value.summary,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Dream consolidation failed`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleToggleDreamDiff = async (run: ProjectDreamRun) => {
    const isExpanded = expandedDreamIds.has(run.id);
    if (isExpanded) {
      setExpandedDreamIds((prev) => {
        const next = new Set(prev);
        next.delete(run.id);
        return next;
      });
      return;
    }

    setExpandedDreamIds((prev) => {
      const next = new Set(prev);
      next.add(run.id);
      return next;
    });

    const cached = dreamDiffsById.get(run.id);
    if (cached && !cached.loading && cached.error === null) {
      return;
    }

    setDreamDiffsById((prev) => {
      const next = new Map(prev);
      next.set(run.id, { loading: true, error: null, entries: [] });
      return next;
    });

    const uniquePaths = Array.from(new Set(run.revisions.map((rev) => rev.relPath)));
    const historyByPath = new Map<string, ReadonlyArray<ProjectMemoryRevision>>();
    let firstError: string | null = null;

    for (const relPath of uniquePaths) {
      const historyResult = await loadMemoryHistory({
        environmentId,
        input: { projectId, relPath, limit: 50 },
      });
      if (historyResult._tag === "Success") {
        historyByPath.set(relPath, historyResult.value.revisions);
      } else if (firstError === null) {
        firstError = formatEnvironmentQueryError(historyResult.cause, resolveMessage);
      }
    }

    const entries: Array<DreamRevisionDiffEntry> = run.revisions.map((rev) => {
      const resolution = resolveDreamRevisionDiff(historyByPath.get(rev.relPath), rev);
      if (resolution.status === "unavailable") {
        return {
          relPath: rev.relPath,
          revisionId: rev.revisionId,
          beforeRevision: rev.beforeRevision,
          afterRevision: rev.afterRevision,
          lines: [],
          unavailableReason: resolution.reason,
        };
      }
      return {
        relPath: rev.relPath,
        revisionId: rev.revisionId,
        beforeRevision: rev.beforeRevision,
        afterRevision: rev.afterRevision,
        lines: resolution.lines,
        unavailableReason: null,
      };
    });

    setDreamDiffsById((prev) => {
      const next = new Map(prev);
      next.set(run.id, {
        loading: false,
        error: entries.every((entry) => entry.unavailableReason !== null) ? firstError : null,
        entries,
      });
      return next;
    });
  };

  const handleConfirmRevertDream = async () => {
    if (!pendingRevertRun || !canRevertDream) return;
    const runId = pendingRevertRun.id;
    setRevertingDreamId(runId);
    const result = await revertDreamRun({
      environmentId,
      input: {
        projectId,
        dreamRunId: runId,
        reason: "Reverted from Automation Inspector UI",
      },
    });
    setRevertingDreamId(null);
    setPendingRevertRun(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Dream run reverted`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to revert dream run`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const closeTimerForm = () => {
    setTimerTitle("");
    setTimerPromptHint("");
    setTimerCancelKey("");
    setTimerTimezone("");
    setEditingTimer(null);
    setShowTimerForm(false);
  };

  const handleCreateTimer = async () => {
    if (editingTimer === null ? !canCreateTimer : !canUpdateTimer) return;
    const trimmedTitle = timerTitle.trim();
    if (!trimmedTitle) {
      toastManager.add({ type: "error", title: gt`Enter a timer title` });
      return;
    }

    const builtSchedule = buildValidatedTimerSchedule({
      kind: timerKind,
      dreamScheduleKind,
      minutesRaw: timerMinutes,
      timeOfDayRaw: timerTimeOfDay,
      timezoneRaw: timerTimezone,
    });
    if (!builtSchedule.ok) {
      toastManager.add({
        type: "error",
        title: formatTimerScheduleError(builtSchedule.error),
      });
      return;
    }

    const editedSchedule = editingTimer?.schedule;
    // Weekdays have no form field, and the minutes field rounds, so an edit keeps what it can't show.
    const schedule =
      builtSchedule.schedule.type === "fixed_time" &&
      editedSchedule?.type === "fixed_time" &&
      editedSchedule.weekdays !== undefined
        ? { ...builtSchedule.schedule, weekdays: editedSchedule.weekdays }
        : builtSchedule.schedule.type === "interval" &&
            editedSchedule?.type === "interval" &&
            timerMinutes === formatIntervalMinutes(editedSchedule.everyMs)
          ? editedSchedule
          : builtSchedule.schedule;
    const promptHint = timerPromptHint.trim();
    const cancelOnEventKey = timerCancelKey.trim();

    setCreatingTimer(true);
    const result =
      editingTimer === null
        ? await createTimer({
            environmentId,
            input: {
              projectId,
              kind: timerKind,
              title: trimmedTitle,
              promptHint,
              schedule,
              ...(cancelOnEventKey ? { cancelOnEventKey } : {}),
            },
          })
        : await updateTimer({
            environmentId,
            input: {
              projectId,
              timerId: editingTimer.id,
              title: trimmedTitle,
              promptHint,
              schedule,
              cancelOnEventKey: cancelOnEventKey || null,
            },
          });
    setCreatingTimer(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: editingTimer !== null ? gt`Timer updated` : gt`Timer scheduled`,
      });
      closeTimerForm();
    } else {
      toastManager.add({
        type: "error",
        title: editingTimer !== null ? gt`Failed to update timer` : gt`Failed to schedule timer`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleEditTimer = (timer: ProjectHubTimer) => {
    setEditingTimer(timer);
    setTimerKind(timer.kind);
    setTimerTitle(timer.title);
    setTimerPromptHint(timer.promptHint);
    setTimerCancelKey(timer.cancelOnEventKey ?? "");
    if (timer.schedule.type === "fixed_time") {
      setDreamScheduleKind("fixed_time");
      setTimerTimeOfDay(timer.schedule.timeOfDay);
      setTimerTimezone(timer.schedule.timezone ?? "");
    } else if (timer.schedule.type === "interval") {
      setDreamScheduleKind("interval");
      setTimerMinutes(formatIntervalMinutes(timer.schedule.everyMs));
    }
    setShowTimerForm(true);
  };

  const handleCancelTimer = async (timerId: string) => {
    if (!canCancelTimer) return;
    setBusyTimerId(timerId);
    const result = await cancelTimer({
      environmentId,
      input: { projectId, timerId },
    });
    setBusyTimerId(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Timer canceled` });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to cancel timer`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleResumeTimer = async (timerId: string) => {
    if (!canResumeTimer) return;
    setBusyTimerId(timerId);
    const result = await resumeTimer({
      environmentId,
      input: { projectId, timerId },
    });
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

  const handleToggleEventExpanded = (eventId: string) => {
    setExpandedEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) {
        next.delete(eventId);
      } else {
        next.add(eventId);
      }
      return next;
    });
  };

  const timerUsesFixedTime =
    timerKind === "fixed_time" || (timerKind === "dream" && dreamScheduleKind === "fixed_time");

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
          {/* Circuit Breaker Card */}
          <section
            aria-label={gt`Coordinator Circuit Breaker`}
            data-automation-section="circuit-breaker"
            className="flex flex-col justify-between gap-4 rounded-lg border border-border bg-card p-4"
          >
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {breakerTripped ? (
                    <ShieldAlertIcon className="size-4 text-destructive-foreground" />
                  ) : (
                    <ShieldCheckIcon className="size-4 text-muted-foreground" />
                  )}
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Coordinator Circuit Breaker</T>
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={breakerTripped ? "destructive" : "success"} size="sm">
                    {breakerTripped ? <T>Tripped (Paused)</T> : <T>Healthy</T>}
                  </Badge>
                  {breakerTripped && breaker.tripReason === "tight_loop" ? (
                    <Badge variant="warning" size="sm">
                      <T>Tight-loop guard</T>
                    </Badge>
                  ) : null}
                  {breakerTripped && breaker.tripReason === "consecutive_failures" ? (
                    <Badge variant="warning" size="sm">
                      <T>Consecutive failures</T>
                    </Badge>
                  ) : null}
                </div>
              </div>

              <p className="text-xs text-muted-foreground">
                <T>
                  Caps autonomous coordinator wakeups per rolling hour to prevent runaway loops.
                </T>
              </p>

              <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background p-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">
                    <T>Hourly wakeup budget</T>
                  </span>
                  <span className="font-mono font-medium tabular-nums text-foreground">
                    {breaker.wakesInWindow} / {breaker.maxWakesPerHour}
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-label={gt`Hourly wakeup usage`}
                  aria-valuenow={breaker.wakesInWindow}
                  aria-valuemin={0}
                  aria-valuemax={breaker.maxWakesPerHour}
                >
                  <div
                    className={
                      breakerTripped
                        ? "h-full rounded-full bg-destructive transition-[width]"
                        : wakeRatioPercent >= 75
                          ? "h-full rounded-full bg-warning transition-[width]"
                          : "h-full rounded-full bg-primary transition-[width]"
                    }
                    style={{ width: `${wakeRatioPercent}%` }}
                  />
                </div>
                {breakerTripped ? (
                  <CircuitBreakerTrippedNotice breaker={breaker} statusNowMs={breakerStatusNowMs} />
                ) : (
                  <p className="pt-1 text-xs text-muted-foreground">
                    <T>
                      <Var>{Math.max(0, breaker.maxWakesPerHour - breaker.wakesInWindow)}</Var>{" "}
                      autonomous wakes remaining in the current window.
                    </T>
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="automation-max-wakes-per-hour"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Max wakes per hour</T>
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id="automation-max-wakes-per-hour"
                    size="sm"
                    type="number"
                    min={MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR}
                    max={MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR}
                    value={maxWakesDraft}
                    disabled={!canUpdateConfig || config === null}
                    onChange={(event) => setMaxWakesDraft(event.target.value)}
                    aria-label={gt`Max wakes per hour`}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      savingMaxWakes ||
                      !canUpdateConfig ||
                      config === null ||
                      parsedMaxWakes === null ||
                      !maxWakesDirty
                    }
                    onClick={() => void handleSaveMaxWakes()}
                  >
                    {savingMaxWakes ? <T>Saving...</T> : <T>Save Limit</T>}
                  </Button>
                </div>
                {parsedMaxWakes === null ? (
                  <p className="text-xs text-destructive-foreground">
                    <T>
                      Enter a whole number between <Var>{MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR}</Var>{" "}
                      and <Var>{MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR}</Var>.
                    </T>
                  </p>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
              <span className="text-xs text-muted-foreground">
                {breakerTripped ? (
                  <T>Reset clears the window counter and drains pending inbox events.</T>
                ) : (
                  <T>Reset clears the rolling wakeup counter immediately.</T>
                )}
              </span>
              <Button
                size="sm"
                variant={breakerTripped ? "default" : "outline"}
                disabled={
                  resettingBreaker ||
                  !canResetBreaker ||
                  config === null ||
                  (!breakerTripped &&
                    breaker.wakesInWindow === 0 &&
                    (breaker.consecutiveFailures ?? 0) === 0 &&
                    (breaker.rapidWakesInWindow ?? 0) === 0)
                }
                onClick={() => void handleResetBreaker()}
              >
                <RotateCcwIcon />
                {resettingBreaker ? <T>Resetting...</T> : <T>Reset & Resume Now</T>}
              </Button>
            </div>
          </section>

          {/* Attention Policy Card */}
          <section
            aria-label={gt`Attention Policy`}
            data-automation-section="attention-policy"
            className="flex flex-col justify-between gap-4 rounded-lg border border-border bg-card p-4"
          >
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BellIcon className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Attention Policy</T>
                  </h2>
                </div>
                {attentionSuppression.paused ? (
                  <div className="flex items-center gap-1.5">
                    <Badge variant="info" size="sm">
                      <T>Paused for session</T>
                    </Badge>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={resumingSuppression || !canUpdateConfig || config === null}
                      onClick={() => void handleResumeSuppression()}
                    >
                      {attentionSuppression.pausedReason === "quiet_hours" ? (
                        <T>Re-enable Quiet Hours</T>
                      ) : (
                        <T>Re-enable DND</T>
                      )}
                    </Button>
                  </div>
                ) : attentionSuppression.suppressed ? (
                  <Badge variant="warning" size="sm">
                    {attentionSuppression.activeReason === "quiet_hours" ? (
                      <T>Quiet hours active</T>
                    ) : (
                      <T>DND active</T>
                    )}
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="automation-attention-mode"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Notification Mode</T>
                </label>
                <Select
                  value={attentionMode}
                  onValueChange={(value) => {
                    if (value === "quiet" || value === "balanced" || value === "active") {
                      setAttentionMode(value);
                    }
                  }}
                  disabled={!canUpdateConfig || config === null}
                >
                  <SelectTrigger
                    id="automation-attention-mode"
                    size="sm"
                    aria-label={gt`Attention mode`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {ATTENTION_MODES.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {resolveMessage(entry.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {resolveMessage(selectedAttentionModeMeta.description)}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="automation-digest-interval"
                    className="text-xs font-medium text-foreground"
                  >
                    <T>Digest interval (minutes)</T>
                  </label>
                  <Input
                    id="automation-digest-interval"
                    size="sm"
                    type="number"
                    min={1}
                    max={MAX_ATTENTION_WINDOW_MINUTES}
                    value={digestIntervalDraft}
                    disabled={!canUpdateConfig || config === null}
                    onChange={(event) => setDigestIntervalDraft(event.target.value)}
                    aria-label={gt`Digest interval minutes`}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="automation-dedupe-window"
                    className="text-xs font-medium text-foreground"
                  >
                    <T>Dedupe window (minutes)</T>
                  </label>
                  <Input
                    id="automation-dedupe-window"
                    size="sm"
                    type="number"
                    min={1}
                    max={MAX_ATTENTION_WINDOW_MINUTES}
                    value={dedupeWindowDraft}
                    disabled={!canUpdateConfig || config === null}
                    onChange={(event) => setDedupeWindowDraft(event.target.value)}
                    aria-label={gt`Dedupe window minutes`}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background p-3">
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium text-foreground">
                    <T>Do Not Disturb</T>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {attentionSuppression.paused && attentionSuppression.pausedUntil ? (
                      <T>
                        Paused for this session until{" "}
                        <Var>
                          {formatHubTimestamp(attentionSuppression.pausedUntil, resolveMessage)}
                        </Var>
                        .
                      </T>
                    ) : (
                      <T>Defer non-urgent alerts until turned off or paused on visit.</T>
                    )}
                  </span>
                </div>
                <Switch
                  checked={dndEnabled}
                  disabled={!canUpdateConfig || config === null}
                  onCheckedChange={(checked) => setDndEnabled(Boolean(checked))}
                  aria-label={gt`Do Not Disturb`}
                />
              </div>

              <div className="flex flex-col gap-2.5 rounded-md border border-border/70 bg-background p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Quiet hours</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <T>Defer non-urgent alerts until quiet hours end.</T>
                    </span>
                  </div>
                  <Switch
                    checked={quietHoursEnabled}
                    disabled={!canUpdateConfig || config === null}
                    onCheckedChange={(checked) => setQuietHoursEnabled(Boolean(checked))}
                    aria-label={gt`Enable quiet hours`}
                  />
                </div>

                {quietHoursEnabled ? (
                  <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-3">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs text-muted-foreground">
                        <T>Start hour</T>
                      </span>
                      <Select
                        value={String(quietStartHour)}
                        onValueChange={(value) => {
                          if (value !== null) setQuietStartHour(Number.parseInt(value, 10));
                        }}
                        disabled={!canUpdateConfig || config === null}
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
                        disabled={!canUpdateConfig || config === null}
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
                        disabled={!canUpdateConfig || config === null}
                        onChange={(event) => setQuietTimezoneDraft(event.target.value)}
                        placeholder={snapshot.serverTimeZone ?? gt`Server local`}
                        aria-label={gt`Quiet hours timezone`}
                      />
                    </div>
                  </div>
                ) : null}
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
              </div>
            </div>

            <div className="flex justify-end border-t border-border/60 pt-3">
              <Button
                size="sm"
                disabled={
                  !attentionDirty ||
                  !attentionValid ||
                  savingAttention ||
                  !canUpdateConfig ||
                  config === null
                }
                onClick={() => void handleSaveAttentionPolicy()}
              >
                {savingAttention ? <T>Saving...</T> : <T>Save Attention Policy</T>}
              </Button>
            </div>
          </section>
        </div>

        {/* Review Policy Card */}
        <section
          aria-label={gt`Review Policy`}
          data-automation-section="review-policy"
          className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <ShieldCheckIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">
                  <T>Review Policy</T>
                </h2>
                <Badge variant="outline" size="sm">
                  {gt({
                    context: "review policy max rounds badge",
                  })`Max ${{ max: serverReviewPolicy.maxRounds }}`}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Caps automated review rounds per task or PR and marks the final round for blocker
                  verification only.
                </T>
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="automation-max-review-rounds"
                className="text-xs font-medium text-foreground"
              >
                <T>Max review rounds</T>
              </label>
              <Input
                id="automation-max-review-rounds"
                size="sm"
                type="number"
                min={1}
                max={MAX_PROJECT_HUB_REVIEW_ROUNDS}
                value={maxReviewRoundsDraft}
                disabled={!canUpdateConfig || config === null}
                onChange={(event) => setMaxReviewRoundsDraft(event.target.value)}
                aria-label={gt`Max review rounds`}
              />
              {parsedMaxReviewRounds === null ? (
                <p className="text-xs text-destructive-foreground">
                  <T>
                    Enter a whole number between 1 and <Var>{MAX_PROJECT_HUB_REVIEW_ROUNDS}</Var>.
                  </T>
                </p>
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-background/50 px-3 py-2">
              <div className="flex flex-col gap-0.5">
                <label
                  htmlFor="automation-escalate-unresolved-p1"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Escalate unresolved P1</T>
                </label>
                <span className="text-xs text-muted-foreground">
                  <T>Send an attention Outbox alert if P0/P1 blockers remain at the cap.</T>
                </span>
              </div>
              <Switch
                id="automation-escalate-unresolved-p1"
                checked={escalateUnresolvedP1}
                disabled={!canUpdateConfig || config === null}
                onCheckedChange={(checked) => setEscalateUnresolvedP1(checked)}
                aria-label={gt`Escalate unresolved P1`}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
            <Button
              size="sm"
              disabled={
                !reviewPolicyDirty ||
                parsedMaxReviewRounds === null ||
                savingReviewPolicy ||
                !canUpdateConfig ||
                config === null
              }
              onClick={() => void handleSaveReviewPolicy()}
            >
              {savingReviewPolicy ? <T>Saving...</T> : <T>Save Review Policy</T>}
            </Button>
          </div>
        </section>

        {/* Dreaming Config & History Section */}
        <section
          aria-label={gt`Dreaming Consolidation`}
          data-automation-section="dreaming"
          className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <MoonIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">
                  <T>Dreaming Consolidation</T>
                </h2>
                <Badge variant={serverDream.enabled ? "success" : "secondary"} size="sm">
                  {serverDream.enabled ? <T>Enabled</T> : <T>Manual only</T>}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Distills recent episodic notes, completed tasks, and artifacts into compact
                  project memory during idle windows.
                </T>
              </p>
            </div>

            <Button
              size="sm"
              variant="outline"
              disabled={triggeringDream || !canTriggerDream || config === null}
              onClick={() => void handleTriggerDream()}
            >
              {triggeringDream ? <Spinner size="xs" /> : <PlayIcon />}
              {triggeringDream ? <T>Dreaming...</T> : <T>Dream Now</T>}
            </Button>
          </div>

          <div className="flex flex-col gap-3 rounded-md border border-border/70 bg-background p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Automatic dreaming</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  <T>
                    Run consolidation when the project is idle and enough events have accumulated,
                    and once a night at the time below.
                  </T>
                </span>
              </div>
              <Switch
                checked={dreamEnabled}
                disabled={!canUpdateConfig || config === null}
                onCheckedChange={(checked) => setDreamEnabled(Boolean(checked))}
                aria-label={gt`Enable automatic dreaming`}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Nightly dream</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  {nightlyDreamTimer?.enabled && nightlyDreamTimer.nextFireAt ? (
                    <T>
                      Consolidates once a day. Next:{" "}
                      <Var>{formatHubTimestamp(nightlyDreamTimer.nextFireAt, resolveMessage)}</Var>
                    </T>
                  ) : (
                    <T>Off. Turn on automatic dreaming to consolidate once a day at this time.</T>
                  )}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  size="sm"
                  className="w-20"
                  value={nightlyTimeDraft}
                  disabled={!canUpdateConfig || config === null}
                  onChange={(event) => setNightlyTimeDraft(event.target.value)}
                  placeholder={gt`HH:MM`}
                  aria-label={gt`Nightly dream time of day`}
                  aria-invalid={!nightlyTimeValid}
                />
                {nightlyTimeZone ? (
                  <span className="text-xs text-muted-foreground">{nightlyTimeZone}</span>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Consolidation model (optional)</T>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {dreamPickerSelection && dreamModelOptionsByInstance ? (
                    <>
                      <ProviderModelPicker
                        environmentId={environmentId}
                        workspaceCwd={workspaceRoot ?? null}
                        activeInstanceId={dreamPickerSelection.instanceId}
                        model={dreamPickerSelection.model}
                        lockedProvider={null}
                        instanceEntries={providerEntries}
                        modelOptionsByInstance={dreamModelOptionsByInstance}
                        isComposerOwned={false}
                        disabled={!canUpdateConfig || config === null}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        triggerAriaLabel={gt`Dream consolidation model`}
                        {...(dreamModelSelection === null
                          ? {
                              triggerLabel:
                                inheritedCoordinatorModelLabel !== null
                                  ? gt`Inherit Coordinator model (${{ model: inheritedCoordinatorModelLabel }})`
                                  : gt({ context: "dream model unset" })`Deterministic (no LLM)`,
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
                            dreamModelSelection,
                            instanceId,
                            model,
                          );
                          setDreamModelSelection(nextSelection);
                        }}
                      />
                      {dreamModelSelection !== null && dreamActiveProviderEntry !== null ? (
                        <TraitsPicker
                          provider={dreamActiveProviderEntry.driverKind}
                          instanceId={dreamModelSelection.instanceId}
                          models={dreamActiveProviderEntry.models}
                          model={dreamModelSelection.model}
                          modelOptions={dreamModelSelection.options ?? []}
                          allowPromptInjectedEffort={false}
                          disabled={!canUpdateConfig || config === null}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          onModelOptionsChange={(options) =>
                            setDreamModelSelection(
                              createModelSelection(
                                dreamModelSelection.instanceId,
                                dreamModelSelection.model,
                                options,
                              ),
                            )
                          }
                        />
                      ) : null}
                      {dreamModelSelection !== null ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={!canUpdateConfig || config === null}
                          aria-label={gt`Clear dream consolidation model`}
                          onClick={() => setDreamModelSelection(null)}
                        >
                          <RotateCcwIcon />
                          <T context="clear model override">Clear</T>
                        </Button>
                      ) : null}
                    </>
                  ) : inheritedCoordinatorModelLabel !== null ? (
                    <span className="text-xs text-muted-foreground">
                      <T>
                        Inherit Coordinator model (<Var>{inheritedCoordinatorModelLabel}</Var>)
                      </T>
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      <T>Deterministic (no LLM)</T>
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor="automation-dream-idle-minutes"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Idle window (minutes)</T>
                </label>
                <Input
                  id="automation-dream-idle-minutes"
                  size="sm"
                  type="number"
                  min={1}
                  max={MAX_ATTENTION_WINDOW_MINUTES}
                  value={dreamIdleDraft}
                  disabled={!canUpdateConfig || config === null}
                  onChange={(event) => setDreamIdleDraft(event.target.value)}
                  aria-label={gt`Dream idle minutes`}
                />
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor="automation-dream-min-events"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Minimum completed events</T>
                </label>
                <Input
                  id="automation-dream-min-events"
                  size="sm"
                  type="number"
                  min={1}
                  max={10000}
                  value={dreamMinEventsDraft}
                  disabled={!canUpdateConfig || config === null}
                  onChange={(event) => setDreamMinEventsDraft(event.target.value)}
                  aria-label={gt`Dream minimum events`}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {serverDream.lastDreamAt ? (
                    <T>
                      Last dream run:{" "}
                      <Var>{formatHubTimestamp(serverDream.lastDreamAt, resolveMessage)}</Var>
                    </T>
                  ) : (
                    <T>No dream runs recorded yet.</T>
                  )}
                </span>
                {snapshot.recentDreamRuns[0]?.diagnostics &&
                snapshot.recentDreamRuns[0].diagnostics.codeDriftCount > 0 ? (
                  <Badge variant="warning" size="sm">
                    {gt`${plural(
                      { count: snapshot.recentDreamRuns[0].diagnostics.codeDriftCount },
                      {
                        one: part`${{ count: snapshot.recentDreamRuns[0].diagnostics.codeDriftCount }} stale path`,
                        other: part`${{ count: snapshot.recentDreamRuns[0].diagnostics.codeDriftCount }} stale paths`,
                      },
                    )}`}
                  </Badge>
                ) : null}
                {snapshot.recentDreamRuns[0]?.status === "failed" &&
                snapshot.recentDreamRuns[0].diagnostics?.error ? (
                  <Badge variant="error" size="sm">
                    {formatDreamErrorCategory(
                      snapshot.recentDreamRuns[0].diagnostics.error.category,
                      resolveMessage,
                    )}
                  </Badge>
                ) : null}
              </div>
              <Button
                size="sm"
                disabled={
                  !dreamDirty ||
                  !dreamValid ||
                  savingDreamConfig ||
                  !canUpdateConfig ||
                  config === null
                }
                onClick={() => void handleSaveDreamConfig()}
              >
                {savingDreamConfig ? <T>Saving...</T> : <T>Save Dream Config</T>}
              </Button>
            </div>
          </div>

          {/* Recent Dream Runs Log */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Recent Dream Runs</T>
              </h3>
              <Badge variant="secondary" size="sm">
                {snapshot.recentDreamRuns.length}
              </Badge>
            </div>

            {snapshot.recentDreamRuns.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                <T>No dream runs yet. Click Dream Now to consolidate project memory.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {snapshot.recentDreamRuns.map((run) => {
                  const isExpanded = expandedDreamIds.has(run.id);
                  const diffState = dreamDiffsById.get(run.id);
                  const diagnostics = run.diagnostics;
                  const canRevertRun =
                    (run.status === "completed" || run.status === "partial") &&
                    (run.revisions.length > 0 || run.changedPaths.length > 0);
                  return (
                    <div
                      key={run.id}
                      data-dream-run-id={run.id}
                      className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={dreamRunStatusBadgeVariant(run.status)} size="sm">
                              {run.status === "partial"
                                ? gt({ context: "dream run status" })`Partial`
                                : run.status}
                            </Badge>
                            <Badge variant="outline" size="sm">
                              {run.trigger}
                            </Badge>
                            {run.modelSelection ? (
                              <Badge variant="secondary" size="sm">
                                {run.modelSelection.model}
                              </Badge>
                            ) : null}
                            {diagnostics && diagnostics.codeDriftCount > 0 ? (
                              <Badge variant="warning" size="sm">
                                {gt`${plural(
                                  { count: diagnostics.codeDriftCount },
                                  {
                                    one: part`${{ count: diagnostics.codeDriftCount }} stale path`,
                                    other: part`${{ count: diagnostics.codeDriftCount }} stale paths`,
                                  },
                                )}`}
                              </Badge>
                            ) : null}
                            {diagnostics && diagnostics.weeklyRollupPaths.length > 0 ? (
                              <Badge variant="outline" size="sm">
                                {gt`${plural(
                                  { count: diagnostics.weeklyRollupPaths.length },
                                  {
                                    one: part`${{ count: diagnostics.weeklyRollupPaths.length }} weekly rollup`,
                                    other: part`${{ count: diagnostics.weeklyRollupPaths.length }} weekly rollups`,
                                  },
                                )}`}
                              </Badge>
                            ) : null}
                            {diagnostics?.remainingInputCount ? (
                              <Badge variant="outline" size="sm">
                                {gt`${plural(
                                  { count: diagnostics.remainingInputCount },
                                  {
                                    one: part`${{ count: diagnostics.remainingInputCount }} item left`,
                                    other: part`${{ count: diagnostics.remainingInputCount }} items left`,
                                  },
                                )}`}
                              </Badge>
                            ) : null}
                            {diagnostics?.staleRequestIds &&
                            diagnostics.staleRequestIds.length > 0 ? (
                              <Badge variant="warning" size="sm">
                                {gt`Still wanted? ${{ ids: diagnostics.staleRequestIds.join(", ") }}`}
                              </Badge>
                            ) : null}
                            {diagnostics && diagnostics.proposedTaskCount > 0 ? (
                              <Badge variant="secondary" size="sm">
                                {gt`${plural(
                                  { count: diagnostics.proposedTaskCount },
                                  {
                                    one: part`${{ count: diagnostics.proposedTaskCount }} proposed task`,
                                    other: part`${{ count: diagnostics.proposedTaskCount }} proposed tasks`,
                                  },
                                )}`}
                              </Badge>
                            ) : null}
                            <span className="text-xs text-muted-foreground">
                              {formatHubTimestamp(run.startedAt, resolveMessage)}
                            </span>
                            {run.revertedAt ? (
                              <span className="text-xs text-muted-foreground">
                                <T>
                                  Reverted{" "}
                                  <Var>{formatHubTimestamp(run.revertedAt, resolveMessage)}</Var>
                                </T>
                              </span>
                            ) : null}
                          </div>
                          {run.summary ? (
                            <p className="text-xs text-foreground">{run.summary}</p>
                          ) : null}
                          {run.errorMessage ? (
                            <p className="text-xs text-destructive-foreground">
                              {run.errorMessage}
                            </p>
                          ) : null}
                          {diagnostics?.error ? (
                            <div
                              data-dream-error-diagnostic={diagnostics.error.category}
                              data-dream-error-stage={diagnostics.error.stage}
                              className="flex flex-col gap-1 rounded border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="error" size="sm">
                                  {formatDreamErrorCategory(
                                    diagnostics.error.category,
                                    resolveMessage,
                                  )}
                                </Badge>
                                <Badge variant="outline" size="sm">
                                  {formatDreamErrorStage(diagnostics.error.stage, resolveMessage)}
                                </Badge>
                                {diagnostics.error.provider ? (
                                  <span className="font-mono text-2xs text-muted-foreground">
                                    {diagnostics.error.model
                                      ? `${diagnostics.error.provider}/${diagnostics.error.model}`
                                      : diagnostics.error.provider}
                                  </span>
                                ) : null}
                              </div>
                              <p className="text-xs text-foreground">
                                {formatDreamErrorHint(diagnostics.error, resolveMessage)}
                              </p>
                            </div>
                          ) : null}
                          {run.changedPaths.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1 pt-0.5">
                              {run.changedPaths.map((relPath) => (
                                <Badge key={relPath} variant="outline" size="sm">
                                  {relPath}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                          {diagnostics && diagnostics.codeDriftPaths.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1 pt-0.5">
                              <span className="text-xs font-medium text-warning-foreground">
                                <T>Stale paths:</T>
                              </span>
                              {diagnostics.codeDriftPaths.map((stalePath) => (
                                <Badge key={stalePath} variant="warning" size="sm">
                                  {stalePath}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {run.threadId ? (
                            <Button
                              size="xs"
                              variant="outline"
                              render={
                                <Link
                                  to="/$environmentId/$threadId"
                                  params={{ environmentId, threadId: run.threadId }}
                                />
                              }
                            >
                              <MessageSquareIcon />
                              <T>Transcript</T>
                            </Button>
                          ) : null}
                          {run.revisions.length > 0 ? (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => void handleToggleDreamDiff(run)}
                            >
                              {isExpanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
                              {isExpanded ? <T>Hide Diff</T> : <T>Inspect Diff</T>}
                            </Button>
                          ) : null}
                          {canRevertRun ? (
                            <Button
                              size="xs"
                              variant="ghost-destructive"
                              disabled={!canRevertDream || revertingDreamId === run.id}
                              onClick={() => setPendingRevertRun(run)}
                            >
                              <RotateCcwIcon />
                              <T>Revert</T>
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {isExpanded ? (
                        <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
                          {diffState === undefined || diffState.loading ? (
                            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                              <Spinner size="xs" />
                              <T>Loading revision diffs...</T>
                            </div>
                          ) : diffState.error ? (
                            <p className="text-xs text-destructive-foreground">{diffState.error}</p>
                          ) : (
                            diffState.entries.map((entry) => (
                              <div
                                key={`${entry.relPath}:${entry.revisionId}`}
                                className="flex flex-col gap-1 rounded border border-border/70 bg-card/60 p-2.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-mono text-xs font-medium text-foreground">
                                    {entry.relPath}
                                  </span>
                                  <Badge variant="outline" size="sm">
                                    {entry.beforeRevision !== null
                                      ? `r${entry.beforeRevision} → r${entry.afterRevision}`
                                      : `r${entry.afterRevision}`}
                                  </Badge>
                                </div>
                                {entry.unavailableReason === "missing_before" ||
                                entry.unavailableReason === "missing_after" ? (
                                  <p className="text-xs text-muted-foreground">
                                    <T>
                                      Diff unavailable (historical revision outside fetched window).
                                    </T>
                                  </p>
                                ) : entry.unavailableReason !== null ? (
                                  <p className="text-xs text-muted-foreground">
                                    <T>Revision snapshot unavailable for diff preview.</T>
                                  </p>
                                ) : entry.lines.length === 0 ? (
                                  <p className="text-xs text-muted-foreground">
                                    <T>No textual changes.</T>
                                  </p>
                                ) : (
                                  <pre className="max-h-56 overflow-auto rounded bg-background p-2 font-mono text-2xs leading-relaxed">
                                    {entry.lines.map((line) => (
                                      <div
                                        key={line.id}
                                        className={
                                          line.kind === "added"
                                            ? "bg-success/12 text-foreground"
                                            : line.kind === "removed"
                                              ? "bg-destructive/12 text-destructive-foreground"
                                              : "text-muted-foreground"
                                        }
                                      >
                                        {line.kind === "added"
                                          ? `+ ${line.text}`
                                          : line.kind === "removed"
                                            ? `- ${line.text}`
                                            : `  ${line.text}`}
                                      </div>
                                    ))}
                                  </pre>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Timers & Follow-Ups Manager */}
        <section
          aria-label={gt`Timers & Follow-Ups`}
          data-automation-section="timers"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <ClockIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Timers & Follow-Ups</T>
              </h2>
              <Badge variant="info" size="sm">
                <T>
                  <Var>{activeTimersCount}</Var> active
                </T>
              </Badge>
              {pausedTimersCount > 0 ? (
                <Badge variant="secondary" size="sm">
                  <T>
                    <Var>{pausedTimersCount}</Var> paused
                  </T>
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {TIMER_STATUS_FILTERS.map((filter) => (
                <Button
                  key={filter.value}
                  size="micro"
                  variant={timerFilter === filter.value ? "secondary" : "ghost"}
                  onClick={() => setTimerFilter(filter.value)}
                >
                  {resolveMessage(filter.label)}
                </Button>
              ))}
              <Button
                size="xs"
                variant="outline"
                disabled={!canCreateTimer || config === null}
                onClick={() => (showTimerForm ? closeTimerForm() : setShowTimerForm(true))}
              >
                <PlusIcon />
                {showTimerForm ? <T>Close</T> : <T>New Timer</T>}
              </Button>
            </div>
          </div>

          {showTimerForm ? (
            <div className="flex flex-col gap-2.5 rounded-md border border-border bg-background p-3.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Select
                  value={timerKind}
                  disabled={editingTimer !== null}
                  onValueChange={(value) => {
                    if (
                      value === "followup" ||
                      value === "interval" ||
                      value === "fixed_time" ||
                      value === "dream"
                    ) {
                      setTimerKind(value);
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Timer kind`}>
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
                    <SelectItem value="dream">
                      <T>Scheduled Dream</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>

                {timerKind === "dream" ? (
                  <Select
                    value={dreamScheduleKind}
                    onValueChange={(value) => {
                      if (value === "interval" || value === "fixed_time") {
                        setDreamScheduleKind(value);
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Dream schedule type`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="interval">
                        <T>Repeating Interval</T>
                      </SelectItem>
                      <SelectItem value="fixed_time">
                        <T>Daily Fixed Time</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                ) : null}

                {timerUsesFixedTime ? (
                  <>
                    <Input
                      size="sm"
                      value={timerTimeOfDay}
                      onChange={(event) => setTimerTimeOfDay(event.target.value)}
                      placeholder={gt`HH:MM (e.g. 09:00)`}
                      aria-label={gt`Timer time of day`}
                    />
                    <Input
                      size="sm"
                      value={timerTimezone}
                      onChange={(event) => setTimerTimezone(event.target.value)}
                      placeholder={
                        serverAttention.quietHours?.timezone ??
                        snapshot.serverTimeZone ??
                        gt`Server local`
                      }
                      aria-label={gt`Timer timezone`}
                    />
                  </>
                ) : (
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={MAX_TIMER_MINUTES}
                    value={timerMinutes}
                    onChange={(event) => setTimerMinutes(event.target.value)}
                    placeholder={
                      timerKind === "followup" ? gt`Delay (minutes)` : gt`Every (minutes)`
                    }
                    aria-label={gt`Timer minutes`}
                  />
                )}
              </div>
              {!timerSchedulePreview.ok ? (
                <p className="text-xs text-destructive-foreground">
                  {formatTimerScheduleError(timerSchedulePreview.error)}
                </p>
              ) : null}

              <Input
                size="sm"
                value={timerTitle}
                onChange={(event) => setTimerTitle(event.target.value)}
                placeholder={gt`Timer title (e.g. Check CI status)`}
                aria-label={gt`Timer title`}
              />
              <Textarea
                rows={2}
                size="sm"
                value={timerPromptHint}
                onChange={(event) => setTimerPromptHint(event.target.value)}
                placeholder={gt`Prompt hint for the coordinator when this timer fires...`}
                aria-label={gt`Timer prompt hint`}
              />
              <Input
                size="sm"
                value={timerCancelKey}
                onChange={(event) => setTimerCancelKey(event.target.value)}
                placeholder={gt`Optional cancel-on-event key`}
                aria-label={gt`Timer cancel key`}
              />
              <div className="flex justify-end gap-2">
                <Button size="xs" variant="ghost" onClick={closeTimerForm}>
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
                  disabled={
                    creatingTimer ||
                    !timerTitle.trim() ||
                    (editingTimer === null ? !canCreateTimer : !canUpdateTimer)
                  }
                  onClick={() => void handleCreateTimer()}
                >
                  {creatingTimer ? (
                    <T>Scheduling...</T>
                  ) : editingTimer !== null ? (
                    <T>Save Timer</T>
                  ) : (
                    <T>Schedule Timer</T>
                  )}
                </Button>
              </div>
            </div>
          ) : null}

          {visibleTimers.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {listedTimers.length === 0 ? (
                <T>No timers configured. Schedule a follow-up, interval check, or dream run.</T>
              ) : (
                <T>No timers match this filter.</T>
              )}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {visibleTimers.map((timer) => {
                const status = projectHubTimerStatus(timer);
                return (
                  <div
                    key={timer.id}
                    data-timer-id={timer.id}
                    data-timer-status={status}
                    className="flex items-start justify-between gap-2 rounded-md border border-border/70 bg-background p-3"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={timer.enabled ? "info" : "secondary"} size="sm">
                          {timer.kind}
                        </Badge>
                        <Badge variant={timer.enabled ? "success" : "outline"} size="sm">
                          {status === "active" ? (
                            <T>Active</T>
                          ) : status === "paused" ? (
                            <T>Paused</T>
                          ) : status === "fired" ? (
                            <T>Fired</T>
                          ) : (
                            <T>Canceled</T>
                          )}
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
                        {timer.lastFiredAt ? (
                          <span>
                            <T>
                              Last fired:{" "}
                              <Var>{formatHubTimestamp(timer.lastFiredAt, resolveMessage)}</Var>
                            </T>
                          </span>
                        ) : null}
                        {timer.cancelOnEventKey ? (
                          <Badge variant="outline" size="sm">
                            <T>
                              cancel on: <Var>{timer.cancelOnEventKey}</Var>
                            </T>
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                    {status === "active" ? (
                      <div className="flex items-center gap-0.5">
                        {timer.kind === "dream" && timer.schedule.type !== "once" ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Edit timer ${{ title: timer.title }}`}
                            disabled={!canUpdateTimer}
                            onClick={() => handleEditTimer(timer)}
                          >
                            <PencilIcon />
                          </Button>
                        ) : null}
                        <Button
                          size="icon-xs"
                          variant="ghost-destructive"
                          aria-label={gt`Cancel timer ${{ title: timer.title }}`}
                          disabled={busyTimerId === timer.id || !canCancelTimer}
                          onClick={() => void handleCancelTimer(timer.id)}
                        >
                          <Trash2Icon />
                        </Button>
                      </div>
                    ) : status === "paused" ? (
                      <div className="flex items-center gap-0.5">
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
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Event Inbox Inspector */}
        <section
          aria-label={gt`Event Inbox Inspector`}
          data-automation-section="inbox"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <InboxIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Event Inbox Inspector</T>
              </h2>
              <Badge variant="secondary" size="sm">
                {totalInboxEvents}
              </Badge>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {INBOX_STATUS_FILTERS.map((filter) => {
                const count = filter.value === "all" ? totalInboxEvents : inboxCounts[filter.value];
                return (
                  <Button
                    key={filter.value}
                    size="micro"
                    variant={inboxFilter === filter.value ? "secondary" : "ghost"}
                    onClick={() => setInboxFilter(filter.value)}
                  >
                    {resolveMessage(filter.label)} ({count})
                  </Button>
                );
              })}
            </div>
          </div>

          {visibleInboxEvents.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {totalInboxEvents === 0 ? (
                <T>No inbox events recorded yet.</T>
              ) : inboxFilter !== "all" && inboxCounts[inboxFilter] > 0 ? (
                <T>Events with this status are outside the recent snapshot window.</T>
              ) : (
                <T>No inbox events match this status filter.</T>
              )}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {visibleInboxEvents.map((event) => {
                const isExpanded = expandedEventIds.has(event.id);
                return (
                  <div
                    key={event.id}
                    data-inbox-event-id={event.id}
                    className="flex flex-col gap-2 rounded-md border border-border/70 bg-background px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <Badge variant={inboxStatusBadgeVariant(event.status)} size="sm">
                          {event.status}
                        </Badge>
                        <span className="font-mono text-xs font-medium text-foreground">
                          {event.kind}
                        </span>
                        <Badge variant="outline" size="sm">
                          {event.sourceId
                            ? `${event.sourceType}:${event.sourceId}`
                            : event.sourceType}
                        </Badge>
                        <Badge variant="secondary" size="sm">
                          {`P${event.priority}`}
                        </Badge>
                        {event.coalescedIntoBatchId ? (
                          <Badge variant="info" size="sm" title={event.coalescedIntoBatchId}>
                            {`batch:${event.coalescedIntoBatchId.slice(0, 8)}`}
                          </Badge>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-xs text-muted-foreground">
                          {formatHubTimestamp(event.createdAt, resolveMessage)}
                        </span>
                        <Button
                          size="micro"
                          variant="ghost"
                          onClick={() => handleToggleEventExpanded(event.id)}
                        >
                          {isExpanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
                          <T>Details</T>
                        </Button>
                      </div>
                    </div>

                    {isExpanded ? (
                      <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2 text-xs">
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                          {event.coalescedIntoBatchId ? (
                            <span>
                              <T>
                                Batch ID:{" "}
                                <Var>
                                  <code className="font-mono text-foreground">
                                    {event.coalescedIntoBatchId}
                                  </code>
                                </Var>
                              </T>
                            </span>
                          ) : null}
                          {event.coordinatorRunId ? (
                            <span>
                              <T>
                                Coordinator run:{" "}
                                <Var>
                                  <code className="font-mono text-foreground">
                                    {event.coordinatorRunId}
                                  </code>
                                </Var>
                              </T>
                            </span>
                          ) : null}
                          {event.dedupeKey ? (
                            <span>
                              <T>
                                Dedupe key:{" "}
                                <Var>
                                  <code className="font-mono text-foreground">
                                    {event.dedupeKey}
                                  </code>
                                </Var>
                              </T>
                            </span>
                          ) : null}
                          {event.processedAt ? (
                            <span>
                              <T>
                                Processed:{" "}
                                <Var>{formatHubTimestamp(event.processedAt, resolveMessage)}</Var>
                              </T>
                            </span>
                          ) : null}
                        </div>
                        <pre className="max-h-48 overflow-auto rounded bg-muted/50 p-2 font-mono text-2xs text-foreground">
                          {formatInboxPayloadPreview(event.payload)}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Revert Dream Run Confirmation Dialog */}
      <AlertDialog
        open={pendingRevertRun !== null}
        onOpenChange={(open) => {
          if (!open && revertingDreamId === null) {
            setPendingRevertRun(null);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Revert Dream Run?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRevertRun ? (
                <T>
                  This will restore memory files modified by this dream run (
                  <Var>{pendingRevertRun.changedPaths.join(", ") || pendingRevertRun.id}</Var>) to
                  their pre-dream revisions.
                </T>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="ghost" disabled={revertingDreamId !== null}>
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button
              variant="destructive"
              disabled={revertingDreamId !== null}
              onClick={() => void handleConfirmRevertDream()}
            >
              {revertingDreamId !== null ? <T>Reverting...</T> : <T>Revert Dream Run</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </ScrollArea>
  );
}
