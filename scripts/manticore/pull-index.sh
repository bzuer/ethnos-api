#!/usr/bin/env bash
#
# Replace a local index rebuild: copy the Manticore tables already built on the
# dev server (the MariaDB master), verify them, and rotate them into the local
# searchd without stopping it. Runs on production, as the manticore user.
#
#   manticore-ethnos-pull               copy what changed, verify, rotate
#   manticore-ethnos-pull --fetch-only  copy and verify only; nothing goes live
#   manticore-ethnos-pull --check       report which tables differ from the source
#
# Exit 75 means "try later": another build or pull holds the lock, or the dev
# server does not answer (it runs on demand). The unit counts it as success;
# every other failure, a failed verification above all, stays a failure.
#
# searchd accepts a truncated data file as a successful rotation and silently
# loses matches, so no file reaches the data directory before the whole set has
# passed a checksum comparison against the source.
#
set -euo pipefail
export LC_ALL=C

RUN_AS="${MANTICORE_USER:-manticore}"
SELF_INSTALLED="/usr/local/bin/manticore-ethnos-pull"

LIB="$(dirname "${BASH_SOURCE[0]}")/../lib/host-role.sh"
[ -r "$LIB" ] || LIB="/usr/local/lib/ethnos/host-role.sh"
# shellcheck source=scripts/lib/host-role.sh
source "$LIB"
resolve_host_role "$@" || exit 2
[ "$HOST_ROLE" = prod ] || { echo "dev builds the index; use scripts/manticore/reindex.sh there" >&2; exit 2; }
set -- ${HOST_ARGS[@]+"${HOST_ARGS[@]}"}

if [ "$(id -un)" != "$RUN_AS" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    exec runuser -u "$RUN_AS" -- "$SELF_INSTALLED" "$@" --prod
  fi
  echo "must run as '$RUN_AS' (got '$(id -un)'); try: sudo $SELF_INSTALLED" >&2
  exit 1
fi

MODE="${1:-pull}"
case "$MODE" in
  pull|--fetch-only|--check) ;;
  *) echo "usage: $0 [--fetch-only|--check]" >&2; exit 2 ;;
esac

SOURCE="${INDEX_SOURCE:-ubuntu@192.168.18.80:}"
DATA_DIR="${MANTICORE_DATA_DIR:-/var/lib/manticore/ethnos}"
PULL_DIR="${MANTICORE_PULL_DIR:-/var/lib/manticore/pull}"
LOCK_FILE="${MANTICORE_INDEX_LOCK:-/var/lib/manticore/ethnos-index.lock}"
PID_FILE="${MANTICORE_PID_FILE:-/run/manticore/searchd.pid}"
SQL_PORT="${MANTICORE_PORT:-9306}"
BWLIMIT="${INDEX_PULL_BWLIMIT:-25M}"
ROTATE_TIMEOUT="${MANTICORE_ROTATE_TIMEOUT:-600}"
DISK_MARGIN_BYTES=$((5 * 1024 * 1024 * 1024))

INCOMING="$PULL_DIR/incoming"
BEFORE="$PULL_DIR/headers-before"
AFTER="$PULL_DIR/headers-after"
ALL_TABLES="works_main works_delta persons_main persons_delta"
SSH_COMMAND="ssh -F none -i $PULL_DIR/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$PULL_DIR/known_hosts"

log() { echo "[pull] $*"; }
die() { echo "[pull] FAILED: $*" >&2; exit 1; }

mkdir -p "$INCOMING" "$BEFORE" "$AFTER"
exec 9>"$LOCK_FILE"
flock -n 9 || { echo "[pull] another index build or pull holds $LOCK_FILE" >&2; exit 75; }

source_rsync() { rsync -e "$SSH_COMMAND" --timeout=120 "$@"; }

SOURCE_HOST="${SOURCE#*@}"
SOURCE_HOST="${SOURCE_HOST%%:*}"
if ! timeout 10 bash -c 'exec 3<>"/dev/tcp/$1/22"' _ "$SOURCE_HOST" 2>/dev/null; then
  log "the dev server ($SOURCE_HOST:22) does not answer; the local index stays as it is"
  exit 75
fi

fetch_headers() {
  local dest="$1" t filters=()
  rm -f "$dest"/*.sph
  for t in $ALL_TABLES; do filters+=(--include="/$t.sph"); done
  source_rsync -rt "${filters[@]}" --exclude='*' "$SOURCE/" "$dest/"
  for t in $ALL_TABLES; do [ -s "$dest/$t.sph" ] || die "source has no $t.sph"; done
}

header_docs() { awk -F'[:,]' '/^"total_documents"/{print $2; exit}' "$1"; }

fetch_headers "$BEFORE"

# A new main always brings its delta along: the delta's kill-list has to be
# applied again to the main that replaces the one it was applied to.
TABLES=""
for family in works persons; do
  if ! cmp -s "$BEFORE/${family}_main.sph" "$DATA_DIR/${family}_main.sph"; then
    TABLES="$TABLES ${family}_main ${family}_delta"
  elif ! cmp -s "$BEFORE/${family}_delta.sph" "$DATA_DIR/${family}_delta.sph"; then
    TABLES="$TABLES ${family}_delta"
  fi
done
TABLES="${TABLES# }"

if [ -z "$TABLES" ]; then
  log "up to date; every table matches the source"
  exit 0
fi
log "tables that differ from the source: $TABLES"
[ "$MODE" != "--check" ] || exit 0

FILTERS=(--exclude='*.spl')
for t in $TABLES; do FILTERS+=(--include="/$t.sp*"); done
FILTERS+=(--exclude='*')

bytes="$(source_rsync -rtn --stats --no-human-readable "${FILTERS[@]}" "$SOURCE/" "$INCOMING/" | awk '/^Total transferred file size:/{gsub(",","",$5); print $5}')"
free="$(df -P -B1 "$PULL_DIR" | awk 'NR==2{print $4}')"
[ "$free" -gt $((bytes + DISK_MARGIN_BYTES)) ] || die "not enough disk: $bytes bytes to copy, $free free"

log "copying $bytes bytes (limit $BWLIMIT/s)"
started="$(date +%s)"
source_rsync -rt --chmod=F644 --delete --delete-excluded --bwlimit="$BWLIMIT" "${FILTERS[@]}" "$SOURCE/" "$INCOMING/"
log "copied in $(( $(date +%s) - started ))s; verifying checksums"

started="$(date +%s)"
differences="$(source_rsync -rnc --out-format='%n' "${FILTERS[@]}" "$SOURCE/" "$INCOMING/")"
[ -z "$differences" ] || die "copy differs from the source: $(echo "$differences" | tr '\n' ' ')"

fetch_headers "$AFTER"
for t in $TABLES; do
  cmp -s "$BEFORE/$t.sph" "$INCOMING/$t.sph" && cmp -s "$BEFORE/$t.sph" "$AFTER/$t.sph" \
    || die "the source rotated $t during the copy; run again"
done
log "verified in $(( $(date +%s) - started ))s"

if [ "$MODE" = "--fetch-only" ]; then
  log "fetch only; verified files are in $INCOMING"
  exit 0
fi

[ "$(stat -c %d "$INCOMING")" = "$(stat -c %d "$DATA_DIR")" ] || die "$INCOMING and $DATA_DIR must share a filesystem"
searchd_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
[ -n "$searchd_pid" ] && kill -0 "$searchd_pid" 2>/dev/null || die "searchd is not running; start it (systemctl start manticore) and run again"

discard_staged() { local t; for t in $TABLES; do rm -f "$DATA_DIR/$t".new.*; done; }
trap discard_staged EXIT
discard_staged

for t in $TABLES; do
  for f in "$INCOMING/$t".sp*; do
    ext="${f##*.}"
    [ "$ext" = sph ] || mv "$f" "$DATA_DIR/$t.new.$ext"
  done
done
for t in $TABLES; do mv "$INCOMING/$t.sph" "$DATA_DIR/$t.new.sph"; done

log "rotating (searchd pid $searchd_pid)"
kill -HUP "$searchd_pid"

deadline=$(( $(date +%s) + ROTATE_TIMEOUT ))
for t in $TABLES; do
  while [ -e "$DATA_DIR/$t.new.sph" ]; do
    kill -0 "$searchd_pid" 2>/dev/null || die "searchd (pid $searchd_pid) exited during the rotation"
    [ "$(date +%s)" -lt "$deadline" ] || die "searchd did not take $t within ${ROTATE_TIMEOUT}s and keeps serving the previous one; see journalctl -u manticore"
    sleep 1
  done
done

served_docs() {
  mysql --skip-ssl -h127.0.0.1 -P"$SQL_PORT" -N -e "SHOW TABLE $1 STATUS" 2>/dev/null | awk '$1=="indexed_documents"{print $2}' || true
}
for t in $TABLES; do
  expected="$(header_docs "$BEFORE/$t.sph")"
  for _ in $(seq 1 30); do
    served="$(served_docs "$t")"
    [ "$served" != "$expected" ] || break
    sleep 1
  done
  [ "$served" = "$expected" ] || die "$t serves ${served:-no} documents, the source has $expected"
  log "live: $t ($served documents)"
done
log "done; the index matches the source"
