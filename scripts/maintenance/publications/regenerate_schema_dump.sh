#!/usr/bin/env bash
#
# Write the dated schema snapshot of record.
#
#   regenerate_schema_dump.sh [database] [output path] [--dev|--prod]
#
# The snapshot comes from the master, on the dev host. Production holds a
# replica and its checkout only follows git, so there an explicit output path is
# required.
#
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/host-role.sh
source "$ROOT_DIR/scripts/lib/host-role.sh"
resolve_host_role "$@" || exit 2

DB_NAME="${HOST_ARGS[0]:-data}"
if [ "$HOST_ROLE" = prod ] && [ -z "${HOST_ARGS[1]:-}" ]; then
  echo "the schema snapshot is generated on the dev host (MariaDB master); pass an output path to dump the replica" >&2
  exit 2
fi

OUTPUT_PATH="${HOST_ARGS[1]:-backups/data.schema.$(date +%Y-%m-%d).sql}"
mkdir -p "$(dirname "$OUTPUT_PATH")"

mysqldump -d --routines --events --order-by-primary --single-transaction \
  --compact --skip-comments --skip-tz-utc --default-character-set=utf8mb4 \
  "$DB_NAME" > "$OUTPUT_PATH"

printf 'Schema dump written to %s (%d lines).\n' \
  "$OUTPUT_PATH" "$(wc -l < "$OUTPUT_PATH")"
