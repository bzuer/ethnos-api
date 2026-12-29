#!/usr/bin/env bash
#
# Install the index pull on production: the helper, its systemd unit and the
# read-only SSH credentials. Nothing is scheduled and no index is touched.
#
#   sudo scripts/manticore/install-pull.sh --credentials DIR [--seed DIR]
#   sudo scripts/manticore/install-pull.sh               keep installed credentials
#   sudo scripts/manticore/install-pull.sh --uninstall
#
# The credentials DIR holds `id_ed25519` (private key) and `known_hosts` (the dev
# server's host key). The seed DIR holds table files from an earlier --fetch-only
# run; they are moved in so the first pull verifies them instead of copying. On the dev server the public key is authorised for this directory only:
#   restrict,from="<production ip>",command="/usr/bin/rrsync -ro /var/lib/manticore/ethnos" ssh-ed25519 ...
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PULL_DIR="/var/lib/manticore/pull"
UNIT="/etc/systemd/system/manticore-ethnos-pull.service"
TIMER="/etc/systemd/system/manticore-ethnos-pull.timer"
HELPER="/usr/local/bin/manticore-ethnos-pull"

# shellcheck source=scripts/lib/host-role.sh
source "$REPO_ROOT/scripts/lib/host-role.sh"
resolve_host_role "$@" || exit 2
[ "$HOST_ROLE" = prod ] || { echo "only production pulls the index; nothing to install on dev" >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "must run as root: sudo $0 $*" >&2; exit 1; }
set -- ${HOST_ARGS[@]+"${HOST_ARGS[@]}"}

if [ "${1:-}" = "--uninstall" ]; then
  systemctl disable --now "$(basename "$TIMER")" 2>/dev/null || true
  rm -f "$TIMER" "$UNIT" "$HELPER" "$PULL_DIR/id_ed25519" "$PULL_DIR/known_hosts"
  systemctl daemon-reload
  echo "removed the index pull and its timer; $PULL_DIR/incoming is left in place"
  exit 0
fi

credentials=""
seed=""
while [ $# -gt 0 ]; do
  case "$1" in
    --credentials) credentials="${2:-}"; shift 2 || exit 2 ;;
    --seed)        seed="${2:-}"; shift 2 || exit 2 ;;
    *) echo "usage: $0 [--credentials DIR] [--seed DIR] | --uninstall" >&2; exit 2 ;;
  esac
done

if [ -n "$credentials" ]; then
  [ -f "$credentials/id_ed25519" ] && [ -f "$credentials/known_hosts" ] \
    || { echo "id_ed25519 and known_hosts expected in '$credentials'" >&2; exit 1; }
elif [ ! -f "$PULL_DIR/id_ed25519" ]; then
  echo "no credentials installed yet; pass --credentials DIR" >&2
  exit 1
fi
[ -z "$seed" ] || [ -f "$seed/works_main.sph" ] || { echo "no table files in '$seed'" >&2; exit 1; }

id manticore >/dev/null 2>&1 || { echo "no manticore user on this host" >&2; exit 1; }
for c in rsync ssh flock mysql; do command -v "$c" >/dev/null 2>&1 || { echo "$c not found" >&2; exit 1; }; done

install -d -o manticore -g manticore -m 0700 "$PULL_DIR"
if [ -n "$credentials" ]; then
  install -o manticore -g manticore -m 0600 "$credentials/id_ed25519" "$PULL_DIR/id_ed25519"
  install -o manticore -g manticore -m 0644 "$credentials/known_hosts" "$PULL_DIR/known_hosts"
fi
if [ -n "$seed" ]; then
  install -d -o manticore -g manticore -m 0755 "$PULL_DIR/incoming"
  for f in "$seed"/{works,persons}_{main,delta}.sp*; do
    chown manticore:manticore "$f"
    mv -f "$f" "$PULL_DIR/incoming/"
  done
fi
install -D -m 0644 "$REPO_ROOT/scripts/lib/host-role.sh" /usr/local/lib/ethnos/host-role.sh
install -m 0755 "$REPO_ROOT/scripts/manticore/pull-index.sh" "$HELPER"
install -m 0755 "$REPO_ROOT/scripts/manticore/reindex.sh" /usr/local/bin/manticore-ethnos-reindex
install -m 0644 "$REPO_ROOT/scripts/systemd/manticore-ethnos-pull.service" "$UNIT"
systemctl daemon-reload

echo "installed $HELPER and $(basename "$UNIT")"
echo "run:  systemctl start manticore-ethnos-pull"
echo "logs: journalctl -t manticore-ethnos-pull -f"
