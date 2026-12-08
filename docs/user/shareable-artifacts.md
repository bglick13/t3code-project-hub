# Shareable artifacts

Share point-in-time snapshots of Project Hub artifacts—Markdown specs, interactive HTML Studio pages, JSON outputs, code references, and raster images—over hosted links that keep working even when your machine is offline.

## Prerequisites

- Link your B3 server to **B3 Connect** in **Settings → Connections**.
- Open a project with **Project Hub** enabled.

File reference (`file_ref`) artifacts and inline SVG images cannot be shared.

## Share an artifact

1. Open **Project Hub → Artifacts** (or run **Share current artifact** from the Command Palette).
2. Select an artifact and choose **Share** (desktop, web, or mobile).
3. Pick who can open the link:
   - **Invited emails** (default): Only signed-in users whose verified email matches an invited email (`alice@acme.com`) or company domain (`@acme.com`) can view. Consumer webmail domains (`@gmail.com`, `@outlook.com`, etc.) cannot be added as wildcards; invite exact addresses instead.
   - **Anyone with link**: Anyone holding the link can view without signing in.
4. Pick a **Default role**:
   - **Viewer**: Read-only access.
   - **Commenter**: Signed-in viewers can add inline comments on Markdown artifacts or document comments on other artifact types.
5. Choose **Create share link**, then copy the URL or open the native Share Sheet on mobile. Short links at `b3hub.dev/s/<token>` redirect to `app.b3hub.dev/s/<token>`.

If potential credentials (API keys, private keys, tokens) are detected in the artifact, B3 Project Hub warns you before publishing and requires explicit confirmation.

## Interactive HTML Studio datasets

Artifact Studio HTML shares publish data-free by default. If your HTML artifact declares JSON artifact sources (`t3-studio-sources`), you can opt into **Freeze declared JSON datasets** to embed a read-only snapshot of those declared JSON artifacts. Automatic workspace/storage metadata, Board tasks, project goals, and undeclared artifacts are never included, though any paths or text written inside an opted-in Studio JSON dataset remain part of that dataset.

## Manage active shares

Filter the **Artifacts** tab by **Shared** (or run **View shared artifacts** in the Command Palette) to see every active share in the project:

- **Update shared snapshot**: When you publish a newer local version of a shared artifact, an **Outdated** indicator appears. Updating pushes the new version to the same link while preserving comments and re-anchoring Markdown highlights.
- **Rotate link**: Generates a new share URL and immediately invalidates the old one while keeping access settings and comments.
- **Revoke**: Immediately disables the link and deletes the hosted snapshot. Comments already synced into your Project Hub remain locally as review history.

## External comments and moderation

Comments left on a shared link sync back to your Project Hub automatically when your server is online and appear in your Outbox without waking your Coordinator.

- Synced threads are marked **External · Shared link**; commenter emails are visible only to you as the share owner.
- Internal Hub comments are never uploaded to the cloud. Only explicit replies sent with **Reply to shared thread** (or resolve/reopen actions on synced threads) are posted back to the shared page.
- Use **Hide** / **Unhide** or **Delete** on any synced comment from desktop, web, or mobile to moderate what external viewers see.

## Sharing from agents (MCP)

A local full-access Coordinator (or local full-access MCP client) can inspect shares (`share_status`), publish or update **Invited emails** (`email_list`) shares (`share_publish`, `share_update`), and revoke shares (`share_revoke`) via `project_artifact`. Creating or modifying **Anyone with link** (`public`) shares always requires your direct action in the UI.
