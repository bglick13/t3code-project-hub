import type {
  ArtifactCommentAnchorSelector,
  EnvironmentId,
  ProjectArtifactCommentThread,
  ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  AtSignIcon,
  CheckCircle2Icon,
  MessageSquareIcon,
  RotateCcwIcon,
  SendIcon,
} from "lucide-react";
import { useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { formatHubTimestamp } from "./projectHubUtils";

function authorBadgeInitial(label: string): string {
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed[0]!.toUpperCase() : "?";
}

function appendCoordinatorMention(current: string): string {
  const trimmed = current.trimEnd();
  if (/(^|\s)@coordinator\b/i.test(trimmed)) {
    return current;
  }
  return trimmed.length === 0 ? "@coordinator " : `${trimmed} @coordinator `;
}

function DraftCommentComposer({
  pendingDraftAnchor,
  submittingDraft,
  onCancelDraft,
  onSubmitDraft,
}: {
  readonly pendingDraftAnchor: ArtifactCommentAnchorSelector;
  readonly submittingDraft: boolean;
  readonly onCancelDraft: () => void;
  readonly onSubmitDraft: (body: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draftBody, setDraftBody] = useState("");

  const handleDraftSubmit = async () => {
    const trimmed = draftBody.trim();
    if (!trimmed || submittingDraft) return;
    const ok = await onSubmitDraft(trimmed);
    if (ok) {
      setDraftBody("");
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          <T>New inline comment</T>
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setDraftBody("");
            onCancelDraft();
          }}
        >
          <T>Cancel</T>
        </Button>
      </div>
      <blockquote className="line-clamp-3 border-l-2 border-primary/60 pl-2 text-xs text-muted-foreground">
        {pendingDraftAnchor.quote}
      </blockquote>
      <Textarea
        autoFocus
        rows={3}
        size="sm"
        value={draftBody}
        onChange={(event) => setDraftBody(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void handleDraftSubmit();
          }
        }}
        placeholder={gt("Write a comment... Use @coordinator to notify the coordinator")}
        aria-label={gt("Inline comment text")}
      />
      <div className="flex items-center justify-between gap-2">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => setDraftBody((prev) => appendCoordinatorMention(prev))}
        >
          <AtSignIcon />
          <span>@coordinator</span>
        </Button>
        <Button
          size="xs"
          disabled={submittingDraft || !draftBody.trim()}
          onClick={() => void handleDraftSubmit()}
        >
          <SendIcon />
          {submittingDraft ? <T>Posting...</T> : <T>Comment</T>}
        </Button>
      </div>
    </div>
  );
}

export function ArtifactCommentRail({
  environmentId,
  workspaceRoot,
  viewingVersion,
  threads,
  resolvedAnchors,
  loading,
  showResolved,
  onToggleShowResolved,
  activeThreadId,
  onFocusThread,
  pendingDraftAnchor,
  submittingDraft,
  onCancelDraft,
  onSubmitDraft,
  submittingReplyAnchorId,
  resolvingAnchorId,
  canCreateComment,
  canReplyComment,
  canResolveComment,
  onSubmitReply,
  onToggleResolve,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | undefined;
  readonly viewingVersion: number;
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly resolvedAnchors: ReadonlyMap<string, ResolvedArtifactCommentAnchor>;
  readonly loading: boolean;
  readonly showResolved: boolean;
  readonly onToggleShowResolved: () => void;
  readonly activeThreadId: string | null;
  readonly onFocusThread: (anchorId: string) => void;
  readonly pendingDraftAnchor: ArtifactCommentAnchorSelector | null;
  readonly submittingDraft: boolean;
  readonly onCancelDraft: () => void;
  readonly onSubmitDraft: (body: string) => Promise<boolean>;
  readonly submittingReplyAnchorId: string | null;
  readonly resolvingAnchorId: string | null;
  readonly canCreateComment: boolean;
  readonly canReplyComment: boolean;
  readonly canResolveComment: boolean;
  readonly onSubmitReply: (anchorId: string, body: string) => Promise<boolean>;
  readonly onToggleResolve: (anchorId: string, resolved: boolean) => Promise<void>;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();

  const [replyDrafts, setReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const [openReplyAnchorId, setOpenReplyAnchorId] = useState<string | null>(null);

  const openThreads = threads.filter((thread) => thread.anchor.resolvedAt === null);
  const resolvedThreads = threads.filter((thread) => thread.anchor.resolvedAt !== null);
  const visibleThreads = (showResolved ? threads : openThreads).toSorted((a, b) => {
    const resA = resolvedAnchors.get(a.anchor.id);
    const resB = resolvedAnchors.get(b.anchor.id);
    const anchoredA = resA?.status === "anchored" && resA.startOffset !== null;
    const anchoredB = resB?.status === "anchored" && resB.startOffset !== null;
    if (anchoredA && anchoredB) {
      if (resA.startOffset! !== resB.startOffset!) {
        return resA.startOffset! - resB.startOffset!;
      }
    } else if (anchoredA !== anchoredB) {
      return anchoredA ? -1 : 1;
    }
    return a.anchor.createdAt.localeCompare(b.anchor.createdAt);
  });

  const handleReplySubmit = async (anchorId: string) => {
    const trimmed = (replyDrafts[anchorId] ?? "").trim();
    if (!trimmed || submittingReplyAnchorId === anchorId) return;
    const ok = await onSubmitReply(anchorId, trimmed);
    if (ok) {
      setReplyDrafts((prev) => ({ ...prev, [anchorId]: "" }));
      setOpenReplyAnchorId(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background/40">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <MessageSquareIcon className="size-3.5 text-muted-foreground" />
          <span className="text-xs font-semibold text-foreground">
            <T>Comments</T>
          </span>
          <Badge variant="secondary" size="sm">
            {openThreads.length}
          </Badge>
        </div>

        {resolvedThreads.length > 0 ? (
          <Button
            size="xs"
            variant={showResolved ? "secondary" : "ghost"}
            onClick={onToggleShowResolved}
          >
            {showResolved ? (
              <T>Hide resolved</T>
            ) : (
              <T>
                Show resolved (<Var>{resolvedThreads.length}</Var>)
              </T>
            )}
          </Button>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2.5 p-3">
          {pendingDraftAnchor !== null && canCreateComment ? (
            <DraftCommentComposer
              key={`${viewingVersion}:${pendingDraftAnchor.startOffset}:${pendingDraftAnchor.endOffset}:${pendingDraftAnchor.quote}`}
              pendingDraftAnchor={pendingDraftAnchor}
              submittingDraft={submittingDraft}
              onCancelDraft={onCancelDraft}
              onSubmitDraft={onSubmitDraft}
            />
          ) : null}

          {loading && threads.length === 0 ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <Spinner size="sm" />
              <T>Loading comments...</T>
            </div>
          ) : visibleThreads.length === 0 && pendingDraftAnchor === null ? (
            <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              {canCreateComment ? (
                <T>Select any text in the Markdown document to start an inline comment thread.</T>
              ) : (
                <T>No open inline comments on this artifact.</T>
              )}
            </div>
          ) : (
            visibleThreads.map((thread) => {
              const anchorId = thread.anchor.id;
              const isResolved = thread.anchor.resolvedAt !== null;
              const isActive = activeThreadId === anchorId;
              const resolvedAnchor = resolvedAnchors.get(anchorId);
              const isDetached = resolvedAnchor?.status === "detached";
              const isReplying = openReplyAnchorId === anchorId || isActive;
              const replyValue = replyDrafts[anchorId] ?? "";
              const submittingThisReply = submittingReplyAnchorId === anchorId;
              const resolvingThis = resolvingAnchorId === anchorId;

              return (
                <div
                  key={anchorId}
                  data-artifact-comment-card={anchorId}
                  className={
                    isActive
                      ? "flex flex-col gap-2 rounded-lg border border-warning/60 bg-card p-3 shadow-xs ring-1 ring-warning/25"
                      : isResolved
                        ? "flex flex-col gap-2 rounded-lg border border-border bg-card/60 p-3 opacity-80 transition-colors hover:opacity-100"
                        : "flex flex-col gap-2 rounded-lg border border-border bg-card p-3 transition-colors hover:border-foreground/25"
                  }
                >
                  <button
                    type="button"
                    onClick={() => onFocusThread(anchorId)}
                    className="flex w-full cursor-pointer flex-col gap-1.5 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isDetached ? (
                        <Badge variant="outline" size="sm">
                          <AlertTriangleIcon className="size-3 text-warning" />
                          <T>
                            Passage changed in v<Var>{viewingVersion}</Var>
                          </T>
                        </Badge>
                      ) : null}
                      {thread.anchor.artifactVersion !== viewingVersion ? (
                        <Badge variant="outline" size="sm">
                          {`v${thread.anchor.artifactVersion}`}
                        </Badge>
                      ) : null}
                      {isResolved ? (
                        <Badge variant="secondary" size="sm">
                          <T>Resolved</T>
                        </Badge>
                      ) : null}
                    </div>
                    <blockquote className="line-clamp-3 border-l-2 border-warning/60 pl-2 text-xs text-muted-foreground">
                      {thread.anchor.quote}
                    </blockquote>
                  </button>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent text-3xs font-semibold text-accent-foreground">
                          {authorBadgeInitial(thread.rootPost.authorLabel)}
                        </span>
                        <span className="truncate font-medium text-foreground">
                          {thread.rootPost.authorLabel}
                        </span>
                      </div>
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {formatHubTimestamp(thread.rootPost.createdAt, resolveMessage)}
                      </span>
                    </div>
                    <div className="min-w-0 break-words text-xs text-foreground">
                      <ChatMarkdown
                        text={thread.rootPost.body}
                        cwd={workspaceRoot}
                        environmentId={environmentId}
                      />
                    </div>
                  </div>

                  {thread.replies.length > 0 ? (
                    <div className="flex flex-col gap-2 border-t border-border/70 pt-2">
                      {thread.replies.map((reply) => (
                        <div key={reply.id} className="flex flex-col gap-1 pl-2">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-secondary text-3xs font-semibold text-secondary-foreground">
                                {authorBadgeInitial(reply.authorLabel)}
                              </span>
                              <span className="truncate font-medium text-foreground">
                                {reply.authorLabel}
                              </span>
                            </div>
                            <span className="shrink-0 text-2xs text-muted-foreground">
                              {formatHubTimestamp(reply.createdAt, resolveMessage)}
                            </span>
                          </div>
                          <div className="min-w-0 break-words text-xs text-foreground">
                            <ChatMarkdown
                              text={reply.body}
                              cwd={workspaceRoot}
                              environmentId={environmentId}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {canReplyComment || canResolveComment ? (
                    <div className="flex flex-col gap-2 border-t border-border/70 pt-2">
                      {canReplyComment && isReplying ? (
                        <div className="flex flex-col gap-1.5">
                          <Textarea
                            autoFocus={openReplyAnchorId === anchorId}
                            rows={2}
                            size="sm"
                            value={replyValue}
                            onChange={(event) =>
                              setReplyDrafts((prev) => ({
                                ...prev,
                                [anchorId]: event.target.value,
                              }))
                            }
                            onKeyDown={(event) => {
                              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                                event.preventDefault();
                                void handleReplySubmit(anchorId);
                              }
                            }}
                            placeholder={gt("Reply in thread...")}
                            aria-label={gt("Reply to comment thread")}
                          />
                          <div className="flex items-center justify-between gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                setReplyDrafts((prev) => ({
                                  ...prev,
                                  [anchorId]: appendCoordinatorMention(prev[anchorId] ?? ""),
                                }))
                              }
                            >
                              <AtSignIcon />
                              <span>@coordinator</span>
                            </Button>
                            <div className="flex items-center gap-1">
                              <Button
                                size="xs"
                                disabled={submittingThisReply || !replyValue.trim()}
                                onClick={() => void handleReplySubmit(anchorId)}
                              >
                                <SendIcon />
                                {submittingThisReply ? <T>Sending...</T> : <T>Reply</T>}
                              </Button>
                            </div>
                          </div>
                        </div>
                      ) : null}

                      <div className="flex items-center justify-between gap-1.5">
                        {canReplyComment && !isReplying ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setOpenReplyAnchorId(anchorId)}
                          >
                            <T>Reply</T>
                          </Button>
                        ) : (
                          <span />
                        )}

                        {canResolveComment ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={resolvingThis}
                            onClick={() => void onToggleResolve(anchorId, !isResolved)}
                          >
                            {isResolved ? <RotateCcwIcon /> : <CheckCircle2Icon />}
                            {isResolved ? <T>Reopen</T> : <T>Resolve</T>}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
