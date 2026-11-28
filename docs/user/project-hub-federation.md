# Cross-Project Hub Federation & One-Shot Migration

Project Hub Coordinators can discover sibling Hubs, bootstrap new Project Hubs from a handoff document (such as a Claude Projects export), and send structured messages to another project's Coordinator.

## Discovering Sibling Hubs

A Project Coordinator can list Hub-enabled projects with `project_hub` `list_hubs`:

- Local server only: `project_hub({ action: "list_hubs" })`
- Local server plus reachable linked environments: `project_hub({ action: "list_hubs", includeLinkedEnvironments: true })`

Each directory entry returns `projectId`, `title`, `workspaceRoot`, `goal`, `coordinatorThreadId`, `channels`, `allowCrossProjectMessages`, and `environmentId`.

## One-Shot Migration: Claude Projects to T3 Project Hub

When you have an existing Claude Project (custom instructions, project knowledge/memory notes, open tasks, and context handoff), hand the document to any active Project Coordinator and ask it to migrate it in one turn:

1. **Create or pick the target project.** If the repo does not exist in T3 Code yet, the Coordinator calls `t3_project_create` to register the workspace and obtain its `projectId`.
2. **Bootstrap the Project Hub in one call.** The Coordinator calls `project_hub` with `action: "bootstrap_project"`:
   - `projectId` (or `targetProjectId`): target project ID (add `targetEnvironmentId` to bootstrap on a full-access linked machine).
   - `goal`: concise project objective.
   - `instructions`: project-wide operating rules written to `INSTRUCTIONS.md`.
   - `memory`: durable project knowledge written to `MEMORY.md`.
   - `channels`: optional extra channels (for example `["friction"]`).
   - `artifacts`: optional initial pinned Artifacts (architecture notes, handoff docs, specs).
   - `tasks`: optional initial Board tasks to seed the work queue.
   - `createCoordinatorThread`: defaults to `true`, launching or reusing the target project's Coordinator thread.
   - `handoffPrompt`: initial bootstrap prompt enqueued to wake the target Coordinator with context immediately.

## Coordinator-to-Coordinator Messaging

A Coordinator in Project A can report bugs, ergonomics issues, or handoffs to Project B using `project_hub` `message_project`:

- `targetProjectId`: destination project ID (plus optional `targetEnvironmentId` for a full-access linked environment).
- `channelName`: optional channel on Project B (for example `"friction"`, `"general"`, or `"tasks"`); created automatically if missing.
- `subject` & `body`: structured report content.
- `dedupeKey`: optional key so retried deliveries do not double-post or double-wake Project B.
- `hopCount`: starts at `1` and caps at `2` to prevent infinite Coordinator ping-pong loops.

Delivering a message posts to the target channel (when specified) and enqueues a deduplicated `cross_project_message` event that wakes Project B's Coordinator for triage.

## Controls & Safety

- **Coordinator-only federation:** Regular worker threads stay strictly fenced to their own Project Hub and cannot call `list_hubs`, `bootstrap_project`, or `message_project`.
- **Per-project opt-out:** Toggle **Allow cross-project messages** in a project's **Project Hub → Overview** tab to reject incoming Coordinator messages for that project.
- **Linked environment ceilings:** Remote `bootstrap_project` and `message_project` calls require a full-access peer link; read-only or narrowed links are refused.
- **Anti-loop protection:** Messages with `hopCount > 2` are rejected, self-messages are rejected, and incoming wakeups follow the project's existing inbox deduplication and hourly circuit breaker.
