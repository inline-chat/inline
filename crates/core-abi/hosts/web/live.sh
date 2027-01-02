#!/usr/bin/env bash
# Runs live.ts against a local server on a throwaway inline_e2e* database.
#
#   crates/core-abi/hosts/web/live.sh [seconds]
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../../.." && pwd)
WORK="$ROOT/.tmp/core-abi-live"
PORT=${INLINE_E2E_PORT:-8023}
export DATABASE_URL="postgres://127.0.0.1:5432/${INLINE_E2E_DATABASE:-inline_e2e_core_abi}"
export DATABASE_DIRECT_URL="$DATABASE_URL" DATABASE_CONNECTION_MODE=direct NODE_ENV=development

mkdir -p "$WORK"
cd "$ROOT/server"
bun scripts/e2e/legacy-v3-upgrade.ts create-db >"$WORK/migrate.log"
bun scripts/migrate.ts >>"$WORK/migrate.log"
for name in one two three; do
  bun scripts/e2e/legacy-v3-upgrade.ts seed "$WORK/$name.json" >>"$WORK/migrate.log"
done
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
PORT=$PORT bun src/index.ts >"$WORK/server.log" 2>&1 &
for _ in $(seq 1 60); do
  curl -fs -o /dev/null "http://localhost:$PORT/.well-known/inline-protocol" && break
  sleep 1
done
bun "$HERE/live.ts" "ws://localhost:$PORT/realtime" "${1:-20}" "$WORK"/{one,two,three}.json
