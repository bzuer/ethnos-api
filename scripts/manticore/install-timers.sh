#!/usr/bin/env bash
#
# Install the systemd timers that keep the Manticore tables of this host current.
#
#   sudo scripts/manticore/install-timers.sh [--dev|--prod]
#   sudo scripts/manticore/install-timers.sh --uninstall
#
# dev   a delta rebuild every 10 minutes and a full rebuild every night. The
#       nightly run is not optional: the delta sources only select rows whose
#       updated_at is inside a 48h window, so a write that no full rebuild
#       captured within two days disappears from search until the next `all`.
#       It is `all`, never `main` alone: rotating a fresh main discards the
#       kill-list the delta had applied to it, so a main-only rebuild leaves the
#       recently-updated works duplicated until the next delta rotate.
# prod  a pull every 10 minutes that copies only the tables dev has rebuilt.
#       Production never gets the rebuild timers.
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UNIT_SRC="${REPO_ROOT}/scripts/systemd"
UNIT_DIR="/etc/systemd/system"
DEV_TIMERS="manticore-ethnos-reindex@delta.timer manticore-ethnos-reindex@all.timer"
PROD_TIMERS="manticore-ethnos-pull.timer"

# shellcheck source=scripts/lib/host-role.sh
source "$REPO_ROOT/scripts/lib/host-role.sh"
resolve_host_role "$@" || exit 2

[ "$(id -u)" -eq 0 ] || { echo "must run as root: sudo $0 $*" >&2; exit 1; }

case "${HOST_ARGS[*]-}" in
  '') ;;
  --uninstall)
    for t in $DEV_TIMERS $PROD_TIMERS; do systemctl disable --now "$t" 2>/dev/null || true; done
    for u in $DEV_TIMERS $PROD_TIMERS manticore-ethnos-reindex@.service; do rm -f "${UNIT_DIR}/${u}"; done
    systemctl daemon-reload
    echo "removed the index timers"
    exit 0 ;;
  *) echo "usage: $0 [--dev|--prod] [--uninstall]" >&2; exit 2 ;;
esac

if [ "$HOST_ROLE" = prod ]; then
  TIMERS="$PROD_TIMERS"
  UNITS="$PROD_TIMERS"
  LOG_TAG="manticore-ethnos-pull"
  RUN_ONCE="manticore-ethnos-pull.service"
  [ -f "${UNIT_DIR}/manticore-ethnos-pull.service" ] || { echo "the index pull is not installed; run scripts/manticore/install-pull.sh first" >&2; exit 1; }
else
  TIMERS="$DEV_TIMERS"
  UNITS="manticore-ethnos-reindex@.service $DEV_TIMERS"
  LOG_TAG="manticore-ethnos-reindex"
  RUN_ONCE="manticore-ethnos-reindex@delta.service"
  [ -x /usr/local/bin/manticore-ethnos-reindex ] || { echo "missing the reindex helper; run scripts/manticore/render-config.sh first" >&2; exit 1; }
  command -v flock >/dev/null 2>&1 || { echo "flock not found (install util-linux)" >&2; exit 1; }
fi

for u in $UNITS; do
  [ -f "${UNIT_SRC}/${u}" ] || { echo "missing unit source: ${UNIT_SRC}/${u}" >&2; exit 1; }
  install -m 0644 "${UNIT_SRC}/${u}" "${UNIT_DIR}/${u}"
done

systemctl daemon-reload
for t in $TIMERS; do systemctl enable --now "$t"; done

echo "installed ($HOST_ROLE): $UNITS"
systemctl list-timers --no-pager 'manticore-ethnos-*' || true
echo
echo "logs: journalctl -t $LOG_TAG -f"
echo "run once now: systemctl start $RUN_ONCE"
