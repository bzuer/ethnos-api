#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

ENV_FILE="/etc/node-backend.env"

# `dev` below is the action that starts a watch server; --dev is the host role.
# shellcheck source=scripts/lib/host-role.sh
source "$ROOT_DIR/scripts/lib/host-role.sh"
# shellcheck source=scripts/lib/npm.sh
source "$ROOT_DIR/scripts/lib/npm.sh"
resolve_host_role "$@" || exit 2
ACTION="${HOST_ARGS[0]:-}"

if [ -z "$ACTION" ]; then
  echo "Usage: $0 {build|dev|deploy} [--dev|--prod]" >&2
  exit 1
fi

require_env_file() {
  if [ ! -f "$ENV_FILE" ]; then
    echo "Environment file ${ENV_FILE} not found" >&2
    exit 1
  fi
}

clean_workspace() {
  rm -rf coverage
  rm -rf runtime/*
  rm -rf node_modules/.cache
}

refuse_occupied_port() {
  local port="${PORT:-1201}"
  if ss -lnt 2>/dev/null | grep -q ":${port} "; then
    echo "Port ${port} is already bound (the system unit owns 1201); stop it or run the dev server with PORT=<free port>" >&2
    exit 1
  fi
}

install_dependencies() {
  npm_install_locked
}

run_docs_cache() {
  npm_scrubbed run docs:generate >/dev/null 2>&1 || true
}

# On the port the vhost proxies to (PORT of the env file), a running nginx fronts
# the dev server exactly as it fronts production; on another PORT it answers on
# loopback only. Missing config is reported, never installed here: writing to
# /etc is a deliberate step, not a side effect of starting a dev server.
report_public_entry() {
  local vhost_port="$1" public_port upstream_port conf
  public_port="${NGINX_PUBLIC_PORT:-1211}"
  upstream_port="${PORT:-1201}"
  conf="${NGINX_API_CONF:-/etc/nginx/conf.d/ethnos-api.conf}"

  if [ "$upstream_port" != "$vhost_port" ]; then
    echo "dev server on http://127.0.0.1:${upstream_port} (nginx proxies ${public_port} to ${vhost_port}, not to it)"
  elif [ -r "$conf" ] && systemctl is-active --quiet nginx 2>/dev/null; then
    echo "API published at http://localhost:${public_port} (nginx → 127.0.0.1:${upstream_port})"
  else
    echo "nginx vhost not active (${conf}); the API answers only on 127.0.0.1:${upstream_port}" >&2
    echo "Publish it with: scripts/manage.sh nginx" >&2
  fi
}

case "$ACTION" in
  build)
    require_env_file
    clean_workspace
    install_dependencies
    run_docs_cache
    npm_scrubbed run test
    ;;
  dev)
    [ "$HOST_ROLE" = dev ] || { echo "the watch server runs only on the dev host" >&2; exit 2; }
    require_env_file
    caller_port="${PORT-}"
    set -a; . "$ENV_FILE"; set +a
    vhost_port="${PORT:-1201}"
    [ -z "$caller_port" ] || PORT="$caller_port"
    refuse_occupied_port
    clean_workspace
    install_dependencies
    run_docs_cache
    report_public_entry "$vhost_port"
    exec npm run dev:server
    ;;
  deploy)
    require_env_file
    npm cache clean --force
    clean_workspace
    exec bash scripts/manage.sh deploy "--$HOST_ROLE"
    ;;
  *)
    echo "Unknown action: $ACTION" >&2
    exit 1
    ;;
esac
