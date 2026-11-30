import {
  EnvironmentId,
  ProjectId,
  extractArtifactCommentAnchorSelector,
  type ProjectArtifactCommentThread,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { ArtifactMarkdownAnnotator } from "./ArtifactMarkdownAnnotator";

const ENV_ID = EnvironmentId.make("env-annotator");
const PROJECT_ID = ProjectId.make("proj-annotator");
const now = "2026-11-28T22:00:00.000Z";

const MARKDOWN = [
  "Read the [deployment guide](https://example.com/guide) before shipping.",
  "",
  "Rollbacks restore the previous release automatically.",
].join("\n");
const RENDERED = [
  "Read the deployment guide before shipping.",
  "Rollbacks restore the previous release automatically.",
].join("\n");

function makeThread(id: string, quote: string): ProjectArtifactCommentThread {
  const start = RENDERED.indexOf(quote);
  const selector = extractArtifactCommentAnchorSelector(RENDERED, start, start + quote.length)!;
  return {
    anchor: {
      id,
      projectId: PROJECT_ID,
      artifactId: "art-links",
      artifactVersion: 1,
      rootPostId: `post-${id}`,
      ...selector,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: now,
      updatedAt: now,
    },
    rootPost: {
      id: `post-${id}`,
      projectId: PROJECT_ID,
      channelId: "chan-reviews",
      taskId: null,
      authorKind: "user",
      authorThreadId: null,
      authorLabel: "You",
      kind: "review",
      body: "Comment",
      artifactIds: ["art-links"],
      mentions: [],
      createdAt: now,
    },
    replies: [],
  };
}

function overlayFor(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-artifact-comment-highlight="true"][data-artifact-comment-id="${id}"]`,
  );
}

it("keeps Markdown links clickable under a covering highlight while plain highlighted text still opens its comment", async () => {
  await page.viewport(1280, 800);
  const onSelectThread = vi.fn();
  const threads = [
    makeThread("link-comment", "Read the deployment guide before shipping."),
    makeThread("plain-comment", "Rollbacks restore the previous release"),
  ];

  await using screen = await render(
    <ArtifactMarkdownAnnotator
      artifactKey="art-links:1"
      artifactVersion={1}
      markdown={MARKDOWN}
      cwd={undefined}
      environmentId={ENV_ID}
      threads={threads}
      showResolved={false}
      activeThreadId={null}
      scrollTarget={null}
      pendingDraftAnchor={null}
      canComment
      onStartComment={() => {}}
      onSelectThread={onSelectThread}
      onAnchorsResolved={() => {}}
    />,
  );

  await expect.poll(() => overlayFor("link-comment")).not.toBeNull();
  await expect.poll(() => overlayFor("plain-comment")).not.toBeNull();

  const link = screen.container.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/guide"]',
  )!;
  expect(link).not.toBeNull();
  const linkRect = link.getBoundingClientRect();
  const linkCenter = {
    x: linkRect.left + linkRect.width / 2,
    y: linkRect.top + linkRect.height / 2,
  };
  const coveringOverlay = Array.from(
    document.querySelectorAll<HTMLElement>('[data-artifact-comment-id="link-comment"]'),
  ).find((el) => {
    const rect = el.getBoundingClientRect();
    return (
      rect.left <= linkCenter.x &&
      rect.right >= linkCenter.x &&
      rect.top <= linkCenter.y &&
      rect.bottom >= linkCenter.y
    );
  });
  expect(coveringOverlay).toBeDefined();

  // Hit-testing the covered link reaches the link, not the overlay.
  expect(link.contains(document.elementFromPoint(linkCenter.x, linkCenter.y))).toBe(true);

  const linkClicks: Array<EventTarget | null> = [];
  const recordLinkClick = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest("a") === link) {
      linkClicks.push(event.target);
      event.preventDefault();
    }
  };
  window.addEventListener("click", recordLinkClick);
  try {
    await userEvent.click(page.elementLocator(link));
  } finally {
    window.removeEventListener("click", recordLinkClick);
  }
  expect(linkClicks).toHaveLength(1);
  expect(onSelectThread).not.toHaveBeenCalled();

  // Clicking highlighted plain text (outside any link) still opens that comment.
  const plainRect = overlayFor("plain-comment")!.getBoundingClientRect();
  const plainPoint = {
    x: plainRect.left + plainRect.width / 2,
    y: plainRect.top + plainRect.height / 2,
  };
  const plainTarget = document.elementFromPoint(plainPoint.x, plainPoint.y);
  expect(plainTarget?.closest("[data-artifact-highlight-layer]")).toBeNull();
  plainTarget!.dispatchEvent(
    new MouseEvent("click", { bubbles: true, clientX: plainPoint.x, clientY: plainPoint.y }),
  );
  expect(onSelectThread).toHaveBeenCalledWith("plain-comment");

  // The covered link's comment stays reachable from its keyboard-focusable highlight.
  const linkOverlay = overlayFor("link-comment")!;
  expect(linkOverlay.getAttribute("role")).toBe("button");
  linkOverlay.focus();
  await userEvent.keyboard("{Enter}");
  expect(onSelectThread).toHaveBeenCalledWith("link-comment");

  // Assistive activation dispatches a coordinate-less click on the highlight itself.
  onSelectThread.mockClear();
  linkOverlay.click();
  expect(onSelectThread).toHaveBeenCalledExactlyOnceWith("link-comment");
});

it("re-measures highlight geometry on resize without re-anchoring the comments", async () => {
  await page.viewport(1280, 800);
  const onAnchorsResolved = vi.fn();
  const threads = [makeThread("plain-comment", "Rollbacks restore the previous release")];
  const annotator = (width: number, nextThreads = threads) => (
    <div style={{ width }}>
      <ArtifactMarkdownAnnotator
        artifactKey="art-links:1"
        artifactVersion={1}
        markdown={MARKDOWN}
        cwd={undefined}
        environmentId={ENV_ID}
        threads={nextThreads}
        showResolved={false}
        activeThreadId={null}
        scrollTarget={null}
        pendingDraftAnchor={null}
        canComment
        onStartComment={() => {}}
        onSelectThread={() => {}}
        onAnchorsResolved={onAnchorsResolved}
      />
    </div>
  );
  const highlightCount = () =>
    document.querySelectorAll('[data-artifact-comment-id="plain-comment"]').length;

  await using screen = await render(annotator(900));
  await expect.poll(highlightCount).toBe(1);
  const anchoredCalls = onAnchorsResolved.mock.calls.length;

  // A narrow column wraps the quote onto several lines.
  await screen.rerender(annotator(140));
  await expect.poll(highlightCount).toBeGreaterThan(1);
  expect(onAnchorsResolved).toHaveBeenCalledTimes(anchoredCalls);

  // New threads still re-anchor.
  await screen.rerender(annotator(140, [...threads]));
  await expect.poll(() => onAnchorsResolved.mock.calls.length).toBeGreaterThan(anchoredCalls);
});
