# Slack Bridge for Project Hub

Connect a bring-your-own Slack app over Socket Mode so you can message enabled Project Hub Coordinators from Slack channels or DMs and receive correlated replies back in thread—without exposing any inbound port or routing traffic through a central relay.

## How it works

- **One Slack app per B3 environment**: Your B3 server opens an outbound Socket Mode WebSocket directly to Slack. Use a separate Slack app for each machine (for example `@b3-devbox` and `@b3-mac`) so servers never compete for envelopes.
- **Fail-closed by default**: No Slack user can talk to your server until you enroll their Slack user ID, and no Project Hub receives Slack messages until you opt it in and assign a handle.
- **Copied-state safety**: Development servers running on copied state never connect to Slack or consume live events.

## Setup

1. Open **Settings → Project Hub** on the environment you want to bridge.
2. Click **Create Slack App** to open Slack with the pre-filled app manifest (or expand **Manifest YAML** to copy it manually). The manifest includes `users:read` so B3 can verify via `bots.info` that your Bot token belongs to the same Slack app as your App-Level token.
3. In Slack's app settings:
   - Under **Basic Information → App-Level Tokens**, generate a token with the `connections:write` scope (`xapp-...`).
   - Under **Install App**, install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`).
4. Paste both tokens into **Settings → Project Hub** and click **Verify & Connect**. Tokens are stored write-only on the server and never sent back to the browser.
5. Enroll yourself under **Authorized Slack operators**:
   - Click **Generate link code** to mint a 10-minute, single-use code.
   - Send a direct message to your Slack bot: `link <CODE>`.
   - You can also add or remove Slack user IDs (`U...`) manually in Settings.
6. Under **Slack-enabled Project Hubs**, toggle **Enable Slack** on the Hubs you want to reach, set a short lowercase **Handle** (for example `t3code`), and click **Save**.

> **Trust boundary:** Anyone in the Slack operator allowlist can message enabled Project Hub Coordinators, which act with this environment's OS-user privileges. Only authorize people you trust with shell access on this host.

## Addressing Hubs & commands

In any channel where the bot is invited, mention the bot (for example `@b3`). In a direct message with the bot, no mention is needed.

- `@b3 <handle>: <message>` or `@b3 <handle> <message>` — route directly to that Hub and bind the thread to it. Using a trailing `:` enforces an exact handle match so typos report an error instead of falling back to a channel default.
- `@b3 home <handle>` — set the current channel's default Hub so future mentions in that channel do not need a handle prefix.
- `@b3 home off` — clear the current channel's default Hub.
- `@b3 hubs` — list Slack-enabled Hubs, handles, and channel homes.
- `@b3 help` — show available commands.

In a DM, if only one Project Hub is enabled for Slack, messages route to it automatically without a handle prefix.

## Tag-free thread follow-ups & reactions

Once a thread is bound to a Project Hub:

- Follow-up replies in that thread from authorized operators route automatically to the bound Hub **without tagging the bot**.
- Replies that start with another teammate's mention (for example `@alex what do you think?`) and do not tag the bot are ignored so humans can talk undisturbed in the thread.
- Non-mention channel messages outside bound threads are discarded immediately in memory without writing to disk or pulling channel history.
- Accepted messages receive an 👀 reaction once committed, swapping to ✅ when the Coordinator finishes its run or ⚠️ if the run fails.
- Coordinator replies sent via `notify_user` post back to the originating Slack thread with secrets scrubbed and link unfurls disabled.
