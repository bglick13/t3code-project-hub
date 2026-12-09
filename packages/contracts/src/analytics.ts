import * as Schema from "effect/Schema";
import { ClientConnectionMethod } from "./baseSchemas.ts";

/** Coarse bucket for positive counts (>= 1). */
export const AnalyticsCountBucket = Schema.Literals(["1", "2_5", "6_20", "21_plus"]);
export type AnalyticsCountBucket = typeof AnalyticsCountBucket.Type;

/** Coarse bucket for non-negative counts (>= 0). */
export const AnalyticsZeroCountBucket = Schema.Literals(["0", "1", "2_5", "6_20", "21_plus"]);
export type AnalyticsZeroCountBucket = typeof AnalyticsZeroCountBucket.Type;

/** Coarse bucket for worker delivery review rounds. */
export const AnalyticsReviewRoundBucket = Schema.Literals(["0", "1", "2", "3_plus"]);
export type AnalyticsReviewRoundBucket = typeof AnalyticsReviewRoundBucket.Type;

export function bucketAnalyticsCount(count: number): AnalyticsCountBucket {
  if (count <= 1) return "1";
  if (count <= 5) return "2_5";
  if (count <= 20) return "6_20";
  return "21_plus";
}

export function bucketAnalyticsZeroCount(count: number): AnalyticsZeroCountBucket {
  if (count <= 0) return "0";
  return bucketAnalyticsCount(count);
}

export function bucketAnalyticsReviewRound(round: number): AnalyticsReviewRoundBucket {
  if (round <= 0) return "0";
  if (round === 1) return "1";
  if (round === 2) return "2";
  return "3_plus";
}

export const AnalyticsEnvironmentKind = Schema.Literals(["local", "direct", "ssh", "relay"]);
export type AnalyticsEnvironmentKind = typeof AnalyticsEnvironmentKind.Type;

export const AnalyticsConnectMode = Schema.Literals(["managed_tunnel", "publish_only"]);
export type AnalyticsConnectMode = typeof AnalyticsConnectMode.Type;

export const AnalyticsConnectSource = Schema.Literals(["client", "cli"]);
export type AnalyticsConnectSource = typeof AnalyticsConnectSource.Type;

export const AnalyticsRelayLinkOutcome = Schema.Literals(["succeeded", "failed"]);
export type AnalyticsRelayLinkOutcome = typeof AnalyticsRelayLinkOutcome.Type;

export const AnalyticsRelayLinkErrorCategory = Schema.Literals([
  "account_mismatch",
  "auth_missing",
  "invalid_config",
  "invalid_origin",
  "endpoint_unavailable",
  "tunnel_limit",
  "relay_unauthorized",
  "relay_unreachable",
  "relay_error",
  "timeout",
  "internal",
  "unknown",
]);
export type AnalyticsRelayLinkErrorCategory = typeof AnalyticsRelayLinkErrorCategory.Type;

export const AnalyticsMobilePairingMethod = Schema.Literals(["pairing_code", "connect"]);
export type AnalyticsMobilePairingMethod = typeof AnalyticsMobilePairingMethod.Type;

export const AnalyticsTurnTerminalStatus = Schema.Literals([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
export type AnalyticsTurnTerminalStatus = typeof AnalyticsTurnTerminalStatus.Type;

export const AnalyticsProjectHubEnableSource = Schema.Literals(["ui", "mcp", "cross_project"]);
export type AnalyticsProjectHubEnableSource = typeof AnalyticsProjectHubEnableSource.Type;

export const AnalyticsProjectHubDisableSource = Schema.Literals(["ui", "mcp"]);
export type AnalyticsProjectHubDisableSource = typeof AnalyticsProjectHubDisableSource.Type;

export const AnalyticsCoordinatorWakeOutcome = Schema.Literals(["dispatched", "failed"]);
export type AnalyticsCoordinatorWakeOutcome = typeof AnalyticsCoordinatorWakeOutcome.Type;

export const AnalyticsCoordinatorRotationTrigger = Schema.Literals([
  "manual",
  "max_turns",
  "max_age",
  "model_change",
  "fallback",
]);
export type AnalyticsCoordinatorRotationTrigger = typeof AnalyticsCoordinatorRotationTrigger.Type;

export const AnalyticsDreamRunTerminalStatus = Schema.Literals(["completed", "partial", "failed"]);
export type AnalyticsDreamRunTerminalStatus = typeof AnalyticsDreamRunTerminalStatus.Type;

export const AnalyticsBoardTaskAction = Schema.Literals([
  "created",
  "claimed",
  "delivered",
  "completed",
  "failed",
]);
export type AnalyticsBoardTaskAction = typeof AnalyticsBoardTaskAction.Type;

export const AnalyticsWorkerDeliveryOutcome = Schema.Literals(["landed"]);
export type AnalyticsWorkerDeliveryOutcome = typeof AnalyticsWorkerDeliveryOutcome.Type;

/** Closed enum for `mcp.tool.invoked` `errorCode` property. */
export const AnalyticsMcpToolErrorCode = Schema.Literals([
  // OrchestratorMcpFailure codes
  "capability_denied",
  "parent_not_active",
  "provider_unavailable",
  "model_unavailable",
  "runtime_mode_escalation_denied",
  "interaction_mode_escalation_denied",
  "task_not_found",
  "task_not_cancellable",
  "thread_not_found",
  "run_not_found",
  "thread_not_sendable",
  "thread_not_interruptible",
  "invalid_request",
  "orchestration_error",
  "review_round_cap_exceeded",
  "thread_credential_required",
  "target_required",
  // Additional WorktreeMcpFailure codes
  "project_not_found",
  "already_in_worktree",
  "handoff_in_progress",
  "operation_failed",
  // Normalized tagged MCP failure categories
  "capability_unavailable",
  "invalid_parameters",
  "preview_unavailable",
  "preview_timeout",
  "preview_execution_error",
  "preview_error",
  "device_unavailable",
  "device_operation_error",
  "device_error",
  "pull_request_error",
  "issue_error",
  "cancelled",
  "exception",
  "unknown",
]);
export type AnalyticsMcpToolErrorCode = typeof AnalyticsMcpToolErrorCode.Type;

/**
 * Closed-enum client-originated analytics events sent over WS RPC to the server's
 * `AnalyticsService`. No IDs, paths, hostnames, names, or free text may cross this wire.
 */
export const ClientSessionStartedAnalyticsEvent = Schema.Struct({
  event: Schema.Literal("client.session.started"),
  connectionMethod: ClientConnectionMethod,
  environmentKind: AnalyticsEnvironmentKind,
});

export const OnboardingSignedInAnalyticsEvent = Schema.Struct({
  event: Schema.Literal("onboarding.signed_in"),
  isAccountSwitch: Schema.Boolean,
});

export const OnboardingEnvironmentAddedAnalyticsEvent = Schema.Struct({
  event: Schema.Literal("onboarding.environment.added"),
  kind: AnalyticsEnvironmentKind,
});

export const OnboardingRelayLinkFailedAnalyticsEvent = Schema.Struct({
  event: Schema.Literal("onboarding.relay_link.completed"),
  outcome: Schema.Literal("failed"),
  mode: AnalyticsConnectMode,
  errorCategory: AnalyticsRelayLinkErrorCategory,
});

export const ClientAnalyticsEventInput = Schema.Union([
  ClientSessionStartedAnalyticsEvent,
  OnboardingSignedInAnalyticsEvent,
  OnboardingEnvironmentAddedAnalyticsEvent,
  OnboardingRelayLinkFailedAnalyticsEvent,
]);
export type ClientAnalyticsEventInput = typeof ClientAnalyticsEventInput.Type;

export const ClientAnalyticsRecordResult = Schema.Struct({
  recorded: Schema.Boolean,
});
export type ClientAnalyticsRecordResult = typeof ClientAnalyticsRecordResult.Type;
