#!/usr/bin/env bash
# Builds inline-ffi, generates Swift and Kotlin bindings, compiles the Swift
# host harness and runs it against a local Inline server.
#
#   crates/ffi/harness/run.sh <server-log> [api-base] [realtime-url]
#
# The server must run with NODE_ENV=development so login codes go to its log.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
log="${1:?server log path}"
api="${2:-http://localhost:8000/v1}"
realtime="${3:-ws://localhost:8000/realtime}"
out="${HARNESS_OUT:-$root/target/ffi-harness}"
profile="${HARNESS_PROFILE:-debug}"

cd "$root"
if [[ "$profile" == release ]]; then
  cargo build -q -p inline-ffi --release
else
  cargo build -q -p inline-ffi
fi
lib="$root/target/$profile/libinline_ffi.dylib"

rm -rf "$out/swift" "$out/kotlin"
mkdir -p "$out/swift" "$out/kotlin"
cargo run -q -p inline-ffi --features bindgen --bin uniffi-bindgen -- \
  generate --library "$lib" --language swift --out-dir "$out/swift"
cargo run -q -p inline-ffi --features bindgen --bin uniffi-bindgen -- \
  generate --library "$lib" --language kotlin --no-format --out-dir "$out/kotlin"

swiftc -swift-version 5 -O \
  -Xcc -fmodule-map-file="$out/swift/inline_ffiFFI.modulemap" -I "$out/swift" \
  -L "$root/target/$profile" -linline_ffi \
  "$out/swift/inline_ffi.swift" "$here/main.swift" -o "$out/harness"

DYLD_LIBRARY_PATH="$root/target/$profile" "$out/harness" "$api" "$realtime" "$log" "$out/data"
