import {
  EnvironmentId,
  ModelSelection,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PositiveInt,
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactKind,
  ProjectArtifactMeta,
  ProjectArtifactVersion,
  ProjectBoardChannel,
  ProjectBoardClaimResult,
  ProjectBoardPeer,
  ProjectBoardPost,
  ProjectBoardPostKind,
  ProjectBoardTask,
  ProjectBoardTaskStatus,
  ProjectDreamRun,
  ProjectHubBootstrapArtifactInput,
  ProjectHubBootstrapResult,
  ProjectHubAttentionPolicyPatch,
  ProjectHubBootstrapTaskInput,
  ProjectHubConfig,
  ProjectHubCrossProjectMessageResult,
  ProjectHubDirectoryEntry,
  ProjectHubDreamConfigPatch,
  ProjectHubTimer,
  ProjectHubTimerKind,
  ProjectHubTimerSchedule,
  ProjectHubWorkerModelPreferencesPatch,
  ProjectId,
  ProjectInboxEvent,
  ProjectMemoryFile,
  ProjectMemoryFileMeta,
  ProjectMemoryRevision,
  ProjectMemorySearchHit,
  ProjectOutboxLevel,
  ProjectOutboxMessage,
  ProjectOutboxOption,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const PROJECT_MEMORY_READ_ACTIONS = ["list", "read", "search", "history"] as const;
export const PROJECT_ARTIFACT_READ_ACTIONS = ["list", "read", "history", "list_comments"] as const;
export const PROJECT_BOARD_READ_ACTIONS = [
  "channels",
  "read_channel",
  "get_post",
  "list_tasks",
  "get_task",
  "list_peers",
] as const;
export const PROJECT_HUB_READ_ACTIONS = [
  "status",
  "list_timers",
  "list_outbox",
  "list_dreams",
  "list_hubs",
] as const;

// A thread reaches its own project's Hub; see resolveCallerProject in handlers.ts.
const HUB_ACCESS =
  "Threads use their own project's Hub; a full-access Coordinator or an MCP client may pass projectId for another.";

const ArtifactFileFields = {
  attachmentId: Schema.optional(TrimmedNonEmptyString),
  sourcePath: Schema.optional(TrimmedNonEmptyString),
};

const BootstrapArtifactInput = Schema.Struct({
  ...ProjectHubBootstrapArtifactInput.fields,
  content: Schema.optional(Schema.String),
  ...ArtifactFileFields,
});

const sharedDeps = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectHubService.ProjectHubService,
] as const;

const ProjectMemoryTool = Tool.make("project_memory", {
  description: `Project Hub shared memory. Actions: list, read (relPath, default MEMORY.md; a long file comes back in pages: follow page.nextOffset with offset/limit lines, or pass section), search (query), history (relPath), edit (relPath, oldStr, newStr, expectedRevision; oldStr must match once), append (relPath, text), write (relPath, content, summary?, pinned?; replacing a file needs expectedRevision), revert (relPath, targetRevision), close_request (requestId, evidence; the only way to close an open \`- [ ] R-n\` request), reopen_request (requestId). dream_inputs (limit?) and dream_finish (summary, proposedTasks?) are for the dream worker. ${HUB_ACCESS}`,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      ...PROJECT_MEMORY_READ_ACTIONS,
      "edit",
      "write",
      "append",
      "revert",
      "close_request",
      "reopen_request",
      "dream_inputs",
      "dream_finish",
    ]),
    projectId: Schema.optional(ProjectId),
    relPath: Schema.optional(TrimmedNonEmptyString),
    content: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    oldStr: Schema.optional(Schema.String),
    newStr: Schema.optional(Schema.String),
    query: Schema.optional(TrimmedNonEmptyString),
    section: Schema.optional(TrimmedNonEmptyString),
    offset: Schema.optional(NonNegativeInt),
    summary: Schema.optional(Schema.String),
    pinned: Schema.optional(Schema.Boolean),
    expectedRevision: Schema.optional(NonNegativeInt),
    targetRevision: Schema.optional(PositiveInt),
    requestId: Schema.optional(TrimmedNonEmptyString),
    evidence: Schema.optional(TrimmedNonEmptyString),
    proposedTasks: Schema.optional(
      Schema.Array(
        Schema.Struct({
          title: TrimmedNonEmptyString,
          description: Schema.optional(Schema.String),
          labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
        }),
      ),
    ),
    reason: Schema.optional(Schema.String),
    limit: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    files: Schema.optional(Schema.Array(ProjectMemoryFileMeta)),
    file: Schema.optional(ProjectMemoryFile),
    page: Schema.optional(
      Schema.Struct({
        offset: NonNegativeInt,
        limit: NonNegativeInt,
        totalLines: NonNegativeInt,
        nextOffset: Schema.NullOr(NonNegativeInt),
      }),
    ),
    hits: Schema.optional(Schema.Array(ProjectMemorySearchHit)),
    revisions: Schema.optional(Schema.Array(ProjectMemoryRevision)),
    inputs: Schema.optional(
      Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["episodic", "task", "artifact"]),
          id: Schema.String,
          version: Schema.String,
          title: Schema.String,
          updatedAt: Schema.String,
          content: Schema.String,
        }),
      ),
    ),
    remaining: Schema.optional(NonNegativeInt),
    capReached: Schema.optional(Schema.Boolean),
    dreamRun: Schema.optional(ProjectDreamRun),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDeps],
})
  .annotate(Tool.Title, "Project memory")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessProjectHub);

const ProjectArtifactTool = Tool.make("project_artifact", {
  description: `Project Hub versioned artifacts. Actions: list (kind?, tag?, pinnedOnly?, includeArchived?, archivedOnly?), read (artifactIdOrSlug, version?), history (artifactId), publish (slug, title, kind, content|attachmentId|sourcePath, summary?, tags?, pinned?, changeNote?; attachmentId: ≤10 MB text via t3_attachment_prepare_upload; sourcePath: abs path, local full-access Coordinator only), pin (artifactId, pinned), archive (artifactId, archived?), restore (artifactId), list_comments (artifactId, includeResolved?), reply_comment (anchorId, body, mentions?), resolve_comment (anchorId, resolved). ${HUB_ACCESS}`,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      ...PROJECT_ARTIFACT_READ_ACTIONS,
      "publish",
      "pin",
      "archive",
      "restore",
      "reply_comment",
      "resolve_comment",
    ]),
    projectId: Schema.optional(ProjectId),
    artifactIdOrSlug: Schema.optional(TrimmedNonEmptyString),
    artifactId: Schema.optional(TrimmedNonEmptyString),
    slug: Schema.optional(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString),
    kind: Schema.optional(ProjectArtifactKind),
    mimeType: Schema.optional(TrimmedNonEmptyString),
    summary: Schema.optional(Schema.String),
    tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    tag: Schema.optional(TrimmedNonEmptyString),
    pinned: Schema.optional(Schema.Boolean),
    pinnedOnly: Schema.optional(Schema.Boolean),
    archived: Schema.optional(Schema.Boolean),
    includeArchived: Schema.optional(Schema.Boolean),
    archivedOnly: Schema.optional(Schema.Boolean),
    content: Schema.optional(Schema.String),
    ...ArtifactFileFields,
    changeNote: Schema.optional(Schema.String),
    version: Schema.optional(PositiveInt),
    anchorId: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(TrimmedNonEmptyString),
    mentions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    resolved: Schema.optional(Schema.Boolean),
    includeResolved: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    artifacts: Schema.optional(Schema.Array(ProjectArtifactMeta)),
    artifact: Schema.optional(ProjectArtifactMeta),
    content: Schema.optional(ProjectArtifactContent),
    versions: Schema.optional(Schema.Array(ProjectArtifactVersion)),
    comments: Schema.optional(Schema.Array(ProjectArtifactCommentThread)),
    comment: Schema.optional(ProjectArtifactCommentThread),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDeps],
})
  .annotate(Tool.Title, "Project artifacts")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessProjectHub);

const ProjectBoardTool = Tool.make("project_board", {
  description: `Project Hub board. Actions: channels, create_channel, post (peer mentions: ["task:#12","<threadId>"]), read_channel (channelId?|taskId?|postId?), get_post (postId), list_peers, notify_peer (peer alert; skips Coordinator), create_task, list_tasks, get_task, claim_task, renew_lease, release_lease, update_task, complete_task (linkedBranch + headSha waits in review; fix: deliveryId + headSha, reviewRound?; merged: land: true, deliveryId), fail_task. Threads use own Hub; MCP clients may pass projectId; full-access Coordinators may read other boards.`,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      ...PROJECT_BOARD_READ_ACTIONS,
      "create_channel",
      "post",
      "notify_peer",
      "create_task",
      "claim_task",
      "renew_lease",
      "release_lease",
      "update_task",
      "complete_task",
      "fail_task",
    ]),
    projectId: Schema.optional(ProjectId),
    channelId: Schema.optional(TrimmedNonEmptyString),
    channelName: Schema.optional(TrimmedNonEmptyString),
    postId: Schema.optional(TrimmedNonEmptyString),
    name: Schema.optional(TrimmedNonEmptyString),
    description: Schema.optional(Schema.String),
    taskId: Schema.optional(TrimmedNonEmptyString),
    targetThreadId: Schema.optional(ThreadId),
    targetTaskId: Schema.optional(TrimmedNonEmptyString),
    targetTaskSeq: Schema.optional(PositiveInt),
    title: Schema.optional(TrimmedNonEmptyString),
    status: Schema.optional(ProjectBoardTaskStatus),
    priority: Schema.optional(NonNegativeInt),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    label: Schema.optional(TrimmedNonEmptyString),
    dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    leaseToken: Schema.optional(TrimmedNonEmptyString),
    leaseMs: Schema.optional(PositiveInt),
    resultSummary: Schema.optional(Schema.String),
    resultArtifactIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    linkedPrUrl: Schema.optional(Schema.NullOr(Schema.String)),
    linkedBranch: Schema.optional(Schema.NullOr(Schema.String)),
    targetEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
    reviewRound: Schema.optional(NonNegativeInt),
    headSha: Schema.optional(TrimmedNonEmptyString),
    land: Schema.optional(Schema.Boolean),
    deliveryId: Schema.optional(TrimmedNonEmptyString),
    blocked: Schema.optional(Schema.Boolean),
    body: Schema.optional(TrimmedNonEmptyString),
    kind: Schema.optional(ProjectBoardPostKind),
    artifactIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    mentions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    limit: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    channels: Schema.optional(Schema.Array(ProjectBoardChannel)),
    channel: Schema.optional(ProjectBoardChannel),
    posts: Schema.optional(Schema.Array(ProjectBoardPost)),
    post: Schema.optional(ProjectBoardPost),
    peers: Schema.optional(Schema.Array(ProjectBoardPeer)),
    tasks: Schema.optional(Schema.Array(ProjectBoardTask)),
    task: Schema.optional(ProjectBoardTask),
    unblockedTasks: Schema.optional(Schema.Array(ProjectBoardTask)),
    claim: Schema.optional(Schema.NullOr(ProjectBoardClaimResult)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDeps],
})
  .annotate(Tool.Title, "Project board")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessProjectHub);

export const ProjectHubControlTool = Tool.make("project_hub", {
  description:
    "Project Hub controls. Hub timers (follow-ups, nightly dream) live only here via schedule_timer (not schedule_task/cron/OS). Access: reads as project_memory; list_hubs: anyone; mutations (timers, notify_user, trigger_dream, update_config, start_coordinator, disable): this Hub's Coordinator, or full-access Coordinator/MCP client; bootstrap_project: full-access Coordinator/MCP client; message_project: Coordinators. Actions: status (inboxEventId?), list_timers (both return nightlyDreamTimerId), list_outbox, list_dreams (limit?), list_hubs (includeLinkedEnvironments?), schedule_timer (kind, title, promptHint, schedule, cancelOnEventKey?), update_timer (timerId, title?, promptHint?, schedule?, cancelOnEventKey?; edits in place, never schedule+cancel), cancel_timer, resume_timer (re-enables paused recurring timer from now), notify_user (level: silent|digest|attention|urgent, title, body, dedupeKey?, options?: 2-6 {id, label, recommended?} for user decisions; one-tap reply, needs attention|urgent, arrives as user_message inbox event with payload.outboxAnswer), trigger_dream, update_config (coordinatorModelSelection?, workerModelPreferences?, dreamConfig?, nightlyDreamTime? HH:MM, attentionPolicy?; omitted fields stay unchanged; dreamConfig.enabled toggles Dreaming & nightly dream reusing existing daily dream timer; move via nightlyDreamTime), start_coordinator (starts missing Coordinator to read held handoff), disable (turns Hub off, keeping data), bootstrap_project (no-Hub projects only; projectId|targetProjectId, goal?, instructions?, memory?, channels?, artifacts? (slug, title, kind?, content|attachmentId|sourcePath), tasks?, coordinatorModelSelection?, workerModelPreferences?, dreamConfig?, createCoordinatorThread? (false: seed first, then start_coordinator), handoffPrompt?, allowCrossProjectMessages? (default true), dedupeKey?, targetEnvironmentId?; omitted models/Dreaming get defaults; returns channels), message_project (targetProjectId|projectId, body, channelName?, subject?, postKind?, hopCount?, replyToEventId?, dedupeKey?, targetEnvironmentId?).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      ...PROJECT_HUB_READ_ACTIONS,
      "schedule_timer",
      "update_timer",
      "cancel_timer",
      "resume_timer",
      "notify_user",
      "trigger_dream",
      "update_config",
      "start_coordinator",
      "disable",
      "bootstrap_project",
      "message_project",
    ]),
    projectId: Schema.optional(ProjectId),
    inboxEventId: Schema.optional(TrimmedNonEmptyString),
    targetProjectId: Schema.optional(ProjectId),
    targetEnvironmentId: Schema.optional(EnvironmentId),
    includeLinkedEnvironments: Schema.optional(Schema.Boolean),
    timerId: Schema.optional(TrimmedNonEmptyString),
    kind: Schema.optional(ProjectHubTimerKind),
    title: Schema.optional(TrimmedNonEmptyString),
    promptHint: Schema.optional(Schema.String),
    schedule: Schema.optional(ProjectHubTimerSchedule),
    cancelOnEventKey: Schema.optional(Schema.NullOr(Schema.String)),
    level: Schema.optional(ProjectOutboxLevel),
    body: Schema.optional(Schema.String),
    dedupeKey: Schema.optional(Schema.NullOr(Schema.String)),
    relatedTaskId: Schema.optional(Schema.NullOr(Schema.String)),
    relatedArtifactId: Schema.optional(Schema.NullOr(Schema.String)),
    options: Schema.optional(Schema.Array(ProjectOutboxOption)),
    reason: Schema.optional(Schema.String),
    limit: Schema.optional(PositiveInt),
    goal: Schema.optional(Schema.String),
    instructions: Schema.optional(Schema.String),
    memory: Schema.optional(Schema.String),
    allowCrossProjectMessages: Schema.optional(Schema.Boolean),
    channels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    artifacts: Schema.optional(Schema.Array(BootstrapArtifactInput)),
    tasks: Schema.optional(Schema.Array(ProjectHubBootstrapTaskInput)),
    createCoordinatorThread: Schema.optional(Schema.Boolean),
    coordinatorModelSelection: Schema.optional(ModelSelection),
    workerModelPreferences: Schema.optional(ProjectHubWorkerModelPreferencesPatch),
    dreamConfig: Schema.optional(ProjectHubDreamConfigPatch),
    nightlyDreamTime: Schema.optional(TrimmedNonEmptyString),
    attentionPolicy: Schema.optional(ProjectHubAttentionPolicyPatch),
    handoffPrompt: Schema.optional(Schema.String),
    channelName: Schema.optional(TrimmedNonEmptyString),
    subject: Schema.optional(TrimmedNonEmptyString),
    postKind: Schema.optional(ProjectBoardPostKind),
    hopCount: Schema.optional(PositiveInt),
    replyToEventId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    config: Schema.optional(Schema.NullOr(ProjectHubConfig)),
    pendingInboxCount: Schema.optional(NonNegativeInt),
    recentInbox: Schema.optional(Schema.Array(ProjectInboxEvent)),
    inboxEvent: Schema.optional(ProjectInboxEvent),
    timers: Schema.optional(Schema.Array(ProjectHubTimer)),
    nightlyDreamTimerId: Schema.optional(Schema.NullOr(Schema.String)),
    timer: Schema.optional(ProjectHubTimer),
    outbox: Schema.optional(Schema.Array(ProjectOutboxMessage)),
    outboxMessage: Schema.optional(ProjectOutboxMessage),
    dreamRun: Schema.optional(ProjectDreamRun),
    dreamRuns: Schema.optional(Schema.Array(ProjectDreamRun)),
    hubs: Schema.optional(Schema.Array(ProjectHubDirectoryEntry)),
    bootstrap: Schema.optional(ProjectHubBootstrapResult),
    crossProjectMessage: Schema.optional(ProjectHubCrossProjectMessageResult),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDeps],
})
  .annotate(Tool.Title, "Project hub controls")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessProjectHub);

export const ProjectHubToolkit = Toolkit.make(
  ProjectMemoryTool,
  ProjectArtifactTool,
  ProjectBoardTool,
  ProjectHubControlTool,
);
