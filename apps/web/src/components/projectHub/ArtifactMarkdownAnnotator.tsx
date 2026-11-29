import {
  type ArtifactCommentAnchorSelector,
  type EnvironmentId,
  type ProjectArtifactCommentThread,
  reanchorArtifactComment,
  type ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import { memo, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import {
  applyDomHighlights,
  type ArtifactHighlightInput,
  clearDomHighlights,
  collectAnnotatableTextNodes,
  resolveHighlightSegments,
  selectionRangeToAnchorSelector,
} from "./artifactCommentDom";

interface FloatingSelectionTrigger {
  readonly selector: ArtifactCommentAnchorSelector;
  readonly top: number;
  readonly left: number;
}

const MemoizedMarkdownBody = memo(function MemoizedMarkdownBody({
  text,
  cwd,
  environmentId,
}: {
  readonly text: string;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId;
}) {
  return <ChatMarkdown text={text} cwd={cwd} environmentId={environmentId} />;
});

export function ArtifactMarkdownAnnotator({
  artifactKey,
  markdown,
  cwd,
  environmentId,
  threads,
  showResolved,
  activeThreadId,
  scrollTarget,
  pendingDraftAnchor,
  canComment,
  onStartComment,
  onSelectThread,
  onAnchorsResolved,
}: {
  readonly artifactKey: string;
  readonly markdown: string;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<ProjectArtifactCommentThread>;
  readonly showResolved: boolean;
  readonly activeThreadId: string | null;
  readonly scrollTarget: { readonly threadId: string; readonly nonce: number } | null;
  readonly pendingDraftAnchor: ArtifactCommentAnchorSelector | null;
  readonly canComment: boolean;
  readonly onStartComment: (selector: ArtifactCommentAnchorSelector) => void;
  readonly onSelectThread: (anchorId: string) => void;
  readonly onAnchorsResolved: (
    resolved: ReadonlyMap<string, ResolvedArtifactCommentAnchor>,
  ) => void;
}) {
  const gt = useGT();
  const formatHighlightAriaLabel = useEffectEvent((quote: string) =>
    gt("View comment on: {quote}", { quote: quote.slice(0, 80) }),
  );
  const reportAnchorsResolved = useEffectEvent(onAnchorsResolved);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const [selectionTrigger, setSelectionTrigger] = useState<FloatingSelectionTrigger | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes imperative DOM highlight marks and fuzzy re-anchored offsets with rendered Markdown text.
  useLayoutEffect(() => {
    const contentEl = contentRef.current;
    if (contentEl === null || (markdown.length === 0 && artifactKey.length === 0)) return;
    contentEl.dataset.artifactKey = artifactKey;

    clearDomHighlights(contentEl);
    const { plainText } = collectAnnotatableTextNodes(contentEl);

    const resolvedMap = new Map<string, ResolvedArtifactCommentAnchor>();
    const highlightInputs: Array<ArtifactHighlightInput> = [];
    const quoteById = new Map<string, string>();

    for (const thread of threads) {
      const resolved = reanchorArtifactComment(plainText, thread.anchor);
      resolvedMap.set(thread.anchor.id, resolved);
      quoteById.set(thread.anchor.id, thread.anchor.quote);

      const isResolved = thread.anchor.resolvedAt !== null;
      if (isResolved && !showResolved) {
        continue;
      }
      if (
        resolved.status === "anchored" &&
        resolved.startOffset !== null &&
        resolved.endOffset !== null
      ) {
        highlightInputs.push({
          id: thread.anchor.id,
          startOffset: resolved.startOffset,
          endOffset: resolved.endOffset,
          kind: activeThreadId === thread.anchor.id ? "active" : isResolved ? "resolved" : "open",
        });
      }
    }

    if (pendingDraftAnchor !== null) {
      const resolvedDraft = reanchorArtifactComment(plainText, pendingDraftAnchor);
      if (
        resolvedDraft.status === "anchored" &&
        resolvedDraft.startOffset !== null &&
        resolvedDraft.endOffset !== null
      ) {
        highlightInputs.push({
          id: "__draft__",
          startOffset: resolvedDraft.startOffset,
          endOffset: resolvedDraft.endOffset,
          kind: "draft",
        });
      }
    }

    const intervals = resolveHighlightSegments(plainText.length, highlightInputs);
    applyDomHighlights(contentEl, intervals, {
      ariaLabelForId: (id) => {
        const quote = quoteById.get(id);
        return quote ? formatHighlightAriaLabel(quote) : undefined;
      },
    });

    reportAnchorsResolved(resolvedMap);

    return () => {
      clearDomHighlights(contentEl);
    };
  }, [artifactKey, markdown, threads, showResolved, activeThreadId, pendingDraftAnchor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scrolls the matching DOM highlight mark into view when a margin thread card is clicked.
  useEffect(() => {
    if (scrollTarget === null) return;
    const contentEl = contentRef.current;
    if (contentEl === null) return;
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(scrollTarget.threadId)
        : scrollTarget.threadId.replace(/["\\]/g, "\\$&");
    const mark = contentEl.querySelector<HTMLElement>(
      `mark[data-artifact-comment-id="${escapedId}"]`,
    );
    mark?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [scrollTarget]);

  const updateSelectionTrigger = () => {
    if (!canComment) {
      setSelectionTrigger(null);
      return;
    }
    const contentEl = contentRef.current;
    const wrapperEl = wrapperRef.current;
    if (contentEl === null || wrapperEl === null) {
      setSelectionTrigger(null);
      return;
    }
    const selection = window.getSelection();
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
      setSelectionTrigger(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const selector = selectionRangeToAnchorSelector(contentEl, range);
    if (selector === null) {
      setSelectionTrigger(null);
      return;
    }
    const rangeRect = range.getBoundingClientRect();
    const wrapperRect = wrapperEl.getBoundingClientRect();
    if (rangeRect.width === 0 && rangeRect.height === 0) {
      setSelectionTrigger(null);
      return;
    }
    const rawLeft = rangeRect.left - wrapperRect.left + rangeRect.width / 2;
    const clampedLeft = Math.max(56, Math.min(Math.max(56, wrapperRect.width - 56), rawLeft));
    const preferredTop = rangeRect.top - wrapperRect.top - 36;
    const top = preferredTop >= 4 ? preferredTop : rangeRect.bottom - wrapperRect.top + 6;
    setSelectionTrigger({
      selector,
      top,
      left: clampedLeft,
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listens to browser selectionchange events to hide or update the floating comment trigger cleanly.
  useEffect(() => {
    if (!canComment) return;
    const handleSelectionChange = () => {
      const contentEl = contentRef.current;
      const selection = window.getSelection();
      if (
        contentEl === null ||
        selection === null ||
        selection.isCollapsed ||
        selection.rangeCount === 0
      ) {
        setSelectionTrigger(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!contentEl.contains(range.startContainer) || !contentEl.contains(range.endContainer)) {
        setSelectionTrigger(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectionTrigger(null);
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [canComment]);

  const handleContainerClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    if (selection !== null && !selection.isCollapsed) {
      return;
    }
    const target = event.target as HTMLElement | null;
    const mark = target?.closest<HTMLElement>("mark[data-artifact-comment-id]");
    const commentId = mark?.getAttribute("data-artifact-comment-id");
    if (commentId && commentId !== "__draft__") {
      onSelectThread(commentId);
    }
  };

  const handleContainerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target as HTMLElement | null;
    const mark = target?.closest<HTMLElement>("mark[data-artifact-comment-id]");
    const commentId = mark?.getAttribute("data-artifact-comment-id");
    if (commentId && commentId !== "__draft__") {
      event.preventDefault();
      onSelectThread(commentId);
    }
  };

  const handleTriggerComment = () => {
    if (selectionTrigger === null) return;
    const selector = selectionTrigger.selector;
    setSelectionTrigger(null);
    window.getSelection()?.removeAllRanges();
    onStartComment(selector);
  };

  return (
    <div
      ref={wrapperRef}
      className="relative rounded-md border border-border bg-card p-4"
      onMouseUp={updateSelectionTrigger}
      onKeyUp={updateSelectionTrigger}
    >
      {selectionTrigger !== null && canComment ? (
        <div
          data-artifact-comment-ignore="true"
          className="absolute z-20 -translate-x-1/2 rounded-md border border-border bg-popover p-0.5 shadow-md"
          style={{
            top: `${Math.round(selectionTrigger.top)}px`,
            left: `${Math.round(selectionTrigger.left)}px`,
          }}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
        >
          <Button
            size="xs"
            variant="default"
            aria-label={gt("Add inline comment on selection")}
            onClick={handleTriggerComment}
          >
            <MessageSquarePlusIcon />
            <T>Comment</T>
          </Button>
        </div>
      ) : null}

      <div
        key={artifactKey}
        ref={contentRef}
        onClick={handleContainerClick}
        onKeyDown={handleContainerKeyDown}
      >
        <MemoizedMarkdownBody text={markdown} cwd={cwd} environmentId={environmentId} />
      </div>
    </div>
  );
}
