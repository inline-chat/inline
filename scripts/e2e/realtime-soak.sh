#!/usr/bin/env bash
# Opt-in soak of the real Swift client stack: three clients write to one chat through a proxy that
# cuts, freezes and refuses connections, and are killed on the way. Afterwards every client must
# hold every message once, in order. Uses a throwaway inline_e2e* database.
#
#   scripts/e2e/realtime-soak.sh [seconds] [seed]
#
# Debug builds of the client only know :8000, so the proxy listens there. Quit Inline debug apps
# first. INLINE_E2E_TEST_COMMAND replaces the default `swift test`; INLINE_E2E_PORT the port, for a
# client built for another one.
set -euo pipefail

SECONDS_OF_TROUBLE=${1:-60}
SEED=${2:-1}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK="$ROOT/.tmp/realtime-soak"
PORT=${INLINE_E2E_PORT:-8000}
SERVER_PORT=$((PORT + 1))
DATABASE=${INLINE_E2E_DATABASE:-inline_e2e_soak}
export DATABASE_URL="postgres://127.0.0.1:5432/$DATABASE"
export DATABASE_DIRECT_URL="$DATABASE_URL" DATABASE_CONNECTION_MODE=direct NODE_ENV=development

for port in "$PORT" "$SERVER_PORT"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Port $port is in use." >&2
    exit 1
  fi
done

mkdir -p "$WORK"
cd "$ROOT/server"
bun scripts/e2e/legacy-v3-upgrade.ts create-db
bun scripts/migrate.ts >"$WORK/migrate.log"
FIXTURES=()
for index in 1 2 3; do
  bun scripts/e2e/legacy-v3-upgrade.ts seed "$WORK/fixture-$index.json"
  FIXTURES+=("$WORK/fixture-$index.json")
done

trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
PORT=$SERVER_PORT bun src/index.ts >"$WORK/server.log" 2>&1 &
for _ in $(seq 1 60); do
  curl -fs -o /dev/null "http://localhost:$SERVER_PORT/.well-known/inline-protocol" && break
  sleep 1
done
bun "$ROOT/scripts/e2e/flaky-proxy.ts" "$PORT" "$SERVER_PORT" "$SECONDS_OF_TROUBLE" "$SEED" &

export INLINE_SOAK_SECONDS=$SECONDS_OF_TROUBLE
INLINE_SOAK_FIXTURES=$(IFS=:; echo "${FIXTURES[*]}")
export INLINE_SOAK_FIXTURES
cd "$ROOT/apple/InlineKit"
${INLINE_E2E_TEST_COMMAND:-swift test --filter} RealtimeSoakTests
