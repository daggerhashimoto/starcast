#!/usr/bin/env bash
# Builds one commit of the Starcast v2 services and puts it live on this host.
# "deploy-vps.sh --help" lists the settings. infra/README.md describes what is where.

set -Eeuo pipefail

usage() {
  cat <<'USAGE'
Usage: deploy-vps.sh [--dry-run] [--help]

Builds a commit in a folder of its own, checks it, swaps it in, restarts the v2 services and waits for
them to answer. Only already active sellers restart. If startup fails it restores the previous release.

  --dry-run   Only say what would be done. Changes nothing, and works on any machine

Settings, all optional, from the environment:
  REPO_DIR            Git checkout to deploy from (the one that this script is in). It is only read
  REF                 Commit, tag or branch to deploy (HEAD). Changes that are not committed are not deployed
  BASE_DIR            Folder of the v2 services (/opt/starcast-directory). Builds need 1 GB free there
  APP_DIR             What the systemd units serve from (BASE_DIR/app)
  UNIT_DIR            Reviewed service unit files (/etc/systemd/system)
  RELAY_DIR           Separately installed relay sources (/opt/starcast-relay/app/ml)
  NODE_BIN_DIR        Folder with node and npm (BASE_DIR/node22/bin)
  BUILD_MEMORY_MB     Most memory that a build step may use for JavaScript (2048)
  START_TIMEOUT_SEC   Longest wait for a service to answer (60)
  READY_TIMEOUT_SEC   Longest wait for the points service to catch up with the chain (300)
  DIRECTORY_URL, POINTS_URL, WEB_URL
                      Where the services answer (http://127.0.0.1 with ports 8390, 8395 and 8392)
  PUBLIC_DIRECTORY_URL, PUBLIC_POINTS_URL, PUBLIC_WEB_URL
                      Public addresses to check too, such as https://directory.0ai.run (none)

Exit codes: 0 all is well; 1 nothing was changed, or the version before is back; 2 bad usage;
3 the new version is live, but a last check failed; 4 the version before could not be put back.
USAGE
}

DRY_RUN=
for arg in "$@"; do
  case $arg in
    --dry-run) DRY_RUN=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown argument. Try --help" >&2; exit 2 ;;
  esac
done

REPO_DIR=${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
REF=${REF:-HEAD}
BASE_DIR=${BASE_DIR:-/opt/starcast-directory}
APP_DIR=${APP_DIR:-$BASE_DIR/app}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
RELAY_DIR=${RELAY_DIR:-/opt/starcast-relay/app/ml}
NODE_BIN_DIR=${NODE_BIN_DIR:-$BASE_DIR/node22/bin}
BUILD_MEMORY_MB=${BUILD_MEMORY_MB:-2048}
START_TIMEOUT_SEC=${START_TIMEOUT_SEC:-60}
READY_TIMEOUT_SEC=${READY_TIMEOUT_SEC:-300}
DIRECTORY_URL=${DIRECTORY_URL:-http://127.0.0.1:8390}
POINTS_URL=${POINTS_URL:-http://127.0.0.1:8395}
WEB_URL=${WEB_URL:-http://127.0.0.1:8392}

# Each is built after the ones it needs.
SERVICES=(starcast-protocol starcast-directory starcast-points starcast-node)
WEB=starcast-web
# What is swapped, relative to APP_DIR. Anything else in there is left alone.
ITEMS=(packages/starcast-protocol packages/starcast-directory packages/starcast-points packages/starcast-node web-dist RELEASE.json)
UNITS=(starcast-web starcast-directory starcast-points)
SELLERS=(starcast-node-modal starcast-node-phala)

BUILD_DIR=$BASE_DIR/.build
NEXT_DIR=$APP_DIR/.next
PREVIOUS_DIR=$APP_DIR/.previous
SWAPPED=
RESTARTED_AT=0

log() { echo "$(date -u +%FT%TZ) $*"; }
die() { log "ERROR: $*" >&2; exit 1; }
# Everything that changes something goes through here.
run() {
  if [[ $DRY_RUN ]]; then echo "  + $*"; else "$@"; fi
}

# Ask only for manager metadata. Never dump command lines or the service environment.
verify_unit_sources() {
  local unit metadata field
  if [[ $DRY_RUN ]]; then
    echo "  + verify loaded unit paths, overrides and reload status against $UNIT_DIR"
    return
  fi
  for unit in "${UNITS[@]}" "${SELLERS[@]}" starcast-modal-shim starcast-phala-shim; do
    metadata=$(systemctl show "$unit.service" --all --property=LoadState --property=FragmentPath \
      --property=DropInPaths --property=NeedDaemonReload) || die "Cannot inspect $unit"
    for field in "LoadState=loaded" "FragmentPath=$UNIT_DIR/$unit.service" "DropInPaths=" "NeedDaemonReload=no"; do
      grep -Fxq "$field" <<<"$metadata" || die "Check the loaded unit path, drop-ins and daemon reload for $unit"
    done
  done
}

preflight() {
  SHA=$(git -C "$REPO_DIR" rev-parse --verify --quiet "$REF^{commit}") || die "There is no commit called $REF in $REPO_DIR"
  log "Deploying $SHA to $APP_DIR"
  [[ $DRY_RUN ]] && return
  local tool
  [[ -d $APP_DIR && -w $APP_DIR && -w $BASE_DIR ]] || die "$APP_DIR must exist and be writable. Run this as root on the host"
  [[ -x $NODE_BIN_DIR/node && -x $NODE_BIN_DIR/npm ]] || die "There is no node and npm in $NODE_BIN_DIR"
  export PATH=$NODE_BIN_DIR:$PATH
  for tool in git tar curl systemctl; do
    command -v "$tool" >/dev/null || die "$tool is not installed"
  done
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' ||
    die "Node 22.12 or newer is needed"
  verify_unit_sources
  # Held until this process ends, however it ends.
  command -v flock >/dev/null || die "flock is required for single-writer deployment"
  exec 9>"$BASE_DIR/.deploy.lock"
  flock -n 9 || die "Another deployment is running"
}

# From the commit and not from the checkout, so that COMMIT says exactly what runs.
export_source() {
  log "Exporting the source"
  run rm -rf "$BUILD_DIR"
  run mkdir -p "$BUILD_DIR"
  if [[ $DRY_RUN ]]; then
    echo "  + git -C $REPO_DIR archive $SHA packages infra ml cli | tar -x -C $BUILD_DIR"
  else
    git -C "$REPO_DIR" archive "$SHA" packages infra ml cli | tar -x -C "$BUILD_DIR"
  fi
}

in_dir() { (cd "$1" && shift && "$@"); }

build() {
  local name
  export NODE_OPTIONS="--max-old-space-size=$BUILD_MEMORY_MB"
  for name in "${SERVICES[@]}" "$WEB"; do
    log "Building $name"
    run in_dir "$BUILD_DIR/packages/$name" npm ci --no-audit --no-fund
    run in_dir "$BUILD_DIR/packages/$name" npm run build
  done
}

# The build folder is on the same disk as the live one, but still holds what only a build needs.
stage() {
  local name from to
  log "Preparing the new version beside the live one"
  run rm -rf "$NEXT_DIR"
  run mkdir -p "$NEXT_DIR/packages"
  for name in "${SERVICES[@]}"; do
    from=$BUILD_DIR/packages/$name to=$NEXT_DIR/packages/$name
    run mkdir "$to"
    run cp -R "$from/dist" "$from/package.json" "$from/package-lock.json" "$to/"
    run rm -rf "$to/dist/.test"
    # It would build the package again, without the tools for it. npm runs it for a linked package
    # even with --ignore-scripts.
    run in_dir "$to" npm pkg delete scripts.prepare
  done
  # After all of them are there, as they link to each other.
  for name in "${SERVICES[@]}"; do
    run in_dir "$NEXT_DIR/packages/$name" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  done
  run cp -R "$BUILD_DIR/packages/$WEB/dist" "$NEXT_DIR/web-dist"
}

check_staged() {
  local name
  log "Checking that the new version starts"
  for name in "${SERVICES[@]}"; do
    run in_dir "$NEXT_DIR/packages/$name" node --input-type=module -e 'await import(process.cwd() + "/dist/index.js")'
  done
  for name in starcast-directory starcast-points starcast-node; do
    if [[ $DRY_RUN ]]; then
      echo "  + node $NEXT_DIR/packages/$name/dist/cli.js --help"
    else
      node "$NEXT_DIR/packages/$name/dist/cli.js" --help >/dev/null
    fi
  done
  run test -s "$NEXT_DIR/web-dist/index.html"
  run test -d "$NEXT_DIR/web-dist/assets"
  run node "$BUILD_DIR/infra/release.mjs" record --source "$BUILD_DIR" --payload "$NEXT_DIR" --revision "$SHA" \
    --shims "$BASE_DIR" --units "$UNIT_DIR" --relay "$RELAY_DIR"
  if [[ $DRY_RUN || -e $APP_DIR/COMMIT ]]; then
    run node "$BUILD_DIR/infra/release.mjs" rollback-check --payload "$NEXT_DIR" --previous "$APP_DIR" --revision "$SHA"
  elif [[ -e $APP_DIR/packages || -e $APP_DIR/web-dist || -e $APP_DIR/RELEASE.json ]]; then
    die "Existing release lacks a revision. Restore a verified release before activation"
  fi
}

# Two renames per folder. The services have loaded their code by then, and are restarted right after.
swap_in() {
  local item
  log "Swapping the new version in"
  run rm -rf "$PREVIOUS_DIR"
  run mkdir -p "$PREVIOUS_DIR/packages" "$APP_DIR/packages"
  SWAPPED=1
  # Gone until all is in place, so that a mix of two versions never passes for one of them.
  if [[ -e $APP_DIR/COMMIT ]]; then run mv "$APP_DIR/COMMIT" "$PREVIOUS_DIR/COMMIT"; fi
  for item in "${ITEMS[@]}"; do
    if [[ -e $APP_DIR/$item ]]; then run mv "$APP_DIR/$item" "$PREVIOUS_DIR/$item"; fi
    run mv "$NEXT_DIR/$item" "$APP_DIR/$item"
  done
  run node "$BUILD_DIR/infra/release.mjs" verify --payload "$APP_DIR" --revision "$SHA"
  write_commit "$SHA"
}

write_commit() {
  if [[ $DRY_RUN ]]; then
    echo "  + write $1 to $APP_DIR/COMMIT"
  else
    echo "$1" >"$APP_DIR/COMMIT.next" || return 1
    mv "$APP_DIR/COMMIT.next" "$APP_DIR/COMMIT"
  fi
}

# Keep this set for both activation and rollback, even when a new process failed to start.
select_active_sellers() {
  local unit state
  for unit in "${SELLERS[@]}"; do
    if [[ $DRY_RUN ]]; then
      echo "  + include $unit.service in restarts and checks only when active before activation"
      continue
    fi
    state=$(systemctl show --property=ActiveState --value "$unit.service") || die "Cannot check $unit"
    case $state in
      active) UNITS+=("$unit") ;;
      inactive | failed) log "Keeping $unit stopped" ;;
      *) die "Wait for $unit to reach a stable state before rollout" ;;
    esac
  done
}

# A node may take 90 seconds to stop, and signs on to a directory that has to be up by then.
restart_all() {
  local unit
  log "Restarting the services"
  RESTARTED_AT=$(date +%s) || return 1
  for unit in "${UNITS[@]}"; do
    # The EXIT trap runs without errexit. A later successful unit cannot erase an earlier failure.
    run systemctl restart "$unit.service" || return 1
    if [[ $unit == starcast-directory ]]; then run sleep 2 || return 1; fi
  done
}

fetch() { curl --fail --silent --show-error --max-time 10 "$@"; }

# wait_for <seconds> <what> <command...>
wait_for() {
  local deadline=$((SECONDS + $1)) what=$2
  shift 2
  if [[ $DRY_RUN ]]; then
    echo "  + wait until: $what"
    return
  fi
  until "$@" 2>/dev/null; do
    ((SECONDS < deadline)) || { log "Gave up waiting until: $what" >&2; return 1; }
    sleep 2
  done
  log "OK: $what"
}

directory_is_up() { [[ $(fetch "$1/v1/health") == *'"ok":true'* ]]; }
points_is_up() { [[ $(fetch "$1/v1/health") == *'"stale":'* ]]; }
# It also says that it is ready until its first round has ended, so the index has to be newer than the restart.
points_is_ready() {
  local body
  body=$(fetch "$1/v1/ready") && [[ $body =~ \"indexed_through_unix\":([0-9]+) ]] && ((BASH_REMATCH[1] >= RESTARTED_AT))
}
# The web server sends the app for any page, so what counts is that the page loads the script of this
# version, whose name has a hash in it, and that a file that is not there is not found.
web_is_up() {
  local script
  script=$(grep -om1 '/assets/[^"]*\.js' "$APP_DIR/web-dist/index.html") &&
    [[ $(fetch "$1/") == *"$script"* ]] &&
    [[ $(curl --silent --output /dev/null --max-time 10 --write-out '%{http_code}' "$1/assets/none-$SHA.js") == 404 ]]
}
units_are_active() {
  local unit
  for unit in "${UNITS[@]}"; do
    systemctl is-active --quiet "$unit.service" || return 1
  done
}

verify_up() {
  log "Waiting for the services"
  wait_for "$START_TIMEOUT_SEC" "the web app answers" web_is_up "$WEB_URL" &&
    wait_for "$START_TIMEOUT_SEC" "the directory answers" directory_is_up "$DIRECTORY_URL" &&
    wait_for "$START_TIMEOUT_SEC" "the points service answers" points_is_up "$POINTS_URL" &&
    wait_for "$START_TIMEOUT_SEC" "all units are active" units_are_active
}

# None of these is a reason to go back: they also depend on the chain, on Cloudflare and on the sellers.
verify_ready() {
  local failed=0
  wait_for "$READY_TIMEOUT_SEC" "the points index is up to date" points_is_ready "$POINTS_URL" || failed=1
  if [[ ${PUBLIC_WEB_URL:-} ]]; then
    wait_for "$START_TIMEOUT_SEC" "the web app answers in public" web_is_up "$PUBLIC_WEB_URL" || failed=1
  fi
  if [[ ${PUBLIC_DIRECTORY_URL:-} ]]; then
    wait_for "$START_TIMEOUT_SEC" "the directory answers in public" directory_is_up "$PUBLIC_DIRECTORY_URL" || failed=1
  fi
  if [[ ${PUBLIC_POINTS_URL:-} ]]; then
    wait_for "$START_TIMEOUT_SEC" "the points index is up to date in public" points_is_ready "$PUBLIC_POINTS_URL" || failed=1
  fi
  if [[ ! $DRY_RUN ]]; then log "The directory says: $(fetch "$DIRECTORY_URL/v1/health" || true)"; fi
  return "$failed"
}

roll_back() {
  local item revision
  [[ -e $PREVIOUS_DIR/COMMIT ]] || { log "ERROR: there is no version before this one to go back to" >&2; return 1; }
  revision=$(cat "$PREVIOUS_DIR/COMMIT") || return 1
  log "Putting the version before back"
  # A startup failure leaves the new marker installed. Withdraw it before the
  # first replacement so an interrupted restore cannot advertise a mixed tree.
  rm -f "${APP_DIR:?}/COMMIT" "$APP_DIR/COMMIT.next" || return 1
  for item in "${ITEMS[@]}"; do
    # Not there if the swap broke off before it got to this one.
    [[ -e $PREVIOUS_DIR/$item ]] || continue
    rm -rf "${APP_DIR:?}/$item" && mv "$PREVIOUS_DIR/$item" "$APP_DIR/$item" || return 1
  done
  node "$BUILD_DIR/infra/release.mjs" verify --payload "$APP_DIR" --revision "$revision" &&
    write_commit "$revision" && restart_all && verify_up
}

finish() {
  local code=$?
  trap - EXIT INT TERM
  set +e
  if [[ $SWAPPED && ! $DRY_RUN ]]; then
    log "ERROR: the new version did not come up. Its logs: journalctl -u <unit> --since -10min" >&2
    code=1
    roll_back || { log "ERROR: the version before is not back either. Inspect $APP_DIR and $PREVIOUS_DIR before retrying" >&2; code=4; }
  fi
  run rm -rf "$BUILD_DIR" "$NEXT_DIR"
  # Such as 128 from git.
  [[ $code == [034] ]] || code=1
  exit "$code"
}

main() {
  umask 022 # The web app is served by a user of its own, who must be able to read it.
  preflight
  trap finish EXIT
  trap 'exit 130' INT TERM
  export_source
  build
  stage
  check_staged
  verify_unit_sources
  select_active_sellers
  swap_in
  restart_all
  verify_up
  SWAPPED=
  if ! verify_ready; then
    log "$SHA is live, but not all is well yet. See above" >&2
    exit 3
  fi
  if [[ $DRY_RUN ]]; then log "Nothing was changed"; else log "$SHA is live"; fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main; fi
