# Devbox-hosted Project Hub daemon and migration

Run Project Hub (Coordinator thread, Event Inbox, Timers, Memory, Board, and Artifacts) persistently on a remote Linux devbox so iPhone (TestFlight/mobile) and Mac native clients stay connected and in control even when the laptop is closed.

## Architecture and state isolation

- Fork servers (`fork/feat/project-hub`) share `~/.t3/userdata/{environment-id,statev2.sqlite,secrets}` with upstream T3 Code without modifying `Migrations.ts`.
- Project Hub state lives exclusively under `~/.t3/userdata/project-hub/` (`project-hub.sqlite` + `projects/<projectId>/{memory,artifacts}`).
- `t3 project-hub export` and `t3 project-hub import` transfer only Project Hub state (never `statev2.sqlite`, `secrets`, `settings.json`, or `environment-id`).

## 1. Build and install the fork server on the devbox

On the devbox, build the server from `fork/feat/project-hub` (copying `.env.example` to `.env` if you want official T3 Connect relay identifiers embedded):

```sh
cd ~/t3code
git fetch fork
git checkout -B feat/project-hub fork/feat/project-hub
cp -n .env.example .env
. "$HOME/.config/vite-plus/env"
vp i
vp run build:cli-archive # or: vp run -C apps/web build && vp run -C apps/server build:bundle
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

Option A (recommended when running a built CLI executable): use T3 Code's built-in service manager (`t3 service install`, `t3 service protect`, `t3 up`) which writes `~/.config/systemd/user/t3code.service` with cgroup/OOM protection and Tailscale/T3 Connect wiring.

Option B (direct source-built systemd user unit `~/.config/systemd/user/t3code-project-hub.service`):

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
Environment=NODE_ENV=production
ExecStart=/usr/bin/env node %h/.local/share/t3-fork/current-bin.mjs serve --no-browser --host 0.0.0.0 --port 3773
KillMode=mixed
TimeoutStopSec=90
OOMPolicy=continue
Restart=always
RestartSec=5
CPUWeight=1000
IOWeight=1000
MemoryLow=1536M
OOMScoreAdjust=100
StandardOutput=append:%h/.t3/userdata/logs/devbox-service.log
StandardError=append:%h/.t3/userdata/logs/devbox-service.log

[Install]
WantedBy=default.target
```

Enable and start the unit:

```sh
systemctl --user daemon-reload
systemctl --user enable --now t3code-project-hub.service
systemctl --user status t3code-project-hub.service
```

## 3. Migrate Project Hub state from Mac to Devbox

On your Mac (safe while the Mac server is running because `project-hub.sqlite` uses WAL mode):

```sh
# 1. Discover the source projectId
node apps/server/dist/bin.mjs project-hub list

# 2. Export a verified portable bundle (SHA-256 checked, no secrets or statev2.sqlite)
node apps/server/dist/bin.mjs project-hub export <MAC_PROJECT_ID> /tmp/t3code-hub-bundle.json

# 3. Copy the bundle to the devbox
scp /tmp/t3code-hub-bundle.json devbox:/tmp/t3code-hub-bundle.json
```

On the devbox:

```sh
# 1. Register or look up the destination projectId for your repo checkout
node ~/.local/share/t3-fork/current-bin.mjs project list --json
# If not registered yet:
node ~/.local/share/t3-fork/current-bin.mjs project add /path/to/repo --json

# 2. Stop the devbox service cleanly before cutover (recommended)
systemctl --user stop t3code-project-hub.service

# 3. Back up any existing devbox project-hub directory (leaves statev2.sqlite untouched)
cp -a ~/.t3/userdata/project-hub ~/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S) 2>/dev/null || true

# 4. Import the bundle (resets coordinatorThreadId to null and returns stale claimed leases to ready)
node ~/.local/share/t3-fork/current-bin.mjs project-hub import <DEVBOX_PROJECT_ID> /tmp/t3code-hub-bundle.json

# 5. Start the devbox service and remove the temporary bundle
systemctl --user start t3code-project-hub.service
rm -f /tmp/t3code-hub-bundle.json
```

Pass `--overwrite` to `t3 project-hub import` only when intentionally replacing an existing Project Hub on the destination project.

After starting the service, open the devbox project's **Project Hub** tab from Mac or iPhone and click **Create Coordinator Thread** so the always-on Coordinator thread lives natively on the devbox.

## 4. Safe upgrade and rollback on the devbox

Because `~/.t3/userdata/statev2.sqlite`, `environment-id`, and `secrets/` are never altered by Project Hub:

1. **Upgrade:** back up `~/.t3/userdata/project-hub/project-hub.sqlite`, fetch and build the new `fork/feat/project-hub` commit, update `~/.local/share/t3-fork/current-bin.mjs`, and run `systemctl --user restart t3code-project-hub.service`.
2. **Rollback:** repoint `~/.local/share/t3-fork/current-bin.mjs` to the previous build (or reinstall official `t3` Nightly) and restart the unit. Existing environment identity, Tailscale/T3 Connect pairing, and `t3code-peer-link` sessions stay intact with zero re-pairing.

## 5. Laptop-closed continuity verification

1. Pair Mac and iPhone (TestFlight) to the devbox over Tailscale or T3 Connect (`t3 pair` on the devbox if not already paired).
2. Confirm the devbox project advertises Project Hub and shows the migrated Memory files, Artifacts, Board tasks (with previously claimed Mac tasks reset to `ready`), and active Timers.
3. Put the Mac to sleep (close the lid) and disable Mac Wi-Fi or stay on cellular/Tailscale on iPhone.
4. From iPhone, open the devbox Project Hub, send a message to the Coordinator thread, inspect Board/Memory/Artifacts, and confirm timers and outbox notifications continue running on the devbox while the Mac is asleep.
