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
2. **Bootstrap the Project Hub in one call.** The Coordinator calls `project_hub` with `action: "bootstrap_project"` on an unconfigured project:
   - `projectId` (or `targetProjectId`): target project ID (add `targetEnvironmentId` to bootstrap on a full-access linked machine).
   - `goal`: concise project objective.
   - `instructions`: project-wide operating rules written to `INSTRUCTIONS.md`.
   - `memory`: durable project knowledge written to `MEMORY.md`.
   - `channels`: optional extra channels (for example `["friction"]`).
   - `artifacts`: optional initial pinned Artifacts (architecture notes, handoff docs, specs).
   - `tasks`: optional initial Board tasks to seed the work queue.
   - `coordinatorModelSelection`, `workerModelPreferences`, `dreamConfig`: optional overrides. Without them, a new Hub uses Claude Opus for the Coordinator and implementation workers and GPT Sol for code review when those providers are ready, and turns Dreaming on with a nightly dream at 03:00.
   - `createCoordinatorThread`: defaults to `true`, launching the target project's Coordinator thread once all seeds commit.
   - `handoffPrompt`: initial bootstrap prompt enqueued to wake the target Coordinator with context immediately (refused if `allowCrossProjectMessages` is `false` on a cross-project bootstrap).
   - `dedupeKey`: optional idempotency key so retrying the same bootstrap call returns the committed result without duplicating artifacts, tasks, or handoffs.

   `bootstrap_project` is strictly for unconfigured Hubs—it validates the full payload upfront, commits all seeds atomically, and refuses to overwrite an already-configured Hub or reverse an incoming-message opt-out.

## Coordinator-to-Coordinator Messaging

A Coordinator in Project A can report bugs, ergonomics issues, or handoffs to Project B using `project_hub` `message_project`:

- `targetProjectId`: destination project ID (plus optional `targetEnvironmentId` for a full-access linked environment).
- `channelName`: optional channel on Project B (for example `"friction"`, `"general"`, or `"tasks"`); created automatically if missing.
- `subject` & `body`: structured report content.
- `dedupeKey`: optional idempotency key so retried deliveries do not double-post or double-wake Project B (omitting `dedupeKey` delivers each message independently).
- `replyToEventId`: optional inbox event ID when replying to an incoming `cross_project_message` so the server enforces hop depth across turns.
- `hopCount`: starts at `1` and caps at `2` (enforced server-side from active turn and `replyToEventId` context) to prevent infinite Coordinator ping-pong loops.

Delivering a message commits the target Board post (when `channelName` is specified) and the `cross_project_message` inbox event atomically so retries never skip the Board post or double-deliver.

## Controls & Safety

- **Coordinator-only federation:** Regular worker threads and standalone OAuth clients cannot call `list_hubs`, `bootstrap_project`, or `message_project`. Provenance is derived exclusively from the verified calling Coordinator (or linked peer Coordinator header) rather than caller-supplied fields.
- **Mode ceilings:** Narrowed or `plan`-mode Coordinators cannot bootstrap full-access Hubs or wake a destination Coordinator running in a broader runtime mode. Remote `bootstrap_project` and `message_project` calls require a full-access/default caller and peer link.
- **Per-project opt-out:** Toggle **Allow cross-project messages** in a project's **Project Hub → Overview** tab to reject incoming Coordinator messages (and prevent cross-project bootstrap overwrites) for that project.
- **Anti-loop protection:** Messages with `hopCount > 2` are rejected server-side, self-messages are rejected, deleted projects are excluded from discovery and delivery, and incoming wakeups follow the project's existing inbox deduplication and hourly circuit breaker.
