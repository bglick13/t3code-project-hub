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
  | ProjectHubStorageError;
