#!/usr/bin/env bash
# Test databases are disposable; skip the disk syncs that make every commit and
# per-test cleanup wait on the runner's disk. Expects the CI service on
# 127.0.0.1 with PGPASSWORD set.
set -euo pipefail
admin=(psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -Atq)
for setting in "fsync = off" "synchronous_commit = off" "full_page_writes = off"; do
  "${admin[@]}" -c "ALTER SYSTEM SET $setting"
done
"${admin[@]}" -c "SELECT pg_reload_conf()" > /dev/null
for _ in $(seq 1 20); do
  [ "$("${admin[@]}" -c "SHOW fsync")" = off ] && exit 0
  sleep 0.25
done
echo "PostgreSQL did not apply fsync = off" >&2
exit 1
