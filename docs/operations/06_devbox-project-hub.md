# Devbox-hosted Project Hub daemon and migration

Run Project Hub (Coordinator thread, Event Inbox, Timers, Outbox, Memory, Board, and Artifacts) persistently on a remote Linux devbox so iPhone (TestFlight/mobile) and Mac native clients stay connected and in control even when the laptop is closed.

## Architecture and state isolation

- Fork servers (`fork/feat/project-hub`, which includes T-206) share `~/.t3/userdata/{environment-id,statev2.sqlite,secrets}` with upstream T3 Code without modifying `Migrations.ts`.
- Project Hub state lives exclusively under `~/.t3/userdata/project-hub/` (`project-hub.sqlite` + `projects/<projectId>/{memory,artifacts}`).
- `t3 project-hub list` and `t3 project-hub export` open `project-hub.sqlite` strictly read-only and never touch unrelated directories or sweep attachments.
- `t3 project-hub export` and `t3 project-hub import` transfer only Project Hub state (never `statev2.sqlite`, `secrets`, `settings.json`, or `environment-id`). `bundleSha256` covers `{ formatVersion, exportedAt, sourceProjectId, payload }` for integrity verification (detecting corruption or tampering; it is not a cryptographic signature).

## 1. Build and install the fork server on the devbox

On the devbox, build the server and bundled web client from `fork/feat/project-hub` (copying `.env.example` to `.env` if you want official T3 Connect relay identifiers embedded), then deploy the build into a separate **self-contained immutable versioned release directory** under `~/.t3/fork-releases/<commit-sha>-<timestamp>/` before atomically flipping `~/.t3/fork-releases/current`.

> **Why deploy into a self-contained release directory instead of symlinking `~/t3code/apps/server/dist` or `~/t3code/apps/server/node_modules`?** `vp run --filter t3 build` (`apps/server/vite.config.ts` with `clean: true`) wipes `apps/server/dist` in place at the start of every rebuild, and `vp i` mutates `~/t3code/node_modules` in place. Using `pnpm --filter t3 deploy --prod` (using the `pnpm` binary exposed by `. "$HOME/.config/vite-plus/env"`) stages `dist/` (`dist/bin.mjs` + `dist/client/`) AND an isolated production `node_modules/` (including external runtime packages such as `node-pty`, `@cursor/sdk`, `playwright-core`, `ffi-rs`, and `@ff-labs/fff-node` with all workspace patches and hoists intact, and zero symlinks back into `~/t3code`). That ensures the running server and every previous rollback release stay completely self-contained even after later `vp i` or rebuild runs in `~/t3code`.

```bash
set -euo pipefail

REPO_DIR="$HOME/t3code"
RELEASE_ROOT="$HOME/.t3/fork-releases"
STAGE_DIR=""
trap 'if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR"; fi' EXIT

cd "$REPO_DIR"
git fetch fork
git checkout -B feat/project-hub fork/feat/project-hub
cp -n .env.example .env
. "$HOME/.config/vite-plus/env"
vp i
# Builds @t3tools/web, packs apps/server/dist/bin.mjs, and bundles web assets into apps/server/dist/client
vp run --filter t3 build

COMMIT_SHA="$(git rev-parse --short=12 HEAD)"
RELEASE_ID="${COMMIT_SHA}-$(date +%Y%m%d%H%M%S)"
RELEASE_DIR="$RELEASE_ROOT/$RELEASE_ID"
STAGE_DIR="$RELEASE_ROOT/.stage-${RELEASE_ID}-$$"

mkdir -p "$RELEASE_ROOT" "$STAGE_DIR"
# Stages dist/ and a self-contained production node_modules/ with no symlinks back into ~/t3code
pnpm --filter t3 deploy --prod "$STAGE_DIR"
test -f "$STAGE_DIR/dist/bin.mjs"
test -f "$STAGE_DIR/dist/client/index.html"
test -d "$STAGE_DIR/node_modules"

mv "$STAGE_DIR" "$RELEASE_DIR"
STAGE_DIR=""
ln -sfn "$RELEASE_DIR" "$RELEASE_ROOT/current"
echo "Active fork release: $(readlink -f "$RELEASE_ROOT/current")"
```

## 2. Run persistently with systemd (user service)

Enable lingering once so the user manager keeps running with no SSH session open:

```sh
sudo loginctl enable-linger "$USER"
```

Choose **one** of the two systemd setups below based on whether you are running a local fork build or a published upstream release. The fork Project Hub cutover and upgrade commands in Sections 3 and 4 target **Option A (`t3code-project-hub.service`)** exclusively:

### Option A (`t3code-project-hub.service`, required for local `fork/feat/project-hub` builds)

> **Why not `t3 service install` / `t3 up` for a local fork build?** T3 Code's built-in service manager (`service install` and `up`) downloads and pins a published release binary under `~/.t3/runtime/versions/<version>/t3` rather than running `~/.t3/fork-releases/current/dist/bin.mjs`. To run your source-built `fork/feat/project-hub` release persistently, create a direct systemd user unit pointing at `~/.t3/fork-releases/current/dist/bin.mjs`.

Create `~/.config/systemd/user/t3code-project-hub.service` logging directly to `journald` (no pre-created log directory required). Enable remote reachability by EITHER passing `--tailscale-serve` (requires `tailscale` authenticated on the devbox) OR authorizing T3 Connect with `node ~/.t3/fork-releases/current/dist/bin.mjs connect link --base-dir ~/.t3` (after building with `.env`):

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
ExecStart=/usr/bin/env node %h/.t3/fork-releases/current/dist/bin.mjs serve --no-browser --host 0.0.0.0 --port 3773 --tailscale-serve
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
   node ~/.t3/fork-releases/current/dist/bin.mjs connect link --base-dir ~/.t3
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

Once Project Hub is shipped in an official published T3 Code release (not a local `fork/feat/project-hub` build), you can use T3 Code's built-in service manager, which installs a pinned release runtime under `~/.t3/runtime/versions/`, writes `~/.config/systemd/user/t3code.service` with cgroup/OOM protection, and configures T3 Connect or LAN/tailnet access via `t3 up`. Do not use `t3code.service` with the `~/.t3/fork-releases/current/dist/bin.mjs` cutover commands in Section 3:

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

First, on the devbox, register the destination repo (if not yet registered) or look up its existing `projectId`:

```sh
# Register a new project on the devbox (prints: "Added project <DEVBOX_PROJECT_ID> (<title>) at <path>."):
node ~/.t3/fork-releases/current/dist/bin.mjs project add /path/to/repo --base-dir ~/.t3

# Or look up an already-registered project ID read-only from statev2.sqlite:
sqlite3 -readonly ~/.t3/userdata/statev2.sqlite \
  "SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL;"

# Or list projects that already have a Project Hub on the devbox (read-only):
node ~/.t3/fork-releases/current/dist/bin.mjs project-hub list --base-dir ~/.t3
```

Then run the guarded cutover sequence against the fork systemd unit (`t3code-project-hub.service`). `set -euo pipefail` and `&&` chaining ensure that a failed `import` never restarts the daemon or deletes `/tmp/t3code-hub-bundle.json`:

```bash
set -euo pipefail

DEVBOX_PROJECT_ID="<DEVBOX_PROJECT_ID>"
UNIT="t3code-project-hub.service"
BIN="$HOME/.t3/fork-releases/current/dist/bin.mjs"
BUNDLE="/tmp/t3code-hub-bundle.json"

# 1. REQUIRED: Stop the fork devbox service cleanly before backup & import
systemctl --user stop "$UNIT"

# 2. Back up any existing devbox project-hub directory while stopped (DB + projects/ files; leaves statev2.sqlite untouched)
if [ -d "$HOME/.t3/userdata/project-hub" ]; then
  cp -a "$HOME/.t3/userdata/project-hub" "$HOME/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S)"
fi

# 3. Import the bundle (requires explicit --base-dir <dir> or --allow-default-base-dir)
#    Resets coordinatorThreadId to null, claimed task leases to ready, and processing inbox rows to pending.
#    Fails closed if the destination DB schema lacks tables/columns needed by non-empty bundle data:
#    - To target an older v8 server binary, run `project-hub export ... --target-schema-version 8` on the source machine.
#    - Pass `--allow-lossy-downgrade` on import only when importing a newer-schema bundle on a current server whose DB schema lacks newer columns and you explicitly accept dropping those fields.
#    Only restart the service and remove the transfer bundle if import succeeds.
node "$BIN" project-hub import "$DEVBOX_PROJECT_ID" "$BUNDLE" --base-dir "$HOME/.t3" \
  && systemctl --user start "$UNIT" \
  && rm -f "$BUNDLE"
```

Pass `--overwrite` to `project-hub import` only when intentionally replacing an existing Project Hub on the destination project (both DB row and on-disk directory are checked).

**Process-crash recovery:** Before the first live directory rename (`targetDir -> backupDir`), `project-hub import` writes `~/.t3/userdata/project-hub/projects/.import-state-<uuid>.json.tmp`, calls `fsync` on the `.tmp` file, and atomically renames `.import-state-<uuid>.json.tmp` → `.import-state-<uuid>.json` (`phase: "pending_sql"`, `targetProjectId`, `hadExistingTargetDir`, `priorUpdatedAt`, `expectedUpdatedAt`, `targetDir`, `backupDir`, `stagingDir`). This guarantees unambiguous **process-crash recovery** (for example, `SIGKILL` or an unexpected process exit while `t3code-project-hub.service` is stopped; note that hardware power-loss atomicity additionally depends on host filesystem and directory sync barriers). Before restarting `t3code-project-hub.service`, inspect `~/.t3/userdata/project-hub/projects/`:

- **If NO valid `.import-state-*.json` exists** (only leftover `.import-state-*.json.tmp` file(s) and/or `.import-staging-*` directories exist):
  - The process died **before** any live directory was moved (`targetDir` was never renamed and SQLite did not commit).
  - Delete **only** the leftover `.import-state-*.json.tmp` file(s) and `.import-staging-*` directory/directories, and leave the original project directory (`targetDir`) untouched.
- **If a valid `.import-state-*.json` marker exists**, query SQLite read-only:

```sh
sqlite3 -readonly ~/.t3/userdata/project-hub/project-hub.sqlite \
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

Because `~/.t3/userdata/statev2.sqlite`, `environment-id`, and `secrets/` are never altered by Project Hub, and every build is deployed into its own self-contained immutable directory under `~/.t3/fork-releases/` (with its own `dist/` and isolated production `node_modules/`, never symlinking back into `~/t3code`):

1. **Upgrade (single guarded block — offline consistent backup + self-contained immutable release staging):**
   - Run the entire upgrade flow in **one** `set -euo pipefail` block (stop `t3code-project-hub.service` → consistent offline backup of `userdata/project-hub` → pull/build in `~/t3code` → deploy a self-contained copy into a new `~/.t3/fork-releases/<commit-sha>-<timestamp>/` directory → atomic `ln -sfn` flip of `~/.t3/fork-releases/current` → start `t3code-project-hub.service`).
   - If `git`, `vp i`, `vp run --filter t3 build`, or `pnpm --filter t3 deploy --prod` fails at any step, the script exits immediately without touching `~/.t3/fork-releases/current` or restarting the service on a wiped `apps/server/dist` — and because every previous release has its own self-contained `node_modules/`, rolling back or restarting the previous immutable release works even after `vp i` updated `~/t3code/node_modules`:
     ```bash
     set -euo pipefail

     UNIT="t3code-project-hub.service"
     REPO_DIR="$HOME/t3code"
     RELEASE_ROOT="$HOME/.t3/fork-releases"
     BACKUP_DIR="$HOME/.t3/userdata/project-hub.bak-$(date +%Y%m%d%H%M%S)"
     STAGE_DIR=""
     trap 'if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR"; fi' EXIT

     # 1. Stop the fork service first so SQLite (including WAL/SHM) and projects/ are backed up consistently
     systemctl --user stop "$UNIT"
     if [ -d "$HOME/.t3/userdata/project-hub" ]; then
       cp -a "$HOME/.t3/userdata/project-hub" "$BACKUP_DIR"
     fi

     # 2. Fetch, install, and build the new fork revision in ~/t3code (never mutates existing release dirs)
     cd "$REPO_DIR"
     git fetch fork
     git checkout -B feat/project-hub fork/feat/project-hub
     . "$HOME/.config/vite-plus/env"
     vp i
     vp run --filter t3 build

     # 3. Deploy the fresh build + isolated production node_modules/ into a new immutable release directory
     COMMIT_SHA="$(git rev-parse --short=12 HEAD)"
     RELEASE_ID="${COMMIT_SHA}-$(date +%Y%m%d%H%M%S)"
     RELEASE_DIR="$RELEASE_ROOT/$RELEASE_ID"
     STAGE_DIR="$RELEASE_ROOT/.stage-${RELEASE_ID}-$$"

     mkdir -p "$RELEASE_ROOT" "$STAGE_DIR"
     pnpm --filter t3 deploy --prod "$STAGE_DIR"
     test -f "$STAGE_DIR/dist/bin.mjs"
     test -f "$STAGE_DIR/dist/client/index.html"
     test -d "$STAGE_DIR/node_modules"

     mv "$STAGE_DIR" "$RELEASE_DIR"
     STAGE_DIR=""

     # 4. Atomically flip current and start the service only after the new release is completely staged
     ln -sfn "$RELEASE_DIR" "$RELEASE_ROOT/current"
     systemctl --user start "$UNIT"
     echo "Upgraded active fork release to: $(readlink -f "$RELEASE_ROOT/current")"
     ```
2. **Rollback:** stop `t3code-project-hub.service`, atomically repoint `~/.t3/fork-releases/current` to a previous self-contained immutable release directory (`ls -1 ~/.t3/fork-releases` then `ln -sfn "$HOME/.t3/fork-releases/<PREVIOUS_RELEASE_ID>" "$HOME/.t3/fork-releases/current"`), restore `"$BACKUP_DIR"` if needed, and start `t3code-project-hub.service`. Same-host upgrades and rollbacks preserve the Devbox's `environment-id`, Tailscale/T3 Connect pairing, and `t3code-peer-link` sessions with zero re-pairing. (Note: migrating _initially_ from laptop to a newly provisioned Devbox pairs your Mac/iPhone clients to the new Devbox environment identity once via `t3 pair`.)

## 5. Laptop-closed continuity verification

1. Pair Mac (web/desktop) and iPhone (TestFlight) to the devbox over Tailscale or T3 Connect (`node ~/.t3/fork-releases/current/dist/bin.mjs pair` on the devbox if this is the initial cutover).
2. Confirm the devbox project advertises Project Hub and shows the migrated Memory files, Artifacts, Board tasks (with previously claimed Mac tasks reset to `ready`), Timers (preserving enabled/disabled state), Outbox messages, and queued Inbox events.
3. Create the Devbox Coordinator thread from web/desktop (or mobile once T-201 merges).
4. Put the Mac to sleep (close the lid) while keeping iPhone on cellular/Tailscale.
5. From iPhone, confirm the devbox environment stays reachable, inspect threads/Coordinator activity (and full mobile Project Hub controls once T-201 merges), and verify scheduled timers and outbox notifications continue running on the devbox while the Mac is asleep.
