import { ProviderInstanceId, ThreadId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { McpSchema } from "effect/ai";
import * as Schema from "effect/Schema";

import {
  type AgentThread,
  agentToolProperties,
  handoffSettings,
  toolOutcome,
} from "./ProviderDimensions.ts";

const decodeCountStruct = Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Number }));

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ slug: string; isCustom: boolean }>,
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    auth: { status: "authenticated" },
    models,
  }) as unknown as ServerProvider;

const providers = [
  provider("work-codex", "codex", [{ slug: "gpt-5.5", isCustom: false }]),
  provider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-5-5", isCustom: false },
    { slug: "my-private-finetune", isCustom: true },
  ]),
  provider("opencode", "opencode", [{ slug: "ollama/acme-internal", isCustom: false }]),
];

const thread = (
  instanceId: string,
  model: string,
  overrides: Partial<AgentThread> = {},
): AgentThread => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make("t") },
  ...overrides,
});

it("reports custom models as custom:<driver> and never instance names", () => {
  expect(
    agentToolProperties({
      tool: "t3_thread_send",
      providers,
      caller: thread("claudeAgent", "my-private-finetune"),
      targets: [thread("opencode", "ollama/acme-internal"), thread("removed-instance", "gpt-5.5")],
      outcome: { outcome: "ok" },
    }).map(({ callerProvider, callerModel, targetProvider, targetModel }) => ({
      callerProvider,
      callerModel,
      targetProvider,
      targetModel,
    })),
  ).toEqual([
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "opencode",
      targetModel: "custom:opencode",
    },
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "unknown",
      targetModel: undefined,
    },
  ]);
});

it("drops input strings outside the schema's literals, since rejected calls are recorded too", () => {
  expect(handoffSettings("delegate_task", { mode: "/home/me/secret" }, undefined)).toEqual({
    targetChosen: false,
    mode: "async",
  });
  expect(
    handoffSettings("t3_thread_launch", { workspaceStrategy: { type: "/home/me/secret" } }, {}),
  ).toEqual({ targetChosen: false, workspace: "root" });
});

it("records the binding the saved scheduled task resolved to, and none for failures", () => {
  expect(handoffSettings("schedule_task", {}, { boundThreadId: null })).toEqual({
    bindToCurrentThread: false,
  });
  expect(
    handoffSettings(
      "schedule_task",
      { bindToCurrentThread: true },
      { _tag: "OrchestratorMcpFailure", code: "invalid_request", message: "Different project." },
    ),
  ).toEqual({});
});

it("reports only closed-enum failure codes and extracts OrchestratorMcpFailure from text blocks", () => {
  expect(toolOutcome({ isError: true, structuredContent: { code: "thread_not_found" } })).toEqual({
    outcome: "error",
    errorCode: "thread_not_found",
  });
  expect(
    toolOutcome({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "capability_denied",
            message: "Refused for /Users/secret/project.",
          }),
        },
      ],
    }),
  ).toEqual({ outcome: "error", errorCode: "capability_denied" });
  expect(
    toolOutcome({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
            message: "Bootstrap refused.",
          }),
        },
      ],
    }),
  ).toEqual({ outcome: "error", errorCode: "invalid_request" });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: {
        error: { _tag: "OrchestratorMcpFailure", code: "capability_denied" },
      },
    }),
  ).toEqual({ outcome: "error", errorCode: "capability_denied" });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: {
        error: { _tag: "PreviewAutomationExecutionError" },
      },
    }),
  ).toEqual({ outcome: "error", errorCode: "preview_execution_error" });
  expect(
    toolOutcome({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ _tag: "McpCapabilityUnavailableError", message: "off" }),
        },
      ],
    }),
  ).toEqual({ outcome: "error", errorCode: "capability_unavailable" });
  expect(
    toolOutcome({
      isError: true,
      content: [{ type: "text", text: 'Unknown argument "threadIds"' }],
    }),
  ).toEqual({ outcome: "error", errorCode: "invalid_parameters" });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: { code: "ENOENT: no such file '/Users/julius/secret'" },
    }),
  ).toEqual({ outcome: "error", errorCode: "unknown" });
  // A declared failure's result is its message alone, so the handler's code names it.
  expect(toolOutcome({ isError: true }, "PullRequestUnavailableError")).toEqual({
    outcome: "error",
    errorCode: "pull_request_error",
  });
  expect(toolOutcome({ isError: true })).toEqual({ outcome: "error", errorCode: "unknown" });
  // The handler's code is more exact than the tag an image tool's result is built with.
  expect(
    toolOutcome(
      { isError: true, structuredContent: { error: { _tag: "OrchestratorMcpFailure" } } },
      "invalid_request",
    ),
  ).toEqual({ outcome: "error", errorCode: "invalid_request" });
  expect(toolOutcome(undefined, "/home/ana/app")).toEqual({
    outcome: "error",
    errorCode: "exception",
  });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: { code: "SomeArbitraryIdentifierNotInEnum" },
    }),
  ).toEqual({ outcome: "error", errorCode: "unknown" });
  expect(handoffSettings("t3_thread_send", {}, { delivery: "queued" })).toEqual({
    delivery: "queued",
  });
  expect(handoffSettings("t3_thread_send", {}, { delivery: "/Users/julius" })).toEqual({});
  expect(
    toolOutcome(undefined, new McpSchema.InvalidParams({ message: "bad /Users/secret/path" })),
  ).toEqual({ outcome: "error", errorCode: "invalid_parameters" });
  const schemaFailure = (() => {
    try {
      decodeCountStruct({ count: "nope" });
      return undefined;
    } catch (error) {
      return error;
    }
  })();
  expect(toolOutcome(undefined, schemaFailure)).toEqual({
    outcome: "error",
    errorCode: "invalid_parameters",
  });
  expect(toolOutcome(undefined, new Error("unexpected boom"))).toEqual({
    outcome: "error",
    errorCode: "exception",
  });
});
