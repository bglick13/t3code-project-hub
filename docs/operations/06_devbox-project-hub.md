# Devbox-hosted Project Hub daemon and migration

Run Project Hub (Coordinator thread, Event Inbox, Timers, Outbox, Memory, Board, and Artifacts) persistently on a remote Linux devbox so iPhone (TestFlight/mobile) and Mac native clients stay connected and in control even when the laptop is closed.

## Architecture and state isolation

- Fork servers (`fork/feat/project-hub`, which includes T-206) share `~/.t3/userdata/{environment-id,statev2.sqlite,secrets}` with upstream T3 Code without modifying `Migrations.ts`.
- Project Hub state lives exclusively under `~/.t3/userdata/project-hub/` (`project-hub.sqlite` + `projects/<projectId>/{memory,artifacts}`).
- `t3 project-hub list` and `t3 project-hub export` open `project-hub.sqlite` strictly read-only and never touch unrelated directories or sweep attachments.
- `t3 project-hub export` and `t3 project-hub import` transfer only Project Hub state (never `statev2.sqlite`, `secrets`, `settings.json`, or `environment-id`). `bundleSha256` covers `{ formatVersion, exportedAt, sourceProjectId, payload }` for integrity verification (detecting corruption or tampering; it is not a cryptographic signature).

## 1. Build and install the fork server on the devbox

On the devbox, build the web client and server bundle from `fork/feat/project-hub` (copying `.env.example` to `.env` if you want official T3 Connect relay identifiers embedded):

```sh
cd ~/t3code
git fetch fork
git checkout -B feat/project-hub fork/feat/project-hub
cp -n .env.example .env
. "$HOME/.config/vite-plus/env"
vp i
vp run --filter @t3tools/web build && vp run --filter t3 build:bundle
```

Point a stable symlink at the active build so upgrades and rollbacks are atomic:

```sh
mkdir -p ~/.local/share/t3-fork
ln -sfn ~/t3code/apps/server/dist/bin.mjs ~/.local/share/t3-fork/current-bin.mjs
```

## 2. Run persistently with systemd (user service)

Enable lingering once so the user manager keeps running with no SSH session open:

```sh
sudo loginctl enable-linger "$USER"
```

Choose **one** of the two systemd setups below based on whether you are running a local fork build or a published upstream release. The fork Project Hub cutover and upgrade commands in Sections 3 and 4 target **Option A (`t3code-project-hub.service`)** exclusively:

### Option A (`t3code-project-hub.service`, required for local `fork/feat/project-hub` builds)

> **Why not `t3 service install` / `t3 up` for a local fork build?** T3 Code's built-in service manager (`service install` and `up`) downloads and pins a published release binary under `~/.t3/runtime/versions/<version>/t3` rather than running `~/.local/share/t3-fork/current-bin.mjs`. To run your source-built `fork/feat/project-hub` bundle persistently, create a direct systemd user unit pointing at `current-bin.mjs`.

Create `~/.config/systemd/user/t3code-project-hub.service` logging directly to `journald` (no pre-created log directory required). Enable remote reachability by EITHER passing `--tailscale-serve` (requires `tailscale` authenticated on the devbox) OR authorizing T3 Connect with `node ~/.local/share/t3-fork/current-bin.mjs connect link --base-dir ~/.t3` (after building with `.env`):

```ini
[Unit]
Description=T3 Code fork server (Project Hub always-on host)
After=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory=%h
Environment=T3CODE_HOME=%h/.t3
Environment=T3CODE_NO_BROWSER=true
Environment=T3CODE_LAN=true
Environment=T3CODE_TAILSCALE_SERVE=true
Environment=NODE_ENV=production
ExecStart=/usr/bin/env node %h/.local/share/t3-fork/current-bin.mjs serve --no-browser --host 0.0.0.0 --port 3773 --tailscale-serve
KillMode=mixed
TimeoutStopSec=90
OOMPolicy=continue
Restart=always
RestartSec=5
CPUWeight=1000
IOWeight=1000
MemoryLow=1536M
OOMScoreAdjust=100
StandardOutput=journal
StandardError=journal
SyslogIdentifier=t3code-project-hub

[Install]
WantedBy=default.target
```

If using T3 Connect instead of Tailscale Serve:

1. Remove `Environment=T3CODE_TAILSCALE_SERVE=true` and `--tailscale-serve` from the unit file (and use `--host 127.0.0.1` if you do not want direct LAN/tailnet listening).
2. Authorize the environment once without installing the pinned upstream service:
   ```sh
   node ~/.local/share/t3-fork/current-bin.mjs connect link --base-dir ~/.t3
   ```
   (Use `connect status --base-dir ~/.t3` to inspect reachability and `connect unlink --base-dir ~/.t3` to disable T3 Connect.)
3. Start or restart `t3code-project-hub.service` so the fork server brings up the managed tunnel.

Enable and start the unit, and view logs via `journalctl`:

```sh
systemctl --user daemon-reload
systemctl --user enable --now t3code-project-hub.service
systemctl --user status t3code-project-hub.service
journalctl --user -u t3code-project-hub.service -f
```

### Option B (`t3code.service`, upstream / published release builds only — not for fork Hub cutover)

Once Project Hub is shipped in an official published T3 Code release (not a local `fork/feat/project-hub` build), you can use T3 Code's built-in service manager, which installs a pinned release runtime under `~/.t3/runtime/versions/`, writes `~/.config/systemd/user/t3code.service` with cgroup/OOM protection, and configures T3 Connect or LAN/tailnet access via `t3 up`. Do not use `t3code.service` with the `~/.local/share/t3-fork/current-bin.mjs` cutover commands in Section 3:

```sh
t3 service install
t3 service protect
t3 up
```

## 3. Migrate Project Hub state from Mac to Devbox (single-active cutover)

> **Important preconditions:**
>
> 1. **Prevent split-brain:** Stop or quiesce the Mac T3 Code server (or disable the Mac project's Project Hub) **before** taking the final cutover export, and keep only **one** active Coordinator (the Devbox) after cutover. Export verifies every memory file and artifact blob against its SQLite snapshot SHA-256/byte size and fails loudly if the source Hub mutates mid-export.
> 2. **Destination offline during import:** The destination (Devbox) T3 Code server **must be stopped** while running `t3 project-hub import` so SQLite and staged directory swap/rollback remain consistent for process-crash recovery.

### Step A — Quiesce Mac and export bundle

On your Mac (after stopping the Mac T3 Code server or disabling the Mac project's Hub so no new Coordinator turns, timers, or memory writes occur):

```sh
# 1. Discover the source projectId (opens project-hub.sqlite read-only)
node apps/server/dist/bin.mjs project-hub list --base-dir ~/.t3

# 2. Export a verified portable bundle (SHA-256 checked, no secrets or statev2.sqlite)
node apps/server/dist/bin.mjs project-hub export <MAC_PROJECT_ID> /tmp/t3code-hub-bundle.json --base-dir ~/.t3

# 3. Copy the bundle to the devbox
scp /tmp/t3code-hub-bundle.json devbox:/tmp/t3code-hub-bundle.json
```

Keep the Mac project's Project Hub disabled (or keep the Mac Coordinator stopped) so only the Devbox Coordinator runs once cutover completes.

### Step B — Stop Devbox fork service, back up, and import

First, on the devbox, look up (or register) the destination `projectId` for your repo checkout using the fork bundle:

```sh
node ~/.local/share/t3-fork/current-bin.mjs project list --base-dir ~/.t3 --json
# If not registered yet:
# node ~/.local/share/t3-fork/current-bin.mjs project add /path/to/repo --base-dir ~/.t3 --json
```

Then run the guarded cutover sequence against the fork systemd unit (`t3code-project-hub.service`). `set -euo pipefail` and `&&` chaining ensure that a failed `import` never restarts the daemon or deletes `/tmp/t3code-hub-bundle.json`:

```bash
set -euo pipefail

DEVBOX_PROJECT_ID="<DEVBOX_PROJECT_ID>"
UNIT="t3code-project-hub.service"
BIN="$HOME/.local/share/t3-fork/current-bin.mjs"
BUNDLE="/tmp/t3code-hub-bundle.json"

# 1. REQUIRED: Stop the fork devbox service cleanly before backup & import
systemctl --user stop "$UNIT"

# 2. Back up any existing devbox project-hub directory while stopped (DB + projects/ files; leaves statev2.sqlite untouched)
if [ -d "$HOME/.t3/userdata/project-hub" ]; then
  cp -a "$HOME/.t3/userdata/project-hub" "$HOME/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S)"
fi

# 3. Import the bundle (requires explicit --base-dir <dir> or --allow-default-base-dir)
#    Resets coordinatorThreadId to null, claimed task leases to ready, and processing inbox rows to pending.
#    Fails closed if the destination DB schema lacks tables/columns needed by non-empty bundle data
#    (pass --allow-lossy-downgrade only if you explicitly accept dropping newer-schema fields).
#    Only restart the service and remove the transfer bundle if import succeeds.
node "$BIN" project-hub import "$DEVBOX_PROJECT_ID" "$BUNDLE" --base-dir "$HOME/.t3" \
  && systemctl --user start "$UNIT" \
  && rm -f "$BUNDLE"
```

Pass `--overwrite` to `project-hub import` only when intentionally replacing an existing Project Hub on the destination project (both DB row and on-disk directory are checked).

**Process-crash recovery:** Before the first directory rename, `project-hub import` writes and `fsync`s `~/.t3/userdata/project-hub/projects/.import-state-<uuid>.json` (`phase: "pending_sql"`, `targetProjectId`, `hadExistingTargetDir`, `priorUpdatedAt`, `expectedUpdatedAt`, `targetDir`, `backupDir`, `stagingDir`). This guarantees unambiguous **process-crash recovery** (for example, `SIGKILL` or an unexpected process exit while `t3code-project-hub.service` is stopped; note that hardware power-loss atomicity additionally depends on host filesystem and directory sync barriers). Before restarting `t3code-project-hub.service`, inspect the marker file and query SQLite:

```sh
sqlite3 ~/.t3/userdata/project-hub/project-hub.sqlite \
  "SELECT updated_at FROM hub_projects WHERE project_id = '<DEVBOX_PROJECT_ID>';"
```

- **If `updated_at` equals `expectedUpdatedAt` (SQLite committed):**
  - If `stagingDir` still exists and `targetDir` is absent, move `stagingDir -> targetDir`.
  - Delete `backupDir` (if present) and the `.import-state-*.json` marker.
- **If `updated_at` does NOT equal `expectedUpdatedAt` (or no row exists — SQLite did NOT commit):**
  - **If `backupDir` exists:** remove any partial/staged `targetDir` first, restore `backupDir -> targetDir`, then delete `stagingDir` (if present) and the `.import-state-*.json` marker.
  - **If `backupDir` does NOT exist AND `hadExistingTargetDir` is `true`:** the crash occurred before `targetDir -> backupDir`, so `targetDir` still holds the original project — **NEVER remove `targetDir`**; only delete `stagingDir` (if present) and the `.import-state-*.json` marker.
  - **If `backupDir` does NOT exist AND `hadExistingTargetDir` is `false` (first-time import):** if `stagingDir` still exists, only delete `stagingDir` and the `.import-state-*.json` marker (do not touch `targetDir`); only if `stagingDir` is gone AND `targetDir` exists was `stagingDir -> targetDir` completed before rollback, in which case remove the uncommitted `targetDir` and the `.import-state-*.json` marker.

### Step C — Create the Devbox Coordinator thread

After starting `t3code-project-hub.service`, open the devbox project's **Project Hub** tab from the web or desktop client (and from mobile once T-201 merges) and click **Create Coordinator** so the always-on Coordinator thread lives natively on the devbox.

## 4. Safe upgrade and rollback on the devbox

Because `~/.t3/userdata/statev2.sqlite`, `environment-id`, and `secrets/` are never altered by Project Hub:

1. **Upgrade (offline consistent backup required):**
   - **Stop the fork service first** (`systemctl --user stop t3code-project-hub.service`) before taking the backup so SQLite (`project-hub.sqlite` + WAL/SHM) and `projects/` files are captured at the exact same consistent point in time (do not copy `projects/` separately while the server is running):
     ```bash
     set -euo pipefail
     UNIT="t3code-project-hub.service"
     BACKUP_DIR="$HOME/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S)"
     systemctl --user stop "$UNIT"
     cp -a "$HOME/.t3/userdata/project-hub" "$BACKUP_DIR"
     ```
   - Fetch and build the new `fork/feat/project-hub` commit, repoint `~/.local/share/t3-fork/current-bin.mjs`, and run `systemctl --user start t3code-project-hub.service`.
2. **Rollback:** stop `t3code-project-hub.service`, repoint `~/.local/share/t3-fork/current-bin.mjs` to the previous build (or switch back to a published upstream `t3` release), restore `"$BACKUP_DIR"` if needed, and start `t3code-project-hub.service`. Same-host upgrades and rollbacks preserve the Devbox's `environment-id`, Tailscale/T3 Connect pairing, and `t3code-peer-link` sessions with zero re-pairing. (Note: migrating _initially_ from laptop to a newly provisioned Devbox pairs your Mac/iPhone clients to the new Devbox environment identity once via `t3 pair`.)

## 5. Laptop-closed continuity verification

1. Pair Mac (web/desktop) and iPhone (TestFlight) to the devbox over Tailscale or T3 Connect (`node ~/.local/share/t3-fork/current-bin.mjs pair` on the devbox if this is the initial cutover).
2. Confirm the devbox project advertises Project Hub and shows the migrated Memory files, Artifacts, Board tasks (with previously claimed Mac tasks reset to `ready`), Timers (preserving enabled/disabled state), Outbox messages, and queued Inbox events.
3. Create the Devbox Coordinator thread from web/desktop (or mobile once T-201 merges).
4. Put the Mac to sleep (close the lid) while keeping iPhone on cellular/Tailscale.
5. From iPhone, confirm the devbox environment stays reachable, inspect threads/Coordinator activity (and full mobile Project Hub controls once T-201 merges), and verify scheduled timers and outbox notifications continue running on the devbox while the Mac is asleep.
