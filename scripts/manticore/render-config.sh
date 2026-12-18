#!/usr/bin/env bash
#
# Render config/manticore.conf into the live Manticore config, injecting the
# MariaDB password from /etc/node-backend.env (never committed). Run as root.
#
#   sudo scripts/manticore/render-config.sh [--dev|--prod]
#
# It also installs the helpers this host uses: the reindex helper on both, plus
# the index pull on production once its credentials exist (install-pull.sh).
#
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

ENV_FILE="${ENV_FILE:-/etc/node-backend.env}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="${REPO_ROOT}/config/manticore.conf"
PULL_KEY="/var/lib/manticore/pull/id_ed25519"

# shellcheck source=scripts/lib/host-role.sh
source "$REPO_ROOT/scripts/lib/host-role.sh"
resolve_host_role "$@" || exit 2
[ "${#HOST_ARGS[@]}" -eq 0 ] || { echo "usage: $0 [--dev|--prod]" >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "must run as root: sudo $0 $*" >&2; exit 1; }

DEST="${MANTICORE_CONF:-/etc/manticoresearch/manticore.conf}"
DATA_DIR="${MANTICORE_DATA_DIR:-/var/lib/manticore/ethnos}"

[ -f "$SRC" ] || { echo "missing source config: $SRC" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "missing env file: $ENV_FILE" >&2; exit 1; }

PASS="$(grep -E '^DB_PASSWORD=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
[ -n "$PASS" ] || { echo "DB_PASSWORD not found in $ENV_FILE" >&2; exit 1; }

content="$(cat "$SRC")"
content="${content//__DB_PASSWORD__/$PASS}"
printf '%s\n' "$content" > "$DEST"
chmod 640 "$DEST"
chown root:manticore "$DEST" 2>/dev/null || true

mkdir -p "$DATA_DIR" /var/log/manticore /run/manticore
chown -R manticore:manticore "$DATA_DIR" /var/log/manticore /run/manticore 2>/dev/null || true

# Install the reindex helper to a system path the manticore user can reach
# (scripts under /home/ubuntu are not traversable by the manticore user).
install -D -m 0644 "${REPO_ROOT}/scripts/lib/host-role.sh" /usr/local/lib/ethnos/host-role.sh
install -m 0755 "${REPO_ROOT}/scripts/manticore/reindex.sh" /usr/local/bin/manticore-ethnos-reindex

echo "rendered ${DEST}; data dir ${DATA_DIR} ready; helper at /usr/local/bin/manticore-ethnos-reindex"

if [ "$HOST_ROLE" = prod ]; then
  if [ -f "$PULL_KEY" ]; then
    "${REPO_ROOT}/scripts/manticore/install-pull.sh" --prod
  else
    echo "the index pull is not set up here; see scripts/manticore/install-pull.sh" >&2
  fi
fi
