# shellcheck shell=bash
# npm steps shared by manage.sh and process.sh.
#
#   npm_scrubbed ARGS...   npm with every secret removed from its environment
#   npm_install_locked     the versions of package-lock.json, lock left untouched
#
# The operator scripts export the whole env file, and dependency lifecycle
# scripts must not see its passwords and keys. The application reads
# /etc/node-backend.env by itself, so the unit tests and the docs build need
# none of them in the environment.

SECRET_ENV_PATTERN='PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|(^|_)KEY($|_)|^REDISCLI_AUTH$|^MYSQL_PWD$'

npm_scrubbed() {
  local name unset_args=()
  while IFS= read -r name; do
    unset_args+=(-u "$name")
  done < <(compgen -e | grep -E "$SECRET_ENV_PATTERN" || true)
  env ${unset_args[@]+"${unset_args[@]}"} npm "$@"
}

# npm ci would delete node_modules under a running API; this changes only the
# packages that differ. A lock out of sync with package.json fails before any
# package is touched, as npm ci would.
npm_install_locked() {
  if [ -f package-lock.json ]; then
    npm_scrubbed ci --dry-run --include=dev --no-fund --no-audit >/dev/null || {
      echo "package-lock.json does not match package.json; update the lock with npm install and commit it" >&2
      return 1
    }
  fi
  npm_scrubbed install --no-save --include=dev --no-fund --no-audit --prefer-offline
}
