import {
  type ProjectArtifactCommentAnchor,
  type ProjectArtifactCommentThread,
  reanchorArtifactComment,
  type ResolvedArtifactCommentAnchor,
} from "@t3tools/contracts";

export function stripMarkdownForAnchorCheck(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/(\*\*|__|\*|_)(.*?)\1/g, "$2");
}

export function resolveMobileArtifactCommentAnchor(
  markdown: string,
  anchor: ProjectArtifactCommentAnchor,
): ResolvedArtifactCommentAnchor {
  const rawMatch = reanchorArtifactComment(markdown, anchor);
  if (rawMatch.status === "anchored") {
    return rawMatch;
  }
  return reanchorArtifactComment(stripMarkdownForAnchorCheck(markdown), anchor);
}

export interface MobileArtifactCommentEntry {
  readonly thread: ProjectArtifactCommentThread;
  readonly resolvedAnchor: ResolvedArtifactCommentAnchor;
  readonly isResolved: boolean;
}

export function partitionAndSortMobileArtifactComments(
  threads: ReadonlyArray<ProjectArtifactCommentThread>,
  markdown: string,
  showResolved: boolean,
): {
  readonly openCount: number;
  readonly resolvedCount: number;
  readonly visible: ReadonlyArray<MobileArtifactCommentEntry>;
} {
  let openCount = 0;
  let resolvedCount = 0;
  const entries: Array<MobileArtifactCommentEntry> = [];

  for (const thread of threads) {
    const isResolved = thread.anchor.resolvedAt !== null;
    if (isResolved) {
      resolvedCount += 1;
    } else {
      openCount += 1;
    }
    if (isResolved && !showResolved) {
      continue;
    }
    entries.push({
      thread,
      resolvedAnchor: resolveMobileArtifactCommentAnchor(markdown, thread.anchor),
      isResolved,
    });
  }

  entries.sort((a, b) => {
    const anchoredA =
      a.resolvedAnchor.status === "anchored" && a.resolvedAnchor.startOffset !== null;
    const anchoredB =
      b.resolvedAnchor.status === "anchored" && b.resolvedAnchor.startOffset !== null;
    if (anchoredA && anchoredB) {
      if (a.resolvedAnchor.startOffset! !== b.resolvedAnchor.startOffset!) {
        return a.resolvedAnchor.startOffset! - b.resolvedAnchor.startOffset!;
      }
    } else if (anchoredA !== anchoredB) {
      return anchoredA ? -1 : 1;
    }
    return a.thread.anchor.createdAt.localeCompare(b.thread.anchor.createdAt);
  });

  return {
    openCount,
    resolvedCount,
    visible: entries,
  };
}
