# Project Hub

Project Hub gives people and agents working across threads a shared place for project memory, artifacts, tasks, and coordinator updates. Thread transcripts still hold the history of individual conversations. The Hub gives collaborators a project-level view of decisions and work that carries across those conversations.

[`ProjectHubService`](ProjectHubService.ts) is the entry point for the WebSocket handlers and agent MCP tools. [`ProjectHubRuntime`](ProjectHubRuntime.ts) processes inbox events and timers and dispatches coordinator work through orchestration. [`ProjectHubDb`](ProjectHubDb.ts) owns the Hub's SQLite schema, migrations, and storage under the server state directory. [`ProjectHubLayer`](ProjectHubLayer.ts) composes the services for the server and provides an isolated test layer.

From the repo root, run `vp test run apps/server/src/projectHub` to verify migrations, persistence, and service behavior.
