// Open User Requests are MEMORY.md lines like `- [ ] R-12 (2026-11-30) Ship export`, closed as
// `- [x] R-12 (2026-11-30) Ship export (closed 2026-12-02: PR #41 merged)`. The server assigns IDs,
// refuses agent writes that drop or change an open line, and alone closes, archives or reopens one.

import { isOpenUserRequestsHeading } from "./projectHubUtils.ts";

export const REQUEST_ARCHIVE_DIR = "archive";
export const CLOSED_REQUEST_ARCHIVE_DAYS = 7;
export const STALE_REQUEST_DAYS = 30;

const ANY_HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*$/;
const isRequestSectionHeading = (text: string): boolean => {
  const heading = ANY_HEADING.exec(text.endsWith("\r") ? text.slice(0, -1) : text);
  return heading !== null && isOpenUserRequestsHeading(heading[2]!);
};
const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const REQUEST_LINE = /^- \[([ xX])\] (R-(\d+))\b(.*)$/;
const UNTAGGED_BULLET = /^[-*+] (?:\[([ xX])\] )?(.*\S.*)$/;
const PLACEHOLDER = /^[(_*]*(none|n\/a|nothing( yet)?|no open requests)\b/i;
const DATE_PREFIX = /^ \((\d{4}-\d{2}-\d{2})\)/;
const CLOSED_SUFFIX = / \(closed (\d{4}-\d{2}-\d{2}): .*\)$/;

export interface MemoryRequest {
  readonly id: string;
  readonly number: number;
  readonly open: boolean;
  readonly line: string;
  readonly openedOn: string | null;
  readonly closedOn: string | null;
}

interface Line {
  readonly text: string;
  readonly inFence: boolean;
  readonly inRequestSection: boolean;
}

const scanLines = (content: string): ReadonlyArray<Line> => {
  const lines: Array<Line> = [];
  let fence: string | null = null;
  let sectionDepth: number | null = null;
  for (const text of content.split("\n")) {
    const line = text.endsWith("\r") ? text.slice(0, -1) : text;
    if (fence === null) {
      const openMatch = OPEN_FENCE.exec(line);
      if (openMatch !== null) {
        const marker = openMatch[1]!;
        const info = openMatch[2]!;
        // Per CommonMark §4.5, a backtick code fence's info string cannot contain backticks.
        if (marker[0] !== "`" || !info.includes("`")) {
          fence = marker;
          lines.push({ text, inFence: true, inRequestSection: sectionDepth !== null });
          continue;
        }
      }
    } else {
      const closeMatch = CLOSE_FENCE.exec(line);
      if (
        closeMatch !== null &&
        closeMatch[1]![0] === fence[0] &&
        closeMatch[1]!.length >= fence.length
      ) {
        fence = null;
      }
      lines.push({ text, inFence: true, inRequestSection: sectionDepth !== null });
      continue;
    }
    const heading = ANY_HEADING.exec(line);
    if (heading !== null) {
      const depth = heading[1]!.length;
      if (isOpenUserRequestsHeading(heading[2]!)) sectionDepth = depth;
      else if (sectionDepth !== null && depth <= sectionDepth) sectionDepth = null;
      lines.push({ text, inFence: false, inRequestSection: false });
      continue;
    }
    lines.push({ text, inFence: false, inRequestSection: sectionDepth !== null });
  }
  return lines;
};

const parseLine = (text: string): MemoryRequest | null => {
  const match = REQUEST_LINE.exec(text.trimEnd());
  if (match === null) return null;
  const rest = match[4] ?? "";
  return {
    id: match[2]!,
    number: Number(match[3]),
    open: match[1] === " ",
    line: text.trimEnd(),
    openedOn: DATE_PREFIX.exec(rest)?.[1] ?? null,
    closedOn: CLOSED_SUFFIX.exec(rest)?.[1] ?? null,
  };
};

/** Every ID'd request line outside code fences (optionally scoped to Open User Requests), in file order. */
export const parseRequests = (
  content: string,
  options?: { readonly sectionOnly?: boolean },
): ReadonlyArray<MemoryRequest> =>
  scanLines(content).flatMap((line) => {
    if (line.inFence || (options?.sectionOnly === true && !line.inRequestSection)) return [];
    const request = parseLine(line.text);
    return request === null ? [] : [request];
  });

export const maxRequestNumber = (...contents: ReadonlyArray<string>): number =>
  Math.max(0, ...contents.flatMap((content) => parseRequests(content).map((r) => r.number)));

interface OpenEntry {
  readonly id: string | null;
  readonly line: string;
  readonly text: string;
}

/** Open requests a user would see: lines under an Open User Requests heading, outside fences. */
const openEntries = (content: string): ReadonlyArray<OpenEntry> =>
  scanLines(content).flatMap((line): ReadonlyArray<OpenEntry> => {
    if (line.inFence || !line.inRequestSection) return [];
    const request = parseLine(line.text);
    if (request !== null) {
      const text = request.line.replace(/^- \[ \] R-\d+ (?:\(\d{4}-\d{2}-\d{2}\) )?/, "");
      return request.open ? [{ id: request.id, line: request.line, text }] : [];
    }
    // A bullet not yet given an ID still counts, so a write before migration can't drop it.
    const bullet = UNTAGGED_BULLET.exec(line.text);
    if (bullet === null || (bullet[1] !== undefined && bullet[1] !== " ")) return [];
    const text = bullet[2]!.trim();
    return PLACEHOLDER.test(text) ? [] : [{ id: null, line: line.text.trimEnd(), text }];
  });

/**
 * Open requests in `previous` that `next` dropped or changed: an ID'd line must stay as it is in
 * the section; a bullet without an ID must keep its text (it may gain an ID).
 */
export const droppedOpenRequests = (previous: string, next: string): ReadonlyArray<string> => {
  const kept = openEntries(next);
  const lines = new Set(kept.map((entry) => entry.line));
  const texts = new Set(kept.map((entry) => entry.text));
  return openEntries(previous).flatMap((entry) =>
    entry.id !== null
      ? lines.has(entry.line)
        ? []
        : [entry.id]
      : texts.has(entry.text)
        ? []
        : [`"${entry.text}"`],
  );
};

/** Index of a request's line, skipping code fences (and optionally lines outside Open User Requests). */
const requestLineIndex = (
  lines: ReadonlyArray<Line>,
  id: string,
  options?: { readonly sectionOnly?: boolean },
): number =>
  lines.findIndex(
    (line) =>
      !line.inFence &&
      (options?.sectionOnly !== true || line.inRequestSection) &&
      parseLine(line.text)?.id === id,
  );

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Gives each top-level bullet in an Open User Requests section that has no ID the next one, so
 * existing lists migrate on their first write. A checked bullet becomes a closed request.
 */
export const assignRequestIds = (
  content: string,
  input: { readonly today: string; readonly lastNumber: number },
): { readonly content: string; readonly assigned: ReadonlyArray<string> } => {
  let next = input.lastNumber;
  const assigned: Array<string> = [];
  const lines = scanLines(content).map((line) => {
    if (line.inFence || !line.inRequestSection || parseLine(line.text) !== null) return line.text;
    const bullet = UNTAGGED_BULLET.exec(line.text);
    if (bullet === null || PLACEHOLDER.test(bullet[2]!.trim())) return line.text;
    next += 1;
    const id = `R-${next}`;
    assigned.push(id);
    const text = bullet[2]!.trim();
    return bullet[1] === undefined || bullet[1] === " "
      ? `- [ ] ${id} (${input.today}) ${text}`
      : `- [x] ${id} (${input.today}) ${text} (closed ${input.today}: closed before request IDs)`;
  });
  return { content: assigned.length === 0 ? content : lines.join("\n"), assigned };
};

export type RequestChangeResult =
  | { readonly ok: true; readonly content: string; readonly line: string }
  | { readonly ok: false; readonly reason: string };

export const closeRequest = (
  content: string,
  input: { readonly id: string; readonly evidence: string; readonly today: string },
): RequestChangeResult => {
  const evidence = oneLine(input.evidence);
  if (evidence.length === 0) return { ok: false, reason: "closing a request needs evidence" };
  const scanned = scanLines(content);
  const index = requestLineIndex(scanned, input.id, { sectionOnly: true });
  const request = index === -1 ? null : parseLine(scanned[index]!.text);
  if (request === null) {
    return requestLineIndex(scanned, input.id) !== -1
      ? { ok: false, reason: `request ${input.id} is not under Open User Requests` }
      : { ok: false, reason: `no request ${input.id} in this file` };
  }
  if (!request.open) return { ok: false, reason: `request ${input.id} is already closed` };
  const line = `${request.line.replace("- [ ]", "- [x]")} (closed ${input.today}: ${evidence})`;
  const lines = scanned.map((entry) => entry.text);
  lines[index] = line;
  return { ok: true, content: lines.join("\n"), line };
};

export const reopenedLine = (line: string): string =>
  line.replace(CLOSED_SUFFIX, "").replace(/^- \[[xX]\]/, "- [ ]");

/** Appends a line to the first Open User Requests section, adding the section if there is none. */
export const appendToRequestSection = (content: string, line: string): string => {
  const scanned = scanLines(content);
  const start = scanned.findIndex((entry) => !entry.inFence && isRequestSectionHeading(entry.text));
  if (start === -1) {
    const trimmed = content.trimEnd();
    return `${trimmed}${trimmed.length > 0 ? "\n\n" : ""}## Open User Requests\n${line}\n`;
  }
  let end = start + 1;
  while (end < scanned.length && scanned[end]!.inRequestSection) end += 1;
  while (end > start + 1 && scanned[end - 1]!.text.trim().length === 0) end -= 1;
  const lines = scanned.map((entry) => entry.text);
  lines.splice(end, 0, line);
  return lines.join("\n");
};

/** Removes a request's line (any state), optionally scoped to Open User Requests. */
export const removeRequestLine = (
  content: string,
  id: string,
  options?: { readonly sectionOnly?: boolean },
): { readonly content: string; readonly line: string } | null => {
  const index = requestLineIndex(scanLines(content), id, options);
  if (index === -1) return null;
  const lines = content.split("\n");
  const [line] = lines.splice(index, 1);
  return { content: lines.join("\n"), line: line!.trimEnd() };
};

const daysBetween = (fromDay: string, toDay: string): number =>
  (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000;

/** Splits off closed lines under Open User Requests older than the archive window. */
export const takeArchivableRequests = (
  content: string,
  today: string,
): { readonly content: string; readonly archived: ReadonlyArray<string> } => {
  const archived: Array<string> = [];
  const kept = scanLines(content).flatMap(({ text, inFence, inRequestSection }) => {
    const request = inFence || !inRequestSection ? null : parseLine(text);
    if (
      request === null ||
      request.open ||
      request.closedOn === null ||
      daysBetween(request.closedOn, today) < CLOSED_REQUEST_ARCHIVE_DAYS
    ) {
      return [text];
    }
    archived.push(request.line);
    return [];
  });
  return { content: archived.length === 0 ? content : kept.join("\n"), archived };
};

export const staleRequestIds = (content: string, today: string): ReadonlyArray<string> =>
  openEntries(content).flatMap((entry) => {
    const openedOn = entry.id === null ? null : parseLine(entry.line)?.openedOn;
    return openedOn && daysBetween(openedOn, today) > STALE_REQUEST_DAYS ? [entry.id!] : [];
  });

export const requestArchivePath = (today: string): string =>
  `${REQUEST_ARCHIVE_DIR}/requests-${today.slice(0, 4)}.md`;
