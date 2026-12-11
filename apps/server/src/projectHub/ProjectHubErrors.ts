import * as Schema from "effect/Schema";

export class ProjectHubNotFoundError extends Schema.TaggedError<ProjectHubNotFoundError>()(
  "ProjectHubNotFoundError",
  {
    entity: Schema.String,
    id: Schema.String,
  },
) {
  override get message(): string {
    return `${this.entity} '${this.id}' was not found.`;
  }
}

export class ProjectHubConflictError extends Schema.TaggedError<ProjectHubConflictError>()(
  "ProjectHubConflictError",
  {
    entity: Schema.String,
    id: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Conflict updating ${this.entity} '${this.id}': ${this.reason}`;
  }
}

export class ProjectHubClaimLostError extends Schema.TaggedError<ProjectHubClaimLostError>()(
  "ProjectHubClaimLostError",
  {
    taskId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `claim_lost for task '${this.taskId}': ${this.reason}`;
  }
}

export class ProjectHubValidationError extends Schema.TaggedError<ProjectHubValidationError>()(
  "ProjectHubValidationError",
  {
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid ${this.field}: ${this.reason}`;
  }
}

export class ProjectHubNotEnabledError extends Schema.TaggedError<ProjectHubNotEnabledError>()(
  "ProjectHubNotEnabledError",
  {
    projectId: Schema.String,
  },
) {
  override get message(): string {
    return `Project Hub is not enabled for project '${this.projectId}'.`;
  }
}

export class ProjectHubCrossProjectDeniedError extends Schema.TaggedError<ProjectHubCrossProjectDeniedError>()(
  "ProjectHubCrossProjectDeniedError",
  {
    projectId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Cross-project message denied for project '${this.projectId}': ${this.reason}`;
  }
}

export class ProjectHubReviewRoundCapError extends Schema.TaggedError<ProjectHubReviewRoundCapError>()(
  "ProjectHubReviewRoundCapError",
  {
    projectId: Schema.String,
    scopeKey: Schema.String,
    scopeLabel: Schema.String,
    dispatchedCount: Schema.Number,
    effectiveCap: Schema.Number,
    escalateUnresolvedP1: Schema.Boolean,
  },
) {
  override get message(): string {
    const escalationGuidance = this.escalateUnresolvedP1
      ? `If concrete P0/P1 blockers remain, escalate via project_hub notify_user (level: "attention", passing relatedTaskId so the Outbox card shows a real one-tap "+1 review round" button); do not offer a fake "Grant +1 round" choice since answering an option alone does not raise the cap. The user can also grant +1 round on the Board or raise Max review rounds in Hub settings (gear icon) → Review policy.`
      : `If concrete P0/P1 blockers remain, record unresolved P0/P1 status in #reviews (the user can grant +1 round on the Board or raise Max review rounds in Hub settings (gear icon) → Review policy).`;
    return (
      `ReviewRoundCapExceeded: ${this.dispatchedCount}/${this.effectiveCap} review rounds used for ${this.scopeLabel}. ` +
      `If 0 P0/P1 blockers remain, apply at most one narrow P2 fix + tests and land/merge with no additional review round (or decline remaining P2s in #reviews). ` +
      escalationGuidance
    );
  }
}

export class ProjectHubStorageError extends Schema.TaggedError<ProjectHubStorageError>()(
  "ProjectHubStorageError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project Hub storage operation '${this.operation}' failed.`;
  }
}

export type ProjectHubDomainError =
  | ProjectHubNotFoundError
  | ProjectHubConflictError
  | ProjectHubClaimLostError
  | ProjectHubValidationError
  | ProjectHubNotEnabledError
  | ProjectHubCrossProjectDeniedError
  | ProjectHubReviewRoundCapError
  | ProjectHubStorageError;
