# shellcheck shell=bash
# Host role shared by every operator script: `dev` builds the search index and
# serves development on demand; `prod` serves the public API and pulls the index.
#
#   resolve_host_role "$@"   sets HOST_ROLE (dev|prod) and HOST_ARGS (other args)
#
# The role is the --dev / --prod flag, else ETHNOS_HOST_ROLE in the env file. A
# flag that contradicts the env file is an error. An account that cannot read
# the env file (the manticore daemon user) has to receive the flag.

resolve_host_role() {
  local env_file="${ENV_FILE:-/etc/node-backend.env}" flag="" declared="" arg
  HOST_ROLE=""
  HOST_ARGS=()

  for arg in "$@"; do
    case "$arg" in
      --dev|--prod)
        if [ -n "$flag" ] && [ "$flag" != "${arg#--}" ]; then
          echo "--dev and --prod are mutually exclusive" >&2
          return 2
        fi
        flag="${arg#--}" ;;
      *) HOST_ARGS+=("$arg") ;;
    esac
  done

  if [ -r "$env_file" ]; then
    declared="$(sed -nE "s/^(export )?ETHNOS_HOST_ROLE=[\"']?([^\"'[:space:]]*).*/\2/p" "$env_file" | tail -1)"
  fi
  case "$declared" in
    ''|dev|prod) ;;
    *) echo "ETHNOS_HOST_ROLE in $env_file must be dev or prod (got '$declared')" >&2; return 2 ;;
  esac

  if [ -n "$flag" ] && [ -n "$declared" ] && [ "$flag" != "$declared" ]; then
    echo "--$flag refused: $env_file declares this host as '$declared'" >&2
    return 2
  fi

  HOST_ROLE="${flag:-$declared}"
  if [ -z "$HOST_ROLE" ]; then
    echo "host role unknown: set ETHNOS_HOST_ROLE=dev|prod in $env_file or pass --dev / --prod" >&2
    return 2
  fi
}
