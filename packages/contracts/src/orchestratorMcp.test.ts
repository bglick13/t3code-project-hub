import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

const decodeCapabilitiesResult = Schema.decodeUnknownSync(OrchestratorMcpCapabilitiesResult);
const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);

describe("orchestrator MCP contracts", () => {
  it("preserves Unicode whitespace in a thread import bundle's branch name", () => {
    const schema = Schema.Struct({ bundle: OrchestratorMcpThreadImportInput.fields.bundle });
    const request = {
      bundle: {
        attachmentId: "bundle",
        branch: "\u00a0topic\u00a0",
        tip: "a".repeat(40),
        snapshot: "b".repeat(40),
      },
    };
    expect(Schema.encodeSync(schema)(request)).toEqual(request);
    expect(Schema.decodeSync(schema)(request)).toEqual(request);
  });

  it("decodes cross-provider delegated task requests and durable results", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
      },
      mode: "wait",
      timeoutMs: 5_000,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });

  it("decodes workerModelPreferences on capabilities and preferenceOverride on delegate_task results", () => {
    const capabilities = decodeCapabilitiesResult({
      parentThreadId: "thread-coord-1",
      inheritedProviderInstanceId: "claudeAgent",
      inheritedModel: "claude-opus-4-6",
      workerModelPreferences: {
        implementation: {
          providerInstanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        },
        review: {
          providerInstanceId: "codex",
          model: "gpt-6.2-sol",
        },
        note: "Omit `target` on `delegate_task` to use Hub defaults.",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      providers: [],
      features: {
        appOwnedSubagents: true,
        asyncPolling: true,
        cancellation: true,
        batchThreadCreation: true,
        threadManagement: true,
        incrementalThreadRead: true,
        scheduledTasks: true,
        maxBatchThreads: 20,
      },
    });
    expect(capabilities.workerModelPreferences?.implementation?.model).toBe("gemini-4-neon");
    expect(capabilities.workerModelPreferences?.review?.providerInstanceId).toBe("codex");

    const delegated = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "running",
      workState: "working",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: null,
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: null,
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
      preferenceOverride: {
        role: "review",
        configured: { providerInstanceId: "codex", model: "gpt-6.2-sol" },
        requested: { providerInstanceId: "claudeAgent", model: "claude-sonnet-4-6" },
      },
    });
    expect(delegated.preferenceOverride?.role).toBe("review");
    expect(delegated.preferenceOverride?.configured.model).toBe("gpt-6.2-sol");
    expect(delegated.preferenceOverride?.requested.model).toBe("claude-sonnet-4-6");
  });
});
