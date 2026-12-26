#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: scripts/run-isolated.sh <command> [args...]" >&2
  exit 2
fi

iso_root=""
child_pid=""
launching=0
pending_signal=""

cleanup() {
  if [ -n "$iso_root" ]; then
    rm -rf "$iso_root"
  fi
}
trap cleanup EXIT

terminate_child_group() {
  local exit_code="$1"
  trap '' INT TERM
  if [ -n "$child_pid" ]; then
    kill -TERM -- "-$child_pid" 2>/dev/null || true
    local i=0
    while [ "$i" -lt 20 ]; do
      if ! kill -0 -- "-$child_pid" 2>/dev/null; then
        break
      fi
      sleep 0.05
      i=$((i + 1))
    done
    if kill -0 -- "-$child_pid" 2>/dev/null; then
      kill -KILL -- "-$child_pid" 2>/dev/null || true
    fi
    wait "$child_pid" 2>/dev/null || true
  fi
  exit "$exit_code"
}

on_signal() {
  local exit_code="$1"
  if [ "$launching" -eq 1 ]; then
    if [ -z "$pending_signal" ]; then
      pending_signal="$exit_code"
    fi
    return 0
  fi
  terminate_child_group "$exit_code"
}

trap 'on_signal 130' INT
trap 'on_signal 143' TERM

iso_root="$(mktemp -d /tmp/p-XXXXXX)"
mkdir -p "$iso_root/h" "$iso_root/t" "$iso_root/c" "$iso_root/d" "$iso_root/s" "$iso_root/k"

env_args=(
  "HOME=$iso_root/h"
  "TMPDIR=$iso_root/t"
  "XDG_CONFIG_HOME=$iso_root/c"
  "XDG_DATA_HOME=$iso_root/d"
  "XDG_STATE_HOME=$iso_root/s"
  "XDG_CACHE_HOME=$iso_root/k"
  "TZ=UTC"
  "LANG=C"
  "LC_ALL=C"
  "GIT_CONFIG_NOSYSTEM=1"
  "GIT_CONFIG_GLOBAL=/dev/null"
  "npm_config_userconfig=/dev/null"
)

if [ "${PATH+x}" = "x" ]; then
  env_args+=("PATH=$PATH")
fi

for var in \
  CI \
  FALLOW_AUDIT_BASE \
  PI_DURABLE_DOCUMENT_RETENTION_MS \
  PETRUS_COVERAGE_FILE \
  NODE_COMPILE_CACHE \
  PNPM_HOME \
  npm_config_store_dir
do
  if [ "${!var+x}" = "x" ]; then
    env_args+=("$var=${!var}")
  fi
done

launching=1
set -m
env -i "${env_args[@]}" "$@" &
child_pid=$!
set +m
launching=0

if [ -n "$pending_signal" ]; then
  terminate_child_group "$pending_signal"
fi

status=0
wait "$child_pid" || status=$?
exit "$status"
