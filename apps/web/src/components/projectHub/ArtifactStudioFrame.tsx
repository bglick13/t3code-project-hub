import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectArtifactContent,
  ProjectArtifactMeta,
  ProjectHubSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { htmlRenderThemeMessage } from "@t3tools/shared/htmlRender";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, DatabaseIcon, LayoutDashboardIcon, RefreshCwIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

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
  artifactStudioJsonCacheKey,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  collectAllowedProjectThreadIds,
  createStudioRefreshGate,
  isTrustedStudioMessageEvent,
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

function readCachedEntriesForSelection(
  projectId: ProjectId,
  selected: ReadonlyArray<ProjectArtifactMeta>,
): ReadonlyMap<string, ArtifactStudioCachedJsonEntry> {
  const entries = new Map<string, ArtifactStudioCachedJsonEntry>();
  for (const artifact of selected) {
    const key = artifactStudioJsonCacheKey(projectId, artifact.id, artifact.currentVersion);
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
  const refreshGateRef = useRef(createStudioRefreshGate());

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
    .map((artifact) => artifactStudioJsonCacheKey(projectId, artifact.id, artifact.currentVersion))
    .join("|");

  const [refreshNonce, setRefreshNonce] = useState(0);
  const [refreshingJson, setRefreshingJson] = useState(false);
  const [jsonEntries, setJsonEntries] = useState<
    ReadonlyMap<string, ArtifactStudioCachedJsonEntry>
  >(() => readCachedEntriesForSelection(projectId, selectedJsonArtifacts));

  const [pendingCreateTask, setPendingCreateTask] = useState<PendingCreateTaskIntent | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);

  const getSelectedJsonArtifacts = useStableCallback(() => selectedJsonArtifacts);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches uncached bound JSON artifacts via RPC, keyed by (artifactId, currentVersion) so unchanged blobs are never refetched.
  useEffect(() => {
    let cancelled = false;
    const requestedKeys = new Set(
      jsonSelectionSignature.length > 0 ? jsonSelectionSignature.split("|") : [],
    );
    const selection = getSelectedJsonArtifacts().filter((artifact) =>
      requestedKeys.has(
        artifactStudioJsonCacheKey(projectId, artifact.id, artifact.currentVersion),
      ),
    );
    const uncached = selection.filter((artifact) => {
      const key = artifactStudioJsonCacheKey(projectId, artifact.id, artifact.currentVersion);
      return refreshNonce < 0 || sharedArtifactStudioJsonCache.get(key) === undefined;
    });

    void (async () => {
      if (uncached.length > 0) {
        await Promise.resolve();
        if (cancelled) return;
        setRefreshingJson(true);
        await Promise.all(
          uncached.map(async (artifact) => {
            const key = artifactStudioJsonCacheKey(projectId, artifact.id, artifact.currentVersion);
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
              { reportFailure: false },
            );
            if (result._tag === "Success") {
              sharedArtifactStudioJsonCache.set(
                key,
                parseBoundedStudioJsonContent(result.value.content),
              );
            } else {
              sharedArtifactStudioJsonCache.set(key, {
                byteSize: 0,
                data: null,
                parseError: formatEnvironmentQueryError(result.cause),
                truncated: false,
              });
            }
          }),
        );
      } else {
        await Promise.resolve();
      }
      if (cancelled) return;
      setJsonEntries(readCachedEntriesForSelection(projectId, getSelectedJsonArtifacts()));
      setRefreshingJson(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [
    registry,
    environmentId,
    projectId,
    jsonSelectionSignature,
    refreshNonce,
    getSelectedJsonArtifacts,
  ]);

  const payload = buildArtifactStudioPayload({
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

  const docKey = `${loaded.artifact.id}:v${loaded.version.version}:${loaded.version.sha256}`;
  const [compiledDoc, setCompiledDoc] = useState<{
    readonly key: string;
    readonly srcDoc: string;
  }>(() => ({
    key: docKey,
    srcDoc: buildArtifactStudioSrcDoc({
      html: loaded.content,
      initialData: payload,
      theme,
    }),
  }));

  if (compiledDoc.key !== docKey) {
    setCompiledDoc({
      key: docKey,
      srcDoc: buildArtifactStudioSrcDoc({
        html: loaded.content,
        initialData: payload,
        theme,
      }),
    });
  }

  const postToIframe = useStableCallback(
    (nextPayload: ArtifactStudioDataPayload, nextTheme: ArtifactStudioTheme) => {
      const target = iframeRef.current?.contentWindow;
      if (!target) return;
      const dataMessage: ArtifactStudioDataMessage = {
        type: ARTIFACT_STUDIO_DATA_MESSAGE_TYPE,
        revision: nextPayload.revision,
        data: nextPayload,
      };
      const themeMessage: ArtifactStudioThemeMessage = {
        type: ARTIFACT_STUDIO_THEME_MESSAGE_TYPE,
        theme: nextTheme,
      };
      target.postMessage(dataMessage, "*");
      target.postMessage(themeMessage, "*");
      target.postMessage(htmlRenderThemeMessage(nextTheme), "*");
    },
  );

  const postIntentResult = useStableCallback((message: ArtifactStudioIntentResultMessage) => {
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes live Hub snapshot revisions, bound JSON datasets, and host theme variables into the sandboxed iframe via postMessage.
  useEffect(() => {
    postToIframe(payload, theme);
  }, [payload, theme, postToIframe]);

  const invalidateAndRefreshSources = useStableCallback((targetSlugs?: ReadonlyArray<string>) => {
    const normalizedTargets =
      targetSlugs && targetSlugs.length > 0
        ? new Set(targetSlugs.map((slug) => slug.trim().toLowerCase()))
        : null;
    for (const artifact of getSelectedJsonArtifacts()) {
      if (normalizedTargets === null || normalizedTargets.has(artifact.slug.toLowerCase())) {
        sharedArtifactStudioJsonCache.invalidateArtifact(projectId, artifact.id);
      }
    }
    setRefreshNonce((prev) => prev + 1);
  });

  const handleManualRefresh = () => {
    refreshGateRef.current.reset();
    invalidateAndRefreshSources();
  };

  const handleWindowMessage = useStableCallback((event: MessageEvent) => {
    if (!isTrustedStudioMessageEvent(event, iframeRef.current)) return;
    const intent = parseArtifactStudioIntent(event.data);
    if (intent === null) return;

    if (intent.action === "open_thread") {
      const allowedThreads = collectAllowedProjectThreadIds(
        snapshot,
        projectThreads.map((thread) => thread.id),
      );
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
      setPendingCreateTask({
        requestId: intent.requestId,
        payload: intent.payload,
      });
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
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to external window postMessage action intents originating from the sandboxed Artifact Studio iframe.
  useEffect(() => {
    window.addEventListener("message", handleWindowMessage);
    return () => {
      window.removeEventListener("message", handleWindowMessage);
    };
  }, [handleWindowMessage]);

  const handleDismissCreateTask = () => {
    if (creatingTask) return;
    if (pendingCreateTask !== null) {
      postIntentResult({
        type: ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE,
        ...(pendingCreateTask.requestId !== undefined
          ? { requestId: pendingCreateTask.requestId }
          : {}),
        action: "create_task",
        ok: false,
        error: ARTIFACT_STUDIO_INTENT_ERRORS.canceledByUser,
      });
    }
    setPendingCreateTask(null);
  };

  const handleConfirmCreateTask = async () => {
    if (pendingCreateTask === null || creatingTask || !canCreateTask) return;
    const { payload: taskPayload, requestId } = pendingCreateTask;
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
        ref={iframeRef}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={compiledDoc.srcDoc}
        title={loaded.artifact.title}
        onLoad={() => postToIframe(payload, theme)}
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
