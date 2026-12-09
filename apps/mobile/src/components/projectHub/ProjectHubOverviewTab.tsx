import { useAtomValue } from "@effect/atom-react";
import {
  buildOutboxSnapshotSignature,
  compareOutboxMessagesDesc,
  isLongOutboxBody,
  isProjectHubOutboxFilterTruncated,
  matchesProjectHubOutboxFilter,
  mergePagedOutboxMessages,
  openOutboxQuestions,
  overlayLocalOutboxUpdates,
  PROJECT_HUB_OUTBOX_PAGE_LIMIT,
  refreshPagedOutboxWindow,
  resolveProjectHubOutboxCounts,
  type OutboxCustomReplyDraft,
  type ProjectHubOutboxFilter,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import { bucketProjectHubThreads } from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  computeNextAttentionTransitionMs,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  evaluateAttentionSuppression,
  isValidIanaTimezone,
  MAX_PROJECT_HUB_REVIEW_ROUNDS,
  type EnvironmentId,
  type ModelSelection,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicy,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCatchUpBrief,
  type ProjectHubReviewPolicyPatch,
  type ProjectHubSnapshot,
  type ProjectId,
  type ProjectOutboxMessage,
  type ProviderOptionSelection,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderIcon } from "../ProviderIcon";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { SelectionRow } from "../ui/SelectionRow";
import { Sheet } from "../ui/Sheet";
import { ThemedSwitch } from "../ui/ThemedSwitch";
import { OutboxQuestionChoices } from "./OutboxQuestion";
import { ProjectHubAutomationsSection } from "./ProjectHubAutomationsSection";
import type { ProjectHubBoardStatusFilter } from "./projectHubLayout";
import { requestDisableProjectHub } from "./projectHubLifecycle";
import {
  applyCoordinatorModelOptionChange,
  buildCoordinatorModelUpdateInput,
  formatMobileCoordinatorModelLabel,
  pickCoordinatorModelSelection,
  resolveCoordinatorModelStatus,
  shouldSkipCoordinatorModelSave,
} from "./projectHubCoordinatorModel";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import {
  buildMobileQuietHoursPatch,
  formatQuietHour,
  serializeQuietHours,
  stepQuietHour,
} from "./projectHubQuietHours";
import { formatHubTimestamp, outboxLevelTone } from "./projectHubUtils";

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string | Msg;
}> = [
  { value: "quiet", label: msg({ context: "Project Hub attention mode" })`Quiet` },
  { value: "balanced", label: msg({ context: "Project Hub attention mode" })`Balanced` },
  { value: "active", label: msg({ context: "Project Hub attention mode" })`Active` },
];

const isSafeHttpUrl = (url: string | null | undefined): url is string => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

const formatPrLinkLabel = (url: string): string => {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  return match ? `PR #${match[1]}` : "PR";
};

const EMPTY_OUTBOX_DRAFTS: ReadonlyMap<string, OutboxCustomReplyDraft> = new Map();

export function ProjectHubOverviewTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: EnvironmentProject | null | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly workerThreads?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  readonly activeWorkerCount: number;
  readonly paneWidth?: number | undefined;
  readonly largeText?: boolean | undefined;
  readonly catchUpBrief?: ProjectHubCatchUpBrief | null | undefined;
  readonly scrollsToTop?: boolean;
  readonly customDraftsById?: ReadonlyMap<string, OutboxCustomReplyDraft> | undefined;
  readonly retainedDraftMessages?: ReadonlyMap<string, ProjectOutboxMessage> | undefined;
  readonly onCustomDraftChange?:
    | ((
        messageId: string,
        next: OutboxCustomReplyDraft | undefined,
        message?: ProjectOutboxMessage,
      ) => void)
    | undefined;
  readonly onSyncRetainedDraftMessages?:
    | ((messages: ReadonlyArray<ProjectOutboxMessage>) => void)
    | undefined;
  readonly onDismissCatchUpBrief?: (() => void) | undefined;
  readonly onOpenProjectSettings?: (() => void) | undefined;
  readonly onOpenThreads?: (() => void) | undefined;
  readonly onOpenBoardStatus?: ((statusFilter: ProjectHubBoardStatusFilter) => void) | undefined;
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
  const paneWidth = props.paneWidth ?? 400;
  const isWidePane = paneWidth >= 560;
  const largeText = props.largeText === true;
  const activeThreadPreviewLimit = paneWidth < 480 ? 2 : 3;

  const workerBuckets = bucketProjectHubThreads(props.workerThreads ?? [], {
    coordinatorThreadId: config?.coordinatorThreadId ?? null,
  });
  const activeWorkerEntries: ReadonlyArray<{
    readonly thread: EnvironmentThreadShell;
    readonly state: "waiting" | "working";
  }> = [
    ...workerBuckets.waiting.map((thread) => ({ thread, state: "waiting" as const })),
    ...workerBuckets.working.map((thread) => ({ thread, state: "working" as const })),
  ];

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canDisableHub = useAtomValue(
    serverEnvironment.projectHubDisable.permissionAtom(environmentId),
  );
  const canMarkOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxMarkRead.permissionAtom(environmentId),
  );
  const canDismissOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxDismiss.permissionAtom(environmentId),
  );

  const [syncedGoal, setSyncedGoal] = useState(serverGoal);
  const [goalDraft, setGoalDraft] = useState(serverGoal);
  const [editingGoal, setEditingGoal] = useState(false);
  if (syncedGoal !== serverGoal) {
    setSyncedGoal(serverGoal);
    setGoalDraft(serverGoal);
  }

  const serverQuietHours = serverAttention.quietHours ?? null;
  const serverQuietHoursKey = serializeQuietHours(serverQuietHours);
  const [syncedQuietHoursKey, setSyncedQuietHoursKey] = useState(serverQuietHoursKey);
  const [quietHoursBaseline, setQuietHoursBaseline] = useState(serverQuietHours);
  const [editingQuietHours, setEditingQuietHours] = useState(false);
  const [quietHoursEnabledDraft, setQuietHoursEnabledDraft] = useState(
    serverQuietHours?.enabled ?? false,
  );
  const [quietStartDraft, setQuietStartDraft] = useState(serverQuietHours?.startHour ?? 22);
  const [quietEndDraft, setQuietEndDraft] = useState(serverQuietHours?.endHour ?? 7);
  const [quietTimezoneDraft, setQuietTimezoneDraft] = useState(serverQuietHours?.timezone ?? "");
  if (syncedQuietHoursKey !== serverQuietHoursKey) {
    setSyncedQuietHoursKey(serverQuietHoursKey);
    setQuietHoursBaseline(serverQuietHours);
    setQuietHoursEnabledDraft(serverQuietHours?.enabled ?? false);
    setQuietStartDraft(serverQuietHours?.startHour ?? 22);
    setQuietEndDraft(serverQuietHours?.endHour ?? 7);
    setQuietTimezoneDraft(serverQuietHours?.timezone ?? "");
  }

  const [savingGoal, setSavingGoal] = useState(false);
  const [savingAttention, setSavingAttention] = useState(false);
  const [savingReviewPolicy, setSavingReviewPolicy] = useState(false);
  const serverReviewPolicy = config?.reviewPolicy ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY;
  const [savingCoordinatorModel, setSavingCoordinatorModel] = useState(false);
  const [coordinatorPickerOpen, setCoordinatorPickerOpen] = useState(false);
  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());
  const [hubSettingsOpen, setHubSettingsOpen] = useState(false);
  const [disablingHub, setDisablingHub] = useState(false);
  const [showAllOutbox, setShowAllOutbox] = useState(false);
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
  const [localCustomDraftsById, setLocalCustomDraftsById] = useState<
    ReadonlyMap<string, OutboxCustomReplyDraft>
  >(() => new Map());

  const customDraftsById =
    props.onCustomDraftChange !== undefined
      ? (props.customDraftsById ?? EMPTY_OUTBOX_DRAFTS)
      : localCustomDraftsById;

  const setCustomDraft = (
    messageId: string,
    next: OutboxCustomReplyDraft | undefined,
    message?: ProjectOutboxMessage,
  ) => {
    if (props.onCustomDraftChange !== undefined) {
      props.onCustomDraftChange(messageId, next, message);
      return;
    }
    setLocalCustomDraftsById((prev) => {
      if (next === undefined) {
        if (!prev.has(messageId)) return prev;
        const copy = new Map(prev);
        copy.delete(messageId);
        return copy;
      }
      const copy = new Map(prev);
      copy.set(messageId, next);
      return copy;
    });
  };

  const syncRetainedDraftMessages = useEffectEvent(
    (messages: ReadonlyArray<ProjectOutboxMessage>) => {
      props.onSyncRetainedDraftMessages?.(messages);
    },
  );

  const retainedDraftMessageIds = new Set<string>();
  for (const [id, draft] of customDraftsById) {
    if (draft.open || draft.text.trim().length > 0) {
      retainedDraftMessageIds.add(id);
    }
  }

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig, {
    reportFailure: false,
  });
  const disableHub = useAtomCommand(serverEnvironment.projectHubDisable, {
    reportFailure: false,
  });
  const listOutbox = useAtomCommand(serverEnvironment.projectHubOutboxList, {
    reportFailure: false,
  });
  const markOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkRead, {
    reportFailure: false,
  });
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes live DND / Quiet Hours status at the next quiet-hours boundary or pause expiry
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
      const immediateId = setTimeout(() => {
        setPolicyNowMs(Date.now());
      }, 0);
      return () => clearTimeout(immediateId);
    }
    const nextTransitionMs = computeNextAttentionTransitionMs(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (nextTransitionMs === null) return;
    const remainingMs = nextTransitionMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => clearTimeout(timeoutId);
  }, [policyNowMs, serverAttention, snapshot.serverTimeZone]);

  const serverConfig = useEnvironmentServerConfig(environmentId);
  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const coordinatorModelOptions = buildModelOptions(
    serverConfig,
    coordinatorModelSelection,
    undefined,
    projectId,
  );
  const coordinatorProviderGroups = groupByProvider(coordinatorModelOptions);
  const selectedCoordinatorOption =
    coordinatorModelOptions.find(
      (option) =>
        coordinatorModelSelection !== null &&
        option.selection.instanceId === coordinatorModelSelection.instanceId &&
        option.selection.model === coordinatorModelSelection.model,
    ) ?? null;
  const coordinatorOptionDescriptors = resolveProviderOptionDescriptors({
    capabilities: selectedCoordinatorOption?.capabilities,
    selections: coordinatorModelSelection?.options,
  });
  const coordinatorModelStatus = resolveCoordinatorModelStatus({
    configModelSelection: coordinatorModelSelection,
    coordinatorSession: snapshot.coordinatorSession,
  });
  const coordinatorConfiguredLabel = formatMobileCoordinatorModelLabel(
    coordinatorModelStatus.configuredModel,
    coordinatorModelOptions,
  );
  const coordinatorActiveLabel = formatMobileCoordinatorModelLabel(
    coordinatorModelStatus.activeModel,
    coordinatorModelOptions,
  );
  const coordinatorPrimaryLabel = formatMobileCoordinatorModelLabel(
    coordinatorModelStatus.returnToPrimaryTarget,
    coordinatorModelOptions,
  );
  const coordinatorControlsDisabled = savingCoordinatorModel || config === null || !canUpdateConfig;

  const suppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );
  const suppressionPill = suppression.suppressed
    ? {
        label: suppression.activeReason === "quiet_hours" ? gt`Quiet hours` : gt`DND active`,
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      }
    : suppression.paused
      ? {
          label: gt`Paused`,
          pillClassName: "bg-update",
          textClassName: "text-update-foreground",
        }
      : null;
  const attentionModeLabel = resolveMessage(
    ATTENTION_MODES.find((entry) => entry.value === serverAttention.mode)?.label ??
      serverAttention.mode,
  );
  const trimmedQuietTimezone = quietTimezoneDraft.trim();
  const quietTimezoneValid =
    trimmedQuietTimezone.length === 0 || isValidIanaTimezone(trimmedQuietTimezone);
  const quietRangeValid = !quietHoursEnabledDraft || quietStartDraft !== quietEndDraft;
  const quietHoursDirty =
    quietHoursEnabledDraft !== (quietHoursBaseline?.enabled ?? false) ||
    quietStartDraft !== (quietHoursBaseline?.startHour ?? 22) ||
    quietEndDraft !== (quietHoursBaseline?.endHour ?? 7) ||
    trimmedQuietTimezone !== (quietHoursBaseline?.timezone ?? "");
  const catchUpBrief = props.catchUpBrief ?? null;
  const catchUpBriefHasItems =
    catchUpBrief !== null &&
    (catchUpBrief.completedTasksTotal > 0 ||
      catchUpBrief.blockedOrFailedTasksTotal > 0 ||
      catchUpBrief.unreadOutboxTotal > 0 ||
      catchUpBrief.recentDecisionsAndReviewsTotal > 0 ||
      catchUpBrief.mergedPullRequestsTotal > 0);

  const readyTaskCount = snapshot.tasks.filter((task) => task.status === "ready").length;
  const claimedTaskCount = snapshot.tasks.filter(
    (task) => task.status === "claimed" && task.review === undefined,
  ).length;
  const blockedTaskCount = snapshot.tasks.filter((task) => task.status === "blocked").length;
  const outboxFilter: ProjectHubOutboxFilter = showAllOutbox ? "all" : "unread";
  const outboxCounts = resolveProjectHubOutboxCounts(snapshot);
  const unreadOutboxCount = outboxCounts.unread;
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
        syncRetainedDraftMessages(overlaid.messages);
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
        syncRetainedDraftMessages(overlaid.messages);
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

  const baseVisibleOutbox =
    mergedPagedOutbox !== null ? mergedPagedOutbox.messages : snapshotFilteredOutbox;
  // Unanswered decisions (even if marked read) and active custom-reply drafts (including older
  // paged rows) stay visible in Overview so split mode and tab switches never drop them.
  const requiredOutboxPool: ReadonlyArray<ProjectOutboxMessage> = (() => {
    if (!props.retainedDraftMessages || props.retainedDraftMessages.size === 0) {
      return snapshot.outbox;
    }
    const snapshotIds = new Set(snapshot.outbox.map((item) => item.id));
    const extras: ProjectOutboxMessage[] = [];
    for (const id of retainedDraftMessageIds) {
      if (snapshotIds.has(id)) continue;
      const retained = props.retainedDraftMessages.get(id);
      if (retained !== undefined) extras.push(retained);
    }
    return extras.length > 0 ? [...snapshot.outbox, ...extras] : snapshot.outbox;
  })();
  const requiredOpenQuestions = openOutboxQuestions(requiredOutboxPool, retainedDraftMessageIds);
  const visibleOutbox = (() => {
    if (requiredOpenQuestions.length === 0) return baseVisibleOutbox;
    const byId = new Map<string, ProjectOutboxMessage>();
    for (const item of baseVisibleOutbox) {
      byId.set(item.id, item);
    }
    let added = false;
    for (const question of requiredOpenQuestions) {
      if (!byId.has(question.id)) {
        byId.set(question.id, question);
        added = true;
      }
    }
    return added ? [...byId.values()].sort(compareOutboxMessagesDesc) : baseVisibleOutbox;
  })();
  const outboxNextCursor =
    matchingPagedOutbox !== null && matchingPagedOutbox.messages !== null
      ? matchingPagedOutbox.nextCursor
      : null;
  const outboxHasMore =
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.messages !== null &&
    matchingPagedOutbox.hasMore &&
    outboxNextCursor !== null;
  const outboxTotalCount = showAllOutbox
    ? snapshot.outboxCounts !== undefined
      ? Math.max(visibleOutbox.length, outboxCounts.total)
      : matchingPagedOutbox?.totalCount != null
        ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
        : visibleOutbox.length
    : snapshot.outboxCounts !== undefined
      ? Math.max(visibleOutbox.length, outboxCounts.unread)
      : matchingPagedOutbox?.totalCount != null
        ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
        : visibleOutbox.length;
  const outboxHistoryError =
    activeOutboxRequestKey !== null &&
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.requestKey === activeOutboxRequestKey
      ? matchingPagedOutbox.error
      : null;

  const handleSaveCoordinatorModel = async (
    nextSelection: ModelSelection | null,
    options?: { readonly closePicker?: boolean },
  ): Promise<boolean> => {
    if (!config || !canUpdateConfig) return false;
    if (
      shouldSkipCoordinatorModelSave({
        currentSelection: coordinatorModelSelection,
        nextSelection,
        statusMode: coordinatorModelStatus.mode,
      })
    ) {
      if (options?.closePicker) {
        setCoordinatorPickerOpen(false);
      }
      return true;
    }
    setSavingCoordinatorModel(true);
    const result = await updateConfig({
      environmentId,
      input: buildCoordinatorModelUpdateInput({ projectId, nextSelection }),
    });
    setSavingCoordinatorModel(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update coordinator model`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return false;
    }
    if (options?.closePicker) {
      setCoordinatorPickerOpen(false);
    }
    return true;
  };

  const handleCoordinatorOptionChange = async (change: ProviderOptionSelection) => {
    if (coordinatorModelSelection === null) return;
    const nextSelection = applyCoordinatorModelOptionChange({
      selection: coordinatorModelSelection,
      descriptors: coordinatorOptionDescriptors,
      change,
    });
    if (nextSelection === null) return;
    await handleSaveCoordinatorModel(nextSelection);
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
      setEditingGoal(false);
    } else {
      Dialog.alert(
        gt`Failed to update goal`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSaveAttentionPolicy = async (
    policyPatch: ProjectHubAttentionPolicyPatch,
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
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update attention policy`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return false;
    }
    return true;
  };

  const handleAttentionModeChange = async (mode: ProjectHubAttentionMode) => {
    if (!config || mode === serverAttention.mode) return;
    await handleSaveAttentionPolicy({ mode });
  };

  const handleToggleDnd = async () => {
    if (!config) return;
    const nextEnabled = !suppression.manualDndEnabled;
    await handleSaveAttentionPolicy(
      nextEnabled ? { dndEnabled: true, dndPausedUntil: null } : { dndEnabled: false },
    );
  };

  const handleResumeSuppression = async () => {
    if (!config) return;
    await handleSaveAttentionPolicy({ dndPausedUntil: null });
  };

  const handleSaveReviewPolicy = async (patch: ProjectHubReviewPolicyPatch) => {
    if (!config || !canUpdateConfig || savingReviewPolicy) return;
    setSavingReviewPolicy(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        reviewPolicy: patch,
      },
    });
    setSavingReviewPolicy(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update review policy`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleStepMaxReviewRounds = async (delta: -1 | 1) => {
    const next = Math.max(
      1,
      Math.min(MAX_PROJECT_HUB_REVIEW_ROUNDS, serverReviewPolicy.maxRounds + delta),
    );
    if (next === serverReviewPolicy.maxRounds) return;
    await handleSaveReviewPolicy({ maxRounds: next });
  };

  const handleToggleEscalateUnresolvedP1 = async () => {
    await handleSaveReviewPolicy({
      escalateUnresolvedP1: !serverReviewPolicy.escalateUnresolvedP1,
    });
  };

  const handleToggleQuietHours = async () => {
    if (!config || !canUpdateConfig) return;
    const nextEnabled = !(quietHoursBaseline?.enabled ?? false);
    const startHour = quietHoursBaseline?.startHour ?? 22;
    const endHour = quietHoursBaseline?.endHour ?? 7;
    if (nextEnabled && startHour === endHour) {
      setQuietHoursEnabledDraft(true);
      setEditingQuietHours(true);
      return;
    }
    const saved = await handleSaveAttentionPolicy({
      quietHours: {
        enabled: nextEnabled,
      },
    });
    if (saved) {
      setQuietHoursEnabledDraft(nextEnabled);
      setQuietHoursBaseline((prev) => ({
        enabled: nextEnabled,
        startHour: prev?.startHour ?? 22,
        endHour: prev?.endHour ?? 7,
        ...(prev?.timezone !== undefined ? { timezone: prev.timezone } : {}),
      }));
    }
  };

  const handleSaveQuietHours = async () => {
    if (!config || !canUpdateConfig) return;
    const patch = buildMobileQuietHoursPatch({
      baseline: quietHoursBaseline,
      enabled: quietHoursEnabledDraft,
      startHour: quietStartDraft,
      endHour: quietEndDraft,
      timezoneDraft: quietTimezoneDraft,
    });
    if (patch === null) return;
    const saved = await handleSaveAttentionPolicy(patch);
    if (saved) {
      const quietPatch = patch.quietHours;
      if (quietPatch) {
        setQuietHoursBaseline((prev) => {
          const nextTimezone =
            quietPatch.timezone === undefined ? prev?.timezone : (quietPatch.timezone ?? undefined);
          return {
            enabled: quietPatch.enabled ?? prev?.enabled ?? false,
            startHour: quietPatch.startHour ?? prev?.startHour ?? 22,
            endHour: quietPatch.endHour ?? prev?.endHour ?? 7,
            ...(nextTimezone !== undefined ? { timezone: nextTimezone } : {}),
          };
        });
      }
      setEditingQuietHours(false);
    }
  };

  const applyOutboxMessageUpdate = (updated: ProjectOutboxMessage) => {
    outboxMutationSeqRef.current += 1;
    localOutboxUpdatesRef.current.set(updated.id, {
      message: updated,
      seq: outboxMutationSeqRef.current,
    });
    syncRetainedDraftMessages([updated]);
    setPagedOutbox((prev) => {
      if (prev === null || prev.scopeKey !== outboxScopeKey || prev.messages === null) return prev;
      const keepUpdated =
        matchesProjectHubOutboxFilter(updated, outboxFilter) ||
        openOutboxQuestions([updated], retainedDraftMessageIds).length > 0;
      const nextMessages = keepUpdated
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
    syncRetainedDraftMessages(result.value.messages);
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
    if (!canMarkOutbox) return;
    setBusyOutboxId(messageId);
    const result = await markOutboxRead({
      environmentId,
      input: { projectId, messageId },
    });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
    } else {
      Dialog.alert(
        gt`Could not mark message as read`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleDismiss = async (messageId: string) => {
    if (!canDismissOutbox) return;
    setBusyOutboxId(messageId);
    const result = await dismissOutbox({
      environmentId,
      input: { projectId, messageId },
    });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
      setCustomDraft(messageId, undefined);
      if (readingOutboxId === messageId) {
        setReadingOutboxId(null);
      }
    } else {
      Dialog.alert(
        gt`Could not dismiss message`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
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

  const outboxSection = (
    <View className="gap-2.5">
      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="flex-row items-center gap-2">
          <SymbolView name="bell.badge" size={17} tintColorClassName="accent-foreground" />
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            <T>Outbox</T>
          </Text>
          {unreadOutboxCount > 0 ? (
            <View className="rounded-full bg-warning px-2 py-0.5">
              <Text textRole="micro" className="font-t3-bold text-warning-foreground">
                {unreadOutboxCount}
              </Text>
            </View>
          ) : null}
        </View>
        <View className="flex-row gap-1.5">
          <Chip
            label={gt`Unread`}
            size="small"
            selected={!showAllOutbox}
            onPress={() => setShowAllOutbox(false)}
          />
          <Chip
            label={gt({ context: "outbox filter" })`All`}
            size="small"
            selected={showAllOutbox}
            onPress={() => setShowAllOutbox(true)}
          />
        </View>
      </View>

      {outboxHistoryError !== null ? (
        <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
          <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
            {outboxHistoryError}
          </Text>
          <Chip
            label={gt`Retry`}
            icon="arrow.clockwise"
            size="small"
            onPress={() => setOutboxHistoryRetryNonce((nonce) => nonce + 1)}
          />
        </View>
      ) : null}

      {visibleOutbox.length === 0 ? (
        <View className="flex-row items-center gap-2 rounded-2xl border border-border-subtle bg-card px-3.5 py-2.5">
          <SymbolView
            name="checkmark.circle"
            size={15}
            tintColorClassName="accent-foreground-muted"
          />
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            {showAllOutbox ? <T>No outbox messages yet.</T> : <T>All caught up · 0 unread</T>}
          </Text>
        </View>
      ) : (
        <View className="gap-2.5">
          {visibleOutbox.map((item) => {
            const isUnread = item.status === "pending" || item.status === "delivered";
            const busy = busyOutboxId === item.id;
            const trimmedBody = item.body.trim();
            const isLongBody = isLongOutboxBody(trimmedBody);
            const isExpanded = expandedOutboxIds.has(item.id);
            return (
              <View
                key={item.id}
                className="gap-2 rounded-2xl border border-border-subtle bg-card px-3.5 py-3"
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
                      {item.status === "read" ? gt`Read` : gt`Dismissed`}
                    </Text>
                  ) : null}
                </View>

                {isLongBody ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Read full brief: ${{ title: item.title }}`}
                    onPress={() => setReadingOutboxId(item.id)}
                    className="active:opacity-70"
                  >
                    <Text textRole="footnote" className="font-t3-semibold text-foreground">
                      {item.title}
                    </Text>
                  </Pressable>
                ) : (
                  <Text textRole="footnote" className="font-t3-semibold text-foreground">
                    {item.title}
                  </Text>
                )}

                {trimmedBody.length > 0 ? (
                  <View className="gap-2">
                    <View
                      className={isLongBody && !isExpanded ? "max-h-40 overflow-hidden" : undefined}
                    >
                      <ProjectHubMarkdown
                        environmentId={environmentId}
                        markdown={item.body}
                        compact
                        onOpenThreadLink={props.onOpenThread}
                      />
                    </View>
                    {isLongBody ? (
                      <View className="flex-row flex-wrap items-center gap-2">
                        <Chip
                          label={isExpanded ? gt`Show less` : gt`Read more`}
                          icon={isExpanded ? "chevron.up" : "chevron.down"}
                          size="small"
                          onPress={() => toggleOutboxExpanded(item.id)}
                        />
                        <Chip
                          label={gt`Read full brief`}
                          icon="arrow.up.left.and.arrow.down.right"
                          size="small"
                          onPress={() => setReadingOutboxId(item.id)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}

                <OutboxQuestionChoices
                  environmentId={environmentId}
                  message={item}
                  supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                  customReplyDraft={customDraftsById.get(item.id)}
                  onCustomReplyDraftChange={(next) => setCustomDraft(item.id, next, item)}
                  onAnswered={applyOutboxMessageUpdate}
                />

                <View className="flex-row flex-wrap items-center gap-2 pt-1">
                  {item.relatedArtifactId ? (
                    <Chip
                      label={gt`Open artifact`}
                      icon="cube"
                      size="small"
                      onPress={() => props.onOpenArtifact(item.relatedArtifactId!)}
                    />
                  ) : null}
                  {isUnread && canMarkOutbox ? (
                    <Chip
                      label={gt`Mark read`}
                      icon="checkmark.circle"
                      size="small"
                      disabled={busy}
                      onPress={() => void handleMarkRead(item.id)}
                    />
                  ) : null}
                  {item.status !== "dismissed" && canDismissOutbox ? (
                    <Chip
                      label={gt`Dismiss`}
                      icon="xmark"
                      size="small"
                      disabled={busy}
                      onPress={() => void handleDismiss(item.id)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}

          {loadOlderOutboxError !== null ? (
            <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
              <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
                {loadOlderOutboxError}
              </Text>
              <Chip
                label={gt`Retry`}
                icon="arrow.clockwise"
                size="small"
                disabled={loadingOlderOutbox}
                onPress={() => void handleLoadOlderOutbox()}
              />
            </View>
          ) : null}

          {outboxHasMore || outboxTotalCount > visibleOutbox.length ? (
            <View className="flex-row items-center justify-between gap-2 px-1 pt-1">
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Showing ${{ shown: visibleOutbox.length }} of ${{ total: outboxTotalCount }}`}
              </Text>
              {outboxHasMore ? (
                <Button
                  label={loadingOlderOutbox ? gt`Loading older…` : gt`Load older`}
                  size="compact"
                  disabled={loadingOlderOutbox}
                  loading={loadingOlderOutbox}
                  onPress={() => void handleLoadOlderOutbox()}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );

  const activeThreadsSection = (
    <View className="gap-2.5">
      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="flex-row items-center gap-2">
          <SymbolView name="bubble.left" size={16} tintColorClassName="accent-foreground" />
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            <T>Active threads</T>
          </Text>
          {activeWorkerEntries.length > 0 ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                {activeWorkerEntries.length}
              </Text>
            </View>
          ) : null}
        </View>
        {props.onOpenThreads && props.activeWorkerCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`All ${{ count: props.activeWorkerCount }} threads`}
            hitSlop={6}
            onPress={props.onOpenThreads}
            className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-70"
          >
            <Text textRole="caption" className="font-t3-medium text-accent">
              {gt`All ${{ count: props.activeWorkerCount }} →`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {activeWorkerEntries.length === 0 ? (
        <View className="rounded-2xl border border-border-subtle bg-card px-3.5 py-2.5">
          <Text textRole="footnote" className="text-foreground-muted">
            <T>No active worker threads</T>
          </Text>
        </View>
      ) : (
        <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
          {activeWorkerEntries.slice(0, activeThreadPreviewLimit).map((entry, index) => (
            <Pressable
              key={entry.thread.id}
              accessibilityRole="button"
              accessibilityLabel={entry.thread.title}
              onPress={() => props.onOpenThread(entry.thread.id)}
              className={
                index > 0
                  ? "flex-row items-center gap-2.5 border-t border-border-subtle px-3.5 py-2.5 active:opacity-70"
                  : "flex-row items-center gap-2.5 px-3.5 py-2.5 active:opacity-70"
              }
            >
              <View
                className={
                  entry.state === "waiting"
                    ? "size-2 shrink-0 rounded-full bg-warning"
                    : "size-2 shrink-0 rounded-full bg-update"
                }
              />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className="font-t3-medium text-foreground"
                >
                  {entry.thread.title}
                </Text>
                <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                  {entry.state === "waiting" ? gt`Waiting on you` : gt`Working`}
                  {entry.thread.branch ? ` · ${entry.thread.branch}` : ""}
                </Text>
              </View>
              <Text textRole="micro" className="shrink-0 text-foreground-muted">
                {formatHubTimestamp(entry.thread.updatedAt, resolveMessage)}
              </Text>
              <SymbolView
                name="chevron.right"
                size={12}
                tintColorClassName="accent-foreground-muted"
              />
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );

  const quietHoursWindowLabel = `${formatQuietHour(serverQuietHours?.startHour ?? 22)}–${formatQuietHour(serverQuietHours?.endHour ?? 7)}${serverQuietHours?.timezone ? ` (${serverQuietHours.timezone})` : snapshot.serverTimeZone ? ` (${snapshot.serverTimeZone})` : ""}`;

  const summaryCells: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly count: number;
    readonly accessibilityLabel: string;
    readonly danger?: boolean;
    readonly onPress?: (() => void) | undefined;
  }> = [
    {
      key: "workers",
      label: gt`Workers`,
      count: props.activeWorkerCount,
      accessibilityLabel: gt`Workers: ${{ count: props.activeWorkerCount }}`,
      onPress: props.onOpenThreads,
    },
    {
      key: "ready",
      label: gt({ context: "board task status" })`Ready`,
      count: readyTaskCount,
      accessibilityLabel: gt`Ready: ${{ count: readyTaskCount }}`,
      onPress: props.onOpenBoardStatus ? () => props.onOpenBoardStatus?.("ready") : undefined,
    },
    {
      key: "claimed",
      label: gt`In flight`,
      count: claimedTaskCount,
      accessibilityLabel: gt`In flight: ${{ count: claimedTaskCount }}`,
      onPress: props.onOpenBoardStatus ? () => props.onOpenBoardStatus?.("claimed") : undefined,
    },
    {
      key: "blocked",
      label: gt({ context: "board task status" })`Blocked`,
      count: blockedTaskCount,
      accessibilityLabel: gt`Blocked: ${{ count: blockedTaskCount }}`,
      danger: blockedTaskCount > 0,
      onPress: props.onOpenBoardStatus ? () => props.onOpenBoardStatus?.("blocked") : undefined,
    },
  ];

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-4 px-3 py-4 pb-10"
      keyboardShouldPersistTaps="handled"
      scrollsToTop={props.scrollsToTop ?? true}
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
                label={gt`Paused for session`}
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
                    <View key={task.id} className="flex-row flex-wrap items-center gap-1.5">
                      <Text textRole="caption" className="text-foreground-muted">
                        #{task.seq} {task.title}
                      </Text>
                      {isSafeHttpUrl(task.linkedPrUrl) ? (
                        <Pressable
                          accessibilityRole="link"
                          onPress={() => void tryOpenWebLink(task.linkedPrUrl!, "pull-request")}
                        >
                          <Text textRole="caption" className="font-t3-medium text-accent">
                            {formatPrLinkLabel(task.linkedPrUrl)}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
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

              {catchUpBrief.mergedPullRequestsTotal > 0 ? (
                <View className="gap-1 rounded-xl border border-border-subtle bg-screen p-2.5">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Merged PRs (<Var>{catchUpBrief.mergedPullRequestsTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.mergedPullRequests.slice(0, 3).map((pr) => {
                    const prHeading =
                      pr.number !== null && pr.title
                        ? `#${pr.number} ${pr.title}`
                        : (pr.title ?? (pr.number !== null ? `#${pr.number}` : pr.prKey));
                    return isSafeHttpUrl(pr.url) ? (
                      <Pressable
                        key={pr.id}
                        accessibilityRole="link"
                        onPress={() => void tryOpenWebLink(pr.url!, "pull-request")}
                      >
                        <Text textRole="caption" numberOfLines={2} className="text-accent">
                          {prHeading}
                        </Text>
                      </Pressable>
                    ) : (
                      <Text
                        key={pr.id}
                        textRole="caption"
                        numberOfLines={2}
                        className="text-foreground-muted"
                      >
                        {prHeading}
                      </Text>
                    );
                  })}
                </View>
              ) : null}
            </View>
          )}

          <View className="flex-row flex-wrap items-center gap-2">
            {suppression.paused && canUpdateConfig ? (
              <Chip
                label={
                  suppression.pausedReason === "quiet_hours"
                    ? gt`Re-enable Quiet Hours`
                    : gt`Re-enable DND`
                }
                icon="moon"
                size="small"
                disabled={savingAttention}
                onPress={() => void handleResumeSuppression()}
              />
            ) : null}
            {props.onDismissCatchUpBrief ? (
              <Chip
                label={gt`Dismiss`}
                icon="xmark"
                size="small"
                onPress={props.onDismissCatchUpBrief}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      <View
        className={
          largeText
            ? "flex-row flex-wrap overflow-hidden rounded-2xl border border-border-subtle bg-card"
            : "flex-row overflow-hidden rounded-2xl border border-border-subtle bg-card"
        }
      >
        {summaryCells.map((cell, index) => {
          const dividerClass = largeText
            ? `${index % 2 === 0 ? "border-r border-border-subtle " : ""}${index >= 2 ? "border-t border-border-subtle " : ""}w-1/2`
            : `${index > 0 ? "border-l border-border-subtle " : ""}min-w-0 flex-1`;
          return (
            <Pressable
              key={cell.key}
              accessibilityRole="button"
              accessibilityLabel={cell.accessibilityLabel}
              disabled={cell.onPress === undefined}
              onPress={cell.onPress}
              className={`${dividerClass} items-center justify-center gap-0.5 px-2 py-2.5 active:bg-subtle/60`}
            >
              <Text
                textRole="title"
                className={
                  cell.danger
                    ? "font-t3-bold text-danger-foreground"
                    : "font-t3-bold text-foreground"
                }
              >
                {cell.count}
              </Text>
              <Text
                textRole="caption"
                numberOfLines={1}
                className={cell.danger ? "text-danger-foreground" : "text-foreground-muted"}
              >
                {cell.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View className={isWidePane ? "flex-row items-start gap-3" : "gap-4"}>
        <View className={isWidePane ? "min-w-0 flex-1" : undefined}>{outboxSection}</View>
        <View className={isWidePane ? "min-w-0 flex-1" : undefined}>{activeThreadsSection}</View>
      </View>

      <View className="gap-2.5 rounded-2xl border border-border-subtle bg-card p-4">
        <View className="flex-row items-center justify-between gap-2">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            <T>Project Goal</T>
          </Text>
          {canUpdateConfig && !editingGoal ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Edit project goal`}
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
              accessibilityLabel={gt`Project Goal`}
              multiline
              numberOfLines={3}
              value={goalDraft}
              onChangeText={setGoalDraft}
              placeholder={gt`Describe the project goal for the coordinator and workers…`}
              textAlignVertical="top"
              className="min-h-24"
            />
            <View className="flex-row justify-end gap-2">
              <Button
                label={gt`Cancel`}
                tone="secondary"
                size="compact"
                onPress={() => {
                  setGoalDraft(serverGoal);
                  setEditingGoal(false);
                }}
              />
              <Button
                label={savingGoal ? gt`Saving…` : gt`Save`}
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
            <SymbolView name="robot" size={16} tintColorClassName="accent-foreground" />
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>Coordinator Model</T>
            </Text>
          </View>
          {coordinatorModelStatus.mode === "fallback_active" ? (
            <StatusPill
              label={gt`On fallback`}
              pillClassName="bg-warning"
              textClassName="text-warning-foreground"
              size="compact"
            />
          ) : coordinatorModelStatus.mode === "fallback_pending" ? (
            <StatusPill
              label={gt`Fallback pending`}
              pillClassName="bg-update"
              textClassName="text-update-foreground"
              size="compact"
            />
          ) : coordinatorModelStatus.mode === "switch_pending" ? (
            <StatusPill
              label={gt`Switch pending`}
              pillClassName="bg-update"
              textClassName="text-update-foreground"
              size="compact"
            />
          ) : null}
        </View>

        <Text textRole="caption" className="text-foreground-muted">
          <T>
            Primary model for Coordinator sessions and rotations. Leave unset to inherit the project
            default.
          </T>
        </Text>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Coordinator model`}
          disabled={coordinatorControlsDisabled || coordinatorProviderGroups.length === 0}
          onPress={() => setCoordinatorPickerOpen(true)}
          className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-screen px-3 py-2.5 active:opacity-70"
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
            {selectedCoordinatorOption ? (
              <ProviderIcon
                iconUrl={selectedCoordinatorOption.providerIconUrl}
                provider={selectedCoordinatorOption.providerDriver}
                size={16}
              />
            ) : (
              <SymbolView name="robot" size={16} tintColorClassName="accent-foreground-muted" />
            )}
            <View className="min-w-0 flex-1 gap-0.5">
              <Text
                textRole="footnote"
                numberOfLines={1}
                className="font-t3-medium text-foreground"
              >
                {coordinatorConfiguredLabel ??
                  gt({ context: "coordinator model preference unset" })`Inherit default`}
              </Text>
              {coordinatorProviderGroups.length === 0 ? (
                <Text textRole="caption" className="text-foreground-muted">
                  <T>No providers available</T>
                </Text>
              ) : null}
            </View>
          </View>
          {canUpdateConfig && coordinatorProviderGroups.length > 0 ? (
            <SymbolView
              name="chevron.right"
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
          ) : null}
        </Pressable>

        {coordinatorModelSelection !== null && coordinatorOptionDescriptors.length > 0 ? (
          <View className="gap-2">
            {coordinatorOptionDescriptors.map((descriptor) => (
              <View key={descriptor.id} className="gap-1.5">
                <Text textRole="caption" className="text-foreground-muted">
                  {descriptor.label}
                </Text>
                {descriptor.type === "select" ? (
                  <View className="flex-row flex-wrap gap-1.5">
                    {descriptor.options.map((option) => (
                      <Chip
                        key={option.id}
                        label={option.label}
                        size="small"
                        selected={descriptor.currentValue === option.id}
                        disabled={coordinatorControlsDisabled}
                        onPress={() =>
                          void handleCoordinatorOptionChange({
                            id: descriptor.id,
                            value: option.id,
                          })
                        }
                      />
                    ))}
                  </View>
                ) : (
                  <View className="flex-row flex-wrap gap-1.5">
                    <Chip
                      label={descriptor.currentValue ? gt`Enabled` : gt`Disabled`}
                      size="small"
                      selected={descriptor.currentValue === true}
                      disabled={coordinatorControlsDisabled}
                      onPress={() =>
                        void handleCoordinatorOptionChange({
                          id: descriptor.id,
                          value: !descriptor.currentValue,
                        })
                      }
                    />
                  </View>
                )}
              </View>
            ))}
          </View>
        ) : null}

        {coordinatorModelSelection !== null && canUpdateConfig ? (
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt({ context: "clear model override" })`Clear`}
              icon="arrow.uturn.backward"
              size="small"
              disabled={coordinatorControlsDisabled}
              onPress={() => void handleSaveCoordinatorModel(null)}
            />
          </View>
        ) : null}

        {coordinatorModelStatus.mode === "fallback_active" ? (
          <View className="gap-2.5 rounded-xl border border-warning bg-warning/15 p-3">
            <View className="flex-row items-start gap-2">
              <SymbolView
                name="exclamationmark.triangle"
                size={15}
                tintColorClassName="accent-warning-foreground"
              />
              <Text textRole="caption" className="flex-1 text-foreground">
                {coordinatorActiveLabel && coordinatorPrimaryLabel ? (
                  <T>
                    Currently running on fallback model <Var>{coordinatorActiveLabel}</Var> instead
                    of <Var>{coordinatorPrimaryLabel}</Var>.
                  </T>
                ) : coordinatorPrimaryLabel ? (
                  <T>
                    Currently running on a fallback model instead of{" "}
                    <Var>{coordinatorPrimaryLabel}</Var>.
                  </T>
                ) : (
                  <T>Currently running on a fallback model.</T>
                )}
              </Text>
            </View>
            {canUpdateConfig && coordinatorModelStatus.returnToPrimaryTarget !== null ? (
              <View className="flex-row">
                <Button
                  label={gt`Return to primary`}
                  icon="arrow.uturn.backward"
                  tone="secondary"
                  size="compact"
                  disabled={coordinatorControlsDisabled}
                  loading={savingCoordinatorModel}
                  onPress={() =>
                    void handleSaveCoordinatorModel(coordinatorModelStatus.returnToPrimaryTarget)
                  }
                />
              </View>
            ) : null}
          </View>
        ) : coordinatorModelStatus.mode === "fallback_pending" ? (
          <View className="gap-2 rounded-xl border border-border-subtle bg-screen p-3">
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                A switch to the fallback model is queued and will take effect once the current turn
                finishes.
              </T>
            </Text>
            {canUpdateConfig ? (
              <View className="flex-row">
                <Button
                  label={gt`Cancel fallback`}
                  icon="xmark"
                  tone="secondary"
                  size="compact"
                  disabled={coordinatorControlsDisabled}
                  loading={savingCoordinatorModel}
                  onPress={() => void handleSaveCoordinatorModel(coordinatorModelSelection)}
                />
              </View>
            ) : null}
          </View>
        ) : coordinatorModelStatus.mode === "switch_pending" &&
          coordinatorActiveLabel &&
          coordinatorConfiguredLabel ? (
          <Text textRole="caption" className="text-foreground-muted">
            <T>
              Active session is running on <Var>{coordinatorActiveLabel}</Var>; switching to{" "}
              <Var>{coordinatorConfiguredLabel}</Var> after the current turn finishes.
            </T>
          </Text>
        ) : null}
      </View>

      <ProjectHubAutomationsSection
        environmentId={environmentId}
        projectId={projectId}
        snapshot={snapshot}
      />

      <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Hub settings`}
          onPress={() => setHubSettingsOpen(true)}
          className="flex-row items-center gap-3 px-4 py-3 active:bg-subtle/60"
        >
          <SymbolView name="gearshape" size={16} tintColorClassName="accent-foreground-muted" />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>Hub settings</T>
            </Text>
            <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
              {gt`${{ mode: attentionModeLabel }} · Max ${{ rounds: serverReviewPolicy.maxRounds }} review rounds`}
            </Text>
          </View>
          {suppressionPill !== null ? <StatusPill {...suppressionPill} size="compact" /> : null}
          <SymbolView name="chevron.right" size={13} tintColorClassName="accent-chevron" />
        </Pressable>
      </View>

      {hubSettingsOpen ? (
        <Sheet
          title={gt`Hub settings`}
          dismissDisabled={savingAttention || savingReviewPolicy || disablingHub}
          onClose={() => setHubSettingsOpen(false)}
        >
          <ScrollView
            className="flex-1 bg-sheet"
            contentContainerClassName="gap-5 px-4 py-4 pb-12"
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
          >
            <View className="gap-2">
              <View className="flex-row items-center justify-between gap-2 px-2">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  <T>Politeness & DND</T>
                </Text>
                {suppressionPill !== null ? (
                  <StatusPill {...suppressionPill} size="compact" />
                ) : null}
              </View>

              <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
                <View className="gap-2.5 px-4 py-3">
                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    <T>Alert cadence</T>
                  </Text>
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
                </View>

                <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                  <Text
                    textRole="footnote"
                    className="min-w-0 flex-1 font-t3-medium text-foreground"
                  >
                    <T>Do Not Disturb</T>
                  </Text>
                  <ThemedSwitch
                    accessibilityLabel={gt`Do Not Disturb`}
                    value={suppression.manualDndEnabled}
                    disabled={!canUpdateConfig || savingAttention || config === null}
                    onValueChange={() => void handleToggleDnd()}
                  />
                </View>

                {suppression.paused && canUpdateConfig ? (
                  <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5">
                    <Chip
                      label={
                        suppression.pausedReason === "quiet_hours"
                          ? gt`Re-enable Quiet Hours`
                          : gt`Re-enable DND`
                      }
                      icon="checkmark.circle"
                      size="small"
                      disabled={savingAttention}
                      onPress={() => void handleResumeSuppression()}
                    />
                  </View>
                ) : null}

                <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground">
                      <T>Quiet hours</T>
                    </Text>
                    <Text textRole="caption" className="text-foreground-muted">
                      {quietHoursWindowLabel}
                    </Text>
                  </View>
                  <ThemedSwitch
                    accessibilityLabel={gt`Quiet hours`}
                    value={serverQuietHours?.enabled === true}
                    disabled={!canUpdateConfig || savingAttention || config === null}
                    onValueChange={() => void handleToggleQuietHours()}
                  />
                </View>

                {canUpdateConfig && !editingQuietHours ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Edit quiet hours`}
                    disabled={savingAttention || config === null}
                    onPress={() => setEditingQuietHours(true)}
                    className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3 active:bg-subtle/60"
                  >
                    <Text textRole="footnote" className="font-t3-medium text-foreground">
                      <T>Schedule</T>
                    </Text>
                    <View className="flex-row items-center gap-1.5">
                      <Text textRole="caption" className="text-foreground-muted">
                        {quietHoursWindowLabel}
                      </Text>
                      <SymbolView
                        name="chevron.right"
                        size={13}
                        tintColorClassName="accent-chevron"
                      />
                    </View>
                  </Pressable>
                ) : null}

                {editingQuietHours ? (
                  <>
                    <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5">
                      <Text textRole="footnote" className="font-t3-medium text-foreground">
                        <T>Start hour</T>
                      </Text>
                      <View className="flex-row items-center gap-2">
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Decrease quiet hours start`}
                          disabled={savingAttention}
                          onPress={() => setQuietStartDraft((prev) => stepQuietHour(prev, -1))}
                          className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                        >
                          <Text textRole="footnote" className="font-t3-semibold text-foreground">
                            -
                          </Text>
                        </Pressable>
                        <Text
                          textRole="footnote"
                          className="min-w-[54px] text-center font-t3-medium text-foreground"
                        >
                          {formatQuietHour(quietStartDraft)}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Increase quiet hours start`}
                          disabled={savingAttention}
                          onPress={() => setQuietStartDraft((prev) => stepQuietHour(prev, 1))}
                          className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                        >
                          <Text textRole="footnote" className="font-t3-semibold text-foreground">
                            +
                          </Text>
                        </Pressable>
                      </View>
                    </View>

                    <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5">
                      <Text textRole="footnote" className="font-t3-medium text-foreground">
                        <T>End hour</T>
                      </Text>
                      <View className="flex-row items-center gap-2">
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Decrease quiet hours end`}
                          disabled={savingAttention}
                          onPress={() => setQuietEndDraft((prev) => stepQuietHour(prev, -1))}
                          className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                        >
                          <Text textRole="footnote" className="font-t3-semibold text-foreground">
                            -
                          </Text>
                        </Pressable>
                        <Text
                          textRole="footnote"
                          className="min-w-[54px] text-center font-t3-medium text-foreground"
                        >
                          {formatQuietHour(quietEndDraft)}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Increase quiet hours end`}
                          disabled={savingAttention}
                          onPress={() => setQuietEndDraft((prev) => stepQuietHour(prev, 1))}
                          className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                        >
                          <Text textRole="footnote" className="font-t3-semibold text-foreground">
                            +
                          </Text>
                        </Pressable>
                      </View>
                    </View>

                    <View className="gap-2 border-t border-border-subtle px-4 py-3">
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>Timezone (optional)</T>
                      </Text>
                      <AppTextInput
                        accessibilityLabel={gt`Quiet hours timezone`}
                        value={quietTimezoneDraft}
                        onChangeText={setQuietTimezoneDraft}
                        placeholder={snapshot.serverTimeZone ?? gt`Server local`}
                        autoCapitalize="none"
                        autoCorrect={false}
                      />

                      {!quietRangeValid ? (
                        <Text textRole="caption" className="text-danger-foreground">
                          <T>Start and end hours must be different.</T>
                        </Text>
                      ) : null}
                      {!quietTimezoneValid ? (
                        <Text textRole="caption" className="text-danger-foreground">
                          <T>Enter a valid IANA timezone (for example, America/New_York or UTC).</T>
                        </Text>
                      ) : null}

                      <View className="flex-row justify-end gap-2 pt-1">
                        <Button
                          label={gt`Cancel`}
                          tone="secondary"
                          size="compact"
                          onPress={() => {
                            setQuietHoursEnabledDraft(quietHoursBaseline?.enabled ?? false);
                            setQuietStartDraft(quietHoursBaseline?.startHour ?? 22);
                            setQuietEndDraft(quietHoursBaseline?.endHour ?? 7);
                            setQuietTimezoneDraft(quietHoursBaseline?.timezone ?? "");
                            setEditingQuietHours(false);
                          }}
                        />
                        <Button
                          label={savingAttention ? gt`Saving…` : gt`Save`}
                          tone="primary"
                          size="compact"
                          disabled={
                            savingAttention ||
                            !quietHoursDirty ||
                            !quietRangeValid ||
                            !quietTimezoneValid
                          }
                          loading={savingAttention}
                          onPress={() => void handleSaveQuietHours()}
                        />
                      </View>
                    </View>
                  </>
                ) : null}
              </View>
            </View>

            <View className="gap-2">
              <View className="flex-row items-center justify-between gap-2 px-2">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  <T>Review policy</T>
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt({
                    context: "review policy max rounds badge",
                  })`Max ${{ max: serverReviewPolicy.maxRounds }}`}
                </Text>
              </View>

              <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
                <View className="flex-row items-center justify-between gap-3 px-4 py-3">
                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    <T>Max review rounds</T>
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Decrease max review rounds`}
                      disabled={
                        !canUpdateConfig ||
                        savingReviewPolicy ||
                        config === null ||
                        serverReviewPolicy.maxRounds <= 1
                      }
                      onPress={() => void handleStepMaxReviewRounds(-1)}
                      className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                    >
                      <Text textRole="footnote" className="font-t3-semibold text-foreground">
                        -
                      </Text>
                    </Pressable>
                    <Text
                      textRole="footnote"
                      className="min-w-[24px] text-center font-t3-semibold text-foreground"
                    >
                      {serverReviewPolicy.maxRounds}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Increase max review rounds`}
                      disabled={
                        !canUpdateConfig ||
                        savingReviewPolicy ||
                        config === null ||
                        serverReviewPolicy.maxRounds >= MAX_PROJECT_HUB_REVIEW_ROUNDS
                      }
                      onPress={() => void handleStepMaxReviewRounds(1)}
                      className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                    >
                      <Text textRole="footnote" className="font-t3-semibold text-foreground">
                        +
                      </Text>
                    </Pressable>
                  </View>
                </View>

                <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                  <Text
                    textRole="footnote"
                    className="min-w-0 flex-1 font-t3-medium text-foreground"
                  >
                    <T>Escalate unresolved P1</T>
                  </Text>
                  <ThemedSwitch
                    accessibilityLabel={gt`Escalate unresolved P1`}
                    value={serverReviewPolicy.escalateUnresolvedP1}
                    disabled={!canUpdateConfig || savingReviewPolicy || config === null}
                    onValueChange={() => void handleToggleEscalateUnresolvedP1()}
                  />
                </View>
              </View>
            </View>

            {props.onOpenProjectSettings || canDisableHub ? (
              <View className="gap-2">
                <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
                  {props.onOpenProjectSettings ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        props.project
                          ? gt`Project settings for ${{ project: props.project.title }}`
                          : gt`Project settings`
                      }
                      onPress={() => {
                        setHubSettingsOpen(false);
                        props.onOpenProjectSettings?.();
                      }}
                      className="flex-row items-center justify-between gap-3 px-4 py-3 active:bg-subtle/60"
                    >
                      <View className="flex-row items-center gap-2.5">
                        <SymbolView
                          name="gearshape"
                          size={16}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text textRole="footnote" className="font-t3-medium text-foreground">
                          <T>Project settings</T>
                        </Text>
                      </View>
                      <SymbolView
                        name="chevron.right"
                        size={13}
                        tintColorClassName="accent-chevron"
                      />
                    </Pressable>
                  ) : null}

                  {canDisableHub ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={disablingHub ? gt`Turning off…` : gt`Turn off Hub`}
                      disabled={disablingHub}
                      onPress={() => {
                        requestDisableProjectHub({
                          environmentId,
                          projectId,
                          canDisable: canDisableHub,
                          disabling: disablingHub,
                          config,
                          confirm: (onConfirm) => {
                            Dialog.confirm({
                              title: gt`Turn off Project Hub?`,
                              message: gt`Turning the Hub off stops Coordinator wakes and scheduled timers. All Memory, Board, and Artifact data stays intact so you can re-enable the Hub anytime.`,
                              confirmText: gt`Turn off Hub`,
                              destructive: true,
                              onConfirm,
                            });
                          },
                          setDisabling: setDisablingHub,
                          disableHub,
                          onError: (cause) => {
                            Dialog.alert(
                              gt`Failed to turn off Project Hub`,
                              formatEnvironmentQueryError(cause, resolveMessage),
                            );
                          },
                        });
                      }}
                      className={
                        props.onOpenProjectSettings
                          ? "flex-row items-center gap-2.5 border-t border-border-subtle px-4 py-3.5 active:bg-subtle/60"
                          : "flex-row items-center gap-2.5 px-4 py-3.5 active:bg-subtle/60"
                      }
                    >
                      <SymbolView
                        name="slash.circle"
                        size={16}
                        tintColorClassName="accent-danger-foreground"
                      />
                      <Text textRole="footnote" className="font-t3-semibold text-danger-foreground">
                        {disablingHub ? gt`Turning off…` : gt`Turn off Project Hub`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {canDisableHub ? (
                  <Text textRole="caption" className="px-2 text-foreground-muted">
                    <T>
                      Stop Coordinator wakes and scheduled timers for this project. All Memory,
                      Board, Artifacts, and settings stay intact so you can turn it back on anytime.
                    </T>
                  </Text>
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        </Sheet>
      ) : null}

      {readingOutboxMessage !== null ? (
        <Sheet
          title={readingOutboxMessage.title}
          dismissDisabled={busyOutboxId === readingOutboxMessage.id}
          onClose={() => setReadingOutboxId(null)}
        >
          <ScrollView
            className="flex-1 bg-sheet"
            contentContainerClassName="gap-4 px-4 py-4 pb-12"
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
          >
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <View className="flex-row flex-wrap items-center gap-2">
                <StatusPill
                  {...outboxLevelTone(readingOutboxMessage.level, resolveMessage)}
                  size="compact"
                />
                <Text textRole="caption" className="text-foreground-muted">
                  {formatHubTimestamp(readingOutboxMessage.createdAt, resolveMessage)}
                </Text>
              </View>
              {readingOutboxMessage.status !== "pending" &&
              readingOutboxMessage.status !== "delivered" ? (
                <Text textRole="caption" className="text-foreground-muted">
                  {readingOutboxMessage.status === "read" ? gt`Read` : gt`Dismissed`}
                </Text>
              ) : null}
            </View>

            {readingOutboxMessage.body.trim().length > 0 ? (
              <ProjectHubMarkdown
                environmentId={environmentId}
                markdown={readingOutboxMessage.body}
                onOpenThreadLink={(threadId) => {
                  setReadingOutboxId(null);
                  props.onOpenThread(threadId);
                }}
              />
            ) : null}

            <OutboxQuestionChoices
              environmentId={environmentId}
              message={readingOutboxMessage}
              supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
              customReplyDraft={customDraftsById.get(readingOutboxMessage.id)}
              onCustomReplyDraftChange={(next) =>
                setCustomDraft(readingOutboxMessage.id, next, readingOutboxMessage)
              }
              onAnswered={applyOutboxMessageUpdate}
            />

            <View className="flex-row flex-wrap items-center gap-2 pt-2">
              {readingOutboxMessage.relatedArtifactId ? (
                <Chip
                  label={gt`Open artifact`}
                  icon="cube"
                  size="small"
                  onPress={() => {
                    const artifactId = readingOutboxMessage.relatedArtifactId!;
                    setReadingOutboxId(null);
                    props.onOpenArtifact(artifactId);
                  }}
                />
              ) : null}
              {(readingOutboxMessage.status === "pending" ||
                readingOutboxMessage.status === "delivered") &&
              canMarkOutbox ? (
                <Chip
                  label={gt`Mark read`}
                  icon="checkmark.circle"
                  size="small"
                  disabled={busyOutboxId === readingOutboxMessage.id}
                  onPress={() => void handleMarkRead(readingOutboxMessage.id)}
                />
              ) : null}
              {readingOutboxMessage.status !== "dismissed" && canDismissOutbox ? (
                <Chip
                  label={gt`Dismiss`}
                  icon="xmark"
                  size="small"
                  disabled={busyOutboxId === readingOutboxMessage.id}
                  onPress={() => void handleDismiss(readingOutboxMessage.id)}
                />
              ) : null}
            </View>
          </ScrollView>
        </Sheet>
      ) : null}

      {coordinatorPickerOpen ? (
        <Sheet
          title={gt`Coordinator Model`}
          dismissDisabled={savingCoordinatorModel}
          onClose={() => setCoordinatorPickerOpen(false)}
        >
          <ScrollView
            className="flex-1 bg-sheet"
            contentContainerClassName="gap-4 px-4 py-4 pb-10"
            contentInsetAdjustmentBehavior="automatic"
          >
            <View>
              <SelectionRow
                title={gt({ context: "coordinator model preference unset" })`Inherit default`}
                subtitle={gt`Use the project default model for Coordinator sessions.`}
                selected={coordinatorModelSelection === null}
                isFirst
                isLast
                disabled={coordinatorControlsDisabled}
                onPress={() => void handleSaveCoordinatorModel(null, { closePicker: true })}
              />
            </View>

            {coordinatorProviderGroups.map((group) => (
              <View key={group.providerKey} className="gap-1.5">
                <Text
                  textRole="caption"
                  className="px-2 font-t3-semibold uppercase text-foreground-muted"
                >
                  {group.providerLabel}
                </Text>
                <View>
                  {group.models.map((option, index) => {
                    const isSelected =
                      coordinatorModelSelection !== null &&
                      option.selection.instanceId === coordinatorModelSelection.instanceId &&
                      option.selection.model === coordinatorModelSelection.model;
                    return (
                      <SelectionRow
                        key={option.key}
                        title={option.label}
                        subtitle={option.subtitle}
                        leading={
                          <ProviderIcon
                            iconUrl={option.providerIconUrl}
                            provider={option.providerDriver}
                            size={18}
                          />
                        }
                        selected={isSelected}
                        isFirst={index === 0}
                        isLast={index === group.models.length - 1}
                        disabled={coordinatorControlsDisabled || option.isUnavailable}
                        onPress={() =>
                          void handleSaveCoordinatorModel(
                            pickCoordinatorModelSelection(
                              coordinatorModelSelection,
                              option.selection,
                            ),
                            { closePicker: true },
                          )
                        }
                      />
                    );
                  })}
                </View>
              </View>
            ))}
          </ScrollView>
        </Sheet>
      ) : null}
    </ScrollView>
  );
}
