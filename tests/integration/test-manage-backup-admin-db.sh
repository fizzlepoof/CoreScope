#!/usr/bin/env bash
# PRO-1427 finding 11: manage.sh full backup/restore must cover admin.db —
# the ONE database holding admin accounts, approved hash-region definitions
# and the permanent proposal/event history. Before this regression, cmd_backup
# copied only meshcore.db/config.json/Caddyfile/theme.json and silently
# dropped admin.db, so a "successful" full backup could lose every proposal
# record. This test drives the REAL cmd_backup/cmd_restore functions from
# manage.sh (sourced with docker stubbed out) against disposable data dirs:
# a populated admin state must survive backup → wipe → restore byte-for-byte,
# and a backup taken without admin.db must warn instead of pretending.
set -u

test_dir=$(cd "$(dirname "$0")" && pwd)
repository_root=$(node -p "require(process.argv[1]).repositoryRoot" "$test_dir/../helpers/repository-root.js")
manage_sh="$repository_root/manage.sh"

if [ ! -f "$manage_sh" ]; then
  echo "FAIL: manage.sh not found at $manage_sh"
  exit 1
fi

failures=0
say_pass() { echo "PASS: $1"; }
say_fail() { echo "FAIL: $1"; failures=$((failures + 1)); }

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# manage.sh resolves its compose adapter at source-time: it needs either
# `docker compose` or a docker-compose binary on PATH. The test host may have
# neither, so tests prepend a stub dir to PATH that provides a no-op
# docker-compose; per-test docker() functions still shadow the real binary.
compose_stub_dir="$scratch/compose-stub"
mkdir -p "$compose_stub_dir"
printf '#!/bin/sh\nexit 1\n' > "$compose_stub_dir/docker-compose"
chmod +x "$compose_stub_dir/docker-compose"

# --- Test 1: behavioral round trip — populated admin state survives --------
# backup → data-dir wipe → restore, byte-for-byte, including sidecars.
prod_data="$scratch/prod-data"
mkdir -p "$prod_data"
printf 'ADMINDB-POPULATED-BYTES' > "$prod_data/admin.db"
printf 'WALSIDECAR' > "$prod_data/admin.db-wal"
printf 'meshcore-bytes' > "$prod_data/meshcore.db"
printf '{"mqttBroker":"tcp://localhost:1883"}' > "$prod_data/config.json"

(
  cd "$repository_root" || exit 1
  # Stub every external side effect manage.sh may reach during backup.
  docker() { return 1; }                       # no container running
  container_running() { return 1; }
  is_true() { [ "${1:-}" = "true" ]; }
  log()     { :; }
  warn()    { echo "WARN: $*" >&2; }
  info()    { :; }
  err()     { echo "ERR: $*" >&2; }
  export PATH="$compose_stub_dir:$PATH"
  export PROD_DATA_DIR="$prod_data"
  export CORESCOPE_MANAGE_LIBRARY_MODE=true
  # shellcheck disable=SC1090
  . "$manage_sh"
  cmd_backup "$scratch/backup-1"
) || { say_fail "cmd_backup exited non-zero with a populated admin.db"; }

if [ -f "$scratch/backup-1/admin.db" ] && cmp -s "$prod_data/admin.db" "$scratch/backup-1/admin.db"; then
  say_pass "cmd_backup copies admin.db into the full backup"
else
  say_fail "cmd_backup omitted or altered admin.db (finding 11: proposal history silently unbacked)"
fi
if [ -f "$scratch/backup-1/admin.db-wal" ] && cmp -s "$prod_data/admin.db-wal" "$scratch/backup-1/admin.db-wal"; then
  say_pass "cmd_backup copies admin.db WAL sidecar when present"
else
  say_fail "cmd_backup omitted the admin.db WAL sidecar"
fi

# Simulate data loss, then restore from the backup directory.
rm -f "$prod_data/admin.db" "$prod_data/admin.db-wal"
(
  cd "$repository_root" || exit 1
  docker() { return 1; }
  container_running() { return 1; }
  is_true() { [ "${1:-}" = "true" ]; }
  log()     { :; }
  warn()    { echo "WARN: $*" >&2; }
  info()    { :; }
  err()     { echo "ERR: $*" >&2; }

  dc_prod()     { :; }          # no real container to stop
  launch_prod() { :; }          # no real container to launch
  export MQTT_BROKER="mqtts://broker.example:8883"  # satisfy restore's real MQTT preflight
  export PATH="$compose_stub_dir:$PATH"
  export PROD_DATA_DIR="$prod_data"
  export CORESCOPE_MANAGE_LIBRARY_MODE=true
  # shellcheck disable=SC1090
  . "$manage_sh"
  printf 'y\n' | { cmd_restore "$scratch/backup-1"; } >/dev/null
) || say_fail "cmd_restore exited non-zero restoring admin.db"

if [ -f "$prod_data/admin.db" ] && cmp -s "$scratch/backup-1/admin.db" "$prod_data/admin.db"; then
  say_pass "cmd_restore puts admin.db back byte-for-byte into the data dir"
else
  say_fail "cmd_restore did not restore admin.db from a full backup directory"
fi

# --- Test 2: missing admin.db must be an explicit warning, not silence -----
prod_data2="$scratch/prod-data-no-admin"
mkdir -p "$prod_data2"
printf 'meshcore-bytes' > "$prod_data2/meshcore.db"
warn_capture="$scratch/warn2.txt"
(
  exec >> "$warn_capture" 2>&1
  cd "$repository_root" || exit 1
  docker() { return 1; }
  container_running() { return 1; }
  is_true() { [ "${1:-}" = "true" ]; }
  log()     { :; }
  warn()    { echo "WARN: $*" >> "$warn_capture"; }
  info()    { :; }
  err()     { echo "ERR: $*" >&2; }
  export PATH="$compose_stub_dir:$PATH"
  export PROD_DATA_DIR="$prod_data2"
  export CORESCOPE_MANAGE_LIBRARY_MODE=true
  # shellcheck disable=SC1090
  . "$manage_sh"
  cmd_backup "$scratch/backup-2"
) || say_fail "cmd_backup exited non-zero when admin.db is absent (should warn and continue)"

if [ -f "$warn_capture" ] && grep -qi 'admin\.db' "$warn_capture"; then
  say_pass "cmd_backup warns explicitly when admin.db is missing"
else
  say_fail "cmd_backup silently skipped a missing admin.db"
fi

# --- Test 3: source-shape guard — both workflows name admin.db -------------
if grep -q 'admin\.db' "$manage_sh"; then
  backup_section=$(sed -n '/^cmd_backup()/,/^}/p' "$manage_sh")
  restore_section=$(sed -n '/^cmd_restore()/,/^}/p' "$manage_sh")
  if echo "$backup_section" | grep -q 'admin\.db' && echo "$restore_section" | grep -q 'admin\.db'; then
    say_pass "both cmd_backup and cmd_restore reference admin.db"
  else
    say_fail "one of cmd_backup/cmd_restore still omits admin.db"
  fi
else
  say_fail "manage.sh never mentions admin.db"
fi

if [ "$failures" -ne 0 ]; then
  echo "FAIL: $failures manage.sh admin.db backup/restore check(s) failed"
  exit 1
fi
echo "all tests passed"
