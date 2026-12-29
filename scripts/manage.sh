#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

SERVICE_NAME="${SERVICE_NAME:-ethnos-api.service}"
SYSTEM_UNIT_DIR=/etc/systemd/system
SYSTEM_UNIT="$SYSTEM_UNIT_DIR/$SERVICE_NAME"
STRAY_USER_UNIT="$HOME/.config/systemd/user/$SERVICE_NAME"
ENV_FILE="/etc/node-backend.env"
NGINX_RENDER="$ROOT_DIR/scripts/nginx/render-config.sh"

# shellcheck source=scripts/lib/host-role.sh
source "$ROOT_DIR/scripts/lib/host-role.sh"

# nginx owns every port a client reaches; the API process listens on loopback
# only. PUBLIC_PORT is what consumers call, UPSTREAM_PORT is what node binds.
PUBLIC_PORT=1211
UPSTREAM_PORT=1201
UPSTREAM_HOST=127.0.0.1
NGINX_CONF_TARGET=/etc/nginx/conf.d/ethnos-api.conf

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

ERRORS=0

log()  { echo -e "${GREEN}[$(date +'%H:%M:%S')]${NC} $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $*" >&2; }
err()  { echo -e "${RED}[ERROR]${NC} $*" >&2; ERRORS=$((ERRORS + 1)); }
step() { echo -e "\n${CYAN}${BOLD}── $* ──${NC}"; }

load_env() {
  if [ ! -f "$ENV_FILE" ]; then
    err "$ENV_FILE not found"
    return 1
  fi
  set -a; source "$ENV_FILE"; set +a
  UPSTREAM_PORT="${PORT:-1201}"
  UPSTREAM_HOST="${API_BIND_HOST:-127.0.0.1}"
  PUBLIC_PORT="${NGINX_PUBLIC_PORT:-1211}"
  NGINX_CONF_TARGET="${NGINX_API_CONF:-/etc/nginx/conf.d/ethnos-api.conf}"

  if [ "$UPSTREAM_PORT" = "$PUBLIC_PORT" ]; then
    err "PORT ($UPSTREAM_PORT) equals NGINX_PUBLIC_PORT ($PUBLIC_PORT) in $ENV_FILE — nginx must own the public port and proxy to a separate application port"
    return 1
  fi
}

as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1 && { sudo -n true 2>/dev/null || [ -t 0 ]; }; then
    sudo "$@"
  else
    err "root required for: $* — rerun with sudo"
    return 1
  fi
}

# The API runs as exactly one unit, and it is the system unit. A second
# ethnos-api.service in the user scope races it for the application port.
stray_user_unit_present() {
  [ -f "$STRAY_USER_UNIT" ] \
    || systemctl --user is-active --quiet "$SERVICE_NAME" 2>/dev/null \
    || systemctl --user is-enabled --quiet "$SERVICE_NAME" 2>/dev/null
}

remove_stray_user_unit() {
  stray_user_unit_present || return 0
  warn "Removing user-scope $SERVICE_NAME (the API runs only as the system unit)"
  systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$STRAY_USER_UNIT"
  systemctl --user daemon-reload 2>/dev/null || true
  systemctl --user reset-failed "$SERVICE_NAME" 2>/dev/null || true
}

# ─── Infrastructure checks ───────────────────────────────────────────────────

check_mariadb() {
  step "MariaDB"
  local db_host="${DB_HOST:-localhost}"
  [ "$db_host" = "localhost" ] && db_host="127.0.0.1"

  if ! ss -lnt | grep -q ":${DB_PORT:-3306} " 2>/dev/null; then
    err "MariaDB is not listening on port ${DB_PORT:-3306}"
    return 1
  fi

  local db_client
  db_client=$(command -v mariadb || command -v mysql || true)
  if [ -z "$db_client" ]; then
    err "No MariaDB/MySQL client available"
    return 1
  fi

  if ! "$db_client" -h "$db_host" -P "${DB_PORT:-3306}" -u "${DB_USER}" \
    --password="${DB_PASSWORD}" -D "${DB_NAME:-data}" -e "SELECT 1" &>/dev/null; then
    err "MariaDB connection failed"
    return 1
  fi

  log "MariaDB OK (port ${DB_PORT:-3306}, database ${DB_NAME:-data})"
}

# dev must hold the writable master and production a running, read-only replica.
# Sets DB_ROLE_STATUS; a mismatch means a wrong role or a production serving
# data that stopped following the master.
verify_db_role() {
  local db_client db_host="${DB_HOST:-localhost}" state read_only io sql lag
  [ "$db_host" = "localhost" ] && db_host="127.0.0.1"
  db_client=$(command -v mariadb || command -v mysql || true)
  if ! state=$("$db_client" -h "$db_host" -P "${DB_PORT:-3306}" -u "${DB_USER}" --password="${DB_PASSWORD}" \
    -e 'SELECT @@read_only AS read_only\G SHOW SLAVE STATUS\G' 2>/dev/null); then
    DB_ROLE_STATUS="could not read the replication state"
    return 1
  fi
  read_only=$(awk '$1=="read_only:"{print $2; exit}' <<< "$state")
  io=$(awk '$1=="Slave_IO_Running:"{print $2; exit}' <<< "$state")
  sql=$(awk '$1=="Slave_SQL_Running:"{print $2; exit}' <<< "$state")
  lag=$(awk '$1=="Seconds_Behind_Master:"{print $2; exit}' <<< "$state")

  if [ "$HOST_ROLE" = prod ]; then
    if [ -z "$io" ]; then
      DB_ROLE_STATUS="production expects a replica, but this server follows no master"
      return 1
    fi
    if [ "$io" != Yes ] || [ "$sql" != Yes ]; then
      DB_ROLE_STATUS="replication is stopped (IO $io, SQL $sql); production is serving frozen data"
      return 1
    fi
    [ "$read_only" = 1 ] || warn "The production replica accepts writes (read_only=$read_only)"
    if [ "$lag" != NULL ] && [ "${lag:-0}" -gt 300 ]; then
      warn "The production replica is ${lag}s behind the master"
    fi
    DB_ROLE_STATUS="replica, ${lag}s behind the master"
    return 0
  fi

  if [ -n "$io" ] || [ "$read_only" != 0 ]; then
    DB_ROLE_STATUS="dev expects the writable master, but this server is a replica or read-only"
    return 1
  fi
  DB_ROLE_STATUS="writable master"
}

check_redis() {
  step "Redis"
  local redis_host="${REDIS_HOST:-localhost}"
  local redis_port="${REDIS_PORT:-6379}"

  if [ "${REDIS_DISABLED:-false}" = "true" ]; then
    warn "Redis disabled by config (REDIS_DISABLED=true)"
    return 0
  fi

  if ! ss -lnt | grep -q ":${redis_port} " 2>/dev/null; then
    warn "Redis not listening on port $redis_port — attempting start"
    if command -v redis-server >/dev/null 2>&1; then
      redis-server --daemonize yes --port "$redis_port" --bind 127.0.0.1 ::1 2>/dev/null || true
      sleep 1
    fi
    if ! ss -lnt | grep -q ":${redis_port} " 2>/dev/null; then
      err "Redis failed to start on port $redis_port"
      return 1
    fi
  fi

  if command -v redis-cli >/dev/null 2>&1; then
    local pong
    pong=$(redis-cli -h "$redis_host" -p "$redis_port" PING 2>/dev/null || true)
    if [ "$pong" != "PONG" ]; then
      err "Redis PING failed (got: $pong)"
      return 1
    fi
  fi

  log "Redis OK (port $redis_port)"
}

check_api() {
  step "API Service"
  local needs_start=false

  remove_stray_user_unit
  kill_rogue_api_processes

  if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    log "systemd service $SERVICE_NAME is active"
  else
    if [ -f "$SYSTEM_UNIT" ]; then
      warn "$SERVICE_NAME is installed but not active — will start"
    else
      warn "$SERVICE_NAME not installed — running systemd:install"
      cmd_systemd_install
    fi
    needs_start=true
  fi

  if $needs_start; then
    as_root systemctl restart "$SERVICE_NAME" || true
    sleep 3
  fi

  if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    log "API service running"
  else
    err "API service failed to start"
    journalctl -u "$SERVICE_NAME" --no-pager -n 10 2>/dev/null || true
    return 1
  fi

  local retries=0
  while [ $retries -lt 5 ]; do
    if curl -sf "http://${UPSTREAM_HOST}:${UPSTREAM_PORT}/health/liveness" >/dev/null 2>&1; then
      log "API health OK (upstream http://${UPSTREAM_HOST}:${UPSTREAM_PORT})"
      assert_upstream_is_private
      return 0
    fi
    retries=$((retries + 1))
    sleep 1
  done

  warn "API is running but /health/liveness not responding yet"
  assert_upstream_is_private
}

# The whole point of the proxy is defeated if the application also answers on a
# routable address, so a public bind is an error, not a note.
assert_upstream_is_private() {
  local public_binds
  public_binds=$(ss -lnt 2>/dev/null \
    | awk -v port=":${UPSTREAM_PORT}" '$4 ~ port"$" {print $4}' \
    | grep -vE '^(127\.|\[::1\]|\[::ffff:127\.)' || true)

  if [ -n "$public_binds" ]; then
    err "API port ${UPSTREAM_PORT} is bound outside loopback ($(echo $public_binds | tr '\n' ' ')) — set API_BIND_HOST=127.0.0.1 in $ENV_FILE so nginx stays the only public listener"
    return 1
  fi
}

# ─── Nginx front door ────────────────────────────────────────────────────────

render_nginx_conf() {
  ENV_FILE="$ENV_FILE" "$NGINX_RENDER" --print "--$HOST_ROLE"
}

nginx_conf_is_current() {
  [ -r "$NGINX_CONF_TARGET" ] || return 1
  local rendered
  rendered="$(render_nginx_conf 2>/dev/null)" || return 1
  [ "$rendered" = "$(cat "$NGINX_CONF_TARGET")" ]
}

# Installing into /etc/nginx needs root. In a terminal sudo may prompt; in a
# non-interactive run it must already be granted, and the operator is told the
# exact command rather than left with a half-applied deploy.
install_nginx_conf() {
  if [ ! -x "$NGINX_RENDER" ]; then
    err "Renderer not found or not executable: $NGINX_RENDER"
    return 1
  fi

  if [ "$(id -u)" -eq 0 ]; then
    ENV_FILE="$ENV_FILE" "$NGINX_RENDER" "--$HOST_ROLE"
    return
  fi

  if ! command -v sudo >/dev/null 2>&1; then
    err "sudo is required to install $NGINX_CONF_TARGET"
    return 1
  fi

  if sudo -n true 2>/dev/null || [ -t 0 ]; then
    sudo ENV_FILE="$ENV_FILE" "$NGINX_RENDER" "--$HOST_ROLE"
    return
  fi

  err "Cannot install $NGINX_CONF_TARGET without an interactive sudo — run: sudo scripts/nginx/render-config.sh"
  return 1
}

# Verification only: never touches /etc, so start/status stay safe to run
# unattended. ensure_nginx is what repairs the config.
check_nginx() {
  step "Nginx"

  if ! command -v nginx >/dev/null 2>&1; then
    err "nginx is not installed — the API must not be published without it"
    return 1
  fi

  if [ "${ENABLE_HTTPS:-false}" = "true" ]; then
    err "ENABLE_HTTPS=true in $ENV_FILE — TLS terminates at nginx (NGINX_SSL_CERT/NGINX_SSL_KEY), the application must not open its own public listener"
  fi

  if ! systemctl is-active --quiet nginx 2>/dev/null; then
    err "nginx service is not active — run: sudo systemctl start nginx"
    return 1
  fi

  if [ ! -r "$NGINX_CONF_TARGET" ]; then
    err "$NGINX_CONF_TARGET is missing — run: scripts/manage.sh nginx"
    return 1
  fi

  if nginx_conf_is_current; then
    log "nginx vhost current ($NGINX_CONF_TARGET)"
  else
    err "$NGINX_CONF_TARGET differs from the rendered config — run: scripts/manage.sh nginx"
  fi

  if ! ss -lnt 2>/dev/null | grep -q ":${PUBLIC_PORT} "; then
    err "Nothing is listening on the public API port ${PUBLIC_PORT}"
    return 1
  fi

  # nginx keeps a Server header even with server_tokens off, so this is what
  # distinguishes the proxy from the application having taken the port back.
  local server_header
  server_header=$(curl -sfI "http://127.0.0.1:${PUBLIC_PORT}/health/liveness" 2>/dev/null \
    | awk 'tolower($1) == "server:" {print tolower($2)}' | tr -d '\r')

  case "$server_header" in
    nginx*) log "Public port ${PUBLIC_PORT} served by nginx → ${UPSTREAM_HOST}:${UPSTREAM_PORT}" ;;
    "")     warn "Public port ${PUBLIC_PORT} did not answer /health/liveness (is the API up?)" ;;
    *)      err "Public port ${PUBLIC_PORT} is answered by '${server_header}', not nginx" ;;
  esac
}

ensure_nginx() {
  step "Nginx"

  if ! command -v nginx >/dev/null 2>&1; then
    err "nginx is not installed — the API must not be published without it"
    return 1
  fi

  if [ "${ENABLE_HTTPS:-false}" = "true" ]; then
    err "ENABLE_HTTPS=true in $ENV_FILE — TLS terminates at nginx (NGINX_SSL_CERT/NGINX_SSL_KEY), the application must not open its own public listener"
  fi

  if nginx_conf_is_current; then
    log "nginx vhost already current ($NGINX_CONF_TARGET)"
  else
    log "Installing nginx vhost → $NGINX_CONF_TARGET"
    install_nginx_conf || return 1
  fi

  if ! systemctl is-active --quiet nginx 2>/dev/null; then
    warn "nginx is not active — attempting start"
    if [ "$(id -u)" -eq 0 ]; then
      systemctl start nginx || true
    elif command -v sudo >/dev/null 2>&1 && { sudo -n true 2>/dev/null || [ -t 0 ]; }; then
      sudo systemctl start nginx || true
    fi
  fi

  if systemctl is-active --quiet nginx 2>/dev/null; then
    log "nginx active on ${PUBLIC_PORT} → ${UPSTREAM_HOST}:${UPSTREAM_PORT}"
  else
    err "nginx failed to start — run: sudo systemctl start nginx"
    return 1
  fi
}

# ─── Process cleanup ─────────────────────────────────────────────────────────

kill_rogue_api_processes() {
  local rogue_pids
  rogue_pids=$(ss -lntp 2>/dev/null \
    | awk "/:${UPSTREAM_PORT} / {if (match(\$0, /pid=([0-9]+)/, m)) print m[1]}" \
    | sort -u) || true

  if [ -z "$rogue_pids" ]; then
    return 0
  fi

  local service_pid=""
  if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    service_pid=$(systemctl show "$SERVICE_NAME" --property=MainPID --value 2>/dev/null || true)
  fi

  local pid
  for pid in $rogue_pids; do
    [ -z "$pid" ] || [ "$pid" = "0" ] && continue
    if [ -n "$service_pid" ] && [ "$pid" = "$service_pid" ]; then
      continue
    fi
    warn "Killing rogue process on port $UPSTREAM_PORT (PID: $pid)"
    kill "$pid" 2>/dev/null || true
    sleep 1
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
}

# ─── Build helpers ───────────────────────────────────────────────────────────

clean_repo_logs() {
  [ -d "$ROOT_DIR/logs" ] && find "$ROOT_DIR/logs" -type f -delete 2>/dev/null || true
}

API_CACHE_PREFIXES=(
  autocomplete bibliography citations collaborators course courses instructor instructors
  metrics network organization organizations person persons publication publications references
  search signature signatures subject subjects top_collaborations venue venues work works
)

clear_caches() {
  if command -v redis-cli >/dev/null 2>&1 && [ "${REDIS_DISABLED:-false}" != "true" ]; then
    local cli=(redis-cli -h "${REDIS_HOST:-localhost}" -p "${REDIS_PORT:-6379}")
    [ -n "${REDIS_PASSWORD:-}" ] && cli+=(-a "$REDIS_PASSWORD" --no-auth-warning)
    local prefix
    for prefix in "${API_CACHE_PREFIXES[@]}"; do
      "${cli[@]}" --scan --pattern "${prefix}:*" 2>/dev/null \
        | xargs -r -n 500 "${cli[@]}" UNLINK >/dev/null 2>&1 || true
    done
  fi
  local d
  for d in node_modules/.cache .tmp tmp temp logs/cache; do
    [ -d "$ROOT_DIR/$d" ] && rm -rf "${ROOT_DIR:?}/$d" 2>/dev/null || true
  done
}

install_deps() {
  log "Installing dependencies"
  npm install --include=dev --no-fund --prefer-offline 2>&1 | tail -3
}

generate_docs() {
  log "Generating documentation"
  npm run docs:generate >/dev/null 2>&1 || warn "Swagger generation failed"
}

# ─── Validation summary ─────────────────────────────────────────────────────

# Columns this API version reads in every query of its table: started before
# the operator adds them, it answers 500 on every person and work page.
REQUIRED_DB_COLUMNS=(persons.profile_hidden)

missing_db_columns() {
  local db_client db_host="${DB_HOST:-localhost}" entry found missing=()
  [ "$db_host" = "localhost" ] && db_host="127.0.0.1"
  db_client=$(command -v mariadb || command -v mysql || true)
  for entry in "${REQUIRED_DB_COLUMNS[@]}"; do
    found=$("$db_client" -h "$db_host" -P "${DB_PORT:-3306}" -u "${DB_USER}" --password="${DB_PASSWORD}" \
      -D "${DB_NAME:-data}" --batch --skip-column-names \
      -e "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${entry%%.*}' AND COLUMN_NAME = '${entry#*.}'" \
      2>/dev/null || echo 0)
    [ "$found" = 1 ] || missing+=("$entry")
  done
  echo "${missing[*]:-}"
}

require_db_schema() {
  local missing
  missing=$(missing_db_columns)
  if [ -n "$missing" ]; then
    err "The database lacks ${missing}, which this API version reads; the operator applies database/required_objects.sql first. The running API was left untouched."
    return 1
  fi
  log "Database schema OK (${REQUIRED_DB_COLUMNS[*]})"
}

validate_all() {
  step "Final validation ($HOST_ROLE)"
  local ok=0 fail=0

  local checks=(
    "MariaDB:${DB_PORT:-3306}"
    "Redis:${REDIS_PORT:-6379}"
    "API upstream:${UPSTREAM_PORT}"
    "Nginx public:${PUBLIC_PORT}"
  )

  for entry in "${checks[@]}"; do
    local label="${entry%%:*}"
    local port="${entry##*:}"

    if [ "$label" = "Redis" ] && [ "${REDIS_DISABLED:-false}" = "true" ]; then
      echo -e "  ${YELLOW}◦${NC} $label (disabled)"
      continue
    fi

    if ss -lnt | grep -q ":${port} " 2>/dev/null; then
      echo -e "  [OK] $label (port $port)"
      ok=$((ok + 1))
    else
      echo -e "  [FAIL] $label (port $port)"
      fail=$((fail + 1))
    fi
  done

  if verify_db_role; then
    echo -e "  [OK] MariaDB role for $HOST_ROLE ($DB_ROLE_STATUS)"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] MariaDB role for $HOST_ROLE: $DB_ROLE_STATUS"
    fail=$((fail + 1))
  fi

  local missing_columns
  missing_columns=$(missing_db_columns)
  if [ -z "$missing_columns" ]; then
    echo -e "  [OK] database schema (${REQUIRED_DB_COLUMNS[*]})"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] database schema: missing ${missing_columns} — see database/required_objects.sql"
    fail=$((fail + 1))
  fi

  local main_pid listener_pids
  main_pid=$(systemctl show "$SERVICE_NAME" --property=MainPID --value 2>/dev/null || echo 0)
  listener_pids=$(ss -lntp 2>/dev/null \
    | awk "/:${UPSTREAM_PORT} / {if (match(\$0, /pid=([0-9]+)/, m)) print m[1]}" \
    | sort -u | tr '\n' ' ')
  if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null \
     && [ "${main_pid:-0}" != "0" ] && [ "${listener_pids% }" = "$main_pid" ]; then
    echo -e "  [OK] systemd service ($SERVICE_NAME, PID $main_pid owns port ${UPSTREAM_PORT})"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] systemd service ($SERVICE_NAME) does not own port ${UPSTREAM_PORT} (unit PID ${main_pid:-0}, listener PID(s) ${listener_pids:-none})"
    fail=$((fail + 1))
  fi

  if stray_user_unit_present; then
    echo -e "  [FAIL] user-scope $SERVICE_NAME present — it races the system unit for port ${UPSTREAM_PORT}; run: scripts/manage.sh start"
    fail=$((fail + 1))
  else
    echo -e "  [OK] single API unit (system scope only)"
    ok=$((ok + 1))
  fi

  local restarts
  restarts=$(systemctl show "$SERVICE_NAME" --property=NRestarts --value 2>/dev/null || echo 0)
  if [ "${restarts:-0}" -gt 0 ] 2>/dev/null; then
    warn "$SERVICE_NAME has restarted ${restarts} time(s) since it was last started — check: journalctl -u $SERVICE_NAME"
  fi

  if systemctl is-active --quiet nginx 2>/dev/null; then
    echo -e "  [OK] nginx service"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] nginx service"
    fail=$((fail + 1))
  fi

  if nginx_conf_is_current; then
    echo -e "  [OK] nginx vhost current ($NGINX_CONF_TARGET)"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] nginx vhost missing or stale ($NGINX_CONF_TARGET) — run: scripts/manage.sh nginx"
    fail=$((fail + 1))
  fi

  local exposed
  exposed=$(ss -lnt 2>/dev/null \
    | awk -v port=":${UPSTREAM_PORT}" '$4 ~ port"$" {print $4}' \
    | grep -vE '^(127\.|\[::1\]|\[::ffff:127\.)' || true)
  if [ -z "$exposed" ]; then
    echo -e "  [OK] API port ${UPSTREAM_PORT} bound to loopback only"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] API port ${UPSTREAM_PORT} reachable outside nginx ($(echo $exposed | tr '\n' ' '))"
    fail=$((fail + 1))
  fi

  local health_status
  health_status=$(curl -sf "http://127.0.0.1:${PUBLIC_PORT}/health/liveness" 2>/dev/null | grep -o '"alive":true' || true)
  if [ -n "$health_status" ]; then
    echo -e "  [OK] API health check through nginx (:${PUBLIC_PORT}/health/liveness)"
    ok=$((ok + 1))
  else
    echo -e "  [FAIL] API health check through nginx (:${PUBLIC_PORT}/health/liveness)"
    fail=$((fail + 1))
  fi

  echo ""
  if [ "$fail" -eq 0 ] && [ "$ERRORS" -eq 0 ]; then
    log "All $ok checks passed"
  else
    err "$fail check(s) failed, $ok passed, $ERRORS error(s) reported above"
    return 1
  fi
  return "$fail"
}

# ─── Commands ────────────────────────────────────────────────────────────────

cmd_restart() {
  step "Restart"
  load_env
  require_db_schema

  ensure_nginx

  log "Stopping API"
  as_root systemctl stop "$SERVICE_NAME" || true
  kill_rogue_api_processes

  clean_repo_logs
  clear_caches
  install_deps
  generate_docs

  check_mariadb
  check_redis
  check_api

  validate_all
}

cmd_deploy() {
  step "Deploy"
  load_env
  require_db_schema

  ensure_nginx

  log "Stopping API"
  as_root systemctl stop "$SERVICE_NAME" || true
  kill_rogue_api_processes

  clean_repo_logs
  clear_caches
  install_deps
  generate_docs

  check_mariadb
  check_redis

  step "Test suite"
  if ! npm run test 2>&1; then
    err "Unit tests failed — deploy aborted before the API was started"
    return 1
  fi

  check_api

  validate_all
}

cmd_start() {
  load_env
  check_mariadb
  require_db_schema
  check_redis
  ensure_nginx
  check_api
  validate_all
}

cmd_stop() {
  load_env
  step "Stopping API"
  as_root systemctl stop "$SERVICE_NAME" || true
  kill_rogue_api_processes
  log "API stopped"
}

cmd_status() {
  load_env
  check_nginx || true
  validate_all
}

cmd_cache_clear() {
  load_env
  step "Clearing API caches"
  clear_caches
  log "API cache prefixes cleared; search analytics and the root snapshot are kept"
}

cmd_nginx() {
  load_env
  if [ "${1:-}" = "--print" ]; then
    render_nginx_conf
    return
  fi
  step "Nginx"
  install_nginx_conf
}

cmd_systemd_install() {
  local template="$ROOT_DIR/scripts/systemd/ethnos-api.service"

  if [ ! -f "$template" ]; then
    err "Service template not found: $template"
    return 1
  fi

  local node_bin
  node_bin="$(command -v node 2>/dev/null || true)"
  if [ -z "$node_bin" ]; then
    err "Node.js not found in PATH"
    return 1
  fi

  local run_user run_group rendered
  run_user="$(stat -c %U "$ROOT_DIR")"
  run_group="$(stat -c %G "$ROOT_DIR")"
  rendered="$(mktemp)"

  sed \
    -e "s|__NODE_BIN__|${node_bin}|g" \
    -e "s|__WORKDIR__|${ROOT_DIR}|g" \
    -e "s|__RUN_USER__|${run_user}|g" \
    -e "s|__RUN_GROUP__|${run_group}|g" \
    "$template" > "$rendered"

  remove_stray_user_unit

  as_root install -m 0644 -o root -g root "$rendered" "$SYSTEM_UNIT" || { rm -f "$rendered"; return 1; }
  rm -f "$rendered"
  as_root systemctl daemon-reload
  as_root systemctl enable "$SERVICE_NAME"

  log "Installed $SERVICE_NAME → $SYSTEM_UNIT (runs as $run_user)"
}

cmd_uninstall() {
  step "Uninstall"
  load_env

  step "Stopping API"
  as_root systemctl stop "$SERVICE_NAME" || true
  kill_rogue_api_processes

  step "Removing systemd service"
  remove_stray_user_unit
  if [ -f "$SYSTEM_UNIT" ]; then
    as_root systemctl disable "$SERVICE_NAME" || true
    as_root rm -f "$SYSTEM_UNIT"
    as_root systemctl daemon-reload
    log "Removed $SYSTEM_UNIT"
  else
    warn "Service file not found: $SYSTEM_UNIT"
  fi

  step "Removing dependencies"
  if [ -d "$ROOT_DIR/node_modules" ]; then
    rm -rf "$ROOT_DIR/node_modules"
    log "Removed node_modules"
  else
    warn "node_modules not found"
  fi

  step "Clearing caches and logs"
  clear_caches
  clean_repo_logs

  step "Removing nginx vhost"
  if [ -e "$NGINX_CONF_TARGET" ]; then
    if [ "$(id -u)" -eq 0 ]; then
      rm -f "$NGINX_CONF_TARGET" && systemctl reload nginx 2>/dev/null || true
      log "Removed $NGINX_CONF_TARGET"
    elif command -v sudo >/dev/null 2>&1 && { sudo -n true 2>/dev/null || [ -t 0 ]; }; then
      sudo rm -f "$NGINX_CONF_TARGET" && sudo systemctl reload nginx 2>/dev/null || true
      log "Removed $NGINX_CONF_TARGET"
    else
      warn "Could not remove $NGINX_CONF_TARGET without sudo — run: sudo rm $NGINX_CONF_TARGET && sudo systemctl reload nginx"
    fi
  else
    warn "nginx vhost not found: $NGINX_CONF_TARGET"
  fi

  step "Removing generated documentation"
  rm -f "$ROOT_DIR/docs/swagger.json" "$ROOT_DIR/docs/swagger.yaml" 2>/dev/null || true
  log "Removed generated docs"

  echo ""
  log "Uninstall complete — infrastructure services (MariaDB, Redis) were left untouched"
}

cmd_test_endpoints() {
  log "Running endpoint test suite"
  npm run test
}

cmd_test_data() {
  load_env
  local precheck_sql="$ROOT_DIR/scripts/maintenance/publications/10_precheck_baseline.sql"
  if [ ! -f "$precheck_sql" ]; then
    err "Precheck SQL missing: $precheck_sql"
    return 1
  fi

  local db_client
  db_client=$(command -v mariadb || command -v mysql || true)
  if [ -z "$db_client" ]; then
    err "No database client available"
    return 1
  fi

  local db_host="${DB_HOST:-localhost}"
  [ "$db_host" = "localhost" ] && db_host="127.0.0.1"

  log "Validating database structures"
  local output
  output=$("$db_client" -h "$db_host" -P "${DB_PORT:-3306}" \
    -u "${DB_USER}" --password="${DB_PASSWORD}" \
    -D "${DB_NAME:-data}" --batch --skip-column-names < "$precheck_sql") || {
    err "Precheck SQL execution failed"
    return 1
  }

  local has_errors=0 check_name row_count
  while IFS=$'\t' read -r check_name row_count; do
    [ -z "${check_name:-}" ] || [ -z "${row_count:-}" ] && continue
    [[ "$row_count" =~ ^[0-9]+$ ]] || { err "Invalid output for $check_name: $row_count"; has_errors=1; continue; }
    case "$check_name" in
      resolved_without_cited_work)
        [ "$row_count" -ne 0 ] && { err "$check_name must be 0 (got $row_count)"; has_errors=1; } ;;
      *)
        [ "$row_count" -lt 1 ] && { err "$check_name must be >= 1 (got $row_count)"; has_errors=1; } ;;
    esac
  done <<< "$output"

  printf '%s\n' "$output"
  [ "$has_errors" -eq 0 ] && log "Database validation passed" || { err "Database validation failed"; return 1; }
}

# ─── Usage & dispatch ────────────────────────────────────────────────────────

usage() {
  cat <<'USAGE'
Ethnos API — unified control script

Usage: manage.sh <command> [options] [--dev|--prod]

The host role defaults to ETHNOS_HOST_ROLE in /etc/node-backend.env; a flag that
contradicts it is refused. It decides the nginx listen default (loopback on dev)
and the expected MariaDB role (writable master on dev, running replica on prod).

Lifecycle (with automatic infrastructure verification):
  deploy              Full deploy: stop API → clean → deps → docs → test → nginx → start + validate
  restart             Restart: stop API → clean → deps → docs → verify infra → nginx → start + validate
  start               Verify all infrastructure, install/repair the nginx vhost, start API, validate
  stop                Stop API service and kill rogue processes (nginx keeps the public port)
  status              Validate all infrastructure and report (never writes to /etc)
  cache:clear         Delete the API's Redis cache prefixes without restarting (e.g. after a
                      person is hidden); search analytics and the root snapshot are kept

Nginx (the API is only ever published through it):
  nginx               Render and install the vhost, nginx -t, reload (needs sudo)
  nginx --print       Print the rendered vhost without installing it

Systemd:
  systemd:install     Install the system unit /etc/systemd/system/ethnos-api.service (needs sudo;
                      removes any user-scope copy — the API runs as exactly one system unit)
  uninstall           Stop all processes, remove service, vhost, deps, caches, and generated files

Test:
  test --endpoints    Run endpoint test suite
  test --data         Validate database structural integrity

USAGE
}

main() {
  case "${1:-}" in
    help|--help|-h|'') usage; return ;;
  esac
  resolve_host_role "$@" || exit 2
  set -- ${HOST_ARGS[@]+"${HOST_ARGS[@]}"}

  local cmd="${1:-}"
  shift || true

  case "$cmd" in
    deploy)           cmd_deploy ;;
    restart)          cmd_restart ;;
    start)            cmd_start ;;
    stop)             cmd_stop ;;
    status)           cmd_status ;;
    cache:clear)      cmd_cache_clear ;;
    systemd:install)  cmd_systemd_install ;;
    nginx|nginx:install) cmd_nginx "${1:-}" ;;
    uninstall)        cmd_uninstall ;;
    test)
      case "${1:-}" in
        --endpoints)  cmd_test_endpoints ;;
        --data)       cmd_test_data ;;
        *)            usage; exit 1 ;;
      esac
      ;;
    help|--help|-h|'') usage ;;
    *)                 err "Unknown command: $cmd"; usage; exit 1 ;;
  esac
}

main "$@"
