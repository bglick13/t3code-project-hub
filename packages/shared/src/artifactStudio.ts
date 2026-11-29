import {
  type ProjectArtifactMeta,
  type ProjectBoardTask,
  type ProjectBoardTaskStatus,
  type ProjectHubSnapshot,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const ARTIFACT_STUDIO_SCHEMA_VERSION = 1 as const;
export const ARTIFACT_STUDIO_DATA_MESSAGE_TYPE = "t3:artifact-data" as const;
export const ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE = "t3:artifact-intent" as const;
export const ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE = "t3:artifact-intent-result" as const;
export const ARTIFACT_STUDIO_THEME_MESSAGE_TYPE = "t3:artifact-theme" as const;

export const ARTIFACT_STUDIO_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

export const MAX_STUDIO_JSON_SOURCES = 8;
const MAX_STUDIO_JSON_ARTIFACT_BYTES = 128 * 1024;
const MAX_STUDIO_TOTAL_JSON_BYTES = 256 * 1024;
const MAX_STUDIO_TASKS = 200;
const MAX_STUDIO_TASK_DESCRIPTION_CHARS = 500;
export const STUDIO_REFRESH_COOLDOWN_MS = 1_500;
const MAX_JSON_CACHE_ENTRIES = 64;

export const ARTIFACT_STUDIO_INTENT_ERRORS = {
  threadOutsideProject: "Thread does not belong to this project",
  navigationUnavailable: "Thread navigation is unavailable in this view",
  permissionDenied: "Permission denied",
  refreshRateLimited: "Refresh rate limited",
  canceledByUser: "Canceled by user",
} as const;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export const ArtifactStudioOpenThreadPayload = Schema.Struct({
  threadId: ThreadId,
});
export type ArtifactStudioOpenThreadPayload = typeof ArtifactStudioOpenThreadPayload.Type;

export const ArtifactStudioCreateTaskPayload = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  labels: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(16)),
  ),
  priority: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))),
  channelName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});
export type ArtifactStudioCreateTaskPayload = typeof ArtifactStudioCreateTaskPayload.Type;

export const ArtifactStudioTriggerRefreshPayload = Schema.Struct({
  slugs: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(16),
    ),
  ),
});
export type ArtifactStudioTriggerRefreshPayload = typeof ArtifactStudioTriggerRefreshPayload.Type;

export const ArtifactStudioIntentMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE),
    requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    action: Schema.Literal("open_thread"),
    payload: ArtifactStudioOpenThreadPayload,
  }),
  Schema.Struct({
    type: Schema.Literal(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE),
    requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    action: Schema.Literal("create_task"),
    payload: ArtifactStudioCreateTaskPayload,
  }),
  Schema.Struct({
    type: Schema.Literal(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE),
    requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    action: Schema.Literal("trigger_refresh"),
    payload: Schema.optional(ArtifactStudioTriggerRefreshPayload),
  }),
]);
export type ArtifactStudioIntentMessage = typeof ArtifactStudioIntentMessage.Type;

const decodeArtifactStudioIntent = Schema.decodeUnknownOption(ArtifactStudioIntentMessage);

export function parseArtifactStudioIntent(raw: unknown): ArtifactStudioIntentMessage | null {
  const decoded = decodeArtifactStudioIntent(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

export interface ArtifactStudioTheme {
  readonly appearance: "dark" | "light";
  readonly variables: Readonly<Record<string, string>>;
}

export interface ArtifactStudioTaskSummary {
  readonly id: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: ProjectBoardTaskStatus;
  readonly priority: number;
  readonly labels: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
  readonly claimedByThreadId: string | null;
  readonly linkedBranch: string | null;
  readonly linkedPrUrl: string | null;
  readonly updatedAt: string;
}

export interface ArtifactStudioBoardSummary {
  readonly total: number;
  readonly waiting: number;
  readonly ready: number;
  readonly claimed: number;
  readonly blocked: number;
  readonly completed: number;
  readonly failed: number;
  readonly canceled: number;
}

export interface ArtifactStudioCachedJsonEntry {
  readonly byteSize: number;
  readonly data: unknown;
  readonly parseError: string | null;
  readonly truncated: boolean;
}

export interface ArtifactStudioJsonDatasetEntry {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly version: number;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly byteSize: number;
  readonly data: unknown;
  readonly truncated: boolean;
  readonly parseError: string | null;
}

export interface ArtifactStudioDataPayload {
  readonly schemaVersion: typeof ARTIFACT_STUDIO_SCHEMA_VERSION;
  readonly revision: number;
  readonly updatedAt: string;
  readonly project: {
    readonly projectId: string;
    readonly goal: string;
    readonly coordinatorThreadId: string | null;
    readonly revision: number;
  };
  readonly artifact: {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly version: number;
  };
  readonly board: {
    readonly summary: ArtifactStudioBoardSummary;
    readonly tasks: ReadonlyArray<ArtifactStudioTaskSummary>;
    readonly truncated: boolean;
  };
  readonly datasets: Readonly<Record<string, unknown>>;
  readonly sources: {
    readonly declared: ReadonlyArray<string>;
    readonly bound: ReadonlyArray<ArtifactStudioJsonDatasetEntry>;
    readonly missing: ReadonlyArray<string>;
  };
}

export interface ArtifactStudioDataMessage {
  readonly type: typeof ARTIFACT_STUDIO_DATA_MESSAGE_TYPE;
  readonly revision: number;
  readonly data: ArtifactStudioDataPayload;
}

export interface ArtifactStudioThemeMessage {
  readonly type: typeof ARTIFACT_STUDIO_THEME_MESSAGE_TYPE;
  readonly theme: ArtifactStudioTheme;
}

export interface ArtifactStudioIntentResultMessage {
  readonly type: typeof ARTIFACT_STUDIO_INTENT_RESULT_MESSAGE_TYPE;
  readonly requestId?: string;
  readonly action: ArtifactStudioIntentMessage["action"];
  readonly ok: boolean;
  readonly error?: string;
  readonly task?: {
    readonly id: string;
    readonly seq: number;
    readonly title: string;
  };
}

function appendNormalizedSlugs(rawList: string, out: string[], seen: Set<string>): void {
  for (const token of rawList.split(",")) {
    if (out.length >= MAX_STUDIO_JSON_SOURCES) break;
    const normalized = token.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    if (!SLUG_PATTERN.test(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
}

// Blank inert markup without shifting offsets so comments or script strings do not confuse head or meta matching.
function blankNonMarkup(html: string): string {
  const scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
}

/**
 * Extracts declared JSON artifact slugs from either:
 * - `<!-- t3-studio-sources: slug1, slug2 -->`
 * - `<meta name="t3-studio-sources" content="slug1, slug2">`
 */
export function parseDeclaredStudioJsonSources(html: string): ReadonlyArray<string> {
  const slugs: string[] = [];
  const seen = new Set<string>();

  for (const match of html.matchAll(/<!--\s*t3-studio-sources\s*:\s*([^<>]*?)-->/gi)) {
    if (match[1]) appendNormalizedSlugs(match[1], slugs, seen);
    if (slugs.length >= MAX_STUDIO_JSON_SOURCES) return slugs;
  }

  const scan = blankNonMarkup(html);
  for (const match of scan.matchAll(/<meta\b((?:[^"'<>]|"[^"]*"|'[^']*')*)\/?>/gi)) {
    const attrs = match[1] ?? "";
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const nameValue = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "")
      .trim()
      .toLowerCase();
    if (nameValue !== "t3-studio-sources") continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const contentValue = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? "";
    appendNormalizedSlugs(contentValue, slugs, seen);
    if (slugs.length >= MAX_STUDIO_JSON_SOURCES) break;
  }

  return slugs;
}

export function selectStudioJsonArtifacts(
  artifacts: ReadonlyArray<ProjectArtifactMeta>,
  declaredSlugs: ReadonlyArray<string>,
): {
  readonly selected: ReadonlyArray<ProjectArtifactMeta>;
  readonly missing: ReadonlyArray<string>;
} {
  const activeJson = artifacts.filter(
    (artifact) => artifact.archivedAt === null && artifact.kind === "json",
  );

  if (declaredSlugs.length > 0) {
    const bySlug = new Map(activeJson.map((artifact) => [artifact.slug.toLowerCase(), artifact]));
    const selected: ProjectArtifactMeta[] = [];
    const missing: string[] = [];
    for (const slug of declaredSlugs.slice(0, MAX_STUDIO_JSON_SOURCES)) {
      const match = bySlug.get(slug.toLowerCase());
      if (match) {
        selected.push(match);
      } else {
        missing.push(slug);
      }
    }
    return { selected, missing };
  }

  const sorted = [...activeJson].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
  return {
    selected: sorted.slice(0, MAX_STUDIO_JSON_SOURCES),
    missing: [],
  };
}

export function summarizeStudioBoardTasks(
  tasks: ReadonlyArray<ProjectBoardTask>,
): ArtifactStudioBoardSummary {
  let waiting = 0;
  let ready = 0;
  let claimed = 0;
  let blocked = 0;
  let completed = 0;
  let failed = 0;
  let canceled = 0;

  for (const task of tasks) {
    switch (task.status) {
      case "waiting":
        waiting += 1;
        break;
      case "ready":
        ready += 1;
        break;
      case "claimed":
        claimed += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "completed":
        completed += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "canceled":
        canceled += 1;
        break;
    }
  }

  return {
    total: tasks.length,
    waiting,
    ready,
    claimed,
    blocked,
    completed,
    failed,
    canceled,
  };
}

export function artifactStudioJsonCacheKey(
  projectId: string,
  artifactId: string,
  version: number,
): string {
  return `${projectId}:${artifactId}:v${version}`;
}

const utf8Encoder = new TextEncoder();

export function parseBoundedStudioJsonContent(
  rawContent: string,
  maxBytes: number = MAX_STUDIO_JSON_ARTIFACT_BYTES,
): ArtifactStudioCachedJsonEntry {
  const byteSize = utf8Encoder.encode(rawContent).byteLength;
  if (byteSize > maxBytes) {
    return {
      byteSize,
      data: null,
      parseError: `JSON artifact exceeds ${Math.round(maxBytes / 1024)} KB live-binding limit`,
      truncated: true,
    };
  }
  try {
    return {
      byteSize,
      data: JSON.parse(rawContent) as unknown,
      parseError: null,
      truncated: false,
    };
  } catch (error) {
    return {
      byteSize,
      data: null,
      parseError: error instanceof Error ? error.message : "Invalid JSON",
      truncated: false,
    };
  }
}

export class ArtifactStudioJsonCache {
  private readonly entries = new Map<string, ArtifactStudioCachedJsonEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = MAX_JSON_CACHE_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string): ArtifactStudioCachedJsonEntry | undefined {
    const existing = this.entries.get(key);
    if (existing === undefined) return undefined;
    // Refresh insertion order for simple LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(key: string, entry: ArtifactStudioCachedJsonEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, entry);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  invalidateArtifact(projectId: string, artifactId: string): void {
    const prefix = `${projectId}:${artifactId}:v`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

function capDescription(description: string): string {
  const trimmed = description.trim();
  if (trimmed.length <= MAX_STUDIO_TASK_DESCRIPTION_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_STUDIO_TASK_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

export function buildArtifactStudioPayload(input: {
  readonly snapshot: ProjectHubSnapshot;
  readonly artifact: {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly version: number;
  };
  readonly declaredSlugs: ReadonlyArray<string>;
  readonly selectedJsonArtifacts: ReadonlyArray<ProjectArtifactMeta>;
  readonly missingSlugs: ReadonlyArray<string>;
  readonly jsonEntriesByKey: ReadonlyMap<string, ArtifactStudioCachedJsonEntry>;
  readonly nowIso?: string;
}): ArtifactStudioDataPayload {
  const { snapshot, artifact, declaredSlugs, selectedJsonArtifacts, missingSlugs } = input;
  const tasksTruncated = snapshot.tasks.length > MAX_STUDIO_TASKS;
  const tasks: ArtifactStudioTaskSummary[] = snapshot.tasks
    .slice(0, MAX_STUDIO_TASKS)
    .map((task) => ({
      id: task.id,
      seq: task.seq,
      title: task.title,
      description: capDescription(task.description),
      status: task.status,
      priority: task.priority,
      labels: task.labels,
      dependsOn: task.dependsOn,
      claimedByThreadId: task.claimedByThreadId,
      linkedBranch: task.linkedBranch,
      linkedPrUrl: task.linkedPrUrl,
      updatedAt: task.updatedAt,
    }));

  const datasets: Record<string, unknown> = {};
  const bound: ArtifactStudioJsonDatasetEntry[] = [];
  let cumulativeJsonBytes = 0;

  for (const meta of selectedJsonArtifacts) {
    const key = artifactStudioJsonCacheKey(snapshot.projectId, meta.id, meta.currentVersion);
    const cached = input.jsonEntriesByKey.get(key);
    if (cached === undefined) {
      bound.push({
        id: meta.id,
        slug: meta.slug,
        title: meta.title,
        version: meta.currentVersion,
        updatedAt: meta.updatedAt,
        pinned: meta.pinned,
        byteSize: 0,
        data: null,
        truncated: false,
        parseError: null,
      });
      continue;
    }

    const exceedsTotalBudget =
      !cached.truncated &&
      cached.parseError === null &&
      cumulativeJsonBytes + cached.byteSize > MAX_STUDIO_TOTAL_JSON_BYTES;

    if (exceedsTotalBudget) {
      bound.push({
        id: meta.id,
        slug: meta.slug,
        title: meta.title,
        version: meta.currentVersion,
        updatedAt: meta.updatedAt,
        pinned: meta.pinned,
        byteSize: cached.byteSize,
        data: null,
        truncated: true,
        parseError: `Cumulative live JSON payload exceeds ${Math.round(MAX_STUDIO_TOTAL_JSON_BYTES / 1024)} KB budget`,
      });
      continue;
    }

    if (!cached.truncated && cached.parseError === null) {
      cumulativeJsonBytes += cached.byteSize;
      datasets[meta.slug] = cached.data;
    }

    bound.push({
      id: meta.id,
      slug: meta.slug,
      title: meta.title,
      version: meta.currentVersion,
      updatedAt: meta.updatedAt,
      pinned: meta.pinned,
      byteSize: cached.byteSize,
      data: cached.truncated || cached.parseError !== null ? null : cached.data,
      truncated: cached.truncated,
      parseError: cached.parseError,
    });
  }

  return {
    schemaVersion: ARTIFACT_STUDIO_SCHEMA_VERSION,
    revision: snapshot.revision,
    updatedAt: input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
    project: {
      projectId: snapshot.projectId,
      goal: snapshot.config?.goal ?? "",
      coordinatorThreadId: snapshot.config?.coordinatorThreadId ?? null,
      revision: snapshot.revision,
    },
    artifact,
    board: {
      summary: summarizeStudioBoardTasks(snapshot.tasks),
      tasks,
      truncated: tasksTruncated,
    },
    datasets,
    sources: {
      declared: declaredSlugs,
      bound,
      missing: missingSlugs,
    },
  };
}

/**
 * Safely serializes a JSON value for embedding inside an inline `<script>` tag.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 to prevent `</script>` breakouts and JS line-terminator syntax errors.
 */
export function escapeJsonForInlineScript(value: unknown): string {
  const serialized = JSON.stringify(value) ?? "null";
  return serialized
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function buildArtifactStudioThemeCss(theme: ArtifactStudioTheme): string {
  const declarations: string[] = [
    `color-scheme:${theme.appearance === "light" ? "light" : "dark"};`,
  ];
  for (const [key, value] of Object.entries(theme.variables)) {
    if (!/^--[a-z0-9-]+$/.test(key)) continue;
    const sanitized = String(value).replace(/[;{}<>]/g, "");
    declarations.push(`${key}:${sanitized};`);
  }
  return `:root:root{${declarations.join("")}}`;
}

function buildStudioBootstrapScript(initialData: ArtifactStudioDataPayload): string {
  const initialJson = escapeJsonForInlineScript(initialData);
  const dataType = escapeJsonForInlineScript(ARTIFACT_STUDIO_DATA_MESSAGE_TYPE);
  const themeType = escapeJsonForInlineScript(ARTIFACT_STUDIO_THEME_MESSAGE_TYPE);
  const intentType = escapeJsonForInlineScript(ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE);

  return `(function(){var D=${initialJson};var L=[];function applyTheme(t){var s=document.getElementById("t3-studio-theme");if(!s||!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;var c=":root:root{color-scheme:"+(t.appearance==="light"?"light":"dark")+";";for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(t.variables[k]).replace(/[;{}<>]/g,"")+";";}s.textContent=c+"}";}window.__T3_ARTIFACT_DATA__=D;window.__T3_ARTIFACT_STUDIO__=Object.freeze({getData:function(){return window.__T3_ARTIFACT_DATA__;},onData:function(fn){if(typeof fn!=="function")return function(){};L.push(fn);return function(){var i=L.indexOf(fn);if(i>=0)L.splice(i,1);};},sendIntent:function(action,payload,requestId){if(window.parent&&window.parent!==window){var msg={type:${intentType},action:action};if(payload!==undefined)msg.payload=payload;if(requestId!==undefined)msg.requestId=requestId;window.parent.postMessage(msg,"*");}}});window.addEventListener("message",function(e){if(e.source!==window.parent||!e.data||typeof e.data!=="object")return;if(e.data.type===${dataType}&&e.data.data&&typeof e.data.data==="object"){window.__T3_ARTIFACT_DATA__=e.data.data;for(var i=0;i<L.length;i++){try{L[i](e.data.data,e.data.revision);}catch(err){}}}else if(e.data.type===${themeType}&&e.data.theme){applyTheme(e.data.theme);}});})();`;
}

/**
 * Wraps an HTML artifact document with a strict Content-Security-Policy meta tag,
 * live theme variables, and the `window.__T3_ARTIFACT_DATA__` / `postMessage` bootstrap script.
 */
export function buildArtifactStudioSrcDoc(input: {
  readonly html: string;
  readonly initialData: ArtifactStudioDataPayload;
  readonly theme?: ArtifactStudioTheme;
}): string {
  const { html, initialData, theme } = input;
  const scan = blankNonMarkup(html);
  const hasCharset = /<meta\s[^<>]*charset/i.test(scan.slice(0, 4096));
  const themeCss = theme ? buildArtifactStudioThemeCss(theme) : "";

  const headPrefix = [
    hasCharset ? "" : '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
    `<style id="t3-studio-theme">${themeCss}</style>`,
    `<script>${buildStudioBootstrapScript(initialData)}</script>`,
  ].join("");

  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + headPrefix + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${headPrefix}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${headPrefix}</head>${html.slice(at)}`;
  }
  return `<!doctype html><html><head>${headPrefix}</head><body>${html}</body></html>`;
}
