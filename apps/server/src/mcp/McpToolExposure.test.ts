import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";
import { ProjectHubToolkit } from "./toolkits/projectHub/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";

const makeCompetingTools = (): ReadonlyArray<McpToolExposure.SearchableTool> => {
  const simple = (name: string, description: string): McpToolExposure.SearchableTool => ({
    name,
    description,
    inputSchema: { type: "object", properties: {} },
  });
  return [
    simple(
      "delegate_task",
      "Start one child agent with only task. Separate checkout via worktree.",
    ),
    simple("task_status", "Read one delegated task you started."),
    simple("task_cancel", "Stop a delegated task run you no longer need."),
    simple("schedule_task", "Schedule a recurring or one-shot task on a thread."),
    simple("list_scheduled_tasks", "List scheduled tasks."),
    simple("delete_scheduled_task", "Delete a scheduled task."),
    simple("run_scheduled_task_now", "Run a scheduled task immediately."),
    simple("list_issues", "List forge issues for a project."),
    simple("read_issue", "Read one forge issue."),
    simple("create_issue", "Create a new forge issue."),
    simple("comment_on_issue", "Comment on a forge issue."),
    simple("set_issue_state", "Open or close a forge issue."),
    simple("link_issue", "Link an issue to this thread."),
    simple("unlink_issue", "Unlink an issue from this thread."),
    simple("list_thread_issues", "List issues linked to a thread."),
    simple("create_threads", "Create top-level threads."),
    simple("t3_thread_list", "List threads in a project."),
    simple("t3_thread_read", "Read a thread's transcript and state."),
    simple("t3_thread_update", "Update thread metadata."),
    simple("t3_thread_send", "Send a message to a thread."),
    simple("t3_thread_wait", "Wait for a thread to finish."),
    simple("t3_thread_interrupt", "Interrupt a running thread."),
    simple("t3_thread_handoff", "Hand off a thread to another environment."),
    simple("t3_thread_launch", "Launch a new top-level thread."),
    simple("t3_thread_organize", "Archive, pin, or settle a thread."),
    simple("t3_thread_search", "Search across threads."),
  ];
};

const makeProjectHubTools = (options: {
  readonly hubEnabled: boolean;
  readonly bootstrapOnly?: boolean;
}): ReadonlyArray<McpToolExposure.SearchableTool> => {
  const hubOnly = () => options.hubEnabled;
  const hubOrBootstrap = () => options.hubEnabled || options.bootstrapOnly === true;
  return [
    {
      name: ProjectHubToolkit.tools.project_memory.name,
      description: ProjectHubToolkit.tools.project_memory.description ?? "",
      inputSchema: { type: "object", properties: { action: { type: "string" } } },
      isEnabled: hubOnly,
    },
    {
      name: ProjectHubToolkit.tools.project_artifact.name,
      description: ProjectHubToolkit.tools.project_artifact.description ?? "",
      inputSchema: { type: "object", properties: { action: { type: "string" } } },
      isEnabled: hubOnly,
    },
    {
      name: ProjectHubToolkit.tools.project_board.name,
      description: ProjectHubToolkit.tools.project_board.description ?? "",
      inputSchema: { type: "object", properties: { action: { type: "string" } } },
      isEnabled: hubOnly,
    },
    {
      name: ProjectHubToolkit.tools.project_hub.name,
      description: ProjectHubToolkit.tools.project_hub.description ?? "",
      inputSchema: { type: "object", properties: { action: { type: "string" } } },
      isEnabled: hubOrBootstrap,
    },
  ];
};

it("tool_search description advertises Project Hub tools", () => {
  const description = ToolSearchToolkit.tools.tool_search.description ?? "";
  expect(description).toContain("project_hub");
  expect(description).toContain("project_board");
  expect(description).toContain("project_memory");
  expect(description).toContain("project_artifact");
});

it.effect(
  "surfaces project_board and Project Hub tools for task/board/hub/memory/artifact queries when Hub is enabled",
  () =>
    Effect.gen(function* () {
      const exposure = McpToolExposure.make(
        () => [...makeCompetingTools(), ...makeProjectHubTools({ hubEnabled: true })],
        () => Effect.void,
      );

      for (const mode of ["deferred", "deferred-proxy"] as const) {
        const incidentResults = yield* exposure.search(
          `session-${mode}`,
          "task issue linear delegate thread",
          { mode },
        );
        const incidentNames = incidentResults.map((tool) => tool.name);
        expect(incidentNames).toContain("project_board");
        if (mode === "deferred-proxy") {
          const board = incidentResults.find((tool) => tool.name === "project_board");
          expect(board?.inputSchema).toBeDefined();
          expect(
            Buffer.byteLength(JSON.stringify({ tools: incidentResults }), "utf8"),
          ).toBeLessThanOrEqual(8_000);
        }

        const taskResults = yield* exposure.search(`session-${mode}`, "task", { mode });
        expect(taskResults.map((tool) => tool.name)).toContain("project_board");

        const tasksResults = yield* exposure.search(`session-${mode}`, "tasks", { mode });
        expect(tasksResults.map((tool) => tool.name)).toContain("project_board");

        const boardResults = yield* exposure.search(`session-${mode}`, "board", { mode });
        expect(boardResults[0]?.name).toBe("project_board");

        const hubResults = yield* exposure.search(`session-${mode}`, "hub", { mode });
        expect(hubResults[0]?.name).toBe("project_hub");
        expect(hubResults.map((tool) => tool.name)).toEqual(
          expect.arrayContaining([
            "project_hub",
            "project_board",
            "project_memory",
            "project_artifact",
          ]),
        );

        const memoryResults = yield* exposure.search(`session-${mode}`, "memory", { mode });
        expect(memoryResults[0]?.name).toBe("project_memory");

        const artifactResults = yield* exposure.search(`session-${mode}`, "artifact", { mode });
        expect(artifactResults[0]?.name).toBe("project_artifact");

        const artifactsResults = yield* exposure.search(`session-${mode}`, "artifacts", { mode });
        expect(artifactsResults[0]?.name).toBe("project_artifact");

        const timerResults = yield* exposure.search(`session-${mode}`, "timer", { mode });
        expect(timerResults[0]?.name).toBe("project_hub");
      }
    }),
);

it.effect("never surfaces Project Hub tools when Project Hub is disabled in the session", () =>
  Effect.gen(function* () {
    const exposure = McpToolExposure.make(
      () => [...makeCompetingTools(), ...makeProjectHubTools({ hubEnabled: false })],
      () => Effect.void,
    );

    const hubToolNames = new Set([
      "project_hub",
      "project_board",
      "project_memory",
      "project_artifact",
    ]);
    for (const query of [
      "task issue linear delegate thread",
      "task",
      "tasks",
      "board",
      "hub",
      "memory",
      "artifact",
      "project_board",
      "project_hub",
    ]) {
      for (const mode of ["deferred", "deferred-proxy"] as const) {
        const results = yield* exposure.search(`disabled-${mode}`, query, { mode });
        for (const tool of results) {
          expect(hubToolNames.has(tool.name), `unexpected ${tool.name} for "${query}"`).toBe(false);
        }
      }
    }
  }),
);

it.effect("surfaces only project_hub when session is bootstrap-only", () =>
  Effect.gen(function* () {
    const exposure = McpToolExposure.make(
      () => [
        ...makeCompetingTools(),
        ...makeProjectHubTools({ hubEnabled: false, bootstrapOnly: true }),
      ],
      () => Effect.void,
    );

    const hubResults = yield* exposure.search("bootstrap-session", "hub bootstrap", {
      mode: "deferred-proxy",
    });
    expect(hubResults.map((tool) => tool.name)).toEqual(["project_hub"]);
  }),
);
