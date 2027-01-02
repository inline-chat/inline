#!/usr/bin/env bash
# Builds the shared core for each platform whose Rust target is installed, replays every script
# through both hosts, and prints how long a step takes in each.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT="$ROOT/target/core-abi"
cd "$ROOT"

for target in $(rustup target list --installed); do
  echo "check $target"
  cargo check -q -p inline-core-abi --target "$target"
done

cargo build -q -p inline-core-abi --profile wasm --target wasm32-unknown-unknown
WASM="$ROOT/target/wasm32-unknown-unknown/wasm/inline_core_abi.wasm"
echo "web: $(($(wc -c <"$WASM") / 1024)) KB, $(($(gzip -9 -c "$WASM" | wc -c) / 1024)) KB compressed"
bun test --cwd "$HERE/hosts/web" core.test.ts
bun "$HERE/hosts/web/speed.ts"

cargo run -q --release -p inline-core --features json --example steps

if command -v swiftc >/dev/null; then
  cargo build -q -p inline-core-abi --release
  mkdir -p "$OUT"
  printf 'module CInlineCore { header "%s" export * }\n' "$HERE/include/inline_core.h" >"$OUT/module.modulemap"
  swiftc -O -I "$OUT" "$HERE"/hosts/swift/*.swift "$ROOT/target/release/libinline_core_abi.a" -o "$OUT/replay"
  "$OUT/replay" "$ROOT/conformance/realtime"
fi
