import {
  EnvironmentId,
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
  ProjectHubBootstrapTaskInput,
  ProjectHubConfig,
  ProjectHubCrossProjectMessageResult,
  ProjectHubDirectoryEntry,
  ProjectHubTimer,
  ProjectHubTimerKind,
  ProjectHubTimerSchedule,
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

const sharedDeps = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectHubService.ProjectHubService,
] as const;

const ProjectMemoryTool = Tool.make("project_memory", {
  description:
    "Project Hub shared memory. Actions: list, read (relPath, default MEMORY.md), search (query), history (relPath), write (relPath, content, expectedRevision?, summary?, pinned?, reason?), append (relPath, text, reason?), revert (relPath, targetRevision, reason?).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([...PROJECT_MEMORY_READ_ACTIONS, "write", "append", "revert"]),
    projectId: Schema.optional(ProjectId),
    relPath: Schema.optional(TrimmedNonEmptyString),
    content: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    query: Schema.optional(TrimmedNonEmptyString),
    summary: Schema.optional(Schema.String),
    pinned: Schema.optional(Schema.Boolean),
    expectedRevision: Schema.optional(PositiveInt),
    targetRevision: Schema.optional(PositiveInt),
    reason: Schema.optional(Schema.String),
    limit: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    files: Schema.optional(Schema.Array(ProjectMemoryFileMeta)),
    file: Schema.optional(ProjectMemoryFile),
    hits: Schema.optional(Schema.Array(ProjectMemorySearchHit)),
    revisions: Schema.optional(Schema.Array(ProjectMemoryRevision)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDeps],
})
  .annotate(Tool.Title, "Project memory")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessProjectHub);

const ProjectArtifactTool = Tool.make("project_artifact", {
  description:
    "Project Hub shared versioned artifacts. Actions: list (kind?, tag?, pinnedOnly?), read (artifactIdOrSlug, version?), history (artifactId), publish (slug, title, kind, content, summary?, tags?, pinned?, changeNote?), pin (artifactId, pinned), archive (artifactId, archived), list_comments (artifactId, includeResolved?), reply_comment (anchorId, body, mentions?), resolve_comment (anchorId, resolved).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      ...PROJECT_ARTIFACT_READ_ACTIONS,
      "publish",
      "pin",
      "archive",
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
    content: Schema.optional(Schema.String),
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
  description:
    'Project Hub board (channels, posts, task DAGs, leases, peer messaging). Actions: channels, create_channel, post (peer mentions: ["task:#12","<threadId>"]), read_channel, list_peers, notify_peer (peer alert without waking Coordinator), create_task, list_tasks, get_task, claim_task, renew_lease, release_lease, update_task, complete_task (a linkedBranch delivery waits in review, pass headSha; once merged, land it with land: true, deliveryId: task.review.deliveryId), fail_task.',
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
    "Project Hub coordinator & federation controls. Actions: status, list_timers, list_outbox, list_dreams (limit?), list_hubs (includeLinkedEnvironments?), schedule_timer (kind, title, promptHint, schedule, cancelOnEventKey?), update_timer (timerId, title?, promptHint?, schedule?, cancelOnEventKey?; edits in place), cancel_timer (timerId), notify_user (level: silent|digest|attention|urgent, title, body, dedupeKey?, options?: 2-6 {id, label, recommended?} when you need the user to decide; they answer in one tap, needs level attention|urgent, and the pick arrives as a user_message inbox event with payload.outboxAnswer), trigger_dream (reason?), bootstrap_project (projectId|targetProjectId, goal?, instructions?, memory?, channels?, artifacts?, tasks?, createCoordinatorThread?, handoffPrompt?, allowCrossProjectMessages?, dedupeKey?, targetEnvironmentId?), message_project (targetProjectId|projectId, body, channelName?, subject?, postKind?, hopCount?, replyToEventId?, dedupeKey?, targetEnvironmentId?).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      ...PROJECT_HUB_READ_ACTIONS,
      "schedule_timer",
      "update_timer",
      "cancel_timer",
      "notify_user",
      "trigger_dream",
      "bootstrap_project",
      "message_project",
    ]),
    projectId: Schema.optional(ProjectId),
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
    artifacts: Schema.optional(Schema.Array(ProjectHubBootstrapArtifactInput)),
    tasks: Schema.optional(Schema.Array(ProjectHubBootstrapTaskInput)),
    createCoordinatorThread: Schema.optional(Schema.Boolean),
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
    timers: Schema.optional(Schema.Array(ProjectHubTimer)),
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
