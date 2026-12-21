#!/usr/bin/env bash
# Rewrites conformance/realtime from the Rust core, after a deliberate change.
set -euo pipefail
cd "$(dirname "$0")/.."
UPDATE_TRACES=1 cargo test -q -p inline-core --test client --test random -- --skip every_committed
rm -f conformance/realtime/lab-*.json
out="$(mktemp -d)"
(cd crates/netlab && cargo run -q --release -- --record "$out" --seeds 2 --variants v3,v2)
for file in "$out"/*.json; do
  mv "$file" "conformance/realtime/lab-$(basename "$file")"
done
cargo test -q -p inline-core --test client
