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

# Read the value the way the other scripts and systemd do (export prefix, quotes),
# in a child shell so nothing else of the file reaches this one.
PASS="$(bash -c 'unset DB_PASSWORD; set -a; . "$1" >/dev/null 2>&1 || exit 1; printf "%s" "${DB_PASSWORD-}"' _ "$ENV_FILE")" \
  || { echo "cannot read $ENV_FILE" >&2; exit 1; }
[ -n "$PASS" ] || { echo "DB_PASSWORD not found in $ENV_FILE" >&2; exit 1; }
# `#` opens a comment in a Manticore config value unless escaped.
PASS="${PASS//\#/\\#}"

content="$(cat "$SRC")"
content="${content//__DB_PASSWORD__/$PASS}"

# mktemp creates the file 0600, so the password is never readable by others; it
# takes its final owner and mode before one rename replaces the live config.
rendered="$(mktemp "${DEST}.XXXXXX")"
trap 'rm -f "$rendered"' EXIT
printf '%s\n' "$content" > "$rendered"
chown root:manticore "$rendered" 2>/dev/null || true
chmod 640 "$rendered"
mv -f "$rendered" "$DEST"
trap - EXIT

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
