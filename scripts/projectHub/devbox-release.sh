#!/usr/bin/env bash
# Build, upgrade, and prune devbox fork releases for t3code-project-hub.service.
# Runbook: docs/operations/06_devbox-project-hub.md
#
#   devbox-release.sh stage [--checkout DIR] [--ref REF]
#   devbox-release.sh upgrade <release>             # validates, prints the detached command
#   devbox-release.sh upgrade --detached <release>  # what systemd-run executes
#   devbox-release.sh prune [--keep N]
#
# Everything derives from $HOME; HUB_* variables exist for tests and unusual hosts.
set -euo pipefail

RELEASE_ROOT="$HOME/.t3/fork-releases"
T3_HOME="$HOME/.t3"
NODE="${HUB_NODE:-$HOME/.local/share/vite-plus/js_runtime/node/26.13.1/bin/node}"
VP_BIN="$HOME/.local/share/vite-plus/bin"
UNIT="${HUB_UNIT:-t3code-project-hub.service}"
PORT="${HUB_PORT:-3773}"
SMOKE_PORT="${HUB_SMOKE_PORT:-3799}"
REMOTE="${HUB_REMOTE:-fork}"
HEALTH_TRIES="${HUB_HEALTH_TRIES:-60}"
HEALTH_INTERVAL="${HUB_HEALTH_INTERVAL:-1}"
STATUS="$RELEASE_ROOT/last-upgrade.status"
STAGE_DIR=""
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
RELEASE_NAME_RE='^[0-9a-f]{12}-[0-9]{14}$'

die() {
  echo "devbox-release: $*" >&2
  exit 1
}

[ -x "$NODE" ] || die "pinned Node runtime not found at $NODE (install it with vite-plus)"
PATH="$(dirname "$NODE"):$VP_BIN:$PATH"

listener_pid() {
  ss -H -ltnp "sport = :$1" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true
}

http_ok() {
  curl -sf -o /dev/null --max-time "${2:-5}" "$1"
}

release_complete() {
  [ -f "$1/dist/bin.mjs" ] && [ -f "$1/dist/client/index.html" ] && [ -d "$1/node_modules" ]
}

# Serve the release from a throwaway HOME on a spare loopback port and wait for HTTP 200.
smoke_test() {
  local dir="$1" home pid i ok=1
  [ -z "$(listener_pid "$SMOKE_PORT")" ] || die "smoke port $SMOKE_PORT is already in use (set HUB_SMOKE_PORT)"
  home="$(mktemp -d "${TMPDIR:-/tmp}/hub-smoke.XXXXXX")"
  env -i HOME="$home" PATH="$PATH" NODE_ENV=production T3CODE_NO_BROWSER=true \
    "$NODE" "$dir/dist/bin.mjs" serve --no-browser --host 127.0.0.1 --port "$SMOKE_PORT" \
    --base-dir "$home/.t3" >"$home/smoke.log" 2>&1 &
  pid=$!
  for ((i = 1; i <= HEALTH_TRIES; i++)); do
    sleep "$HEALTH_INTERVAL"
    kill -0 "$pid" 2>/dev/null || break
    if http_ok "http://127.0.0.1:$SMOKE_PORT/"; then
      ok=0
      break
    fi
  done
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  if [ "$ok" -ne 0 ]; then
    tail -n 40 "$home/smoke.log" >&2 || true
    rm -rf "$home"
    die "smoke test failed for $dir"
  fi
  rm -rf "$home"
  echo "smoke test ok (port $SMOKE_PORT)"
}

print_upgrade_command() {
  echo "When nothing is in flight and Ben has OK'd the restart, run:"
  echo "  systemd-run --user --collect --unit=hub-upgrade-$(date +%s) --on-active=30s /bin/bash $1 upgrade --detached $2"
  echo "Then follow: tail -f $STATUS"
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
  [ -d "$checkout" ] || die "build checkout $checkout is missing; create it once with: git -C ~/t3code worktree add --detach $checkout"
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
  STAGE_DIR="$RELEASE_ROOT/.stage-$release_id"
  mkdir -p "$RELEASE_ROOT"
  trap 'rm -rf "$STAGE_DIR"' EXIT
  (cd "$checkout" && pnpm --filter t3 deploy --prod "$STAGE_DIR")
  release_complete "$STAGE_DIR" || die "deploy output incomplete in $STAGE_DIR"
  # The upgrade runs from the release's own copy so later checkouts can't change it mid-flight.
  cp "$SELF" "$STAGE_DIR/devbox-release.sh"
  smoke_test "$STAGE_DIR"
  mv "$STAGE_DIR" "$release_dir"
  trap - EXIT
  echo "staged $release_dir"
  print_upgrade_command "$release_dir/devbox-release.sh" "$release_dir"
}

log() {
  echo "$(date -u +%FT%TZ) $*" | tee -a "$STATUS"
}

# Healthy means: unit active, the :PORT listener is the unit's MainPID, and HTTP 200.
# A different listener is reported and left alone (see the SSH-relaunch hazard in the runbook).
health() {
  local i active main listener warned=""
  for ((i = 1; i <= HEALTH_TRIES; i++)); do
    sleep "$HEALTH_INTERVAL"
    active="$(systemctl --user show -p ActiveState --value "$UNIT" 2>/dev/null || true)"
    [ "$active" = active ] || continue
    main="$(systemctl --user show -p MainPID --value "$UNIT" 2>/dev/null || true)"
    listener="$(listener_pid "$PORT")"
    [ -n "$listener" ] || continue
    if [ "$listener" != "$main" ]; then
      if [ "$warned" != "$listener" ]; then
        log "WARN port $PORT is held by pid $listener ($(tr '\0' ' ' 2>/dev/null <"/proc/$listener/cmdline" || echo '?')), not $UNIT MainPID $main; not killing it"
        warned="$listener"
      fi
      continue
    fi
    http_ok "http://127.0.0.1:$PORT/" || continue
    log "healthy MainPID=$main after $i checks"
    return 0
  done
  return 1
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

cmd_upgrade() {
  local detached=0
  if [ "${1:-}" = "--detached" ]; then
    detached=1
    shift
  fi
  [ $# -eq 1 ] || die "usage: upgrade [--detached] <release>"
  local new old
  case "$1" in
    /*) new="$1" ;;
    *) new="$RELEASE_ROOT/$1" ;;
  esac
  new="$(readlink -f "$new" || true)"
  [ -n "$new" ] && [ "$(dirname "$new")" = "$(readlink -f "$RELEASE_ROOT")" ] || die "release must be a directory directly under $RELEASE_ROOT: $1"
  release_complete "$new" || die "release incomplete: $new"
  old="$(readlink -f "$RELEASE_ROOT/current" || true)"
  [ -n "$old" ] && release_complete "$old" || die "rollback target missing: current -> ${old:-?} (never delete the live release)"
  [ "$old" != "$new" ] || die "$new is already current"

  if [ "$detached" -eq 0 ]; then
    echo "preflight ok: $old -> $new"
    if [ -f "$new/devbox-release.sh" ]; then
      print_upgrade_command "$new/devbox-release.sh" "$new"
    else
      print_upgrade_command "$SELF" "$new"
    fi
    return 0
  fi
  # The restart kills every shell the server spawned, so only a systemd unit may run this.
  [ -n "${INVOCATION_ID:-}" ] || die "--detached must run under systemd-run (it outlives the server it restarts)"

  : >"$STATUS"
  log "start old=$old new=$new"
  local backup
  backup="$RELEASE_ROOT/backups/project-hub-$(date +%Y%m%d%H%M%S)"
  mkdir -p "$backup"
  # Online backup via a read-only connection; never writes to the live DB or ~/.t3/userdata.
  if ! sqlite3 -readonly "$T3_HOME/userdata/project-hub/project-hub.sqlite" ".backup '$backup/project-hub.sqlite'"; then
    log "FAIL backup"
    exit 1
  fi
  if [ -d "$T3_HOME/userdata/project-hub/projects" ]; then
    cp -a "$T3_HOME/userdata/project-hub/projects" "$backup/projects" || {
      log "FAIL backup of projects/"
      exit 1
    }
  fi
  log "backup ok $backup"

  ln -sfn "$new" "$RELEASE_ROOT/current"
  systemctl --user restart "$UNIT" || log "WARN restart exited $?"
  if health; then
    check_client_paths
    log "DONE current=$(readlink -f "$RELEASE_ROOT/current")"
    exit 0
  fi

  log "FAIL new release unhealthy; rolling back to $old"
  ln -sfn "$old" "$RELEASE_ROOT/current"
  systemctl --user restart "$UNIT" || log "WARN restart exited $?"
  if health; then
    log "ROLLED BACK ok (Hub DB may be at a newer schema; backup at $backup)"
  else
    log "ROLLBACK UNHEALTHY: manual attention needed (backup at $backup)"
  fi
  exit 1
}

release_names_newest_first() {
  local dir name
  for dir in "$1"/*/; do
    name="$(basename "$dir")"
    if [[ "$name" =~ $RELEASE_NAME_RE ]]; then echo "${name#*-} $name"; fi
  done | sort -r | cut -d' ' -f2
}

cmd_prune() {
  local keep=2
  while [ $# -gt 0 ]; do
    case "$1" in
      --keep) keep="${2:?--keep needs a number}"; shift 2 ;;
      *) die "unknown prune argument: $1" ;;
    esac
  done
  [[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "--keep must be at least 1 so a rollback target survives"
  local root current
  root="$(readlink -f "$RELEASE_ROOT")"
  current="$(readlink -f "$root/current" || true)"
  [ -n "$current" ] && [ -d "$current" ] || die "current does not resolve to a release; refusing to prune"

  local name kept=0
  # Newest first by the timestamp suffix; the live release never counts and is never removed.
  while read -r name; do
    [ "$root/$name" != "$current" ] || continue
    if [ "$kept" -lt "$keep" ]; then
      kept=$((kept + 1))
      echo "keep $name"
    else
      echo "remove $name"
      rm -rf "${root:?}/$name"
    fi
  done < <(release_names_newest_first "$root")
  echo "current $(basename "$current")"
}

main() {
  case "${1:-}" in
    stage) shift; cmd_stage "$@" ;;
    upgrade) shift; cmd_upgrade "$@" ;;
    prune) shift; cmd_prune "$@" ;;
    *) die "usage: $(basename "$0") stage [--checkout DIR] [--ref REF] | upgrade [--detached] <release> | prune [--keep N]" ;;
  esac
}

# One line, so bash has parsed everything before `stage` checks out a new copy of this file.
main "$@"; exit
