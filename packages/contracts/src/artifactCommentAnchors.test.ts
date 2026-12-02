import { describe, expect, it } from "vite-plus/test";

import {
  extractArtifactCommentAnchorSelector,
  reanchorArtifactComment,
} from "./artifactCommentAnchors.ts";

const RECORDED = { onRecordedVersion: true } as const;
const LATER = { onRecordedVersion: false } as const;

describe("artifactCommentAnchors", () => {
  it("anchors via exact_offset when document is unchanged", () => {
    const doc = "Alpha intro. The worker pool uses SQLite WAL for crash recovery. Tail.";
    const start = doc.indexOf("worker pool uses SQLite WAL");
    const end = start + "worker pool uses SQLite WAL".length;
    const selector = extractArtifactCommentAnchorSelector(doc, start, end);
    expect(selector).not.toBeNull();

    const resolved = reanchorArtifactComment(doc, selector!, RECORDED);
    expect(resolved).toEqual({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: start,
      endOffset: end,
      matchedText: "worker pool uses SQLite WAL",
      score: 1,
    });
  });

  it("re-anchors via exact_context when a prefix paragraph shifts offsets in v2", () => {
    const v1 = "Intro.\nThe worker pool uses SQLite WAL for crash recovery.\nDone.";
    const start = v1.indexOf("worker pool");
    const end = start + "worker pool".length;
    const selector = extractArtifactCommentAnchorSelector(v1, start, end, 24);

    const v2 =
      "New executive summary added at the top of the document.\n\n" +
      "Another worker pool appears here in a different section.\n\n" +
      "Intro.\nThe worker pool uses SQLite WAL for crash recovery.\nDone.";

    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    const expectedStart = v2.lastIndexOf("worker pool");
    expect(resolved.status).toBe("anchored");
    expect(resolved.matchKind).toBe("exact_context");
    expect(resolved.startOffset).toBe(expectedStart);
    expect(resolved.endOffset).toBe(expectedStart + "worker pool".length);
    expect(resolved.matchedText).toBe("worker pool");
  });

  it("prefers exact_context over a false exact_offset collision after edits", () => {
    const v1 = "Section A: retry policy is exponential. Section B: retry policy is linear.";
    const start = v1.indexOf("retry policy");
    const end = start + "retry policy".length;
    const selector = extractArtifactCommentAnchorSelector(v1, start, end, 15);

    // Same offset now holds the second occurrence, while the original context moved later.
    const v2 =
      "Section B: retry policy is linear. Moved -> Section A: retry policy is exponential.";
    expect(v2.slice(start, end)).toBe("retry policy");

    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    const expectedStart = v2.lastIndexOf("retry policy");
    expect(resolved.status).toBe("anchored");
    expect(resolved.matchKind).toBe("exact_context");
    expect(resolved.startOffset).toBe(expectedStart);
    expect(resolved.endOffset).toBe(expectedStart + "retry policy".length);
  });

  it("re-anchors via unique_quote when surrounding context changed", () => {
    const v1 = "Old intro: deterministic fuzzy quote matching works well. Old outro.";
    const start = v1.indexOf("deterministic fuzzy quote matching");
    const end = start + "deterministic fuzzy quote matching".length;
    const selector = extractArtifactCommentAnchorSelector(v1, start, end, 16);

    const v2 =
      "Completely rewritten preface — deterministic fuzzy quote matching — brand new conclusion.";
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    const expectedStart = v2.indexOf("deterministic fuzzy quote matching");
    expect(resolved.status).toBe("anchored");
    expect(resolved.matchKind).toBe("unique_quote");
    expect(resolved.startOffset).toBe(expectedStart);
    expect(resolved.endOffset).toBe(expectedStart + "deterministic fuzzy quote matching".length);
  });

  it("disambiguates repeated quotes via context_scored when context partially edits", () => {
    const v1 = [
      "Chapter 1: Auth tokens expire after 15 minutes.",
      "Chapter 2: Retry backoff uses jitter.",
      "Chapter 3: Auth tokens expire after 60 minutes in staging.",
    ].join("\n");
    const start = v1.lastIndexOf("Auth tokens expire");
    const end = start + "Auth tokens expire".length;
    const selector = extractArtifactCommentAnchorSelector(v1, start, end, 24);

    const v2 = [
      "Header added.",
      "Chapter 1: Auth tokens expire after 15 minutes.",
      "Chapter 3 (updated): Auth tokens expire after 45 minutes in staging.",
    ].join("\n");
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    const expectedStart = v2.lastIndexOf("Auth tokens expire");
    expect(resolved.status).toBe("anchored");
    expect(resolved.matchKind).toBe("context_scored");
    expect(resolved.startOffset).toBe(expectedStart);
    expect(resolved.endOffset).toBe(expectedStart + "Auth tokens expire".length);
  });

  it("re-anchors via normalized_quote when line wraps or whitespace change", () => {
    const v1 = "The coordinator drains inbox events in deterministic order.";
    const start = v1.indexOf("drains inbox events");
    const end = start + "drains inbox events".length;
    const selector = extractArtifactCommentAnchorSelector(v1, start, end, 20);

    const v2 = "The coordinator\n  drains   inbox\nevents in deterministic order.";
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    expect(resolved.status).toBe("anchored");
    expect(resolved.matchKind).toBe("normalized_quote");
    expect(resolved.startOffset).toBe(v2.indexOf("drains"));
    expect(resolved.endOffset).toBe(v2.indexOf("events") + "events".length);
    expect(resolved.matchedText).toBe("drains   inbox\nevents");
  });

  it("returns explicit detached status when passage was deleted or rewritten", () => {
    const v1 = "Legacy polling loop wakes every 30 seconds.";
    const start = v1.indexOf("Legacy polling loop");
    const end = start + "Legacy polling loop".length;
    const selector = extractArtifactCommentAnchorSelector(v1, start, end);

    const v2 = "Event-driven push architecture reacts immediately.";
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    expect(resolved).toEqual({
      status: "detached",
      matchKind: "detached",
      startOffset: null,
      endOffset: null,
      matchedText: null,
      score: 0,
      detachedReason: "no_match",
    });
  });

  it("detaches ambiguous short quotes when none of the occurrences shares context", () => {
    const resolved = reanchorArtifactComment(
      "one two one three one",
      {
        quote: "one",
        prefixContext: "completely different prefix ",
        suffixContext: " unrelated suffix",
        startOffset: 0,
        endOffset: 3,
      },
      LATER,
    );
    expect(resolved.status).toBe("detached");
    expect(resolved.matchKind).toBe("detached");
  });

  it("detaches repeated long sentences when the original surrounding passage was removed", () => {
    const sentence = "All retries use exponential backoff with jitter.";
    const v1 = [
      `Payment gateway: ${sentence} Failures page billing immediately.`,
      `Search indexer: ${sentence} Queue depth grows gradually.`,
      `Email sender: ${sentence} Deliveries pause during maintenance.`,
    ].join("\n");
    const start = v1.indexOf(sentence);
    const selector = extractArtifactCommentAnchorSelector(v1, start, start + sentence.length, 32);
    expect(selector).not.toBeNull();

    // Original Payment gateway passage is deleted; only two unrelated sections retain the sentence.
    const v2 = [
      `Search indexer: ${sentence} Queue depth grows gradually.`,
      `Email sender: ${sentence} Deliveries pause during maintenance.`,
    ].join("\n");
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    expect(resolved.status).toBe("detached");
    expect(resolved.matchKind).toBe("detached");
  });

  it("detaches repeated sentences when candidates tie on weak shared context instead of breaking by offset", () => {
    const sentence = "All retries use exponential backoff with jitter.";
    const v1 = [
      `Payments: ${sentence} Alerts go to billing.`,
      `Search: ${sentence} Alerts go to search.`,
      `Email: ${sentence} Alerts go to email.`,
    ].join("\n");
    const start = v1.indexOf(sentence);
    const selector = extractArtifactCommentAnchorSelector(v1, start, start + sentence.length, 32);
    expect(selector).not.toBeNull();

    // Remove Payments; Search and Email share the exact same partial suffix ("Alerts go to").
    const v2 = [
      `Search: ${sentence} Alerts go to search.`,
      `Email: ${sentence} Alerts go to email.`,
    ].join("\n");
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    expect(resolved.status).toBe("detached");
    expect(resolved.matchKind).toBe("detached");
  });

  it("detaches repeated whitespace-normalized quotes when context is ambiguous", () => {
    const v1 = "Alpha section: worker pool uses SQLite WAL for durability.";
    const start = v1.indexOf("worker pool uses SQLite WAL");
    const selector = extractArtifactCommentAnchorSelector(
      v1,
      start,
      start + "worker pool uses SQLite WAL".length,
      24,
    );
    expect(selector).not.toBeNull();

    const v2 = [
      "Beta module: worker\npool uses SQLite WAL in tests.",
      "Gamma module: worker  pool\nuses SQLite WAL in staging.",
    ].join("\n");
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    expect(resolved.status).toBe("detached");
    expect(resolved.matchKind).toBe("detached");
  });

  it("detaches when the full original context appears verbatim more than once instead of picking the nearer copy", () => {
    const passage =
      "Workers claim leases before mutating tasks. Expired leases return the task to ready.";
    const v1 = passage;
    const quote = "Expired leases";
    const start = v1.indexOf(quote);
    const selector = extractArtifactCommentAnchorSelector(v1, start, start + quote.length);
    expect(selector).not.toBeNull();
    expect(`${selector!.prefixContext}${quote}${selector!.suffixContext}`).toBe(passage);

    // A new introduction shifts offsets, then the entire original passage is duplicated.
    const v2 = ["A new introduction paragraph.", passage, passage].join("\n\n");
    const resolved = reanchorArtifactComment(v2, selector!, LATER);
    expect(resolved.status).toBe("detached");
    expect(resolved.matchKind).toBe("detached");
  });

  it("detaches a later-version tie between verbatim copies even when one sits at the recorded offset", () => {
    const passage =
      "Workers claim leases before mutating tasks. Expired leases return the task to ready.";
    const quote = "Expired leases";
    const start = passage.indexOf(quote);
    const selector = extractArtifactCommentAnchorSelector(passage, start, start + quote.length);
    expect(selector).not.toBeNull();

    const v2 = [passage, passage].join("\n\n");
    expect(v2.slice(start, start + quote.length)).toBe(quote);
    expect(reanchorArtifactComment(v2, selector!, LATER)).toMatchObject({
      status: "detached",
      detachedReason: "ambiguous",
    });
    // On the recorded version the exact offset is the discriminating evidence.
    expect(reanchorArtifactComment(v2, selector!, RECORDED)).toMatchObject({
      status: "anchored",
      matchKind: "exact_offset",
      startOffset: start,
    });
  });
});
