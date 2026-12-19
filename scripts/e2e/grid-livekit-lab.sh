#!/usr/bin/env bash
# Opt-in lab for Grid calls: the real session, audio engine, RTC engine and LiveKit driver against a
# LiveKit server on loopback. Audio is in memory, so no microphone or speaker is opened and nothing
# is heard. Needs `brew install livekit livekit-cli`.
#
#   scripts/e2e/grid-livekit-lab.sh                 every scenario
#   scripts/e2e/grid-livekit-lab.sh stall           scenarios whose name matches
#   GRID_LIVEKIT_SOAK_SECONDS=600 GRID_LIVEKIT_SOAK_SEED=42 scripts/e2e/grid-livekit-lab.sh soak
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
GRID_LIVEKIT_SERVER=${GRID_LIVEKIT_SERVER:-$(command -v livekit-server)}
GRID_LIVEKIT_CLI=${GRID_LIVEKIT_CLI:-$(command -v lk)}
export GRID_LIVEKIT_SERVER GRID_LIVEKIT_CLI

cd "$ROOT/apple/InlineKit"
exec xcrun swift test --no-parallel --filter "GridLiveKitLabTests${1:+/$1}"
