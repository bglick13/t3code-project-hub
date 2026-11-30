# Devbox-hosted Project Hub daemon and migration

Run Project Hub (Coordinator thread, Event Inbox, Timers, Outbox, Memory, Board, and Artifacts) persistently on a remote Linux devbox so the Mac browser and the iPhone (TestFlight) stay connected and in control even when the laptop is closed.

The devbox server hosts the Coordinator and every Hub on it, including the agents that may be running this runbook. Never stop or restart it casually. The only restart path is the detached `upgrade` in [Section 3](#3-upgrade-and-roll-back), and it needs the owner's go-ahead.

## Architecture and state isolation

- Fork servers (built from the fork trunk `fork/main`, which includes T-206) share `~/.t3/userdata/{environment-id,statev2.sqlite,secrets}` with upstream T3 Code without modifying `Migrations.ts`.
- Project Hub state lives exclusively under `~/.t3/userdata/project-hub/` (`project-hub.sqlite` + `projects/<projectId>/{memory,artifacts}`).
- `t3 project-hub list` and `t3 project-hub export` open `project-hub.sqlite` strictly read-only and never touch unrelated directories or sweep attachments. The one exception is `export --handoff <environment>`, which disables the source Hub and records where it moved. It refuses to run while a server owns that state dir, and holds the server's lock until it finishes.
- `t3 project-hub export` and `t3 project-hub import` transfer only Project Hub state (never `statev2.sqlite`, `secrets`, `settings.json`, or `environment-id`). `bundleSha256` covers `{ formatVersion, exportedAt, sourceProjectId, payload }` for integrity verification (detecting corruption or tampering; it is not a cryptographic signature).
- Each release is a self-contained, immutable directory `~/.t3/fork-releases/<sha12>-<timestamp>/` (`dist/` plus its own production `node_modules/` from `pnpm deploy --prod`). The service runs whatever `~/.t3/fork-releases/current` points to when it starts, so rebuilding never touches a running or rollback release.

All commands below use the vite-plus Node runtime the repo's `engines` pins. systemd's `PATH` would otherwise pick another `node`:

```sh
NODE="$HOME/.local/share/vite-plus/js_runtime/node/26.13.1/bin/node"
```

## 1. One-time setup

### Build checkout

Releases are built in a dedicated linked worktree, never in the project workspace `~/t3code` (other work happens there, and the build detaches `HEAD`). Create it once:

```sh
git -C ~/t3code fetch fork
git -C ~/t3code worktree add --detach ~/t3code-release fork/main
```

`devbox-release.sh stage` refuses a main checkout and any checkout with local changes. It copies `.env` from the main checkout so T3 Connect relay identifiers are embedded.

### Release tool

Every upgrade, recovery, and prune runs one stable copy of the script, `~/.t3/fork-releases/bin/devbox-release.sh`, whichever release is serving. Install it once. After that, each `stage` refreshes it with the copy it just built:

```sh
~/t3code-release/scripts/projectHub/devbox-release.sh install-tool
T=~/.t3/fork-releases/bin/devbox-release.sh   # used below
```

The tool is replaced atomically, so a run in progress keeps its own copy. `install-tool` and `stage` take the same lock as `upgrade` and `prune` (and refuse while it is held). They refuse a script with no `STATE_FORMAT`, one older than format 2, or one with no `TOOL_REVISION`, and never replace the tool with an older format. They replace the tool only with a strictly higher `TOOL_REVISION`; identical bytes are a no-op, and anything else is refused. So `stage --ref <old commit>` builds that release but leaves the tool alone. This protection is only as good as the revision number: bump `TOOL_REVISION` in every change to the script, or `stage` refuses to install it. The tool also refuses `pending-upgrade` or `last-known-good` written by a newer format. Never run a `devbox-release.sh` from inside a release directory, or the prototype `hub-upgrade.sh`. Older copies ignore the lock and the marker.

### systemd unit

Enable lingering once so the user manager keeps running with no SSH session open:

```sh
sudo loginctl enable-linger "$USER"
```

`~/.config/systemd/user/t3code-project-hub.service`, as deployed:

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
# T3CODE_LAN=true with no explicit host binds 0.0.0.0 with privateNetworkOnly=true.
# Passing --host (even 0.0.0.0) turns privateNetworkOnly off.
Environment=T3CODE_LAN=true
Environment=NODE_ENV=production
# Deliberately NOT set: T3_BOOT_SERVICE_UNIT (it enables upstream's self-install/update paths).
ExecStart=%h/.local/share/vite-plus/js_runtime/node/26.13.1/bin/node %h/.t3/fork-releases/current/dist/bin.mjs serve --no-browser --lan --port 3773 --base-dir %h/.t3
KillMode=mixed
TimeoutStopSec=90
OOMPolicy=continue
Restart=always
RestartSec=5
CPUWeight=1000
IOWeight=1000
MemoryLow=1536M
OOMScoreAdjust=100
ManagedOOMPreference=avoid
StandardOutput=journal
StandardError=journal
SyslogIdentifier=t3code-project-hub

[Install]
WantedBy=default.target
```

Only one server can own `~/.t3/userdata`: both this unit and upstream's `t3code.service` bind `:3773` and take the exclusive `server-owner.sqlite` lock. Disable `t3code.service` before enabling this one, then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now t3code-project-hub.service
journalctl --user -u t3code-project-hub.service -f
```

### Resolved-release drop-in

The unit's `ExecStart` names `current/dist/bin.mjs`, so the running process's command line can't tell you which release it loaded: `current` may have moved since. `upgrade --detached` and `recover` therefore install a drop-in, `~/.config/systemd/user/t3code-project-hub.service.d/10-resolved-release.conf`. It replaces `ExecStart` with the same command, except that `current` is resolved when systemd starts the server. `/proc/<MainPID>/cmdline` then names the real release directory. The script writes the drop-in only when its content differs, and runs `systemctl --user daemon-reload` when it wrote it or systemd reports a stale copy. Print the exact content with `"$T" print-dropin`.

To see which release is serving: `tr '\0' ' ' </proc/"$(systemctl --user show -p MainPID --value t3code-project-hub.service)"/cmdline`.

To remove it, run `rm ~/.config/systemd/user/t3code-project-hub.service.d/10-resolved-release.conf && systemctl --user daemon-reload`. The next start uses the unit's own `ExecStart` again. Without the drop-in, `upgrade` and `recover` can't verify the serving release, so they never report success. The next detached run reinstalls it.

Do not use `t3 service install` or `t3 up` for a fork build. They install and pin a published upstream release under `~/.t3/runtime/versions/` instead of running `~/.t3/fork-releases/current`.

### Client paths

Keep both paths configured. The unit listens on `:3773` in LAN mode, which includes loopback, and upgrades keep it there, so neither path needs re-pairing.

- **Tailscale Serve** carries Project Hub work today: the Mac's browser and the personal iOS TestFlight build (cloud config off). It is a permanent, tailnet-only mapping `https://<devbox>.<tailnet>.ts.net/` → `http://127.0.0.1:3773`. Allow your user to manage Serve once with `sudo tailscale set --operator="$USER"`. The first `pair --tailscale` (see [Section 5](#5-clients)) then creates the mapping, and it persists across restarts. Leave it in place. Remove it only when retiring the devbox: `tailscale serve --https=443 --set-path=/ off`.
- **T3 Connect** stays enabled and reachable. The future B3 desktop app connects through it. The Nightly desktop app can reach the devbox this way too, but it renders its own upstream bundle, which has no Project Hub UI. Authorize once with `"$NODE" ~/.t3/fork-releases/current/dist/bin.mjs connect link --base-dir ~/.t3`. Inspect with `connect status --base-dir ~/.t3`.

## 2. Stage a release

`scripts/projectHub/devbox-release.sh` holds the whole procedure. Stage while the server keeps running:

```sh
~/t3code-release/scripts/projectHub/devbox-release.sh stage
```

`stage` fetches `fork`, detaches `~/t3code-release` at `fork/main` (`--ref` to override), runs `vp i` and `vp run --filter t3 build`, and deploys with `pnpm --filter t3 deploy --prod` into `~/.t3/fork-releases/.stage-*`. It then checks for `dist/bin.mjs`, `dist/client/index.html`, and `node_modules/`, and smoke-tests the release on a throwaway `HOME` and loopback port 3799 (`HUB_SMOKE_PORT`). Only then does it move the release into place. It ends by installing the checked-out script as the [release tool](#release-tool) and printing the upgrade command.

## 3. Upgrade and roll back

Upgrade only when no Coordinator turn or worker is in flight, and only with the owner's go-ahead. The restart kills every process the server spawned, including agent shells, so the upgrade has to run in its own transient systemd unit:

```sh
R=~/.t3/fork-releases/<sha12>-<timestamp>
"$T" upgrade "$R"   # preflight only; prints the exact command below
systemd-run --user --collect --unit=hub-upgrade-$(date +%s) --on-active=30s \
  /bin/bash "$T" upgrade --detached "$R"
tail -f ~/.t3/fork-releases/last-upgrade.status
```

The detached upgrade:

1. Refuses unless its own cgroup is a `hub-upgrade-*.service` unit. An inherited `INVOCATION_ID` is not enough, because agent shells have one too.
2. Takes `~/.t3/fork-releases/.lock`, the same lock `prune` uses, and holds it until it finishes. It refuses if an earlier upgrade left a `pending-upgrade` marker (see [Interrupted upgrade](#interrupted-upgrade)).
3. Refuses unless the new release is complete and `current` resolves to a complete release, which is the rollback target. Complete means a real directory directly under `~/.t3/fork-releases` whose `dist/bin.mjs` is a regular file inside it, not a symlink. `stage` and `recover` apply the same check, and the upgrade repeats it just before each flip of `current`, forward or back. Installs or refreshes the [resolved-release drop-in](#resolved-release-drop-in) and stops, changing nothing, if that fails.
4. Backs up to `~/.t3/fork-releases/backups/project-hub-<timestamp>/`. The SQLite file is an online backup through a read-only connection (`sqlite3 -readonly … ".backup …"`), so it is a consistent snapshot. `projects/` (memory files and artifact blobs) is a plain `cp -a` of live files taken afterwards, so it is best-effort: a write during the copy can leave it torn or newer than the snapshot.
5. Writes `last-known-good` (the old release) and `pending-upgrade` (old, new, phase), then flips `current`.
6. Runs `systemctl --user reset-failed` and restarts the unit. It accepts the new release only if all of these hold: the restart succeeded; the unit is active in a new invocation (a different `MainPID` or start time); the `:3773` listener is that `MainPID`; HTTP returns 200; and that process's `dist/bin.mjs` argument, recorded when it was launched, names a release directory directly and resolves to the new release's `dist/bin.mjs`. An argument that still names `current/` (no drop-in loaded) counts as an unknown release and fails the check. Resolving the argument at check time gives the file Node loaded only because releases are never modified after staging and a complete release's entry point is not a symlink; the check does not detect a release edited in place. A different listener is logged with its PID and command line whatever state the unit is in, and is never signalled (see [Known hazards](#known-hazards)). If the unit fails, for example a crash loop hitting its start limit, the wait ends early.
7. Removes `pending-upgrade`, then checks the Tailscale Serve URL and T3 Connect reachability. It logs a `WARN` if either fails.
8. On any failure after the flip, including `TERM`, `INT`, or a failed command, it points `current` back at the old release, then runs `reset-failed` and restarts. It logs `ROLLED BACK ok` only after the same checks, including the launch-time release, pass against the old release. If the old release is no longer complete, or relinking `current` fails, it restarts nothing and logs `ROLLBACK FAILED`. If the old release does not pass the checks, it logs `ROLLBACK UNHEALTHY`. Either way it keeps `pending-upgrade` and logs the `recover` command.

### Interrupted upgrade

`SIGKILL`, `systemctl --user stop hub-upgrade-*` past its timeout, or losing the host can stop the upgrade before it rolls back. So can a rollback that logged `ROLLBACK FAILED` or `ROLLBACK UNHEALTHY`. After a reboot the unit starts whatever `current` points to, which may not match the release that is serving. The next `upgrade` or `prune` finds `pending-upgrade`, refuses, and prints the `recover` command. With the owner's go-ahead, run it detached like an upgrade:

```sh
systemd-run --user --collect --unit=hub-upgrade-$(date +%s) --on-active=30s /bin/bash "$T" recover
tail -f ~/.t3/fork-releases/last-upgrade.status
```

`recover` refuses outside a `hub-upgrade-*` unit. It installs or refreshes the drop-in, points `current` at the marker's `old`, then runs `reset-failed` and restarts. It clears the marker only after the checks in step 6 pass against `old`, so the restarted process must have been launched from `old`. Then it logs `RECOVERED ok`. If it fails, the marker stays. Fix the cause it logs, then run it again. Never delete `pending-upgrade` by hand: while it exists, `prune` keeps both sides of the upgrade, whichever one is serving.

### Rolling back later, and schema changes

To roll back by hand later, run the same `"$T" upgrade` against an earlier release. This only works while that release understands the live Hub DB schema. A release built before a Hub DB schema bump is not a safe target: it opens the newer DB without complaint but does not know its newer tables and columns.

To cross a schema bump, restore the backup taken by the upgrade that introduced it. Writes made since that backup are lost. From an SSH shell:

```sh
B=~/.t3/fork-releases/backups/project-hub-<timestamp>
D=~/.t3/userdata/project-hub
OUT="$D.replaced-$(date +%Y%m%d%H%M%S)"
systemctl --user stop t3code-project-hub.service
ln -sfn <release from before the bump> ~/.t3/fork-releases/current
mkdir "$OUT" && mv "$D"/project-hub.sqlite* "$OUT"/   # the DB with its -wal/-shm
cp -a "$D/projects" "$OUT/projects"
cp "$B/project-hub.sqlite" "$D/project-hub.sqlite"
rsync -a --delete "$B/projects/" "$D/projects/"   # best-effort copy, see step 4 above
systemctl --user reset-failed t3code-project-hub.service
systemctl --user start t3code-project-hub.service
```

Then check that memory files and artifacts match the restored DB. `project-hub export` (read-only) fails loudly on any mismatch: `"$NODE" ~/.t3/fork-releases/current/dist/bin.mjs project-hub export <projectId> /tmp/hub-check.json --base-dir ~/.t3`. Fix any file it names from the backup or from the replaced directory, then delete `/tmp/hub-check.json`.

## 4. Prune old releases

```sh
"$T" prune --keep 2
```

`prune` always keeps the release `current` points to and the one named in `last-known-good`, plus the `--keep` newest others by mtime (default 2, minimum 1). It takes the same lock as `upgrade`, and refuses while a `pending-upgrade` marker exists, so it never races an upgrade or removes either side of one. Never delete release directories by hand. The running server lazy-loads modules from its release, so deleting the live release breaks it on the next import and makes a crash unrecoverable. Backups under `backups/` are not pruned.

## 5. Clients

The happy path, matching [Client paths](#client-paths):

- **Mac, Project Hub work:** a browser at `https://<devbox>.<tailnet>.ts.net/` over Tailscale Serve. This serves the fork's web UI, which includes Project Hub.
- **iPhone:** the personal TestFlight build over Tailscale Serve.
- **Mac, desktop app:** T3 Connect. The Nightly desktop app renders its own upstream bundle with no Project Hub UI, so use it only for non-Hub work. The future B3 desktop app will use this path for Hub work.
- **Avoid** adding the devbox to Nightly as an SSH environment (see [Known hazards](#known-hazards)).

Pair a new browser or device with a short-lived link through the tailnet URL:

```sh
"$NODE" ~/.t3/fork-releases/current/dist/bin.mjs pair --base-dir ~/.t3 --tailscale --ttl 15m --label "<device>"
```

## Known hazards

Board #45 owns the real fix for both (adopt upstream's `t3 service` launcher from a fork release). Don't add workarounds in the meantime.

- **SSH-relaunch lock race.** If the fork server is down, for example mid-restart, a Nightly desktop with an SSH environment for the devbox launches an upstream server over SSH. That server takes the `~/.t3/userdata/server-owner.sqlite` lock and `:3773`, and the fork unit cannot start. The upgrade only reports this: the status log names the listener's PID and command line and the upgrade rolls back. It never signals that process.
- **Global upstream `t3` CLI.** `t3` on the devbox's `PATH` is upstream. `t3 up`, `t3 update`, and `t3 service install` reinstate upstream's `t3code.service`. Run fork commands through `"$NODE" ~/.t3/fork-releases/current/dist/bin.mjs`.

## 6. One-time migration from a Mac (single-active cutover)

> **Important preconditions:**
>
> 1. **Prevent split-brain:** Stop the Mac T3 Code server **before** taking the final cutover export (`--handoff` refuses to run otherwise), and take it with `--handoff` so the Mac Hub stays disabled with a "moved to" tombstone. The bundle is written only after the tombstone commits; if the export is interrupted, re-run the same command with the same destination to finish it. Re-enabling a tombstoned Hub (web, mobile, or `confirmMovedTo` on the RPC) requires confirming the destination it moved to. Export verifies every memory file and artifact blob against its SQLite snapshot SHA-256/byte size and fails loudly if the source Hub mutates mid-export.
> 2. **Destination offline during import:** The destination (Devbox) T3 Code server **must be stopped** while running `t3 project-hub import` so SQLite and staged directory swap/rollback remain consistent for process-crash recovery.

### Step A — Quiesce Mac and export bundle

On your Mac (after stopping the Mac T3 Code server so no new Coordinator turns, timers, or memory writes occur):

```sh
# 1. Discover the source projectId (opens project-hub.sqlite read-only)
node apps/server/dist/bin.mjs project-hub list --base-dir ~/.t3

# 2. Export a verified portable bundle (SHA-256 checked, no secrets or statev2.sqlite) and
#    tombstone the Mac Hub as moved to the devbox
node apps/server/dist/bin.mjs project-hub export <MAC_PROJECT_ID> /tmp/t3code-hub-bundle.json --base-dir ~/.t3 --handoff devbox

# 3. Copy the bundle to the devbox
scp /tmp/t3code-hub-bundle.json devbox:/tmp/t3code-hub-bundle.json
```

To export from a dev server instead, pick its state the way the server does. A dev server in the main checkout keeps state in `~/.t3/dev`: drop `--base-dir`, unset an inherited `T3CODE_HOME=~/.t3` (the dev runner drops it, and the CLI refuses it next to a dev URL rather than read the live `userdata`), and pass `--dev-url <its URL>` (or set `VITE_DEV_SERVER_URL`), e.g. `env -u T3CODE_HOME node apps/server/dist/bin.mjs project-hub export <PROJECT_ID> /tmp/t3code-hub-bundle.json --dev-url http://localhost:5733`. A linked worktree's dev server uses `<worktree>/.t3/userdata`: pass `--base-dir <worktree>/.t3`.

The Mac Hub now shows "This Project Hub moved to devbox" and runs no Coordinator, timers, or dreams, so only the Devbox Coordinator runs once cutover completes. `project-hub list` reports it as `moved to devbox`.

### Step B — Stop Devbox fork service, back up, and import

This is the only procedure that stops the service, and it takes down everything the devbox hosts. Run it only for the initial cutover, before the devbox hosts other Hubs.

First, on the devbox, register the destination repo (if not yet registered) or look up its existing `projectId`:

```sh
# Register a new project on the devbox (prints: "Added project <DEVBOX_PROJECT_ID> (<title>) at <path>."):
"$NODE" ~/.t3/fork-releases/current/dist/bin.mjs project add /path/to/repo --base-dir ~/.t3

# Or look up an already-registered project ID read-only from statev2.sqlite:
sqlite3 -readonly ~/.t3/userdata/statev2.sqlite \
  "SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL;"

# Or list projects that already have a Project Hub on the devbox (read-only):
"$NODE" ~/.t3/fork-releases/current/dist/bin.mjs project-hub list --base-dir ~/.t3
```

Then run the guarded cutover sequence against the fork systemd unit (`t3code-project-hub.service`). `set -euo pipefail` and `&&` chaining ensure that a failed `import` never restarts the daemon or deletes `/tmp/t3code-hub-bundle.json`:

```bash
set -euo pipefail

DEVBOX_PROJECT_ID="<DEVBOX_PROJECT_ID>"
UNIT="t3code-project-hub.service"
BIN="$HOME/.t3/fork-releases/current/dist/bin.mjs"
NODE="$HOME/.local/share/vite-plus/js_runtime/node/26.13.1/bin/node"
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
#    - To target an older server binary, run `project-hub export ... --target-schema-version <its Hub schema version>` on the source machine (for example 8, or 12 to export Outbox questions as plain notices). An older binary reports a newer bundle as a checksum mismatch.
#    - Pass `--allow-lossy-downgrade` on import only when importing a newer-schema bundle on a current server whose DB schema lacks newer columns and you explicitly accept dropping those fields.
#    Only restart the service and remove the transfer bundle if import succeeds.
"$NODE" "$BIN" project-hub import "$DEVBOX_PROJECT_ID" "$BUNDLE" --base-dir "$HOME/.t3" \
  && systemctl --user start "$UNIT" \
  && rm -f "$BUNDLE"
```

Pass `--overwrite` to `project-hub import` only when intentionally replacing an existing Project Hub on the destination project (both DB row and on-disk directory are checked). Overwriting a Hub that was handed off (for example, moving a Hub back to the Mac) keeps its tombstone and imports it disabled; add `--confirm-moved-to <environment>` naming where it moved to import it enabled. A `--handoff` bundle keeps the source's enabled flag only when imported on another environment under the same project id; under another project id, or back on the source environment, it imports disabled with the same tombstone and confirmation rule.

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

## 7. Laptop-closed continuity check

1. Connect the Mac (browser) and iPhone (TestFlight) to the devbox (see [Section 5](#5-clients)).
2. Confirm the devbox project shows Project Hub with its Memory files, Artifacts, Board tasks, Timers, Outbox messages, and queued Inbox events.
3. Close the Mac's lid and keep the iPhone on cellular with Tailscale.
4. From the iPhone, confirm the devbox stays reachable, the Coordinator keeps working, and timers and Outbox notifications keep firing.
