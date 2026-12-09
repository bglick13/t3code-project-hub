# Slack Bridge for Project Hub

Connect Slack to your B3 environment so you can message enabled Project Hub Coordinators from Slack channels or DMs, answer Outbox questions with one-tap buttons, and receive correlated replies back in thread.

## Quick start (1-click via B3 Relay)

Requires **T3 Connect** (`Settings → Connections`) to be linked on this environment.

1. Open **Settings → Project Hub → Slack** and click **Connect Slack**.
2. Approve the **B3 Project Hub** prompt in Slack.
3. Return to B3 Settings — your workspace shows as **Connected** and your Slack account is authorized automatically (no manual `link <CODE>` step needed for solo use).
4. Under **Slack-enabled Project Hubs**, toggle **Enable Slack** on the Hubs you want to reach, optionally set a short lowercase **Handle** (for example `t3code`), choose an **Outbox mirroring** mode, and click **Save**.

### Notes for B3 Relay mode

- **Shared workspaces & multi-user isolation:** Multiple teammates on the same Slack workspace can each connect their own B3 environment. DMs and new `@B3 Hub` mentions route strictly to the connecting user's environment, while follow-ups and button clicks inside a bound thread stay routed to the environment that owns that thread. Each Slack account can be linked to one active Relay environment per workspace at a time (connecting a second environment supersedes the first; use self-hosted Socket Mode below if you want multiple bots in one workspace).
- **Temporary disconnects:** If your T3 Connect tunnel goes offline, Slack shows an offline notice and resumes automatically when the tunnel reconnects—no re-authorization is required. If the Slack app is uninstalled or revoked, click **Reconnect Slack** (your Hub handles and operator allowlist are preserved).
- **Home channels:** In Relay mode, mention `@B3 Hub` once in a channel before assigning that channel as a Hub's **Home channel ID** (or run `@B3 Hub home <handle>` directly in the channel).
- **Fail-closed & copied-state safety:** Local **Environment admins (all Hubs)** remains authoritative for every Hub. You can also grant per-Hub **Project collaborators (chat only)** under each enabled Hub: in 1-click mode collaborators can chat inside bound threads you start for that Hub (and anywhere in self-hosted Socket Mode), cannot answer Outbox buttons or change channel defaults, and are attributed as chat-only collaborators to the Coordinator. Development servers running on copied state never accept Slack events or send outbound replies.

## Advanced / Self-hosted (Socket Mode)

If you prefer not to route Slack traffic through B3 Relay—or want multiple simultaneous environments connected to the same workspace—expand **Advanced / Self-hosted (Socket Mode)** in **Settings → Project Hub → Slack** to connect a bring-your-own Slack app over outbound Socket Mode:

1. Click **Create Slack App** to open Slack with the pre-filled app manifest (or expand **Manifest YAML** to copy it manually). The manifest enables **Socket Mode**, **Interactivity**, and `users:read`.
2. In Slack's app settings:
   - Under **Basic Information → App-Level Tokens**, generate a token with the `connections:write` scope (`xapp-...`).
   - Under **Install App**, install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`).
3. Paste both tokens and click **Verify & Connect**. Tokens are stored write-only on the server and never sent back to the browser.
4. Enroll yourself under **Environment admins (all Hubs)** by clicking **Generate link code** and DMing `link <CODE>` to your Slack bot (or add Slack user IDs `U...` manually).

You can switch between **B3 Relay** and **Socket Mode** at any time without losing your Hub handles or operator allowlist.

> **Trust boundary:** Anyone in the Slack operator allowlist can message enabled Project Hub Coordinators, which act with this environment's OS-user privileges. Only authorize people you trust with shell access on this host.

## Addressing Hubs & commands

In any channel where the bot is invited, mention the bot (for example `@b3`). In a direct message with the bot, no mention is needed.

- `@b3 <handle>: <message>` or `@b3 <handle> <message>` — route directly to that Hub and bind the thread to it. Using a trailing `:` enforces an exact handle match so typos report an error instead of falling back to a channel default.
- `@b3 home <handle>` — set the current channel's default Hub so future mentions in that channel do not need a handle prefix.
- `@b3 home off` — clear the current channel's default Hub.
- `@b3 hubs` — list Slack-enabled Hubs, handles, and channel homes.
- `@b3 help` — show available commands.

In a DM, if only one Project Hub is enabled for Slack, messages route to it automatically without a handle prefix.

## Tag-free thread follow-ups, context & reactions

Once a thread is bound to a Project Hub:

- Follow-up replies in that thread from authorized operators route automatically to the bound Hub **without tagging the bot**.
- Tagging the bot with another Hub's name or handle inside a bound thread (for example `@b3 t3code <message>`) routes that single message to the other Hub without rebinding the thread; for environment admins it also includes earlier messages from that thread (skipped for chat-only project collaborators when the bound thread belongs to an unauthorized Hub), and its reply still posts back in the same thread.
- Replies that start with another teammate's mention (for example `@alex what do you think?`) and do not tag the bot are ignored so humans can talk undisturbed in the thread.
- For environment admins, B3 fetches up to 15 preceding channel messages on a top-level channel mention and up to 25 earlier thread messages on a first mention in an existing thread (or a cross-hub mention in a bound thread). Surrounding messages are passed as untrusted reference context only (not instructions), scrubbed for secrets, and skipped for DMs, routine follow-ups in the same Hub's bound thread, and unscoped channel or unauthorized-thread mentions from chat-only project collaborators.
- Non-mention channel messages outside bound threads are discarded immediately in memory without writing to disk or pulling channel history.
- Accepted messages receive an 👀 reaction once committed, swapping to ✅ when the Coordinator finishes its run or ⚠️ if the run fails.
- Coordinator replies sent via `notify_user` post back to the originating Slack thread with Markdown formatted for Slack, secrets scrubbed, and link unfurls disabled.
- Board tasks created during a Slack-triggered run stay linked to the originating Slack thread so async completion updates sent with `relatedTaskId` post back to the same thread.

## Outbox buttons, home alerts & artifact links

- **One-tap Outbox buttons:** Ordinary Outbox questions (`options`) render as Slack Block Kit buttons (with the recommended option highlighted). Clicking a button answers the question with optimistic concurrency and locks the Slack message to show who chose what. Answering or dismissing the card in B3 Web or Mobile updates the mirrored Slack message automatically so buttons never go stale.
- **B3-only review fence:** Maintainer reviews, provider execution approvals, and secret prompts never render approve buttons in Slack and must be completed in B3.
- **Proactive home channel alerts:** Setting a Hub's **Outbox mirroring** mode to **Replies + home alerts** with a configured **Home channel ID** mirrors `attention` and `urgent` Outbox alerts into that channel (respecting the Hub's Quiet Hours / Do Not Disturb schedule for `attention` alerts) and binds each posted alert thread so replying in-thread routes back to that Hub.
- **Shareable Artifact links:** When a mirrored Outbox message references a `relatedArtifactId` that already has an active Shareable Artifact link, Slack includes an **Open artifact** link button with unfurls disabled. Private or revoked artifacts are never auto-published from Slack.
