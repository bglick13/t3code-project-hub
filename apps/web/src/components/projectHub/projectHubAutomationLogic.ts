import type { ProjectMemoryRevision } from "@t3tools/contracts";

export interface MemoryDiffLine {
  readonly id: string;
  readonly kind: "context" | "added" | "removed";
  readonly text: string;
}

const MAX_LCS_CELLS = 160_000;

function splitLines(content: string): ReadonlyArray<string> {
  if (content.length === 0) return [];
  return content.replace(/\r\n/g, "\n").split("\n");
}

export function computeMemoryLineDiff(
  beforeContent: string | null,
  afterContent: string,
): ReadonlyArray<MemoryDiffLine> {
  const afterLines = splitLines(afterContent);
  if (beforeContent === null) {
    return afterLines.map((text, lineNumber) => ({
      id: `a:${lineNumber + 1}`,
      kind: "added",
      text,
    }));
  }

  const beforeLines = splitLines(beforeContent);
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);

  const output: Array<MemoryDiffLine> = [];
  let seq = 0;
  const pushLine = (kind: MemoryDiffLine["kind"], text: string) => {
    seq += 1;
    output.push({ id: `${kind[0]}:${seq}`, kind, text });
  };

  for (let i = 0; i < prefix; i += 1) {
    pushLine("context", beforeLines[i]!);
  }

  if (midBefore.length === 0 && midAfter.length === 0) {
    for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
      pushLine("context", beforeLines[i]!);
    }
    return output;
  }

  if (midBefore.length * midAfter.length > MAX_LCS_CELLS) {
    for (const line of midBefore) {
      pushLine("removed", line);
    }
    for (const line of midAfter) {
      pushLine("added", line);
    }
  } else {
    const rows = midBefore.length;
    const cols = midAfter.length;
    const width = cols + 1;
    const dp = new Int32Array((rows + 1) * width);

    for (let r = rows - 1; r >= 0; r -= 1) {
      for (let c = cols - 1; c >= 0; c -= 1) {
        if (midBefore[r] === midAfter[c]) {
          dp[r * width + c] = (dp[(r + 1) * width + (c + 1)] ?? 0) + 1;
        } else {
          const down = dp[(r + 1) * width + c] ?? 0;
          const right = dp[r * width + (c + 1)] ?? 0;
          dp[r * width + c] = down >= right ? down : right;
        }
      }
    }

    let r = 0;
    let c = 0;
    while (r < rows && c < cols) {
      if (midBefore[r] === midAfter[c]) {
        pushLine("context", midBefore[r]!);
        r += 1;
        c += 1;
      } else if ((dp[(r + 1) * width + c] ?? 0) >= (dp[r * width + (c + 1)] ?? 0)) {
        pushLine("removed", midBefore[r]!);
        r += 1;
      } else {
        pushLine("added", midAfter[c]!);
        c += 1;
      }
    }
    while (r < rows) {
      pushLine("removed", midBefore[r]!);
      r += 1;
    }
    while (c < cols) {
      pushLine("added", midAfter[c]!);
      c += 1;
    }
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
    pushLine("context", beforeLines[i]!);
  }
  return output;
}

export function findRevisionContent(
  revisions: ReadonlyArray<ProjectMemoryRevision>,
  targetRevision: number | null,
  targetRevisionId?: string | null,
): string | null {
  if (targetRevisionId) {
    const byId = revisions.find((rev) => rev.id === targetRevisionId);
    if (byId !== undefined) return byId.content;
  }
  if (targetRevision === null) return null;
  const byNumber = revisions.find((rev) => rev.revision === targetRevision);
  return byNumber !== undefined ? byNumber.content : null;
}

export function formatHourLabel(hour: number): string {
  const clamped = Math.max(0, Math.min(23, Math.trunc(hour)));
  return `${String(clamped).padStart(2, "0")}:00`;
}

export function formatInboxPayloadPreview(payload: unknown): string {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}
