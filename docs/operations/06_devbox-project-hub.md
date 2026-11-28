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

Choose **one** of the two systemd setups below and use its unit name consistently in the cutover/upgrade commands:

### Option A (`t3code.service`, recommended with built CLI)

Use T3 Code's built-in service manager, which writes `~/.config/systemd/user/t3code.service` with cgroup/OOM protection and wires Tailscale Serve or T3 Connect automatically:

```sh
node ~/.local/share/t3-fork/current-bin.mjs service install
node ~/.local/share/t3-fork/current-bin.mjs service protect
node ~/.local/share/t3-fork/current-bin.mjs up
```

### Option B (`t3code-project-hub.service`, direct source-built unit)

Create `~/.config/systemd/user/t3code-project-hub.service` logging directly to `journald` (no pre-created log directory required). Enable remote reachability by EITHER passing `--tailscale-serve` (requires `tailscale` authenticated on the devbox) OR enabling T3 Connect (`t3 connect enable` after building with `.env`):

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

(If using T3 Connect instead of Tailscale Serve, remove `T3CODE_TAILSCALE_SERVE=true` and `--tailscale-serve`, run `node ~/.local/share/t3-fork/current-bin.mjs connect enable` once, and keep `--host 127.0.0.1` or `--host 0.0.0.0` as desired.)

Enable and start the unit, and view logs via `journalctl`:

```sh
systemctl --user daemon-reload
systemctl --user enable --now t3code-project-hub.service
systemctl --user status t3code-project-hub.service
journalctl --user -u t3code-project-hub.service -f
```

## 3. Migrate Project Hub state from Mac to Devbox (single-active cutover)

> **Important preconditions:**
>
> 1. **Prevent split-brain:** Stop or quiesce the Mac T3 Code server (or disable the Mac project's Project Hub) **before** taking the final cutover export, and keep only **one** active Coordinator (the Devbox) after cutover. Export verifies every memory file and artifact blob against its SQLite snapshot SHA-256/byte size and fails loudly if the source Hub mutates mid-export.
> 2. **Destination offline during import:** The destination (Devbox) T3 Code server **must be stopped** while running `t3 project-hub import` so SQLite and staged directory swap/rollback remain atomic and unambiguous.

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

### Step B — Stop Devbox server, back up, and import

On the devbox, set `UNIT` to match whichever unit you installed (`t3code.service` for Option A or `t3code-project-hub.service` for Option B):

```sh
UNIT=t3code-project-hub.service # or: UNIT=t3code.service

# 1. Register or look up the destination projectId for your repo checkout
node ~/.local/share/t3-fork/current-bin.mjs project list --base-dir ~/.t3 --json
# If not registered yet:
node ~/.local/share/t3-fork/current-bin.mjs project add /path/to/repo --base-dir ~/.t3 --json

# 2. REQUIRED: Stop the devbox service cleanly before backup & import
systemctl --user stop "$UNIT"

# 3. Back up any existing devbox project-hub directory (DB + projects/ files; leaves statev2.sqlite untouched)
if [ -d ~/.t3/userdata/project-hub ]; then
  cp -a ~/.t3/userdata/project-hub ~/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S)
fi

# 4. Import the bundle (requires explicit --base-dir <dir> or --allow-default-base-dir)
#    Resets coordinatorThreadId to null, claimed task leases to ready, and processing inbox rows to pending.
node ~/.local/share/t3-fork/current-bin.mjs project-hub import <DEVBOX_PROJECT_ID> /tmp/t3code-hub-bundle.json --base-dir ~/.t3

# 5. Start the devbox service and remove the temporary bundle
systemctl --user start "$UNIT"
rm -f /tmp/t3code-hub-bundle.json
```

Pass `--overwrite` to `project-hub import` only when intentionally replacing an existing Project Hub on the destination project (both DB row and on-disk directory are checked). If a crash interrupts a swap, inspect `~/.t3/userdata/project-hub/projects/.import-state-*.json` and restore the recorded `.import-backup-*` directory back to the project directory before starting the service.

### Step C — Create the Devbox Coordinator thread

After starting the service, open the devbox project's **Project Hub** tab from the web or desktop client (and from mobile once T-201 merges) and click **Create Coordinator** so the always-on Coordinator thread lives natively on the devbox.

## 4. Safe upgrade and rollback on the devbox

Because `~/.t3/userdata/statev2.sqlite`, `environment-id`, and `secrets/` are never altered by Project Hub:

1. **Upgrade:**
   - Stop the service first (`systemctl --user stop "$UNIT"`) so SQLite WAL frames flush cleanly, then capture the entire `~/.t3/userdata/project-hub/` directory (both `project-hub.sqlite` and `projects/` files):
     ```sh
     BACKUP_DIR="$HOME/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S)"
     systemctl --user stop "$UNIT"
     cp -a ~/.t3/userdata/project-hub "$BACKUP_DIR"
     ```
     (If you must take a live SQLite snapshot before stopping, use `sqlite3 ~/.t3/userdata/project-hub/project-hub.sqlite ".backup '$BACKUP_DIR/project-hub.sqlite'"` together with `cp -a ~/.t3/userdata/project-hub/projects "$BACKUP_DIR/projects"`, never a raw `cp` of only `project-hub.sqlite` while running in WAL mode.)
   - Fetch and build the new `fork/feat/project-hub` commit, repoint `~/.local/share/t3-fork/current-bin.mjs`, and run `systemctl --user start "$UNIT"`.
2. **Rollback:** repoint `~/.local/share/t3-fork/current-bin.mjs` to the previous build (or reinstall official `t3` Nightly) and restart `"$UNIT"`. Same-host upgrades and rollbacks preserve the Devbox's `environment-id`, Tailscale/T3 Connect pairing, and `t3code-peer-link` sessions with zero re-pairing. (Note: migrating _initially_ from laptop to a newly provisioned Devbox pairs your Mac/iPhone clients to the new Devbox environment identity once via `t3 pair`.)

## 5. Laptop-closed continuity verification

1. Pair Mac (web/desktop) and iPhone (TestFlight) to the devbox over Tailscale or T3 Connect (`node ~/.local/share/t3-fork/current-bin.mjs pair` on the devbox if this is the initial cutover).
2. Confirm the devbox project advertises Project Hub and shows the migrated Memory files, Artifacts, Board tasks (with previously claimed Mac tasks reset to `ready`), Timers (preserving enabled/disabled state), Outbox messages, and queued Inbox events.
3. Create the Devbox Coordinator thread from web/desktop (or mobile once T-201 merges).
4. Put the Mac to sleep (close the lid) while keeping iPhone on cellular/Tailscale.
5. From iPhone, confirm the devbox environment stays reachable, inspect threads/Coordinator activity (and full mobile Project Hub controls once T-201 merges), and verify scheduled timers and outbox notifications continue running on the devbox while the Mac is asleep.
