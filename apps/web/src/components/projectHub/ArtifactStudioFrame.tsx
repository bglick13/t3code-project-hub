import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectArtifactContent,
  ProjectArtifactMeta,
  ProjectHubSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, DatabaseIcon, LayoutDashboardIcon, RefreshCwIcon } from "lucide-react";
import { type ContextType, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useHtmlRenderTheme } from "../../hooks/useHtmlRenderTheme";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useThreadShellsForProjectRefs } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
  ARTIFACT_STUDIO_INTENT_ERRORS,
  ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
  MAX_STUDIO_JSON_ARTIFACT_BYTES,
  MAX_STUDIO_JSON_SOURCES,
  MAX_STUDIO_TOTAL_JSON_BYTES,
  artifactStudioJsonCacheKey,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  collectAllowedProjectThreadIds,
  createArtifactStudioBridgeToken,
  createOverBudgetStudioJsonEntry,
  createStudioRefreshGate,
  isTrustedStudioMessageEvent,
  parseArtifactStudioHandshake,
  parseArtifactStudioIntent,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  sharedArtifactStudioJsonCache,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioCreateTaskPayload,
  type ArtifactStudioDataMessage,
  type ArtifactStudioDataPayload,
  type ArtifactStudioIntentResultMessage,
  type ArtifactStudioTheme,
  type ArtifactStudioThemeMessage,
} from "./artifactStudioBridge";

interface PendingCreateTaskIntent {
  readonly requestId?: string | undefined;
  readonly payload: ArtifactStudioCreateTaskPayload;
}

interface ActiveStudioBridge {
  readonly bridgeToken: string;
  port: MessagePort | null;
  handshakeCompleted: boolean;
  loadCount: number;
  severed: boolean;
}

interface PendingRefreshRequest {
  requested: boolean;
  /** `null` means invalidate all selected slugs; an empty/non-empty set targets specific slugs; `undefined` means re-check uncached only. */
  slugs: Set<string> | null | undefined;
}

function severStudioBridge(bridge: ActiveStudioBridge): void {
  bridge.severed = true;
  if (bridge.port !== null) {
    bridge.port.onmessage = null;
    bridge.port.close();
    bridge.port = null;
  }
}

async function fetchUncachedStudioJsonArtifacts(input: {
  readonly registry: ContextType<typeof RegistryContext>;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly selection: ReadonlyArray<ProjectArtifactMeta>;
  readonly uncached: ReadonlyArray<ProjectArtifactMeta>;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { registry, environmentId, projectId, selection, uncached, signal } = input;
  let cumulativeBytes = 0;
  for (const artifact of selection) {
    const cached = sharedArtifactStudioJsonCache.get(
      artifactStudioJsonCacheKey(environmentId, projectId, artifact.id, artifact.currentVersion),
    );
    if (cached !== undefined && !cached.truncated && cached.parseError === null) {
      cumulativeBytes += cached.byteSize;
    }
  }

  for (const artifact of uncached) {
    if (signal.aborted) return;
    const key = artifactStudioJsonCacheKey(
      environmentId,
      projectId,
      artifact.id,
      artifact.currentVersion,
    );

    // Pre-check version metadata byte size before downloading full JSON blob over RPC.
    const historyResult = await runAtomCommand(
      registry,
      serverEnvironment.projectHubArtifactHistory,
      {
        environmentId,
        input: { projectId, artifactId: artifact.id },
      },
      { reportFailure: false, signal },
    );
    if (signal.aborted || isAtomCommandInterrupted(historyResult)) return;

    if (historyResult._tag === "Success") {
      const versionMeta = historyResult.value.versions.find(
        (entry) => entry.version === artifact.currentVersion,
      );
      if (versionMeta !== undefined) {
        if (versionMeta.byteSize > MAX_STUDIO_JSON_ARTIFACT_BYTES) {
          sharedArtifactStudioJsonCache.set(
            key,
            createOverBudgetStudioJsonEntry(versionMeta.byteSize, MAX_STUDIO_JSON_ARTIFACT_BYTES),
          );
          continue;
        }
        if (cumulativeBytes + versionMeta.byteSize > MAX_STUDIO_TOTAL_JSON_BYTES) {
          sharedArtifactStudioJsonCache.set(key, {
            byteSize: versionMeta.byteSize,
            data: null,
            parseError: `Cumulative live JSON payload exceeds ${Math.round(MAX_STUDIO_TOTAL_JSON_BYTES / 1024)} KB budget`,
            truncated: true,
          });
          continue;
        }
      }
    }

    const result = await runAtomCommand(
      registry,
      serverEnvironment.projectHubArtifactRead,
      {
        environmentId,
        input: {
          projectId,
          artifactIdOrSlug: artifact.id,
          version: artifact.currentVersion,
        },
      },
      { reportFailure: false, signal },
    );
    if (signal.aborted || isAtomCommandInterrupted(result)) return;

    if (result._tag === "Success") {
      const parsed = parseBoundedStudioJsonContent(result.value.content);
      sharedArtifactStudioJsonCache.set(key, parsed);
      if (!parsed.truncated && parsed.parseError === null) {
        cumulativeBytes += parsed.byteSize;
      }
    } else {
      sharedArtifactStudioJsonCache.set(key, {
        byteSize: 0,
        data: null,
        parseError: formatEnvironmentQueryError(result.cause),
        truncated: false,
      });
    }
  }
}

function readCachedEntriesForSelection(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  selected: ReadonlyArray<ProjectArtifactMeta>,
): ReadonlyMap<string, ArtifactStudioCachedJsonEntry> {
  const entries = new Map<string, ArtifactStudioCachedJsonEntry>();
  for (const artifact of selected) {
    const key = artifactStudioJsonCacheKey(
      environmentId,
      projectId,
      artifact.id,
      artifact.currentVersion,
    );
    const cached = sharedArtifactStudioJsonCache.get(key);
    if (cached !== undefined) {
      entries.set(key, cached);
    }
  }
  return entries;
}

export function ArtifactStudioFrame({
  environmentId,
  projectId,
  snapshot,
  loaded,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly loaded: ProjectArtifactContent;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const theme = useHtmlRenderTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<ActiveStudioBridge | null>(null);
  const refreshGateRef = useRef(createStudioRefreshGate());
  const inFlightBatchRef = useRef<{
    readonly scopeKey: string;
    readonly controller: AbortController;
  } | null>(null);
  const pendingRefreshRef = useRef<PendingRefreshRequest>({
    requested: false,
    slugs: undefined,
  });

  const projectThreads = useThreadShellsForProjectRefs([scopeProjectRef(environmentId, projectId)]);
  const canCreateTask = useAtomValue(
    serverEnvironment.projectHubBoardCreateTask.permissionAtom(environmentId),
  );
  const createTask = useAtomCommand(serverEnvironment.projectHubBoardCreateTask, {
    reportFailure: false,
  });

  const declaredSlugs = parseDeclaredStudioJsonSources(loaded.content);
  const { selected: selectedJsonArtifacts, missing: missingSlugs } = selectStudioJsonArtifacts(
    snapshot.artifacts,
    declaredSlugs,
  );
  const jsonSelectionSignature = selectedJsonArtifacts
    .map((artifact) =>
      artifactStudioJsonCacheKey(environmentId, projectId, artifact.id, artifact.currentVersion),
    )
    .join("|");
  const fetchScopeKey = `${environmentId}:${projectId}:${loaded.artifact.id}`;

  const [refreshNonce, setRefreshNonce] = useState(0);
  const [refreshingJson, setRefreshingJson] = useState(false);
  const [jsonEntries, setJsonEntries] = useState<
    ReadonlyMap<string, ArtifactStudioCachedJsonEntry>
  >(() => readCachedEntriesForSelection(environmentId, projectId, selectedJsonArtifacts));

  const [pendingCreateTask, setPendingCreateTask] = useState<PendingCreateTaskIntent | null>(null);
  const pendingCreateTaskRef = useRef<PendingCreateTaskIntent | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);
  const creatingTaskRef = useRef(false);

  const getSelectedJsonArtifacts = useStableCallback(() => selectedJsonArtifacts);

  const invalidateSelectionInCache = useStableCallback(
    (targetSlugs: ReadonlySet<string> | null) => {
      for (const artifact of getSelectedJsonArtifacts()) {
        if (targetSlugs === null || targetSlugs.has(artifact.slug.toLowerCase())) {
          sharedArtifactStudioJsonCache.invalidateArtifact(environmentId, projectId, artifact.id);
        }
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts any in-flight JSON artifact fetch batch when the component unmounts or switches environment/project/artifact.
  useEffect(() => {
    const activeScopeKey = fetchScopeKey;
    return () => {
      if (
        inFlightBatchRef.current !== null &&
        inFlightBatchRef.current.scopeKey === activeScopeKey
      ) {
        inFlightBatchRef.current.controller.abort();
        inFlightBatchRef.current = null;
      }
      pendingRefreshRef.current = { requested: false, slugs: undefined };
    };
  }, [fetchScopeKey]);

  const startOrCoalesceJsonFetch = useStableCallback(
    (activeScopeKey: string, selectionSignature: string, nonce: number) => {
      if (inFlightBatchRef.current !== null) {
        if (inFlightBatchRef.current.scopeKey === activeScopeKey) {
          pendingRefreshRef.current.requested = true;
          return;
        }
        inFlightBatchRef.current.controller.abort();
        inFlightBatchRef.current = null;
      }

      const requestedKeys = new Set(
        selectionSignature.length > 0 ? selectionSignature.split("|") : [],
      );
      const selection = getSelectedJsonArtifacts()
        .filter((artifact) =>
          requestedKeys.has(
            artifactStudioJsonCacheKey(
              environmentId,
              projectId,
              artifact.id,
              artifact.currentVersion,
            ),
          ),
        )
        .slice(0, MAX_STUDIO_JSON_SOURCES);
      const uncached = selection.filter((artifact) => {
        const key = artifactStudioJsonCacheKey(
          environmentId,
          projectId,
          artifact.id,
          artifact.currentVersion,
        );
        return nonce < 0 || sharedArtifactStudioJsonCache.get(key) === undefined;
      });

      if (uncached.length === 0) {
        setJsonEntries(readCachedEntriesForSelection(environmentId, projectId, selection));
        setRefreshingJson(false);
        return;
      }

      const controller = new AbortController();
      const batch = { scopeKey: activeScopeKey, controller };
      inFlightBatchRef.current = batch;

      const finishBatch = () => {
        if (inFlightBatchRef.current === batch) {
          inFlightBatchRef.current = null;
        }
        if (controller.signal.aborted) return;

        const latestSelection = getSelectedJsonArtifacts();
        setJsonEntries(readCachedEntriesForSelection(environmentId, projectId, latestSelection));

        const queued = pendingRefreshRef.current;
        pendingRefreshRef.current = { requested: false, slugs: undefined };
        if (queued.requested) {
          if (queued.slugs !== undefined) {
            invalidateSelectionInCache(queued.slugs);
          }
          const hasUncached = latestSelection.some(
            (artifact) =>
              sharedArtifactStudioJsonCache.get(
                artifactStudioJsonCacheKey(
                  environmentId,
                  projectId,
                  artifact.id,
                  artifact.currentVersion,
                ),
              ) === undefined,
          );
          if (hasUncached) {
            setRefreshNonce((prev) => prev + 1);
          } else {
            setRefreshingJson(false);
          }
        } else {
          setRefreshingJson(false);
        }
      };

      void Promise.resolve()
        .then(async () => {
          if (controller.signal.aborted) return;
          setRefreshingJson(true);
          await fetchUncachedStudioJsonArtifacts({
            registry,
            environmentId,
            projectId,
            selection,
            uncached,
            signal: controller.signal,
          });
        })
        .then(finishBatch, finishBatch);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches uncached bound JSON artifacts via RPC with in-flight batch coalescing and AbortController cleanup.
  useEffect(() => {
    startOrCoalesceJsonFetch(fetchScopeKey, jsonSelectionSignature, refreshNonce);
  }, [fetchScopeKey, jsonSelectionSignature, refreshNonce, startOrCoalesceJsonFetch]);

  const payload = buildArtifactStudioPayload({
    environmentId,
    snapshot,
    artifact: {
      id: loaded.artifact.id,
      slug: loaded.artifact.slug,
      title: loaded.artifact.title,
      version: loaded.version.version,
    },
    declaredSlugs,
    selectedJsonArtifacts,
    missingSlugs,
    jsonEntriesByKey: jsonEntries,
    nowIso: loaded.version.createdAt,
  });

  const docKey = `${environmentId}:${projectId}:${loaded.artifact.id}:v${loaded.version.version}:${loaded.version.sha256}`;
  const [compiledDoc, setCompiledDoc] = useState<{
    readonly key: string;
    readonly bridgeToken: string;
    readonly srcDoc: string;
  }>(() => {
    const bridgeToken = createArtifactStudioBridgeToken();
    return {
      key: docKey,
      bridgeToken,
      srcDoc: buildArtifactStudioSrcDoc({
        html: loaded.content,
        initialData: payload,
        theme,
        bridgeToken,
      }),
    };
  });

  if (compiledDoc.key !== docKey) {
    const bridgeToken = createArtifactStudioBridgeToken();
    setPendingCreateTask(null);
    setCompiledDoc({
      key: docKey,
      bridgeToken,
      srcDoc: buildArtifactStudioSrcDoc({
        html: loaded.content,
        initialData: payload,
        theme,
        bridgeToken,
      }),
    });
  }

  const getLatestPayload = useStableCallback(() => payload);
  const getLatestTheme = useStableCallback(() => theme);

  const postToBridge = useStableCallback(
    (
      bridge: ActiveStudioBridge | null,
      nextPayload: ArtifactStudioDataPayload,
      nextTheme: ArtifactStudioTheme,
    ) => {
      if (bridge === null || bridge.severed || bridge.port === null) return;
      const dataMessage: ArtifactStudioDataMessage = {
        type: ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
        bridgeToken: bridge.bridgeToken,
        revision: nextPayload.revision,
        data: nextPayload,
      };
      const themeMessage: ArtifactStudioThemeMessage = {
        type: ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
        bridgeToken: bridge.bridgeToken,
        theme: nextTheme,
      };
      bridge.port.postMessage(dataMessage, []);
      bridge.port.postMessage(themeMessage, []);
    },
  );

  const postIntentResult = useStableCallback((message: ArtifactStudioIntentResultMessage) => {
    const bridge = bridgeRef.current;
    if (bridge === null || bridge.severed || bridge.port === null) return;
    bridge.port.postMessage(
      {
        ...message,
        bridgeToken: bridge.bridgeToken,
      },
      [],
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes live Hub snapshot revisions, bound JSON datasets, and host theme variables over the bound MessagePort.
  useEffect(() => {
    postToBridge(bridgeRef.current, payload, theme);
  }, [payload, theme, postToBridge]);

  const invalidateAndRefreshSources = useStableCallback((targetSlugs?: ReadonlyArray<string>) => {
    const normalizedTargets =
      targetSlugs && targetSlugs.length > 0
        ? new Set(targetSlugs.map((slug) => slug.trim().toLowerCase()))
        : null;

    if (inFlightBatchRef.current !== null && inFlightBatchRef.current.scopeKey === fetchScopeKey) {
      pendingRefreshRef.current.requested = true;
      if (normalizedTargets === null || pendingRefreshRef.current.slugs === null) {
        pendingRefreshRef.current.slugs = null;
      } else {
        const merged = new Set(pendingRefreshRef.current.slugs ?? []);
        for (const slug of normalizedTargets) merged.add(slug);
        pendingRefreshRef.current.slugs = merged;
      }
      return;
    }

    invalidateSelectionInCache(normalizedTargets);
    setRefreshNonce((prev) => prev + 1);
  });

  const handleManualRefresh = () => {
    refreshGateRef.current.reset();
    invalidateAndRefreshSources();
  };

  const handleBridgePortMessage = useStableCallback(
    (event: MessageEvent, bridge: ActiveStudioBridge) => {
      if (bridge !== bridgeRef.current || bridge.severed) return;
      const intent = parseArtifactStudioIntent(event.data);
      if (intent === null || intent.bridgeToken !== bridge.bridgeToken) return;

      if (intent.action === "open_thread") {
        const allowedThreads = collectAllowedProjectThreadIds(snapshot, projectThreads, {
          environmentId,
          projectId,
        });
        if (!allowedThreads.has(intent.payload.threadId)) {
          toastManager.add({
            type: "error",
            title: gt("Cannot open thread outside this project"),
          });
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.threadOutsideProject,
          });
          return;
        }
        if (onOpenThread) {
          onOpenThread(intent.payload.threadId);
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: true,
          });
        } else {
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "open_thread",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.navigationUnavailable,
          });
        }
        return;
      }

      if (intent.action === "create_task") {
        if (!canCreateTask) {
          toastManager.add({
            type: "error",
            title: gt("You do not have permission to create Board tasks"),
          });
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "create_task",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.permissionDenied,
          });
          return;
        }
        // Freeze the reviewed payload while a confirmation dialog is open so the iframe cannot swap it mid-approval.
        if (pendingCreateTaskRef.current !== null || creatingTaskRef.current) {
          postIntentResult({
            type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
            ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
            action: "create_task",
            ok: false,
            error: ARTIFACT_STUDIO_INTENT_ERRORS.createTaskPending,
          });
          return;
        }
        const nextPending: PendingCreateTaskIntent = {
          requestId: intent.requestId,
          payload: intent.payload,
        };
        pendingCreateTaskRef.current = nextPending;
        setPendingCreateTask(nextPending);
        return;
      }

      const gateResult = refreshGateRef.current.tryAcquire();
      if (!gateResult.allowed) {
        postIntentResult({
          type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
          ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
          action: "trigger_refresh",
          ok: false,
          error: ARTIFACT_STUDIO_INTENT_ERRORS.refreshRateLimited,
        });
        return;
      }
      invalidateAndRefreshSources(intent.payload?.slugs);
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(intent.requestId !== undefined ? { requestId: intent.requestId } : {}),
        action: "trigger_refresh",
        ok: true,
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Binds a one-time MessageChannel handshake keyed by the per-render bridgeToken before the iframe srcDoc executes.
  useLayoutEffect(() => {
    const bridge: ActiveStudioBridge = {
      bridgeToken: compiledDoc.bridgeToken,
      port: null,
      handshakeCompleted: false,
      loadCount: 0,
      severed: false,
    };
    bridgeRef.current = bridge;

    const handleHandshakeMessage = (event: MessageEvent) => {
      if (bridgeRef.current !== bridge || bridge.severed || bridge.handshakeCompleted) return;
      if (!isTrustedStudioMessageEvent(event, iframeRef.current)) return;
      const handshake = parseArtifactStudioHandshake(event.data);
      if (handshake === null || handshake.bridgeToken !== bridge.bridgeToken) return;
      const transferredPort = event.ports[0];
      if (transferredPort === undefined) return;

      bridge.handshakeCompleted = true;
      bridge.port = transferredPort;
      transferredPort.onmessage = (portEvent) => handleBridgePortMessage(portEvent, bridge);
      if (typeof transferredPort.start === "function") {
        transferredPort.start();
      }
      postToBridge(bridge, getLatestPayload(), getLatestTheme());
    };

    window.addEventListener("message", handleHandshakeMessage);
    return () => {
      window.removeEventListener("message", handleHandshakeMessage);
      severStudioBridge(bridge);
      if (bridgeRef.current === bridge) {
        bridgeRef.current = null;
      }
      pendingCreateTaskRef.current = null;
    };
  }, [
    compiledDoc.bridgeToken,
    getLatestPayload,
    getLatestTheme,
    handleBridgePortMessage,
    postToBridge,
  ]);

  const handleIframeLoad = () => {
    const bridge = bridgeRef.current;
    if (bridge === null) return;
    bridge.loadCount += 1;
    // Any load after the initial document means the iframe navigated/reloaded; sever the bridge immediately.
    if (bridge.loadCount > 1) {
      severStudioBridge(bridge);
      return;
    }
    postToBridge(bridge, payload, theme);
  };

  const handleDismissCreateTask = () => {
    if (creatingTaskRef.current) return;
    const activePending = pendingCreateTaskRef.current;
    if (activePending !== null) {
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(activePending.requestId !== undefined ? { requestId: activePending.requestId } : {}),
        action: "create_task",
        ok: false,
        error: ARTIFACT_STUDIO_INTENT_ERRORS.canceledByUser,
      });
    }
    pendingCreateTaskRef.current = null;
    setPendingCreateTask(null);
  };

  const handleConfirmCreateTask = async () => {
    const activePending = pendingCreateTaskRef.current;
    if (activePending === null || creatingTaskRef.current || !canCreateTask) return;
    const { payload: taskPayload, requestId } = activePending;
    creatingTaskRef.current = true;
    setCreatingTask(true);
    const result = await createTask({
      environmentId,
      input: {
        projectId,
        title: taskPayload.title,
        ...(taskPayload.description !== undefined ? { description: taskPayload.description } : {}),
        ...(taskPayload.labels !== undefined && taskPayload.labels.length > 0
          ? { labels: taskPayload.labels }
          : {}),
        ...(taskPayload.priority !== undefined ? { priority: taskPayload.priority } : {}),
        ...(taskPayload.channelName !== undefined ? { channelName: taskPayload.channelName } : {}),
      },
    });
    creatingTaskRef.current = false;
    setCreatingTask(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Created task #{seq}: {title}", {
          seq: result.value.seq,
          title: result.value.title,
        }),
      });
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(requestId !== undefined ? { requestId } : {}),
        action: "create_task",
        ok: true,
        task: {
          id: result.value.id,
          seq: result.value.seq,
          title: result.value.title,
        },
      });
      pendingCreateTaskRef.current = null;
      setPendingCreateTask(null);
    } else {
      const errorMessage = formatEnvironmentQueryError(result.cause, resolveMessage);
      toastManager.add({
        type: "error",
        title: gt("Failed to create task"),
        description: errorMessage,
      });
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(requestId !== undefined ? { requestId } : {}),
        action: "create_task",
        ok: false,
        error: errorMessage,
      });
    }
  };

  const jsonErrorCount = payload.sources.bound.filter(
    (entry) => entry.parseError !== null || entry.truncated,
  ).length;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card/70 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="info" size="sm">
            <LayoutDashboardIcon className="size-3" />
            <T>Artifact Studio</T>
          </Badge>
          <Badge variant="outline" size="sm">
            {`r${snapshot.revision}`}
          </Badge>
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <DatabaseIcon className="size-3" />
            {selectedJsonArtifacts.length > 0 ? (
              gt(
                "{count, plural, one {{count} JSON source} other {{count} JSON sources}} · {tasks} tasks",
                {
                  count: selectedJsonArtifacts.length,
                  tasks: snapshot.tasks.length,
                },
              )
            ) : (
              <T>
                Live Board (<Var>{snapshot.tasks.length}</Var> tasks)
              </T>
            )}
          </span>
          {missingSlugs.length > 0 ? (
            <Badge variant="warning" size="sm">
              <AlertTriangleIcon className="size-3" />
              {gt("Missing: {slugs}", { slugs: missingSlugs.join(", ") })}
            </Badge>
          ) : null}
          {jsonErrorCount > 0 ? (
            <Badge variant="warning" size="sm">
              <AlertTriangleIcon className="size-3" />
              {gt(
                "{count, plural, one {{count} dataset warning} other {{count} dataset warnings}}",
                {
                  count: jsonErrorCount,
                },
              )}
            </Badge>
          ) : null}
        </div>

        <Button
          size="xs"
          variant="ghost"
          disabled={refreshingJson}
          onClick={handleManualRefresh}
          aria-label={gt("Refresh dashboard data")}
        >
          <RefreshCwIcon />
          {refreshingJson ? <T>Refreshing...</T> : <T>Refresh Data</T>}
        </Button>
      </div>

      <iframe
        key={compiledDoc.bridgeToken}
        ref={iframeRef}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={compiledDoc.srcDoc}
        title={loaded.artifact.title}
        onLoad={handleIframeLoad}
        className="h-[560px] w-full rounded-md border border-border bg-background"
      />

      <AlertDialog
        open={pendingCreateTask !== null}
        onOpenChange={(open) => {
          if (!open) handleDismissCreateTask();
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Create Board task from dashboard?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The interactive artifact <Var>{loaded.artifact.title}</Var> requested creating a new
                task on this Project Hub Board. Review the details below before confirming.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>

          {pendingCreateTask !== null ? (
            <div className="flex flex-col gap-2 px-6 pb-4 text-xs">
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <div className="font-medium text-foreground">{pendingCreateTask.payload.title}</div>
                {pendingCreateTask.payload.description ? (
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    {pendingCreateTask.payload.description}
                  </p>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {pendingCreateTask.payload.channelName ? (
                    <Badge variant="secondary" size="sm">
                      {`#${pendingCreateTask.payload.channelName}`}
                    </Badge>
                  ) : null}
                  {pendingCreateTask.payload.priority !== undefined ? (
                    <Badge variant="outline" size="sm">
                      {gt("Priority {priority}", {
                        priority: pendingCreateTask.payload.priority,
                      })}
                    </Badge>
                  ) : null}
                  {pendingCreateTask.payload.labels?.map((label) => (
                    <Badge key={label} variant="outline" size="sm">
                      {label}
                    </Badge>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={creatingTask} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <AlertDialogAction
              disabled={creatingTask || !canCreateTask}
              onClick={() => void handleConfirmCreateTask()}
            >
              {creatingTask ? <T>Creating...</T> : <T>Create Task</T>}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
