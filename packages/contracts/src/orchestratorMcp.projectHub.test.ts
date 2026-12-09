import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskResult,
} from "./orchestratorMcp.ts";

const decodeCapabilitiesResult = Schema.decodeUnknownSync(OrchestratorMcpCapabilitiesResult);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);

describe("orchestrator MCP contracts (Project Hub)", () => {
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
