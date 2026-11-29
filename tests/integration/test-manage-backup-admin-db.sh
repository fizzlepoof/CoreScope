#!/usr/bin/env bash
# Real SQLite, real manage.sh CLI. Only the Docker transport and a checkpoint
# injection at the old raw-copy boundary are stubbed; no daemon is contacted.
set -euo pipefail

manage_sh=$(cd "$(dirname "$0")/../.." && pwd)/manage.sh
sqlite=$(command -v sqlite3) || { echo 'sqlite3 is required' >&2; exit 1; }
python=$(command -v python3) || { echo 'python3 is required' >&2; exit 1; }
scratch=$(mktemp -d)
writer_pid=
cleanup() {
  if [ -n "$writer_pid" ]; then
    kill "$writer_pid" 2>/dev/null || true
    wait "$writer_pid" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir "$scratch/bin"

# Use the current store's actual table definitions and seed revision.
awk '/`CREATE TABLE IF NOT EXISTS/{table=1} table || /`INSERT OR IGNORE INTO hash_regions_save_revision/ { sub(/^[[:space:]]*`/, ""); if (sub(/`,$/, ";")) table=0; print }' \
  "${manage_sh%/*}/internal/admindb/admindb.go" > "$scratch/admin-schema.sql"

cat > "$scratch/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -eu
case "$1" in
  compose)
    shift
    if [ "$1" = version ]; then exit 0; fi
    if [ "$1" = -f ]; then shift 2; fi
    printf '%s\n' "$*" >> "$FIXTURE/compose.log"
    case "$*" in
      'stop prod') exit "${STOP_STATUS:-0}" ;;
      'up -d prod') exit 0 ;;
    esac
    ;;
  ps)
    if [ "$RUNNING" = yes ]; then printf 'corescope-prod\n'; fi
    exit 0
    ;;
  cp)
    case "$2" in
      corescope-prod:/app/data/*) exec "$REAL_CP" "$CONTAINER_DATA/${2##*/}" "$3" ;;
    esac
    ;;
  exec|run)
    transport=$1
    shift
    if [ "$transport" = exec ]; then
      [ "$1" = corescope-prod ] && [ "$RUNNING" = yes ] || exit 92
      shift
    else
      [ "$1" = --rm ] || exit 92
      shift
      while [[ "$1" = --* || "$1" = -i ]]; do
        case "$1" in --network|--entrypoint|--mount) shift ;; esac
        shift
      done
      [ "$1" = corescope:latest ] || exit 92
      shift
      set -- sh "$@"
    fi
    [ "$1" = sh ] && [ "$2" = -c ] || exit 92
    printf '%s\n' "$transport" >> "$FIXTURE/transport.log"
    args=()
    for arg in "$@"; do
      case "$arg" in
        /app/data/admin.db) args+=("$CONTAINER_DATA/admin.db") ;;
        *) args+=("$arg") ;;
      esac
    done
    exec "${args[@]}"
    ;;
esac
printf 'Unexpected Docker invocation: %s\n' "$*" >&2
exit 91
STUB

cat > "$scratch/bin/cp" <<'STUB'
#!/usr/bin/env bash
set -eu
"$REAL_CP" "$@"
if [ "${CHECKPOINT_ON_COPY:-no}" = yes ] && [ "$1" = "$CONTAINER_DATA/admin.db" ]; then
  # The copied main file is readable but is missing the committed WAL row.
  [ "$(sqlite3 -readonly "$2" 'PRAGMA quick_check; SELECT count(*) FROM hash_region_proposals;')" = $'ok\n0' ]
  [ "$(sqlite3 "$1" 'PRAGMA wal_checkpoint(TRUNCATE);')" = '0|0|0' ]
  printf 'checkpoint observed\n' > "$FIXTURE/checkpoint"
fi
STUB
chmod +x "$scratch/bin/docker" "$scratch/bin/cp"
real_cp=$(command -v cp)

fixture() {
  if [ -n "$writer_pid" ]; then
    kill "$writer_pid" 2>/dev/null || true
    wait "$writer_pid" 2>/dev/null || true
    writer_pid=
  fi
  root="$scratch/$1"
  prod="$root/prod"
  container_data="$prod"
  running=yes
  stop_status=0
  checkpoint=no
  mkdir -p "$prod" "$root/work"
  printf 'synthetic current packet data\n' > "$prod/meshcore.db"
}

manage() (
  cd "$root/work"
  exec env -i PATH="$scratch/bin:$PATH" HOME="$root" TMPDIR="$scratch" \
    FIXTURE="$root" PROD_DATA_DIR="$prod" CONTAINER_DATA="$container_data" \
    RUNNING="$running" STOP_STATUS="$stop_status" CHECKPOINT_ON_COPY="$checkpoint" \
    REAL_CP="$real_cp" MQTT_BROKER=mqtts://broker.example:8883 \
    bash "$manage_sh" "$@"
)

wal_writer() {
  "$sqlite" "$container_data/admin.db" < "$scratch/admin-schema.sql"
  "$python" - "$container_data/admin.db" "$root/committed" <<'PY' &
import pathlib, sqlite3, sys, time
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
    db.execute('PRAGMA wal_autocheckpoint=0')
    db.execute("INSERT INTO hash_region_proposals (name,note,geometry_json,created_at,updated_at) VALUES ('fixture','committed in WAL','[]','fixture','fixture')")
    db.execute("INSERT INTO hash_region_proposal_events (proposal_id,revision,kind,actor_type,note,created_at) VALUES (1,1,'submitted','visitor','committed in WAL','fixture')")
    db.commit()
    pathlib.Path(sys.argv[2]).touch()
    time.sleep(60)
PY
  writer_pid=$!
  local i
  for ((i=0; i<100; i++)); do
    if [ -f "$root/committed" ]; then return 0; fi
    sleep .05
  done
  return 1
}

failures=0
run() {
  if "$@"; then
    printf 'PASS: %s\n' "$1"
  else
    printf 'FAIL: %s\n' "$1" >&2
    failures=$((failures + 1))
  fi
}

snapshot_has_wal_history() {
  local snapshot="$root/archive/admin.db" result source_count
  [ -f "$snapshot" ] || { echo 'snapshot missing' >&2; return 1; }
  result=$("$sqlite" -batch -bail -readonly "$snapshot" 'PRAGMA quick_check; SELECT count(*) FROM hash_region_proposals; SELECT note FROM hash_region_proposal_events;') || return 1
  source_count=$("$sqlite" -batch -bail -readonly "$container_data/admin.db" 'SELECT count(*) FROM hash_region_proposals;') || return 1
  if [ "$result" != $'ok\n1\ncommitted in WAL' ]; then
    printf 'source rows=%s; snapshot quick_check/rows/event note: %q\n' "$source_count" "$result" >&2
    return 1
  fi
  [ "$source_count" = 1 ] && [ ! -e "$root/archive/admin.db-wal" ] && [ ! -e "$root/archive/admin.db-shm" ]
}

backup_survives_checkpoint_between_raw_copies() {
  fixture checkpoint
  checkpoint=yes
  wal_writer || return 1
  manage backup "$root/archive" || return 1
  if [ -f "$root/checkpoint" ]; then echo 'deterministic checkpoint injected after copying the main file'; fi
  snapshot_has_wal_history
}

backup_includes_container_only_wal() {
  fixture container-only
  container_data="$root/container-data"
  mkdir "$container_data"
  wal_writer || return 1
  manage backup "$root/archive" || return 1
  snapshot_has_wal_history
}

backup_verifies_admin_schema() {
  fixture wrong-schema
  "$sqlite" "$prod/admin.db" 'CREATE TABLE unrelated (id INTEGER);' || return 1
  if manage backup "$root/archive" > "$root/result" 2>&1; then
    echo 'backup succeeded for an unrelated SQLite database' >&2
    return 1
  fi
  [ ! -e "$root/archive/admin.db" ] && ! grep -q 'Backup complete' "$root/result"
}

backup_offline_reads_retained_wal() {
  fixture offline
  running=no
  wal_writer || return 1
  # SIGKILL simulates an unclean exit: the committed WAL still exists.
  kill -KILL "$writer_pid" && { wait "$writer_pid" 2>/dev/null || :; } || return 1
  writer_pid=
  [ -s "$prod/admin.db-wal" ] || return 1
  manage backup "$root/archive" || return 1
  snapshot_has_wal_history
}

backup_warns_when_admin_is_absent() {
  fixture absent
  running=no
  manage backup "$root/archive" > "$root/result" 2>&1 || return 1
  grep -q 'admin.db not found' "$root/result" && [ ! -e "$root/archive/admin.db" ]
}

run backup_survives_checkpoint_between_raw_copies
run backup_includes_container_only_wal
run backup_verifies_admin_schema
run backup_offline_reads_retained_wal
run backup_warns_when_admin_is_absent
[ "$failures" = 0 ] || exit 1
