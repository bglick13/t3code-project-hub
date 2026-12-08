# Slack Bridge for Project Hub

Connect a bring-your-own Slack app over Socket Mode so you can message enabled Project Hub Coordinators from Slack channels or DMs and receive correlated replies back in thread—without exposing any inbound port or routing traffic through a central relay.

## How it works

- **One Slack app per B3 environment**: Your B3 server opens an outbound Socket Mode WebSocket directly to Slack. Use a separate Slack app for each machine (for example `@b3-devbox` and `@b3-mac`) so servers never compete for envelopes.
- **Fail-closed by default**: No Slack user can talk to your server until you enroll their Slack user ID, and no Project Hub receives Slack messages until you opt it in and assign a handle.
- **Copied-state safety**: Development servers running on copied state never connect to Slack or consume live events.

## Setup

1. Open **Settings → Project Hub** on the environment you want to bridge.
2. Click **Create Slack App** to open Slack with the pre-filled app manifest (or expand **Manifest YAML** to copy it manually). The manifest enables **Socket Mode**, **Interactivity** (for one-tap Outbox option buttons), and `users:read` so B3 can verify via `bots.info` that your Bot token belongs to the same Slack app as your App-Level token. If you created your Slack app with an earlier manifest, turn on **Interactivity & Shortcuts** in Slack's app settings to receive button clicks over Socket Mode.
3. In Slack's app settings:
   - Under **Basic Information → App-Level Tokens**, generate a token with the `connections:write` scope (`xapp-...`).
   - Under **Install App**, install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`).
4. Paste both tokens into **Settings → Project Hub** and click **Verify & Connect**. Tokens are stored write-only on the server and never sent back to the browser.
5. Enroll yourself under **Authorized Slack operators**:
   - Click **Generate link code** to mint a 10-minute, single-use code.
   - Send a direct message to your Slack bot: `link <CODE>`.
   - You can also add or remove Slack user IDs (`U...`) manually in Settings.
6. Under **Slack-enabled Project Hubs**, toggle **Enable Slack** on the Hubs you want to reach, set a short lowercase **Handle** (for example `t3code`), optionally choose a **Home channel ID** and **Outbox mirroring** mode, and click **Save**.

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
- Tagging the bot with another Hub's name or handle inside a bound thread (for example `@b3 t3code <message>`) routes that single message—along with earlier messages in the thread—to the other Hub without rebinding the thread; its reply still posts back in the same thread.
- Replies that start with another teammate's mention (for example `@alex what do you think?`) and do not tag the bot are ignored so humans can talk undisturbed in the thread.
- On a top-level channel mention, B3 fetches up to 15 preceding channel messages; on a first mention in an existing thread (or a cross-hub mention in a bound thread), B3 fetches up to 25 earlier thread messages. Surrounding messages are passed as untrusted reference context only (not instructions), scrubbed for secrets, and skipped for DMs and routine follow-ups in the same Hub's bound thread.
- Non-mention channel messages outside bound threads are discarded immediately in memory without writing to disk or pulling channel history.
- Accepted messages receive an 👀 reaction once committed, swapping to ✅ when the Coordinator finishes its run or ⚠️ if the run fails.
- Coordinator replies sent via `notify_user` post back to the originating Slack thread with Markdown formatted for Slack, secrets scrubbed, and link unfurls disabled.
- Board tasks created during a Slack-triggered run stay linked to the originating Slack thread so async completion updates sent with `relatedTaskId` post back to the same thread.

## Outbox buttons, home alerts & artifact links

- **One-tap Outbox buttons:** Ordinary Outbox questions (`options`) render as Slack Block Kit buttons (with the recommended option highlighted). Clicking a button answers the question with optimistic concurrency and locks the Slack message to show who chose what. Answering or dismissing the card in B3 Web or Mobile updates the mirrored Slack message automatically so buttons never go stale.
- **B3-only review fence:** Maintainer reviews, provider execution approvals, and secret prompts never render approve buttons in Slack and must be completed in B3.
- **Proactive home channel alerts:** Setting a Hub's **Outbox mirroring** mode to **Replies + home alerts** with a configured **Home channel ID** mirrors `attention` and `urgent` Outbox alerts into that channel (respecting the Hub's Quiet Hours / Do Not Disturb schedule for `attention` alerts) and binds each posted alert thread so replying in-thread routes back to that Hub.
- **Shareable Artifact links:** When a mirrored Outbox message references a `relatedArtifactId` that already has an active Shareable Artifact link, Slack includes an **Open artifact** link button with unfurls disabled. Private or revoked artifacts are never auto-published from Slack.
