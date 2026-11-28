import {
  type ProjectId,
  type PullRequestDetail,
  type RunId,
  type ScheduledTaskId,
  type ThreadId,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import { type PullRequestWatchChange } from "../orchestration-v2/pullRequestWatch.ts";
import { redactQuery, type WebhookRequest } from "../scheduledTasks/webhookTemplate.ts";
import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import { makeSha256Hasher } from "./projectHubUtils.ts";

export interface FeedResult {
  readonly enqueued: boolean;
  readonly reason: "enqueued" | "not_enabled" | "deduplicated" | "ignored" | "error";
  readonly dedupeKey?: string;
}

export interface PullRequestWatchTransitionInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly link: Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url">;
  readonly detail: Pick<
    PullRequestDetail,
    | "title"
    | "state"
    | "baseBranch"
    | "headBranch"
    | "headSha"
    | "isDraft"
    | "mergeability"
    | "rebaseRequired"
  >;
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly nextWatch: Pick<ThreadPullRequestWatch, "headSha" | "remarksThrough" | "remarkIds">;
}

export interface PullRequestEndedInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly link: Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url">;
  readonly detail: Pick<
    PullRequestDetail,
    "state" | "baseBranch" | "mergeCommitSha" | "mergedBy"
  > & { readonly title?: string };
}

export interface ThreadPullRequestsSyncedInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
}

export interface WebhookDeliveryFeedInput {
  readonly projectId: ProjectId;
  readonly taskId: ScheduledTaskId;
  readonly taskTitle: string;
  readonly deliveryId: string;
  readonly relayDeliveryId?: string;
  readonly receivedAt: string;
  readonly signatureVerified: boolean;
  readonly request: Pick<WebhookRequest, "method" | "path" | "query" | "headers" | "bodyText">;
}

export interface ScheduledTaskCompletedFeedInput {
  readonly projectId: ProjectId;
  readonly taskId: ScheduledTaskId;
  readonly taskTitle: string;
  readonly trigger: "scheduled" | "manual";
  readonly startedAt: string;
  readonly status: "succeeded" | "failed";
  readonly threadId: ThreadId | null;
  readonly runId?: RunId | null;
  readonly error?: string | null;
}

const MAX_TITLE_CHARS = 200;
const MAX_SNIPPET_CHARS = 240;
const MAX_ERROR_CHARS = 400;
const MAX_LISTED_CHECKS = 15;
const MAX_LISTED_REMARKS = 10;
const MAX_SAFE_HEADERS = 20;
const MAX_HEADER_VALUE_CHARS = 256;
const MAX_QUERY_CHARS = 512;
const MAX_BODY_TEXT_CHARS = 1_000;
const MAX_JSON_DEPTH = 4;
const MAX_JSON_KEYS = 25;
const MAX_JSON_ARRAY = 15;
const MAX_JSON_STRING_CHARS = 300;
const REDACTED = "[redacted]";

const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-t3-relay-.*)$|token|secret|signature|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|credential|auth|hmac|jwt|bearer|assertion/i;

const DELIVERY_ID_HEADERS = [
  "x-github-delivery",
  "x-gitlab-event-uuid",
  "x-hook-delivery",
  "x-delivery-id",
  "delivery-id",
  "x-webhook-id",
  "idempotency-key",
  "x-idempotency-key",
] as const;

const EVENT_TYPE_HEADERS = [
  "x-github-event",
  "x-gitlab-event",
  "x-event-type",
  "x-hook-event",
] as const;

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 3)}...`;
}

function scrubInlineSecrets(value: string): string {
  return value
    .replaceAll(
      /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
      "[redacted-private-key]",
    )
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replaceAll(
      /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      REDACTED,
    )
    .replaceAll(
      /\b(token|secret|password|passwd|api_?key|authorization)=([^\s&"']+)/gi,
      "$1=[redacted]",
    );
}

function sanitizeJsonValue(value: unknown, depth: number): Schema.Json {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return typeof value === "number" && !Number.isFinite(value) ? null : value;
  }
  if (typeof value === "string") {
    return truncate(scrubInlineSecrets(value), MAX_JSON_STRING_CHARS);
  }
  if (depth >= MAX_JSON_DEPTH) {
    return Array.isArray(value) ? `[array(${value.length})]` : "[object]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_JSON_ARRAY).map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, Schema.Json> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_JSON_KEYS) break;
      result[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? REDACTED
        : sanitizeJsonValue(entry, depth + 1);
      count += 1;
    }
    return result;
  }
  return null;
}

function sanitizeWebhookHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const safe: Record<string, string> = {};
  let count = 0;
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (SENSITIVE_KEY_PATTERN.test(name)) continue;
    if (count >= MAX_SAFE_HEADERS) break;
    safe[name] = truncate(scrubInlineSecrets(value), MAX_HEADER_VALUE_CHARS);
    count += 1;
  }
  return safe;
}

function sanitizeWebhookPath(path: string): string {
  const match = /^(\/api\/hooks\/[^/?#]+)\/[^/?#]+/.exec(path);
  return match?.[1] ?? path;
}

function parseWebhookBody(request: Pick<WebhookRequest, "headers" | "bodyText">): {
  readonly parsed: unknown;
  readonly isStructured: boolean;
} {
  const contentType = (request.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return {
      parsed: Object.fromEntries(new URLSearchParams(request.bodyText)),
      isStructured: true,
    };
  }
  try {
    return { parsed: JSON.parse(request.bodyText) as unknown, isStructured: true };
  } catch {
    return { parsed: undefined, isStructured: false };
  }
}

function deriveWebhookEventType(
  headers: Readonly<Record<string, string>>,
  parsedBody: unknown,
): string | null {
  for (const headerName of EVENT_TYPE_HEADERS) {
    const value = headers[headerName]?.trim();
    if (value) {
      const action =
        parsedBody !== null &&
        typeof parsedBody === "object" &&
        typeof (parsedBody as Record<string, unknown>).action === "string"
          ? ((parsedBody as Record<string, unknown>).action as string).trim()
          : "";
      return action ? `${value}.${action}` : value;
    }
  }
  if (parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
    const record = parsedBody as Record<string, unknown>;
    const base =
      typeof record.event === "string"
        ? record.event.trim()
        : typeof record.type === "string"
          ? record.type.trim()
          : "";
    const action = typeof record.action === "string" ? record.action.trim() : "";
    if (base && action && base !== action) return `${base}.${action}`;
    if (base) return base;
    if (action) return action;
  }
  return null;
}

function deriveWebhookDedupeKey(input: WebhookDeliveryFeedInput): string {
  if (input.relayDeliveryId !== undefined && input.relayDeliveryId.trim() !== "") {
    return `webhook:${input.taskId}:relay:${input.relayDeliveryId.trim().slice(0, 128)}`;
  }
  const lowered = new Map<string, string>();
  for (const [name, value] of Object.entries(input.request.headers)) {
    lowered.set(name.toLowerCase(), value);
  }
  for (const headerName of DELIVERY_ID_HEADERS) {
    const value = lowered.get(headerName)?.trim();
    if (value) {
      return `webhook:${input.taskId}:event:${value.slice(0, 128)}`;
    }
  }
  return `webhook:${input.taskId}:delivery:${input.deliveryId}`;
}

function compactRemarkSnippet(body: string): string {
  const normalized = body.replaceAll(/\s+/g, " ").trim();
  return truncate(scrubInlineSecrets(normalized), MAX_SNIPPET_CHARS);
}

function normalizeReviewState(
  reviewState: string | null | undefined,
): "approved" | "changes_requested" | "commented" | null {
  if (reviewState === null || reviewState === undefined) return null;
  const lowered = reviewState.toLowerCase().replaceAll("-", "_");
  if (lowered === "approved") return "approved";
  if (lowered === "changes_requested") return "changes_requested";
  if (lowered === "commented") return "commented";
  return null;
}

function changeFingerprintPart(change: PullRequestWatchChange): string {
  switch (change.kind) {
    case "checks-failed": {
      const names = [...new Set(change.failed.map((check) => check.name))].toSorted();
      return `checks-failed:${names.join(",")}`;
    }
    case "checks-finished": {
      const names = [...new Set(change.failing.map((check) => check.name))].toSorted();
      return `checks-finished:${change.passed}:${names.join(",")}`;
    }
    case "checks-passed":
      return `checks-passed:${change.count}:${change.required ? "req" : "all"}`;
    case "checks-awaiting-approval": {
      const names = [...new Set(change.checks.map((check) => check.name))].toSorted();
      return `checks-approval:${names.join(",")}`;
    }
    case "remarks": {
      const ids = [
        ...new Set(
          change.remarks.map((remark) => `${remark.id}@${remark.editedAt ?? remark.createdAt}`),
        ),
      ].toSorted();
      return `remarks:${ids.join(",")}`;
    }
    case "no-checks":
      return "no-checks";
    case "conflicting":
      return "conflicting";
    case "needs-rebase":
      return "needs-rebase";
    case "merge-queue-removed":
      return `merge-queue-removed:${change.reason ?? "unknown"}`;
  }
}

function summarizeWatchChange(change: PullRequestWatchChange): Schema.Json {
  switch (change.kind) {
    case "checks-failed":
      return {
        kind: change.kind,
        failedCount: change.failed.length,
        failed: change.failed.slice(0, MAX_LISTED_CHECKS).map((check) => ({
          name: check.name,
          status: check.status,
          url: check.url,
        })),
      };
    case "checks-finished":
      return {
        kind: change.kind,
        passedCount: change.passed,
        failingCount: change.failing.length,
        failing: change.failing.slice(0, MAX_LISTED_CHECKS).map((check) => ({
          name: check.name,
          status: check.status,
          url: check.url,
        })),
      };
    case "checks-passed":
      return {
        kind: change.kind,
        count: change.count,
        required: change.required,
      };
    case "checks-awaiting-approval":
      return {
        kind: change.kind,
        checks: change.checks.slice(0, MAX_LISTED_CHECKS).map((check) => ({
          name: check.name,
          url: check.url,
        })),
      };
    case "remarks":
      return {
        kind: change.kind,
        count: change.remarks.length,
        remarks: change.remarks.slice(0, MAX_LISTED_REMARKS).map((remark) => ({
          id: remark.id,
          author: remark.author?.login ?? null,
          path: remark.path,
          reviewState: normalizeReviewState(remark.reviewState) ?? remark.reviewState,
          snippet: compactRemarkSnippet(remark.body),
          url: remark.url,
        })),
      };
    case "no-checks":
      return { kind: change.kind, minutes: change.minutes };
    case "conflicting":
    case "needs-rebase":
      return { kind: change.kind };
    case "merge-queue-removed":
      return { kind: change.kind, reason: change.reason };
  }
}

function watchChangesPriority(changes: ReadonlyArray<PullRequestWatchChange>): number {
  let priority = 45;
  for (const change of changes) {
    switch (change.kind) {
      case "checks-failed":
      case "checks-finished":
      case "conflicting":
      case "needs-rebase":
      case "merge-queue-removed":
        priority = Math.min(priority, 20);
        break;
      case "remarks": {
        const hasChangesRequested = change.remarks.some(
          (remark) => normalizeReviewState(remark.reviewState) === "changes_requested",
        );
        const hasApproved = change.remarks.some(
          (remark) => normalizeReviewState(remark.reviewState) === "approved",
        );
        priority = Math.min(priority, hasChangesRequested ? 20 : hasApproved ? 25 : 30);
        break;
      }
      case "checks-passed":
      case "checks-awaiting-approval":
        priority = Math.min(priority, 30);
        break;
      case "no-checks":
        priority = Math.min(priority, 45);
        break;
    }
  }
  return priority;
}

function isSnapshotMergeReady(snapshot: ThreadPullRequestSnapshot): boolean {
  return (
    snapshot.state === "open" &&
    !snapshot.isDraft &&
    snapshot.reviewDecision === "approved" &&
    snapshot.checksState === "passing" &&
    snapshot.mergeability === "mergeable" &&
    snapshot.rebaseRequired !== true
  );
}

export class ProjectHubEventFeeders extends Context.Service<
  ProjectHubEventFeeders,
  {
    readonly onPullRequestWatchTransition: (
      input: PullRequestWatchTransitionInput,
    ) => Effect.Effect<FeedResult>;
    readonly onPullRequestEnded: (input: PullRequestEndedInput) => Effect.Effect<FeedResult>;
    readonly onThreadPullRequestsSynced: (
      input: ThreadPullRequestsSyncedInput,
    ) => Effect.Effect<ReadonlyArray<FeedResult>>;
    readonly onWebhookDelivery: (input: WebhookDeliveryFeedInput) => Effect.Effect<FeedResult>;
    readonly onScheduledTaskCompleted: (
      input: ScheduledTaskCompletedFeedInput,
    ) => Effect.Effect<FeedResult>;
  }
>()("t3/projectHub/ProjectHubEventFeeders") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const sha256 = yield* makeSha256Hasher;

  const isHubEnabled = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* configService.isEnabled(projectId).pipe(Effect.orElseSucceed(() => false));
  });

  const enqueueGuarded = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly kind: "pr_status_changed" | "webhook_received" | "timer_fired";
    readonly sourceType: "system" | "webhook" | "timer";
    readonly sourceId: string;
    readonly dedupeKey: string;
    readonly priority: number;
    readonly payload: Schema.Json;
  }): Effect.fn.Return<FeedResult> {
    const inserted = yield* inboxService.enqueueIfUnseen(input).pipe(
      Effect.map((event) => ({ ok: true as const, event })),
      Effect.catch((error) =>
        Effect.logWarning("ProjectHub event feeder failed to enqueue inbox event", {
          projectId: input.projectId,
          kind: input.kind,
          operation: error._tag,
        }).pipe(Effect.as({ ok: false as const })),
      ),
    );
    if (!inserted.ok) {
      return { enqueued: false, reason: "error", dedupeKey: input.dedupeKey };
    }
    return inserted.event === null
      ? { enqueued: false, reason: "deduplicated", dedupeKey: input.dedupeKey }
      : { enqueued: true, reason: "enqueued", dedupeKey: input.dedupeKey };
  });

  const onPullRequestWatchTransition: ProjectHubEventFeeders["Service"]["onPullRequestWatchTransition"] =
    Effect.fn("ProjectHubEventFeeders.onPullRequestWatchTransition")(function* (input) {
      if (input.changes.length === 0) {
        return { enqueued: false, reason: "ignored" as const };
      }
      if (!(yield* isHubEnabled(input.projectId))) {
        return { enqueued: false, reason: "not_enabled" as const };
      }
      const prKey = threadPullRequestKeyOf(input.link);
      const headSha = input.nextWatch.headSha ?? input.detail.headSha ?? "unknown";
      const fingerprintSource = input.changes.map(changeFingerprintPart).toSorted().join("|");
      const fingerprintHash = (yield* sha256(fingerprintSource)).slice(0, 16);
      const dedupeKey = `pr:${prKey}:watch:${headSha.slice(0, 12)}:${fingerprintHash}`;

      const reviewStates = input.changes.flatMap((change) =>
        change.kind === "remarks"
          ? change.remarks
              .map((remark) => normalizeReviewState(remark.reviewState))
              .filter((state): state is NonNullable<typeof state> => state !== null)
          : [],
      );

      return yield* enqueueGuarded({
        projectId: input.projectId,
        kind: "pr_status_changed",
        sourceType: "system",
        sourceId: prKey,
        dedupeKey,
        priority: watchChangesPriority(input.changes),
        payload: {
          prKey,
          number: input.link.number,
          repository: input.link.repository,
          url: input.link.url,
          title: truncate(input.detail.title, MAX_TITLE_CHARS),
          state: input.detail.state,
          headBranch: input.detail.headBranch,
          baseBranch: input.detail.baseBranch,
          headSha: input.nextWatch.headSha ?? input.detail.headSha ?? null,
          isDraft: input.detail.isDraft,
          mergeability: input.detail.mergeability,
          rebaseRequired: input.detail.rebaseRequired ?? false,
          threadId: input.threadId,
          reviewSignals: [...new Set(reviewStates)],
          changes: input.changes.map(summarizeWatchChange),
        },
      });
    });

  const onPullRequestEnded: ProjectHubEventFeeders["Service"]["onPullRequestEnded"] = Effect.fn(
    "ProjectHubEventFeeders.onPullRequestEnded",
  )(function* (input) {
    if (input.detail.state !== "merged" && input.detail.state !== "closed") {
      return { enqueued: false, reason: "ignored" as const };
    }
    if (!(yield* isHubEnabled(input.projectId))) {
      return { enqueued: false, reason: "not_enabled" as const };
    }
    const prKey = threadPullRequestKeyOf(input.link);
    const dedupeKey = `pr:${prKey}:ended:${input.detail.state}`;
    return yield* enqueueGuarded({
      projectId: input.projectId,
      kind: "pr_status_changed",
      sourceType: "system",
      sourceId: prKey,
      dedupeKey,
      priority: input.detail.state === "merged" ? 25 : 35,
      payload: {
        prKey,
        number: input.link.number,
        repository: input.link.repository,
        url: input.link.url,
        ...(input.detail.title === undefined
          ? {}
          : { title: truncate(input.detail.title, MAX_TITLE_CHARS) }),
        state: input.detail.state,
        baseBranch: input.detail.baseBranch,
        mergeCommitSha: input.detail.mergeCommitSha ?? null,
        mergedBy: input.detail.mergedBy?.login ?? null,
        threadId: input.threadId,
      },
    });
  });

  const onThreadPullRequestsSynced: ProjectHubEventFeeders["Service"]["onThreadPullRequestsSynced"] =
    Effect.fn("ProjectHubEventFeeders.onThreadPullRequestsSynced")(function* (input) {
      const visible = visibleThreadPullRequests(input.pullRequests);
      if (visible.length === 0) return [];
      if (!(yield* isHubEnabled(input.projectId))) {
        return [{ enqueued: false, reason: "not_enabled" as const }];
      }
      const results: Array<FeedResult> = [];
      for (const link of visible) {
        const snapshot = link.snapshot;
        if (snapshot === null) continue;
        if (snapshot.state === "merged" || snapshot.state === "closed") {
          results.push(
            yield* onPullRequestEnded({
              projectId: input.projectId,
              threadId: input.threadId,
              link,
              detail: {
                state: snapshot.state,
                baseBranch: snapshot.baseBranch,
                title: snapshot.title,
              },
            }),
          );
          continue;
        }
        const mergeReady = isSnapshotMergeReady(snapshot);
        const prKey = threadPullRequestKeyOf(link);
        if (link.watch !== undefined) {
          // Watched PRs already emit checks/conflicts/remarks via PullRequestWatchReactor;
          // only supplement review approval / changes-requested / merge-ready snapshot transitions.
          if (
            !mergeReady &&
            snapshot.reviewDecision !== "approved" &&
            snapshot.reviewDecision !== "changes-requested"
          ) {
            continue;
          }
          const dedupeKey = `pr:${prKey}:review:${snapshot.reviewDecision ?? "none"}:mergeReady:${mergeReady ? "1" : "0"}`;
          results.push(
            yield* enqueueGuarded({
              projectId: input.projectId,
              kind: "pr_status_changed",
              sourceType: "system",
              sourceId: prKey,
              dedupeKey,
              priority: snapshot.reviewDecision === "changes-requested" ? 20 : 25,
              payload: {
                prKey,
                number: link.number,
                repository: link.repository,
                url: link.url,
                title: truncate(snapshot.title, MAX_TITLE_CHARS),
                state: snapshot.state,
                headBranch: snapshot.headBranch,
                baseBranch: snapshot.baseBranch,
                isDraft: snapshot.isDraft,
                reviewDecision: snapshot.reviewDecision ?? null,
                checksState: snapshot.checksState ?? null,
                mergeability: snapshot.mergeability ?? "unknown",
                rebaseRequired: snapshot.rebaseRequired ?? false,
                mergeReady,
                threadId: input.threadId,
              },
            }),
          );
          continue;
        }
        const hasActionableSignal =
          mergeReady ||
          snapshot.reviewDecision === "approved" ||
          snapshot.reviewDecision === "changes-requested" ||
          snapshot.checksState === "passing" ||
          snapshot.checksState === "failing" ||
          snapshot.mergeability === "conflicting" ||
          snapshot.rebaseRequired === true;
        if (!hasActionableSignal) continue;
        const dedupeKey = `pr:${prKey}:snapshot:${snapshot.reviewDecision ?? "none"}:${snapshot.checksState ?? "none"}:${snapshot.mergeability ?? "unknown"}:${snapshot.rebaseRequired ? "1" : "0"}:${snapshot.isDraft ? "1" : "0"}`;
        const priority =
          snapshot.checksState === "failing" ||
          snapshot.reviewDecision === "changes-requested" ||
          snapshot.mergeability === "conflicting" ||
          snapshot.rebaseRequired === true
            ? 20
            : mergeReady || snapshot.reviewDecision === "approved"
              ? 25
              : 30;
        results.push(
          yield* enqueueGuarded({
            projectId: input.projectId,
            kind: "pr_status_changed",
            sourceType: "system",
            sourceId: prKey,
            dedupeKey,
            priority,
            payload: {
              prKey,
              number: link.number,
              repository: link.repository,
              url: link.url,
              title: truncate(snapshot.title, MAX_TITLE_CHARS),
              state: snapshot.state,
              headBranch: snapshot.headBranch,
              baseBranch: snapshot.baseBranch,
              isDraft: snapshot.isDraft,
              reviewDecision: snapshot.reviewDecision ?? null,
              checksState: snapshot.checksState ?? null,
              mergeability: snapshot.mergeability ?? "unknown",
              rebaseRequired: snapshot.rebaseRequired ?? false,
              mergeReady,
              threadId: input.threadId,
            },
          }),
        );
      }
      return results;
    });

  const onWebhookDelivery: ProjectHubEventFeeders["Service"]["onWebhookDelivery"] = Effect.fn(
    "ProjectHubEventFeeders.onWebhookDelivery",
  )(function* (input) {
    if (!(yield* isHubEnabled(input.projectId))) {
      return { enqueued: false, reason: "not_enabled" as const };
    }
    const dedupeKey = deriveWebhookDedupeKey(input);
    const safeHeaders = sanitizeWebhookHeaders(input.request.headers);
    const safeQuery = truncate(
      scrubInlineSecrets(redactQuery(input.request.query)),
      MAX_QUERY_CHARS,
    );
    const safePath = sanitizeWebhookPath(input.request.path);
    const { parsed, isStructured } = parseWebhookBody(input.request);
    const eventType = deriveWebhookEventType(safeHeaders, parsed);
    const bodySummary: Schema.Json = isStructured
      ? sanitizeJsonValue(parsed, 0)
      : truncate(scrubInlineSecrets(input.request.bodyText), MAX_BODY_TEXT_CHARS);

    return yield* enqueueGuarded({
      projectId: input.projectId,
      kind: "webhook_received",
      sourceType: "webhook",
      sourceId: input.deliveryId,
      dedupeKey,
      priority: 25,
      payload: {
        taskId: input.taskId,
        taskTitle: truncate(input.taskTitle, MAX_TITLE_CHARS),
        deliveryId: input.deliveryId,
        source: input.relayDeliveryId === undefined ? "direct" : "relay",
        receivedAt: input.receivedAt,
        signatureVerified: input.signatureVerified,
        method: input.request.method,
        path: safePath,
        ...(safeQuery === "" ? {} : { query: safeQuery }),
        ...(eventType === null ? {} : { eventType }),
        headers: safeHeaders,
        body: bodySummary,
      },
    });
  });

  const onScheduledTaskCompleted: ProjectHubEventFeeders["Service"]["onScheduledTaskCompleted"] =
    Effect.fn("ProjectHubEventFeeders.onScheduledTaskCompleted")(function* (input) {
      if (!(yield* isHubEnabled(input.projectId))) {
        return { enqueued: false, reason: "not_enabled" as const };
      }
      const dedupeKey = `scheduled-task:${input.taskId}:${input.startedAt}:${input.status}`;
      return yield* enqueueGuarded({
        projectId: input.projectId,
        kind: "timer_fired",
        sourceType: "timer",
        sourceId: input.taskId,
        dedupeKey,
        priority: input.status === "failed" ? 20 : 40,
        payload: {
          origin: "scheduled_task",
          taskId: input.taskId,
          taskTitle: truncate(input.taskTitle, MAX_TITLE_CHARS),
          trigger: input.trigger,
          startedAt: input.startedAt,
          status: input.status,
          threadId: input.threadId,
          runId: input.runId ?? null,
          error: input.error ? truncate(scrubInlineSecrets(input.error), MAX_ERROR_CHARS) : null,
        },
      });
    });

  return ProjectHubEventFeeders.of({
    onPullRequestWatchTransition,
    onPullRequestEnded,
    onThreadPullRequestsSynced,
    onWebhookDelivery,
    onScheduledTaskCompleted,
  });
});

export const layer = Layer.effect(ProjectHubEventFeeders, make);
