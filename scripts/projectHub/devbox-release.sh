#!/usr/bin/env bash
# Build, upgrade, and prune devbox fork releases for t3code-project-hub.service.
# Runbook: docs/operations/06_devbox-project-hub.md
#
# Always run the installed copy, ~/.t3/fork-releases/bin/devbox-release.sh, never one inside a
# release directory: `stage` and `install-tool` keep it at the newest script.
#
#   devbox-release.sh stage [--checkout DIR] [--ref REF]
#   devbox-release.sh install-tool                  # installs this copy at the stable path
#   devbox-release.sh upgrade <release>             # validates, prints the detached command
#   devbox-release.sh upgrade --detached <release>  # what systemd-run executes
#   devbox-release.sh recover                       # detached only; finishes a dead upgrade
#   devbox-release.sh prune [--keep N]
#   devbox-release.sh print-dropin                  # the systemd drop-in upgrade and recover install
#
# Everything derives from $HOME; HUB_* variables exist for tests and unusual hosts.
set -euo pipefail

# Bump when pending-upgrade or last-known-good change meaning; older copies refuse newer state.
STATE_FORMAT=2
# The oldest script install-tool accepts: earlier ones lack the lock and the pending marker.
MIN_TOOL_FORMAT=2
# Bump on every behavior change. install-tool only replaces the tool with a higher revision.
# shellcheck disable=SC2034 # install_tool reads it from the script file
TOOL_REVISION=1

RELEASE_ROOT="$HOME/.t3/fork-releases"
T3_HOME="$HOME/.t3"
NODE_REL=".local/share/vite-plus/js_runtime/node/26.13.1/bin/node"
NODE="${HUB_NODE:-$HOME/$NODE_REL}"
VP_BIN="$HOME/.local/share/vite-plus/bin"
UNIT="${HUB_UNIT:-t3code-project-hub.service}"
PORT="${HUB_PORT:-3773}"
SMOKE_PORT="${HUB_SMOKE_PORT:-3799}"
REMOTE="${HUB_REMOTE:-fork}"
# Polls until healthy; a unit that fails (crash loop, start limit) ends the wait early.
HEALTH_TRIES="${HUB_HEALTH_TRIES:-60}"
HEALTH_INTERVAL="${HUB_HEALTH_INTERVAL:-1}"
KILL_AFTER="${HUB_KILL_AFTER:-10}"
CGROUP_FILE="${HUB_CGROUP_FILE:-/proc/self/cgroup}"
PROC="${HUB_PROC:-/proc}"
STATUS="$RELEASE_ROOT/last-upgrade.status"
LOCK="$RELEASE_ROOT/.lock"
PENDING="$RELEASE_ROOT/pending-upgrade"
LAST_GOOD="$RELEASE_ROOT/last-known-good"
TOOL="$RELEASE_ROOT/bin/devbox-release.sh"
DROPIN="$HOME/.config/systemd/user/$UNIT.d/10-resolved-release.conf"
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
RELEASE_NAME_RE='^[0-9a-f]{12}-[0-9]{14}$'

die() {
  echo "devbox-release: $*" >&2
  exit 1
}

[ -x "$NODE" ] || die "pinned Node runtime not found at $NODE (install it with vite-plus)"
PATH="$(dirname "$NODE"):$VP_BIN:$PATH"

# Shell-quoted words, so printed commands survive spaces and quotes in paths.
quote() {
  local out="" arg
  for arg in "$@"; do out+="${out:+ }$(printf '%q' "$arg")"; done
  printf '%s' "$out"
}

listener_pid() {
  ss -H -ltnp "sport = :$1" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true
}

http_ok() {
  curl -sf -o /dev/null --max-time "${2:-5}" "$1"
}

# A release is a real directory directly under RELEASE_ROOT whose entry point is a regular file
# inside it. A symlinked entry point could load another release while argv names this one.
release_complete() {
  local dir entry
  dir="$(readlink -f "$1")" && [ "$(dirname "$dir")" = "$(readlink -f "$RELEASE_ROOT")" ] || return 1
  entry="$dir/dist/bin.mjs"
  [ -f "$entry" ] && [ ! -L "$entry" ] && [[ "$(readlink -f "$entry")" == "$dir"/* ]] &&
    [ -f "$dir/dist/client/index.html" ] && [ -d "$dir/node_modules" ]
}

# True while $1 exists and is not a zombie (a zombie child still answers kill -0).
running() {
  local stat
  stat="$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null)" || return 1
  [ -n "$stat" ] && [ "${stat%% *}" != Z ]
}

# TERM, then KILL after KILL_AFTER seconds. Only ever called with a PID this script spawned.
stop_child() {
  local pid="$1" i
  kill -TERM "$pid" 2>/dev/null || true
  for ((i = 0; i < KILL_AFTER * 5; i++)); do
    running "$pid" || break
    sleep 0.2
  done
  if running "$pid"; then kill -KILL "$pid" 2>/dev/null || true; fi
  wait "$pid" 2>/dev/null || true
}

SMOKE_PID=""
SMOKE_HOME=""
STAGE_DIR=""
# shellcheck disable=SC2317 # runs from the EXIT trap
cleanup_stage() {
  if [ -n "$SMOKE_PID" ]; then stop_child "$SMOKE_PID"; fi
  if [ -n "$SMOKE_HOME" ]; then rm -rf "$SMOKE_HOME"; fi
  if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR"; fi
  SMOKE_PID="" SMOKE_HOME="" STAGE_DIR=""
}

# Serve the release from a throwaway HOME on a spare loopback port and wait for HTTP 200
# from a listener owned by the child we started.
smoke_test() {
  local dir="$1" i owner ok=1
  owner="$(listener_pid "$SMOKE_PORT")"
  [ -z "$owner" ] || die "smoke port $SMOKE_PORT is already held by pid $owner (set HUB_SMOKE_PORT)"
  SMOKE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/hub-smoke.XXXXXX")"
  env -i HOME="$SMOKE_HOME" PATH="$PATH" NODE_ENV=production T3CODE_NO_BROWSER=true \
    "$NODE" "$dir/dist/bin.mjs" serve --no-browser --host 127.0.0.1 --port "$SMOKE_PORT" \
    --base-dir "$SMOKE_HOME/.t3" >"$SMOKE_HOME/smoke.log" 2>&1 &
  SMOKE_PID=$!
  for ((i = 1; i <= HEALTH_TRIES; i++)); do
    sleep "$HEALTH_INTERVAL"
    running "$SMOKE_PID" || break
    owner="$(listener_pid "$SMOKE_PORT")"
    [ -n "$owner" ] || continue
    [ "$owner" = "$SMOKE_PID" ] || {
      ok=2
      break
    }
    if http_ok "http://127.0.0.1:$SMOKE_PORT/"; then
      ok=0
      break
    fi
  done
  if [ "$ok" -ne 0 ]; then
    tail -n 40 "$SMOKE_HOME/smoke.log" >&2 || true
    [ "$ok" -ne 2 ] || die "smoke port $SMOKE_PORT is held by pid $owner, not the smoke server $SMOKE_PID"
    die "smoke test failed for $dir"
  fi
  stop_child "$SMOKE_PID"
  SMOKE_PID=""
  rm -rf "$SMOKE_HOME"
  SMOKE_HOME=""
  echo "smoke test ok (port $SMOKE_PORT)"
}

# script_var FILE NAME: the integer NAME=<n> in FILE, or 0 when absent.
script_var() {
  local f
  f="$(sed -n "s/^$2=//p" "$1" 2>/dev/null | head -1)"
  [[ "$f" =~ ^[0-9]+$ ]] && echo "$f" || echo 0
}

# Atomic (temp file + mv), so a running copy keeps its inode. Holds the upgrade/prune lock, so
# the checks and the rename can't interleave with another install. Replaces the tool only with
# a strictly higher TOOL_REVISION; identical bytes are a no-op.
install_tool() {
  local src="$1"
  mkdir -p "$(dirname "$TOOL")"
  (
    flock -n 9 || die "another upgrade, prune, or tool install holds $LOCK"
    want="$(script_var "$src" STATE_FORMAT)"
    have="$(script_var "$TOOL" STATE_FORMAT)"
    want_rev="$(script_var "$src" TOOL_REVISION)"
    have_rev="$(script_var "$TOOL" TOOL_REVISION)"
    [ "$want" -ge "$MIN_TOOL_FORMAT" ] ||
      die "refusing to install $src: state format $want (0 = none) is older than $MIN_TOOL_FORMAT"
    [ "$want_rev" -ge 1 ] || die "refusing to install $src: it has no TOOL_REVISION"
    [ "$have" -le "$want" ] || die "not replacing $TOOL (state format $have) with $src (format $want)"
    if [ -e "$TOOL" ] && cmp -s "$src" "$TOOL"; then
      echo "$TOOL is already this revision ($want_rev)"
      exit 0
    fi
    [ ! -e "$TOOL" ] || [ "$want_rev" -gt "$have_rev" ] ||
      die "not replacing $TOOL (tool revision $have_rev) with $src (revision $want_rev): a changed script needs a higher TOOL_REVISION"
    tmp="$(mktemp "$TOOL.XXXXXX")"
    if cp "$src" "$tmp" && chmod 755 "$tmp" && mv -f "$tmp" "$TOOL"; then
      echo "installed $TOOL"
    else
      rm -f "$tmp"
      exit 1
    fi
  ) 9>>"$LOCK"
}

detached_command() {
  quote systemd-run --user --collect "--unit=hub-upgrade-$(date +%s)" --on-active=30s /bin/bash "$TOOL" "$@"
}

print_upgrade_command() {
  echo "When nothing is in flight and Ben has OK'd the restart, run:"
  echo "  $(detached_command upgrade --detached "$1")"
  echo "Then follow: $(quote tail -f "$STATUS")"
}

cmd_stage() {
  local checkout="$HOME/t3code-release" ref="$REMOTE/feat/project-hub"
  while [ $# -gt 0 ]; do
    case "$1" in
      --checkout) checkout="${2:?--checkout needs a directory}"; shift 2 ;;
      --ref) ref="${2:?--ref needs a ref}"; shift 2 ;;
      *) die "unknown stage argument: $1" ;;
    esac
  done
  [ -d "$checkout" ] || die "build checkout $checkout is missing; create it once with: git -C ~/t3code worktree add --detach $(quote "$checkout")"
  checkout="$(readlink -f "$checkout")"

  local git_dir common_dir main_checkout
  git_dir="$(git -C "$checkout" rev-parse --path-format=absolute --git-dir)"
  common_dir="$(git -C "$checkout" rev-parse --path-format=absolute --git-common-dir)"
  # The main checkout is the project workspace; detaching it would clobber local work.
  [ "$git_dir" != "$common_dir" ] || die "refusing to build in the main checkout $checkout; use a dedicated linked worktree such as ~/t3code-release"
  main_checkout="$(dirname "$common_dir")"
  [ -z "$(git -C "$checkout" status --porcelain)" ] || die "build checkout $checkout has local changes; it must stay a clean build-only worktree"

  git -C "$checkout" fetch "$REMOTE"
  git -C "$checkout" checkout --detach "$ref"
  if [ -f "$main_checkout/.env" ]; then
    cp "$main_checkout/.env" "$checkout/.env"
  else
    echo "warning: $main_checkout/.env not found; T3 Connect identifiers will not be embedded" >&2
  fi

  (cd "$checkout" && vp i && vp run --filter t3 build)

  local release_id release_dir
  release_id="$(git -C "$checkout" rev-parse --short=12 HEAD)-$(date +%Y%m%d%H%M%S)"
  release_dir="$RELEASE_ROOT/$release_id"
  mkdir -p "$RELEASE_ROOT"
  trap cleanup_stage EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  STAGE_DIR="$RELEASE_ROOT/.stage-$release_id"
  (cd "$checkout" && pnpm --filter t3 deploy --prod "$STAGE_DIR")
  release_complete "$STAGE_DIR" || die "deploy output incomplete in $STAGE_DIR"
  smoke_test "$STAGE_DIR"
  mv "$STAGE_DIR" "$release_dir"
  STAGE_DIR=""
  echo "staged $release_dir"
  # The checked-out copy, not $SELF: it matches the ref just built.
  install_tool "$checkout/scripts/projectHub/devbox-release.sh" || echo "warning: $TOOL was not updated" >&2
  print_upgrade_command "$release_dir"
}

# Logging must never abort an upgrade or skip its rollback.
log() {
  local line
  line="$(date -u +%FT%TZ 2>/dev/null || true) $*"
  echo "$line" 2>/dev/null || true
  echo "$line" 2>/dev/null >>"$STATUS" || true
}

unit_prop() {
  systemctl --user show -p "$1" --value "$UNIT" 2>/dev/null || true
}

# The entry point pid $1 loaded, or "" (unknown). Its dist/bin.mjs argument must name a release
# dir directly (the drop-in resolves `current` at launch): `current/` would be re-resolved now.
# That argument is then resolved fully; release_complete forbids a symlinked entry point, so
# this is the regular file Node loaded.
serving_entry() {
  local arg dir
  arg="$(tr '\0' '\n' 2>/dev/null <"$PROC/$1/cmdline" | grep -m1 '/dist/bin\.mjs$' || true)"
  dir="${arg%/dist/bin.mjs}"
  if [ "$(dirname "$dir")" = "$(readlink -f "$RELEASE_ROOT")" ] && [[ "$(basename "$dir")" =~ $RELEASE_NAME_RE ]]; then
    readlink -f "$arg" 2>/dev/null || true
  fi
}

# Identifies one run of the unit's main process: "<MainPID> <ExecMainStartTimestampMonotonic>".
invocation() {
  echo "$(unit_prop MainPID) $(unit_prop ExecMainStartTimestampMonotonic)"
}

# Healthy means: unit active in a new invocation (MainPID or start time differs from $1),
# the :PORT listener is that MainPID, HTTP 200, and that process loaded $2/dist/bin.mjs
# (unknown counts as different). A different listener is reported and left alone, whatever
# state the unit is in (see the SSH-relaunch hazard in the runbook).
health() {
  local before="$1" expect="$2/dist/bin.mjs" i active main started listener entry warned=""
  for ((i = 1; i <= HEALTH_TRIES; i++)); do
    sleep "$HEALTH_INTERVAL"
    active="$(unit_prop ActiveState)"
    main="$(unit_prop MainPID)"
    started="$(unit_prop ExecMainStartTimestampMonotonic)"
    listener="$(listener_pid "$PORT")"
    if [ -n "$listener" ] && [ "$listener" != "$main" ] && [ "$warned" != "$listener" ]; then
      log "WARN port $PORT is held by pid $listener ($(tr '\0' ' ' 2>/dev/null <"$PROC/$listener/cmdline" || echo '?')), not $UNIT MainPID ${main:-?} (unit $active); not killing it"
      warned="$listener"
    fi
    if [ "$active" = failed ]; then
      log "unit failed (Result=$(unit_prop Result)) after $i checks"
      return 1
    fi
    [ "$active" = active ] || continue
    [ "$main $started" != "$before" ] || continue
    [ -n "$listener" ] && [ "$listener" = "$main" ] || continue
    http_ok "http://127.0.0.1:$PORT/" || continue
    entry="$(serving_entry "$main")"
    if [ "$entry" != "$expect" ]; then
      log "MainPID=$main runs ${entry:-an unknown release (no resolved release dir in its argv; is $DROPIN loaded?)}, not $expect"
      return 1
    fi
    log "healthy MainPID=$main on $2 after $i checks"
    return 0
  done
  log "not healthy after $HEALTH_TRIES checks"
  return 1
}

# reset-failed first: it clears the start limit a crash-looping release may have used up.
# $1 is the release the restarted process must run.
restart_and_check() {
  local before
  before="$(invocation)"
  systemctl --user reset-failed "$UNIT" 2>/dev/null || true
  if ! systemctl --user restart "$UNIT"; then
    log "restart of $UNIT failed"
    return 1
  fi
  health "$before" "$1"
}

# Mirrors the unit's ExecStart, but resolves `current` when systemd launches the server, so
# /proc/<MainPID>/cmdline names the release it loaded. `$$` is systemd's escape for `$`. Using
# $HOME rather than %h keeps the home path out of the quoted command.
dropin_content() {
  cat <<EOF
# Installed by devbox-release.sh (docs/operations/06_devbox-project-hub.md).
# To remove: delete this file, then run systemctl --user daemon-reload.
[Service]
ExecStart=
ExecStart=/bin/sh -c 'exec "\$\$HOME/$NODE_REL" "\$\$(readlink -f "\$\$HOME/.t3/fork-releases/current")/dist/bin.mjs" serve --no-browser --lan --port $PORT --base-dir "\$\$HOME/.t3"'
EOF
}

# Writes the drop-in only if it differs (temp file + mv). Reloads systemd if it wrote it or
# systemd still has an older copy loaded.
ensure_dropin() {
  local tmp
  mkdir -p "$(dirname "$DROPIN")" || return 1
  if ! dropin_content | cmp -s - "$DROPIN"; then
    tmp="$(mktemp "$DROPIN.XXXXXX")" || return 1
    if ! { dropin_content >"$tmp" && mv -f "$tmp" "$DROPIN"; }; then
      rm -f "$tmp"
      return 1
    fi
    log "installed $DROPIN"
  elif [ "$(unit_prop NeedDaemonReload)" != yes ]; then
    return 0
  fi
  systemctl --user daemon-reload
}

tailscale_url() {
  if [ -n "${HUB_TAILSCALE_URL:-}" ]; then
    echo "$HUB_TAILSCALE_URL"
    return
  fi
  command -v tailscale >/dev/null || return 0
  tailscale status --json 2>/dev/null | "$NODE" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const n = JSON.parse(s).Self?.DNSName?.replace(/\.$/, ""); if (n) console.log(`https://${n}/`); } catch {}
    });' || true
}

check_client_paths() {
  local url reach
  url="$(tailscale_url)"
  if [ -z "$url" ]; then
    log "WARN tailscale serve not checked (no tailnet URL)"
  elif http_ok "$url" 10; then
    log "tailscale serve ok $url"
  else
    log "WARN tailscale serve check failed $url"
  fi
  reach="$(timeout 60 "$NODE" "$RELEASE_ROOT/current/dist/bin.mjs" connect status --base-dir "$T3_HOME" --json 2>/dev/null | "$NODE" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); console.log(j.desired ? (j.reachability?.status ?? "unchecked") : "disabled"); } catch { console.log("unknown"); }
    });' || true)"
  case "$reach" in
    reachable) log "t3 connect ok" ;;
    disabled) log "t3 connect disabled" ;;
    *) log "WARN t3 connect reachability: ${reach:-unknown}" ;;
  esac
}

# One upgrade or prune at a time; held until the process exits.
take_lock() {
  mkdir -p "$RELEASE_ROOT"
  exec 9>>"$LOCK"
  flock -n 9 || die "another upgrade, prune, or tool install holds $LOCK"
}

pending_field() {
  sed -n "s/^$1=//p" "$PENDING" 2>/dev/null | head -1
}

# With the lock held: refuse state written by a newer copy of this script (no format = 1).
require_known_state() {
  local file f
  for file in "$PENDING" "$LAST_GOOD"; do
    [ -e "$file" ] || continue
    f="$(sed -n 's/^format=//p' "$file" 2>/dev/null | head -1)"
    f="${f:-1}"
    [[ "$f" =~ ^[0-9]+$ ]] && [ "$f" -le "$STATE_FORMAT" ] ||
      die "$file has state format $f, newer than this script's $STATE_FORMAT; use $TOOL (refreshed by stage and install-tool)"
  done
}

recovery_hint() {
  echo "Once the owner OKs a restart, run this. It restores old, restarts, verifies, and only then clears the marker. Never remove the marker by hand:"
  echo "  $(detached_command recover)"
}

# With the lock held, a pending file means an earlier upgrade died before it finished.
refuse_if_pending() {
  [ -e "$PENDING" ] || return 0
  {
    echo "devbox-release: an earlier upgrade did not finish (phase=$(pending_field phase), old=$(pending_field old), new=$(pending_field new))."
    echo "Its log is $STATUS."
    recovery_hint
  } >&2
  exit 1
}

write_pending() {
  printf 'old=%s\nnew=%s\nphase=%s\nformat=%s\n' "$OLD" "$NEW" "$1" "$STATE_FORMAT" >"$PENDING.tmp" &&
    mv -f "$PENDING.tmp" "$PENDING"
}

# Logs why the marker stays and how to finish; never restarts anything itself.
manual_recovery() {
  local line
  log "$1: manual recovery (backup at ${BACKUP:-?}, marker $PENDING kept)"
  while IFS= read -r line; do log "$line"; done < <(recovery_hint)
}

OLD=""
NEW=""
RESTARTED=0
BEFORE_FLIP=""
# Puts the old release back. Runs once, from failure or from a TERM/INT/ERR trap after the flip.
# The marker is cleared only once the old release is verifiably the one serving.
rollback() {
  trap - TERM INT ERR
  set +e
  log "FAIL $1; rolling back to $OLD"
  write_pending rollback
  if ! release_complete "$OLD"; then
    manual_recovery "ROLLBACK FAILED: $OLD is no longer a complete release, so nothing was relinked or restarted"
  elif ! ln -sfn "$OLD" "$RELEASE_ROOT/current"; then
    manual_recovery "ROLLBACK FAILED: could not point current back at $OLD, so nothing was restarted"
  elif [ "$RESTARTED" -eq 0 ] && [ "$(invocation)" = "$BEFORE_FLIP" ]; then
    rm -f "$PENDING"
    log "ROLLED BACK before any restart (service untouched)"
  elif [ "$RESTARTED" -eq 0 ]; then
    manual_recovery "ROLLBACK FAILED: the unit restarted by itself mid-flip"
  elif restart_and_check "$OLD"; then
    rm -f "$PENDING"
    log "ROLLED BACK ok (Hub DB may be at a newer schema; backup at $BACKUP)"
  else
    manual_recovery "ROLLBACK UNHEALTHY"
  fi
  exit 1
}

# The restart kills every process the server spawned, including agent shells that inherit
# INVOCATION_ID, so require the dedicated transient unit that detached_command names.
require_upgrade_unit() {
  local cgroup unit
  cgroup="$(cat "$CGROUP_FILE" 2>/dev/null || true)"
  unit="${cgroup##*/}"
  [[ "$unit" == hub-upgrade-*.service && "$cgroup" != *"/$UNIT"* ]] ||
    die "$1 must run in a systemd-run --unit=hub-upgrade-* service (this process is in ${unit:-an unknown cgroup})"
}

BACKUP=""
cmd_upgrade() {
  local detached=0
  if [ "${1:-}" = "--detached" ]; then
    detached=1
    shift
  fi
  [ $# -eq 1 ] || die "usage: upgrade [--detached] <release>"
  [ "$detached" -eq 0 ] || require_upgrade_unit "upgrade --detached"
  take_lock
  require_known_state
  refuse_if_pending
  case "$1" in
    /*) NEW="$1" ;;
    *) NEW="$RELEASE_ROOT/$1" ;;
  esac
  NEW="$(readlink -f "$NEW" || true)"
  [ -n "$NEW" ] && [ "$(dirname "$NEW")" = "$(readlink -f "$RELEASE_ROOT")" ] || die "release must be a directory directly under $RELEASE_ROOT: $1"
  release_complete "$NEW" || die "release incomplete: $NEW"
  OLD="$(readlink -f "$RELEASE_ROOT/current" || true)"
  [ -n "$OLD" ] && release_complete "$OLD" || die "rollback target missing: current -> ${OLD:-?} (never delete the live release)"
  [ "$OLD" != "$NEW" ] || die "$NEW is already current"

  if [ "$detached" -eq 0 ]; then
    [ -f "$TOOL" ] || die "$TOOL is missing; install it with: $(quote "$SELF") install-tool"
    echo "preflight ok: $OLD -> $NEW"
    print_upgrade_command "$NEW"
    return 0
  fi

  : >"$STATUS" || true
  log "start old=$OLD new=$NEW"
  if ! ensure_dropin; then
    log "FAIL could not install $DROPIN or reload systemd; nothing changed"
    exit 1
  fi
  BACKUP="$RELEASE_ROOT/backups/project-hub-$(date +%Y%m%d%H%M%S)"
  mkdir -p "$BACKUP"
  # Online backup via a read-only connection, written relative to the backup dir so no path
  # is spliced into the dot-command. Never writes to the live DB or ~/.t3/userdata.
  if ! (cd "$BACKUP" && sqlite3 -readonly "$T3_HOME/userdata/project-hub/project-hub.sqlite" ".backup project-hub.sqlite"); then
    log "FAIL backup"
    exit 1
  fi
  if [ -d "$T3_HOME/userdata/project-hub/projects" ]; then
    cp -a "$T3_HOME/userdata/project-hub/projects" "$BACKUP/projects" || {
      log "FAIL backup of projects/"
      exit 1
    }
  fi
  log "backup ok $BACKUP"

  if ! release_complete "$NEW" || ! release_complete "$OLD"; then
    log "FAIL $NEW or $OLD is no longer a complete release; nothing changed"
    exit 1
  fi
  # Line 1 stays the bare path, which is all older prune copies read.
  printf '%s\nformat=%s\n' "$OLD" "$STATE_FORMAT" >"$LAST_GOOD"
  write_pending flip
  BEFORE_FLIP="$(invocation)"
  set -o errtrace
  trap 'rollback "interrupted"' TERM INT
  trap 'rollback "error at line $LINENO"' ERR
  ln -sfn "$NEW" "$RELEASE_ROOT/current"
  write_pending restart
  RESTARTED=1
  if ! restart_and_check "$NEW"; then rollback "new release unhealthy"; fi

  trap - TERM INT ERR
  rm -f "$PENDING"
  log "healthy on $NEW; last-known-good stays $OLD"
  check_client_paths
  log "DONE current=$(readlink -f "$RELEASE_ROOT/current")"
  exit 0
}

# Finishes an upgrade that died: relink old, reset-failed, restart, verify, then clear the marker.
cmd_recover() {
  [ $# -eq 0 ] || die "usage: recover"
  require_upgrade_unit recover
  take_lock
  require_known_state
  [ -e "$PENDING" ] || die "no $PENDING; nothing to recover"
  OLD="$(readlink -f "$(pending_field old)" || true)"
  NEW="$(pending_field new)"
  [ -n "$OLD" ] && release_complete "$OLD" || die "recorded old release is missing or incomplete: $(pending_field old)"
  log "recover: restoring $OLD (phase=$(pending_field phase), new=$NEW)"
  write_pending recover
  if ! ensure_dropin; then
    manual_recovery "RECOVER FAILED: could not install $DROPIN or reload systemd, so nothing was restarted"
    exit 1
  fi
  if ! ln -sfn "$OLD" "$RELEASE_ROOT/current"; then
    manual_recovery "RECOVER FAILED: could not point current at $OLD, so nothing was restarted"
    exit 1
  fi
  if ! restart_and_check "$OLD"; then
    manual_recovery "RECOVER FAILED: $OLD is not verifiably serving"
    exit 1
  fi
  rm -f "$PENDING"
  log "RECOVERED ok current=$OLD"
  check_client_paths
}

cmd_prune() {
  local keep=2
  while [ $# -gt 0 ]; do
    case "$1" in
      --keep) keep="${2:?--keep needs a number}"; shift 2 ;;
      *) die "unknown prune argument: $1" ;;
    esac
  done
  [[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "--keep must be at least 1"
  take_lock
  require_known_state
  refuse_if_pending
  local root current
  root="$(readlink -f "$RELEASE_ROOT")"
  current="$(readlink -f "$root/current" || true)"
  [ -n "$current" ] && [ -d "$current" ] || die "current does not resolve to a release; refusing to prune"
  local -a protected=("$(basename "$current")")
  if [ -f "$LAST_GOOD" ]; then protected+=("$(basename "$(head -1 "$LAST_GOOD")")"); fi

  local name kept=0
  # Newest first by mtime; protected releases are always kept and don't count toward N.
  while read -r name; do
    [[ "$name" =~ $RELEASE_NAME_RE ]] || continue
    if [[ " ${protected[*]} " == *" $name "* ]]; then
      echo "keep $name (protected)"
    elif [ "$kept" -lt "$keep" ]; then
      kept=$((kept + 1))
      echo "keep $name"
    else
      echo "remove $name"
      rm -rf "${root:?}/$name"
    fi
  done < <(find "$root" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' | sort -rn | cut -d' ' -f2)
  echo "current $(basename "$current")"
}

main() {
  case "${1:-}" in
    stage) shift; cmd_stage "$@" ;;
    install-tool) install_tool "$SELF" ;;
    upgrade) shift; cmd_upgrade "$@" ;;
    recover) shift; cmd_recover "$@" ;;
    prune) shift; cmd_prune "$@" ;;
    print-dropin) dropin_content ;;
    *) die "usage: $(basename "$0") stage [--checkout DIR] [--ref REF] | install-tool | upgrade [--detached] <release> | recover | prune [--keep N] | print-dropin" ;;
  esac
}

# One line, so bash has parsed everything before `stage` checks out a new copy of this file.
main "$@"; exit
