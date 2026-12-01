import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  ArtifactCommentAnchorSelector,
  EnvironmentId,
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactKind,
  ProjectArtifactMeta,
  ProjectArtifactVersion,
  ProjectHubSnapshot,
  ProjectId,
  ResolvedArtifactCommentAnchor,
  ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveIcon,
  CodeIcon,
  EyeIcon,
  FileCodeIcon,
  MessageSquareIcon,
  PinIcon,
  PlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ArtifactCommentRail } from "./ArtifactCommentRail";
import { ArtifactMarkdownAnnotator } from "./ArtifactMarkdownAnnotator";
import { ArtifactStudioFrame } from "./ArtifactStudioFrame";
import { ArtifactStudioTemplatePicker } from "./ArtifactStudioTemplatePicker";
import {
  artifactKindLabel,
  formatByteSize,
  formatHubTimestamp,
  formatJsonContent,
  HUB_DETAIL_MIN_WIDTH,
  HUB_LIST_DEFAULT_FRACTION,
  HUB_LIST_DEFAULT_WIDTH,
  HUB_LIST_MAX_WIDTH,
  HUB_LIST_MIN_WIDTH,
  parseCsvTokens,
  slugifyTitle,
} from "./projectHubUtils";

type ArtifactKindFilter = "all" | ProjectArtifactKind;
type ArtifactCollectionFilter = "active" | "archived";

const ARTIFACT_COLLECTIONS: ReadonlyArray<{
  readonly value: ArtifactCollectionFilter;
  readonly label: string;
}> = [
  { value: "active", label: msg("Active", { $context: "artifact collection filter" }) },
  { value: "archived", label: msg("Archived", { $context: "artifact collection filter" }) },
];

function sortArtifacts(
  artifacts: ReadonlyArray<ProjectArtifactMeta>,
): ReadonlyArray<ProjectArtifactMeta> {
  return [...artifacts].toSorted((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

interface PendingArtifactCommentDraft {
  readonly artifactId: string;
  readonly artifactVersion: number;
  readonly selector: ArtifactCommentAnchorSelector;
}

interface ArtifactCommentsState {
  readonly artifactId: string | null;
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly activeAnchorId: string | null;
}

const NO_COMMENT_THREADS: ReadonlyArray<ProjectArtifactCommentThread> = [];
const COMMENTS_RAIL_DEFAULT_WIDTH = 340;
const COMMENTS_RAIL_MIN_WIDTH = 260;
const COMMENTS_RAIL_MAX_WIDTH = 560;

function upsertArtifactCommentThread(
  threads: ReadonlyArray<ProjectArtifactCommentThread>,
  thread: ProjectArtifactCommentThread,
): ReadonlyArray<ProjectArtifactCommentThread> {
  const index = threads.findIndex((existing) => existing.anchor.id === thread.anchor.id);
  if (index === -1) return [...threads, thread];
  return threads.map((existing, i) => (i === index ? thread : existing));
}

const ARTIFACT_KINDS: ReadonlyArray<{
  readonly value: ProjectArtifactKind;
  readonly label: string;
}> = [
  { value: "markdown", label: msg("Markdown") },
  { value: "html", label: msg("HTML") },
  { value: "json", label: msg("JSON") },
  { value: "code_ref", label: msg("Code Ref") },
  { value: "file_ref", label: msg("File Ref") },
  { value: "image", label: msg("Image") },
];

export function ProjectHubArtifactsTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
  requestedArtifactId,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly requestedArtifactId?: string | null;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const { fits: splitFits, observeRow: observeSplitRow } = useSplitFits(
    HUB_LIST_MIN_WIDTH + HUB_DETAIL_MIN_WIDTH,
  );

  const activeArtifacts = sortArtifacts(snapshot.artifacts.filter((a) => a.archivedAt === null));
  const snapshotArchivedArtifacts = sortArtifacts(
    snapshot.artifacts.filter((a) => a.archivedAt !== null),
  );

  const [collection, setCollection] = useState<ArtifactCollectionFilter>("active");
  const [archivedArtifacts, setArchivedArtifacts] =
    useState<ReadonlyArray<ProjectArtifactMeta> | null>(null);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const [archivedError, setArchivedError] = useState<string | null>(null);
  const [archivedRefreshNonce, setArchivedRefreshNonce] = useState(0);
  const [archivingArtifactId, setArchivingArtifactId] = useState<string | null>(null);

  const [filterText, setFilterText] = useState("");
  const [kindFilter, setKindFilter] = useState<ArtifactKindFilter>("all");
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(
    () => requestedArtifactId ?? activeArtifacts[0]?.id ?? null,
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [rawView, setRawView] = useState(false);

  const [loaded, setLoaded] = useState<ProjectArtifactContent | null>(null);
  const [versions, setVersions] = useState<ReadonlyArray<ProjectArtifactVersion>>([]);
  const [loadingContent, setLoadingContent] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);

  const [showPublishForm, setShowPublishForm] = useState(false);
  const [pubTitle, setPubTitle] = useState("");
  const [pubSlug, setPubSlug] = useState("");
  const [pubKind, setPubKind] = useState<ProjectArtifactKind>("markdown");
  const [pubTags, setPubTags] = useState("");
  const [pubSummary, setPubSummary] = useState("");
  const [pubChangeNote, setPubChangeNote] = useState("");
  const [pubContent, setPubContent] = useState("");
  const [publishing, setPublishing] = useState(false);

  // Keyed by the selection that loaded them so late responses for another artifact are dropped.
  const [comments, setComments] = useState<ArtifactCommentsState>(() => ({
    artifactId: selectedArtifactId,
    threads: NO_COMMENT_THREADS,
    activeAnchorId: null,
  }));
  const [loadingComments, setLoadingComments] = useState(false);
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  // Without a choice for the selected artifact, the rail opens only when it has comment threads.
  const [commentsPaneChoice, setCommentsPaneChoice] = useState<{
    readonly artifactId: string | null;
    readonly open: boolean;
  } | null>(null);
  const { fits: commentsRailFits, observeRow: observeCommentsRailRow } = useSplitFits(
    COMMENTS_RAIL_MIN_WIDTH + HUB_DETAIL_MIN_WIDTH,
  );
  const commentsRailRef = useRef<HTMLDivElement | null>(null);
  const [narrowPaneView, setNarrowPaneView] = useState<"document" | "comments">("document");
  const [scrollTarget, setScrollTarget] = useState<{
    readonly threadId: string;
    readonly nonce: number;
  } | null>(null);
  const [pendingDraft, setPendingDraft] = useState<PendingArtifactCommentDraft | null>(null);
  const [resolvedAnchors, setResolvedAnchors] = useState<
    ReadonlyMap<string, ResolvedArtifactCommentAnchor>
  >(() => new Map());
  const [submittingDraft, setSubmittingDraft] = useState(false);
  const [submittingReplyAnchorId, setSubmittingReplyAnchorId] = useState<string | null>(null);
  const [resolvingAnchorId, setResolvingAnchorId] = useState<string | null>(null);

  const canCreateComment = useAtomValue(
    serverEnvironment.projectHubArtifactCreateComment.permissionAtom(environmentId),
  );
  const canReplyComment = useAtomValue(
    serverEnvironment.projectHubArtifactReplyComment.permissionAtom(environmentId),
  );
  const canResolveComment = useAtomValue(
    serverEnvironment.projectHubArtifactResolveComment.permissionAtom(environmentId),
  );

  const canPublish = useAtomValue(
    serverEnvironment.projectHubArtifactPublish.permissionAtom(environmentId),
  );
  const canPin = useAtomValue(
    serverEnvironment.projectHubArtifactPin.permissionAtom(environmentId),
  );
  const canArchive = useAtomValue(
    serverEnvironment.projectHubArtifactArchive.permissionAtom(environmentId),
  );
  const publishArtifact = useAtomCommand(serverEnvironment.projectHubArtifactPublish, {
    reportFailure: false,
  });
  const pinArtifact = useAtomCommand(serverEnvironment.projectHubArtifactPin, {
    reportFailure: false,
  });
  const archiveArtifact = useAtomCommand(serverEnvironment.projectHubArtifactArchive, {
    reportFailure: false,
  });
  const createArtifactComment = useAtomCommand(serverEnvironment.projectHubArtifactCreateComment, {
    reportFailure: false,
  });
  const replyArtifactComment = useAtomCommand(serverEnvironment.projectHubArtifactReplyComment, {
    reportFailure: false,
  });
  const resolveArtifactComment = useAtomCommand(
    serverEnvironment.projectHubArtifactResolveComment,
    {
      reportFailure: false,
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads archived artifacts from the server when viewing the Archived collection or when the hub revision updates.
  useEffect(() => {
    if (collection !== "archived" || snapshot.revision < 0 || archivedRefreshNonce < 0) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactList,
        {
          environmentId,
          input: { projectId, archivedOnly: true },
        },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        setArchivedArtifacts(sortArtifacts(result.value.artifacts));
        setArchivedError(null);
      } else {
        setArchivedError(formatEnvironmentQueryError(result.cause));
      }
      setLoadingArchived(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [registry, environmentId, projectId, collection, snapshot.revision, archivedRefreshNonce]);

  const effectiveArchivedArtifacts = archivedArtifacts ?? snapshotArchivedArtifacts;
  const collectionArtifacts =
    collection === "archived" ? effectiveArchivedArtifacts : activeArtifacts;

  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredArtifacts = collectionArtifacts.filter((artifact) => {
    if (kindFilter !== "all" && artifact.kind !== kindFilter) return false;
    if (!normalizedFilter) return true;
    return (
      artifact.title.toLowerCase().includes(normalizedFilter) ||
      artifact.slug.toLowerCase().includes(normalizedFilter) ||
      artifact.summary.toLowerCase().includes(normalizedFilter) ||
      artifact.tags.some((tag) => tag.toLowerCase().includes(normalizedFilter))
    );
  });

  const selectedMeta =
    selectedArtifactId === null
      ? null
      : (collectionArtifacts.find((a) => a.id === selectedArtifactId) ??
        activeArtifacts.find((a) => a.id === selectedArtifactId) ??
        effectiveArchivedArtifacts.find((a) => a.id === selectedArtifactId) ??
        null);
  const selectedIsMarkdown = (selectedMeta?.kind ?? loaded?.artifact.kind) === "markdown";
  const commentThreads = comments.threads;
  const activeCommentId = comments.activeAnchorId;
  const setActiveCommentId = (anchorId: string | null) => {
    setComments((prev) =>
      prev.activeAnchorId === anchorId ? prev : { ...prev, activeAnchorId: anchorId },
    );
  };
  const mergeCommentThread = (
    scopeArtifactId: string | null,
    thread: ProjectArtifactCommentThread,
    options?: { readonly activate?: boolean },
  ) => {
    setComments((prev) => {
      if (scopeArtifactId === null || prev.artifactId !== scopeArtifactId) return prev;
      return {
        ...prev,
        threads: upsertArtifactCommentThread(prev.threads, thread),
        activeAnchorId: options?.activate ? thread.anchor.id : prev.activeAnchorId,
      };
    });
  };
  const effectiveVersion =
    selectedVersion === null
      ? (selectedMeta?.currentVersion ??
        (loaded?.artifact.id === selectedArtifactId ? loaded.artifact.currentVersion : null))
      : selectedVersion;
  const selectedInSnapshot =
    selectedArtifactId !== null &&
    snapshot.artifacts.some((artifact) => artifact.id === selectedArtifactId);
  // Refresh when an open artifact drops out of the active snapshot (e.g. archived elsewhere) or updates while absent.
  const missingArtifactRefreshKey =
    selectedArtifactId !== null && !selectedInSnapshot ? snapshot.revision : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected artifact content and version history from server RPCs.
  useEffect(() => {
    if (
      selectedArtifactId === null ||
      (missingArtifactRefreshKey !== null && missingArtifactRefreshKey < 0)
    ) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const [contentRes, historyRes] = await Promise.all([
        runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactRead,
          {
            environmentId,
            input: {
              projectId,
              artifactIdOrSlug: selectedArtifactId,
              ...(effectiveVersion !== null ? { version: effectiveVersion } : {}),
            },
          },
          { reportFailure: false },
        ),
        runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactHistory,
          {
            environmentId,
            input: { projectId, artifactId: selectedArtifactId },
          },
          { reportFailure: false },
        ),
      ]);
      if (cancelled) return;
      if (contentRes._tag === "Success") {
        setLoaded(contentRes.value);
        setLoadError(null);
      } else {
        setLoaded(null);
        setLoadError(formatEnvironmentQueryError(contentRes.cause));
      }
      if (historyRes._tag === "Success") {
        setVersions(historyRes.value.versions);
      }
      setLoadingContent(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    registry,
    environmentId,
    projectId,
    selectedArtifactId,
    effectiveVersion,
    missingArtifactRefreshKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads and live-refreshes inline artifact comment threads for Markdown artifacts when selection or hub revision updates.
  useEffect(() => {
    if (selectedArtifactId === null || !selectedIsMarkdown || snapshot.revision < 0) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactListComments,
        {
          environmentId,
          input: {
            projectId,
            artifactId: selectedArtifactId,
            includeResolved: true,
          },
        },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        const loadedThreads = result.value.comments;
        setComments((prev) => ({
          artifactId: selectedArtifactId,
          threads: loadedThreads,
          activeAnchorId: prev.artifactId === selectedArtifactId ? prev.activeAnchorId : null,
        }));
      }
      setLoadingComments(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    registry,
    environmentId,
    projectId,
    selectedArtifactId,
    selectedIsMarkdown,
    snapshot.revision,
  ]);

  const handleSelectArtifact = (artifactId: string) => {
    setLoadingContent(true);
    setLoadingComments(true);
    setSelectedArtifactId(artifactId);
    setSelectedVersion(null);
    setRawView(false);
    setComments({ artifactId, threads: NO_COMMENT_THREADS, activeAnchorId: null });
    setPendingDraft(null);
    setResolvedAnchors(new Map());
    setNarrowPaneView("document");
  };

  const handleAnchorsResolved = (resolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor>) => {
    setResolvedAnchors((prev) => {
      if (prev.size === resolved.size) {
        let identical = true;
        for (const [id, nextVal] of resolved) {
          const prevVal = prev.get(id);
          if (
            prevVal === undefined ||
            prevVal.status !== nextVal.status ||
            prevVal.startOffset !== nextVal.startOffset ||
            prevVal.endOffset !== nextVal.endOffset ||
            prevVal.matchKind !== nextVal.matchKind
          ) {
            identical = false;
            break;
          }
        }
        if (identical) return prev;
      }
      return resolved;
    });
  };

  const handleStartComment = (selector: ArtifactCommentAnchorSelector) => {
    if (loaded === null) return;
    setPendingDraft({
      artifactId: loaded.artifact.id,
      artifactVersion: loaded.version.version,
      selector,
    });
    setActiveCommentId(null);
    setCommentsPaneChoice({ artifactId: selectedArtifactId, open: true });
    setNarrowPaneView("comments");
  };

  const handleSelectHighlight = (anchorId: string) => {
    const selectThread = () => {
      setActiveCommentId(anchorId);
      setCommentsPaneChoice({ artifactId: selectedArtifactId, open: true });
      setNarrowPaneView("comments");
    };
    if (commentsRailFits) {
      selectThread();
      return;
    }
    // A tight pane hides the document, and the focused highlight with it, so focus follows the thread.
    flushSync(selectThread);
    const rail = commentsRailRef.current;
    const card = rail?.querySelector<HTMLElement>(
      `[data-artifact-comment-card="${CSS.escape(anchorId)}"] button`,
    );
    (card ?? rail)?.focus();
  };

  const handleFocusThreadCard = (anchorId: string) => {
    setActiveCommentId(anchorId);
    setScrollTarget((prev) => ({ threadId: anchorId, nonce: (prev?.nonce ?? 0) + 1 }));
    setNarrowPaneView("document");
  };

  const handleSubmitDraft = async (body: string): Promise<boolean> => {
    if (
      loaded === null ||
      pendingDraft === null ||
      pendingDraft.artifactId !== loaded.artifact.id ||
      pendingDraft.artifactVersion !== loaded.version.version
    ) {
      return false;
    }
    const draft = pendingDraft;
    setSubmittingDraft(true);
    const result = await createArtifactComment({
      environmentId,
      input: {
        projectId,
        artifactId: draft.artifactId,
        artifactVersion: draft.artifactVersion,
        quote: draft.selector.quote,
        prefixContext: draft.selector.prefixContext,
        suffixContext: draft.selector.suffixContext,
        startOffset: draft.selector.startOffset,
        endOffset: draft.selector.endOffset,
        body,
      },
    });
    setSubmittingDraft(false);
    if (result._tag === "Success") {
      mergeCommentThread(draft.artifactId, result.value, { activate: true });
      setPendingDraft((prev) => (prev === draft ? null : prev));
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt("Failed to add inline comment"),
      description: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
    return false;
  };

  const handleSubmitReply = async (anchorId: string, body: string): Promise<boolean> => {
    const scopeArtifactId = selectedArtifactId;
    setSubmittingReplyAnchorId(anchorId);
    const result = await replyArtifactComment({
      environmentId,
      input: {
        projectId,
        anchorId,
        body,
      },
    });
    setSubmittingReplyAnchorId(null);
    if (result._tag === "Success") {
      mergeCommentThread(scopeArtifactId, result.value);
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt("Failed to reply to comment"),
      description: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
    return false;
  };

  const handleToggleResolve = async (anchorId: string, resolved: boolean): Promise<void> => {
    const scopeArtifactId = selectedArtifactId;
    setResolvingAnchorId(anchorId);
    const result = await resolveArtifactComment({
      environmentId,
      input: {
        projectId,
        anchorId,
        resolved,
      },
    });
    setResolvingAnchorId(null);
    if (result._tag === "Success") {
      mergeCommentThread(scopeArtifactId, result.value);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to update comment status"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleVersionChange = (versionStr: string | null) => {
    if (versionStr === null) return;
    const parsed = Number.parseInt(versionStr, 10);
    if (Number.isNaN(parsed)) return;
    setLoadingContent(true);
    setSelectedVersion(parsed);
    setPendingDraft(null);
  };

  const handleSelectCollection = (nextCollection: ArtifactCollectionFilter) => {
    if (nextCollection === "archived") {
      if (collection === "archived" && loadingArchived) return;
      setCollection("archived");
      setLoadingArchived(true);
      setArchivedError(null);
      setArchivedRefreshNonce((prev) => prev + 1);
      return;
    }
    if (collection === nextCollection) return;
    setCollection(nextCollection);
  };

  const handleRetryArchived = () => {
    if (loadingArchived) return;
    setLoadingArchived(true);
    setArchivedError(null);
    setArchivedRefreshNonce((prev) => prev + 1);
  };

  const handleTogglePin = async () => {
    const meta = selectedMeta ?? loaded?.artifact;
    if (!meta) return;
    setPinning(true);
    const result = await pinArtifact({
      environmentId,
      input: {
        projectId,
        artifactId: meta.id,
        pinned: !meta.pinned,
      },
    });
    setPinning(false);
    if (result._tag === "Success") {
      setLoaded((prev) =>
        prev && prev.artifact.id === result.value.id ? { ...prev, artifact: result.value } : prev,
      );
      toastManager.add({
        type: "success",
        title: result.value.pinned ? gt("Artifact pinned") : gt("Artifact unpinned"),
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to update pin state"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSetArchived = async (artifactId: string, archived: boolean) => {
    if (!canArchive || archivingArtifactId !== null) return;
    setArchivingArtifactId(artifactId);
    const result = await archiveArtifact({
      environmentId,
      input: {
        projectId,
        artifactId,
        archived,
      },
    });
    setArchivingArtifactId(null);
    if (result._tag === "Success") {
      const updated = result.value;
      setLoaded((prev) =>
        prev && prev.artifact.id === updated.id ? { ...prev, artifact: updated } : prev,
      );
      setArchivedArtifacts((prev) => {
        const base = prev ?? snapshotArchivedArtifacts;
        return archived
          ? sortArtifacts([updated, ...base.filter((item) => item.id !== updated.id)])
          : base.filter((item) => item.id !== updated.id);
      });
      toastManager.add({
        type: "success",
        title: archived ? gt("Artifact archived") : gt("Artifact restored"),
      });
    } else {
      toastManager.add({
        type: "error",
        title: archived ? gt("Failed to archive artifact") : gt("Failed to restore artifact"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handlePublish = async () => {
    const trimmedTitle = pubTitle.trim();
    const trimmedSlug = (pubSlug.trim() || slugifyTitle(trimmedTitle)).trim();
    if (!trimmedTitle || !trimmedSlug) {
      toastManager.add({ type: "error", title: gt("Enter an artifact title and slug") });
      return;
    }
    const tags = parseCsvTokens(pubTags);
    setPublishing(true);
    const result = await publishArtifact({
      environmentId,
      input: {
        projectId,
        slug: trimmedSlug,
        title: trimmedTitle,
        kind: pubKind,
        summary: pubSummary.trim(),
        ...(tags.length > 0 ? { tags } : {}),
        content: pubContent,
        ...(pubChangeNote.trim() ? { changeNote: pubChangeNote.trim() } : {}),
      },
    });
    setPublishing(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Published {title} (v{version})", {
          title: result.value.artifact.title,
          version: result.value.version.version,
        }),
      });
      const publishedId = result.value.artifact.id;
      setLoaded(result.value);
      setSelectedArtifactId(publishedId);
      setComments((prev) =>
        prev.artifactId === publishedId
          ? prev
          : { artifactId: publishedId, threads: NO_COMMENT_THREADS, activeAnchorId: null },
      );
      setSelectedVersion(null);
      setPendingDraft(null);
      setShowPublishForm(false);
      setPubTitle("");
      setPubSlug("");
      setPubTags("");
      setPubSummary("");
      setPubChangeNote("");
      setPubContent("");
    } else {
      toastManager.add({
        type: "error",
        title: gt("Failed to publish artifact"),
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const fresherLoadedMeta =
    loaded !== null &&
    loaded.artifact.id === selectedArtifactId &&
    (selectedMeta === null || loaded.artifact.updatedAt >= selectedMeta.updatedAt)
      ? loaded.artifact
      : null;
  const displayArtifact = fresherLoadedMeta ?? selectedMeta ?? loaded?.artifact ?? null;
  const openCommentCount = commentThreads.filter((t) => t.anchor.resolvedAt === null).length;
  const isMarkdownPreview = loaded !== null && loaded.artifact.kind === "markdown" && !rawView;
  const showCommentsPane =
    commentsPaneChoice !== null && commentsPaneChoice.artifactId === selectedArtifactId
      ? commentsPaneChoice.open
      : commentThreads.length > 0;
  // A tight detail pane swaps between document and comments instead of squeezing both.
  const commentsSwapWithDocument = showCommentsPane && !commentsRailFits;
  const toggleCommentsPane = () => {
    if (!showCommentsPane) setNarrowPaneView("comments");
    setCommentsPaneChoice({ artifactId: selectedArtifactId, open: !showCommentsPane });
  };
  const openCommentsRailFromStrip = () => {
    // The strip unmounts as the rail opens, so hand keyboard focus to the rail.
    flushSync(toggleCommentsPane);
    commentsRailRef.current?.focus();
  };
  const activePendingDraftAnchor =
    pendingDraft !== null &&
    loaded !== null &&
    pendingDraft.artifactId === loaded.artifact.id &&
    pendingDraft.artifactVersion === loaded.version.version
      ? pendingDraft.selector
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-56">
            <Input
              size="sm"
              type="search"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
              placeholder={gt("Filter artifacts by title, tag...")}
              aria-label={gt("Filter artifacts")}
            />
          </div>
          <div className="w-36">
            <Select
              value={kindFilter}
              onValueChange={(value) => {
                if (value !== null) setKindFilter(value as ArtifactKindFilter);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Filter by kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">
                  <T>All kinds</T>
                </SelectItem>
                {ARTIFACT_KINDS.map((kind) => (
                  <SelectItem key={kind.value} value={kind.value}>
                    {resolveMessage(kind.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <div
            className="flex items-center gap-1"
            role="group"
            aria-label={gt("Artifact collection")}
          >
            {ARTIFACT_COLLECTIONS.map((entry) => (
              <Button
                key={entry.value}
                size="xs"
                variant={collection === entry.value ? "secondary" : "ghost"}
                aria-pressed={collection === entry.value}
                onClick={() => handleSelectCollection(entry.value)}
              >
                {resolveMessage(entry.label)}
              </Button>
            ))}
          </div>
        </div>

        {canPublish ? (
          <div className="flex flex-wrap items-center gap-2">
            <ArtifactStudioTemplatePicker
              environmentId={environmentId}
              projectId={projectId}
              existingArtifacts={snapshot.artifacts}
              onPublished={(published) => {
                setLoaded(published);
                setLoadError(null);
                setLoadingContent(false);
                setSelectedArtifactId(published.artifact.id);
                setSelectedVersion(null);
                setRawView(false);
              }}
            />
            <Button
              size="sm"
              variant={showPublishForm ? "secondary" : "default"}
              onClick={() => setShowPublishForm((prev) => !prev)}
            >
              <PlusIcon />
              <T>Publish Artifact</T>
            </Button>
          </div>
        ) : null}
      </div>

      {canPublish && showPublishForm ? (
        <div className="border-b border-border bg-card/60 px-6 py-4">
          <div className="mx-auto flex max-w-4xl flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Publish Artifact</T>
              </h3>
              <Button size="xs" variant="ghost" onClick={() => setShowPublishForm(false)}>
                <T>Close</T>
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                size="sm"
                value={pubTitle}
                onChange={(event) => {
                  setPubTitle(event.target.value);
                  if (!pubSlug) setPubSlug(slugifyTitle(event.target.value));
                }}
                placeholder={gt("Title (e.g. Architecture Diagram)")}
                aria-label={gt("Artifact title")}
              />
              <Input
                size="sm"
                font="mono"
                value={pubSlug}
                onChange={(event) => setPubSlug(event.target.value)}
                placeholder="slug-identifier"
                aria-label={gt("Artifact slug")}
              />
              <Select
                value={pubKind}
                onValueChange={(value) => {
                  if (value !== null) setPubKind(value as ProjectArtifactKind);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Artifact kind")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {ARTIFACT_KINDS.map((kind) => (
                    <SelectItem key={kind.value} value={kind.value}>
                      {resolveMessage(kind.label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                size="sm"
                value={pubSummary}
                onChange={(event) => setPubSummary(event.target.value)}
                placeholder={gt("Short summary")}
                aria-label={gt("Artifact summary")}
              />
              <Input
                size="sm"
                value={pubTags}
                onChange={(event) => setPubTags(event.target.value)}
                placeholder={gt("Tags (comma-separated)")}
                aria-label={gt("Artifact tags")}
              />
              <Input
                size="sm"
                value={pubChangeNote}
                onChange={(event) => setPubChangeNote(event.target.value)}
                placeholder={gt("Version change note")}
                aria-label={gt("Change note")}
              />
            </div>
            <Textarea
              rows={6}
              size="sm"
              value={pubContent}
              onChange={(event) => setPubContent(event.target.value)}
              placeholder={gt("Paste Markdown, HTML, JSON, or code reference content...")}
              aria-label={gt("Artifact content")}
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setShowPublishForm(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={publishing || !pubTitle.trim()}
                onClick={() => void handlePublish()}
              >
                {publishing ? <T>Publishing...</T> : <T>Publish</T>}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        ref={observeSplitRow}
        className={cn(
          "flex min-h-0 flex-1 divide-border",
          splitFits ? "flex-row divide-x" : "flex-col divide-y",
        )}
      >
        <ResizablePane
          as="aside"
          aria-label={gt("Artifacts")}
          resizable={splitFits}
          storageKey="t3code.projectHub.artifactListWidth"
          edge="right"
          defaultWidth={HUB_LIST_DEFAULT_WIDTH}
          defaultWidthFraction={HUB_LIST_DEFAULT_FRACTION}
          minWidth={HUB_LIST_MIN_WIDTH}
          maxWidth={HUB_LIST_MAX_WIDTH}
          contentMinWidth={HUB_DETAIL_MIN_WIDTH}
          resizeLabel={gt("Resize artifact list")}
          className="flex flex-col"
        >
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-1 p-2">
              {collection === "archived" && archivedError !== null ? (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground"
                >
                  <span>{archivedError}</span>
                  <div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={loadingArchived}
                      onClick={handleRetryArchived}
                    >
                      <T>Retry</T>
                    </Button>
                  </div>
                </div>
              ) : null}
              {collection === "archived" && loadingArchived && filteredArtifacts.length === 0 ? (
                <div className="flex items-center justify-center gap-2 px-2 py-8 text-xs text-muted-foreground">
                  <Spinner size="sm" />
                  <T>Loading archived artifacts...</T>
                </div>
              ) : filteredArtifacts.length === 0 ? (
                collection === "archived" && archivedError !== null ? null : (
                  <p className="px-2 py-8 text-center text-xs text-muted-foreground">
                    {collection === "archived" && !normalizedFilter && kindFilter === "all" ? (
                      <T>No archived artifacts.</T>
                    ) : (
                      <T>No artifacts match your filter.</T>
                    )}
                  </p>
                )
              ) : (
                filteredArtifacts.map((artifact) => {
                  const isSelected = selectedArtifactId === artifact.id;
                  const isArchived = artifact.archivedAt !== null;
                  return (
                    <div
                      key={artifact.id}
                      data-artifact-id={artifact.id}
                      className={
                        isSelected
                          ? "flex w-full items-start gap-1.5 rounded-md bg-accent px-2.5 py-2.5"
                          : "flex w-full items-start gap-1.5 rounded-md px-2.5 py-2.5 transition-colors hover:bg-accent/60"
                      }
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectArtifact(artifact.id)}
                        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1.5 text-left"
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <span className="line-clamp-1 text-sm font-medium text-foreground">
                            {artifact.title}
                          </span>
                          {artifact.pinned ? (
                            <PinIcon className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {isArchived ? (
                            <Badge variant="outline" size="sm">
                              <T>Archived</T>
                            </Badge>
                          ) : null}
                          <Badge variant="secondary" size="sm">
                            {artifactKindLabel(artifact.kind, resolveMessage)}
                          </Badge>
                          <Badge variant="outline" size="sm">
                            {`v${artifact.currentVersion}`}
                          </Badge>
                          {artifact.tags.slice(0, 3).map((tag) => (
                            <Badge key={tag} variant="outline" size="sm">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                        {artifact.summary ? (
                          <p className="line-clamp-2 text-xs text-muted-foreground">
                            {artifact.summary}
                          </p>
                        ) : null}
                      </button>
                      {canArchive ? (
                        isArchived ? (
                          <Button
                            size="xs"
                            variant="outline"
                            aria-label={gt("Restore artifact {title}", { title: artifact.title })}
                            disabled={archivingArtifactId === artifact.id}
                            onClick={() => void handleSetArchived(artifact.id, false)}
                          >
                            <RotateCcwIcon />
                            <T>Restore</T>
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            aria-label={gt("Archive artifact {title}", { title: artifact.title })}
                            disabled={archivingArtifactId === artifact.id}
                            onClick={() => void handleSetArchived(artifact.id, true)}
                          >
                            <ArchiveIcon />
                            <T>Archive</T>
                          </Button>
                        )
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </ResizablePane>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {displayArtifact === null ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
              <FileCodeIcon className="size-6 opacity-50" />
              <span>
                <T>Select an artifact to preview its contents.</T>
              </span>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-sm font-semibold text-foreground">
                      {displayArtifact.title}
                    </h2>
                    {displayArtifact.archivedAt !== null ? (
                      <Badge variant="outline" size="sm">
                        <T>Archived</T>
                      </Badge>
                    ) : null}
                    <Badge variant="secondary" size="sm">
                      {artifactKindLabel(displayArtifact.kind, resolveMessage)}
                    </Badge>
                    <span className="font-mono text-xs text-muted-foreground">
                      {displayArtifact.slug}
                    </span>
                  </div>
                  {displayArtifact.summary ? (
                    <p className="text-xs text-muted-foreground">{displayArtifact.summary}</p>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {displayArtifact.kind === "markdown" && !rawView ? (
                    <Button
                      size="xs"
                      variant={showCommentsPane ? "secondary" : "outline"}
                      aria-pressed={showCommentsPane}
                      onClick={toggleCommentsPane}
                    >
                      <MessageSquareIcon />
                      <T>
                        Comments (<Var>{openCommentCount}</Var>)
                      </T>
                    </Button>
                  ) : null}

                  {displayArtifact.kind === "markdown" || displayArtifact.kind === "html" ? (
                    <Button size="xs" variant="outline" onClick={() => setRawView((prev) => !prev)}>
                      {rawView ? <EyeIcon /> : <CodeIcon />}
                      {rawView ? <T>Preview</T> : <T>Raw</T>}
                    </Button>
                  ) : null}

                  {versions.length > 0 ? (
                    <div className="w-36">
                      <Select
                        value={String(loaded?.version.version ?? displayArtifact.currentVersion)}
                        onValueChange={handleVersionChange}
                      >
                        <SelectTrigger size="xs" aria-label={gt("Artifact version")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {versions.map((ver) => (
                            <SelectItem key={ver.id} value={String(ver.version)}>
                              {`v${ver.version} (${formatHubTimestamp(ver.createdAt, resolveMessage)})`}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}

                  {canPin ? (
                    <Button
                      size="xs"
                      variant={displayArtifact.pinned ? "secondary" : "outline"}
                      disabled={pinning}
                      onClick={() => void handleTogglePin()}
                    >
                      <PinIcon />
                      {displayArtifact.pinned ? <T>Pinned</T> : <T>Pin</T>}
                    </Button>
                  ) : null}

                  {canArchive ? (
                    displayArtifact.archivedAt !== null ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={archivingArtifactId === displayArtifact.id}
                        onClick={() => void handleSetArchived(displayArtifact.id, false)}
                      >
                        <RotateCcwIcon />
                        <T>Restore</T>
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={archivingArtifactId === displayArtifact.id}
                        onClick={() => void handleSetArchived(displayArtifact.id, true)}
                      >
                        <ArchiveIcon />
                        <T>Archive</T>
                      </Button>
                    )
                  ) : null}
                </div>
              </div>

              {isMarkdownPreview ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  {commentsSwapWithDocument ? (
                    <div className="flex items-center gap-1.5 border-b border-border px-4 py-1.5">
                      <Button
                        size="xs"
                        variant={narrowPaneView === "document" ? "secondary" : "ghost"}
                        aria-pressed={narrowPaneView === "document"}
                        onClick={() => setNarrowPaneView("document")}
                      >
                        <T>Document</T>
                      </Button>
                      <Button
                        size="xs"
                        variant={narrowPaneView === "comments" ? "secondary" : "ghost"}
                        aria-pressed={narrowPaneView === "comments"}
                        onClick={() => setNarrowPaneView("comments")}
                      >
                        <T>
                          Comments (<Var>{openCommentCount}</Var>)
                        </T>
                      </Button>
                    </div>
                  ) : null}

                  <div ref={observeCommentsRailRow} className="flex min-h-0 flex-1">
                    <div
                      className={
                        commentsSwapWithDocument && narrowPaneView === "comments"
                          ? "hidden"
                          : "flex min-h-0 min-w-0 flex-1 flex-col"
                      }
                    >
                      <ScrollArea className="min-h-0 flex-1">
                        <div className="flex flex-col gap-3 p-4">
                          {loadingContent ? (
                            <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                              <Spinner size="sm" />
                              <T>Loading artifact...</T>
                            </div>
                          ) : loadError ? (
                            <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                              {loadError}
                            </div>
                          ) : (
                            <>
                              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                <span>
                                  <T>
                                    Version v<Var>{loaded.version.version}</Var>
                                  </T>
                                </span>
                                <span>{formatByteSize(loaded.version.byteSize)}</span>
                                <span>
                                  {formatHubTimestamp(loaded.version.createdAt, resolveMessage)}
                                </span>
                                {loaded.version.changeNote ? (
                                  <span>
                                    <T>
                                      Note: <Var>{loaded.version.changeNote}</Var>
                                    </T>
                                  </span>
                                ) : null}
                                {loaded.artifact.sourcePath ? (
                                  <span className="font-mono">{loaded.artifact.sourcePath}</span>
                                ) : null}
                              </div>

                              <ArtifactMarkdownAnnotator
                                artifactKey={`${loaded.artifact.id}:${loaded.version.version}`}
                                artifactVersion={loaded.version.version}
                                markdown={loaded.content}
                                cwd={workspaceRoot}
                                environmentId={environmentId}
                                threads={commentThreads}
                                showResolved={showResolvedComments}
                                activeThreadId={activeCommentId}
                                scrollTarget={scrollTarget}
                                pendingDraftAnchor={activePendingDraftAnchor}
                                canComment={canCreateComment}
                                onStartComment={handleStartComment}
                                onSelectThread={handleSelectHighlight}
                                onAnchorsResolved={handleAnchorsResolved}
                              />
                            </>
                          )}
                        </div>
                      </ScrollArea>
                    </div>

                    {showCommentsPane ? (
                      <ResizablePane
                        resizable={!commentsSwapWithDocument}
                        storageKey="t3code.projectHub.artifactCommentsWidth"
                        edge="left"
                        defaultWidth={COMMENTS_RAIL_DEFAULT_WIDTH}
                        minWidth={COMMENTS_RAIL_MIN_WIDTH}
                        maxWidth={COMMENTS_RAIL_MAX_WIDTH}
                        contentMinWidth={HUB_DETAIL_MIN_WIDTH}
                        resizeLabel={gt("Resize comments")}
                        className={cn(
                          "flex-col",
                          commentsSwapWithDocument
                            ? narrowPaneView === "document"
                              ? "hidden"
                              : "flex"
                            : "flex border-l border-border",
                        )}
                      >
                        <div
                          ref={commentsRailRef}
                          role="region"
                          aria-label={gt("Artifact comments")}
                          tabIndex={-1}
                          className="flex min-h-0 flex-1 flex-col outline-none"
                        >
                          <ArtifactCommentRail
                            environmentId={environmentId}
                            workspaceRoot={workspaceRoot}
                            viewingVersion={loaded.version.version}
                            threads={commentThreads}
                            resolvedAnchors={resolvedAnchors}
                            loading={loadingComments}
                            showResolved={showResolvedComments}
                            onToggleShowResolved={() => setShowResolvedComments((prev) => !prev)}
                            activeThreadId={activeCommentId}
                            onFocusThread={handleFocusThreadCard}
                            pendingDraftAnchor={activePendingDraftAnchor}
                            submittingDraft={submittingDraft}
                            onCancelDraft={() => setPendingDraft(null)}
                            onSubmitDraft={handleSubmitDraft}
                            submittingReplyAnchorId={submittingReplyAnchorId}
                            resolvingAnchorId={resolvingAnchorId}
                            canCreateComment={canCreateComment}
                            canReplyComment={canReplyComment}
                            canResolveComment={canResolveComment}
                            onSubmitReply={handleSubmitReply}
                            onToggleResolve={handleToggleResolve}
                          />
                        </div>
                      </ResizablePane>
                    ) : (
                      <div className="flex w-9 shrink-0 flex-col items-center gap-1 border-l border-border py-2">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt("Show comments ({count})", { count: openCommentCount })}
                          aria-expanded={false}
                          onClick={openCommentsRailFromStrip}
                        >
                          <MessageSquareIcon />
                        </Button>
                        {openCommentCount > 0 ? (
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {openCommentCount}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <ScrollArea className="min-h-0 flex-1">
                  <div className="flex flex-col gap-3 p-4">
                    {loadingContent ? (
                      <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                        <Spinner size="sm" />
                        <T>Loading artifact...</T>
                      </div>
                    ) : loadError ? (
                      <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
                        {loadError}
                      </div>
                    ) : loaded ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span>
                            <T>
                              Version v<Var>{loaded.version.version}</Var>
                            </T>
                          </span>
                          <span>{formatByteSize(loaded.version.byteSize)}</span>
                          <span>
                            {formatHubTimestamp(loaded.version.createdAt, resolveMessage)}
                          </span>
                          {loaded.version.changeNote ? (
                            <span>
                              <T>
                                Note: <Var>{loaded.version.changeNote}</Var>
                              </T>
                            </span>
                          ) : null}
                          {loaded.artifact.sourcePath ? (
                            <span className="font-mono">{loaded.artifact.sourcePath}</span>
                          ) : null}
                        </div>

                        {loaded.artifact.kind === "html" && !rawView ? (
                          <ArtifactStudioFrame
                            environmentId={environmentId}
                            projectId={projectId}
                            snapshot={snapshot}
                            loaded={loaded}
                            onOpenThread={onOpenThread}
                          />
                        ) : loaded.artifact.kind === "markdown" && !rawView ? (
                          <ArtifactMarkdownAnnotator
                            artifactKey={`${loaded.artifact.id}:${loaded.version.version}`}
                            artifactVersion={loaded.version.version}
                            markdown={loaded.content}
                            cwd={workspaceRoot}
                            environmentId={environmentId}
                            threads={commentThreads}
                            showResolved={showResolvedComments}
                            activeThreadId={activeCommentId}
                            scrollTarget={scrollTarget}
                            pendingDraftAnchor={activePendingDraftAnchor}
                            canComment={canCreateComment}
                            onStartComment={handleStartComment}
                            onSelectThread={handleSelectHighlight}
                            onAnchorsResolved={handleAnchorsResolved}
                          />
                        ) : loaded.artifact.kind === "image" &&
                          !rawView &&
                          (loaded.content.startsWith("data:image/") ||
                            loaded.content.startsWith("https://") ||
                            loaded.content.startsWith("http://")) ? (
                          <div className="flex justify-center rounded-md border border-border bg-card p-4">
                            <img
                              src={loaded.content}
                              alt={loaded.artifact.title}
                              className="max-h-[520px] max-w-full rounded object-contain"
                            />
                          </div>
                        ) : (
                          <pre className="overflow-x-auto whitespace-pre-wrap rounded-md border border-border bg-card p-4 font-mono text-xs text-foreground">
                            <code>
                              {loaded.artifact.kind === "json"
                                ? formatJsonContent(loaded.content)
                                : loaded.content}
                            </code>
                          </pre>
                        )}
                      </>
                    ) : null}
                  </div>
                </ScrollArea>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
