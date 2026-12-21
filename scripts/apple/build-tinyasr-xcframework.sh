#!/bin/bash
# Builds vendor/tinyasr (Telegram's on-device speech recognizer, GPL-3.0-or-later) and vendor/tinylid (its spoken
# language identifier, GPL-3.0) into the one static CTinyASR.xcframework that apple/InlineSpeech links.
# Rerun after updating either; commit the result.
set -euo pipefail

script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH='' cd -- "$script_dir/../.." && pwd)"
crate="$repo_root/apple/InlineSpeech/SpeechFFI"
out="$repo_root/apple/InlineSpeech/Frameworks/CTinyASR.xcframework"
target_dir="${CARGO_TARGET_DIR:-$crate/target}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

targets=(aarch64-apple-darwin x86_64-apple-darwin aarch64-apple-ios aarch64-apple-ios-sim)
rustup target add "${targets[@]}" >/dev/null

for target in "${targets[@]}"; do
  MACOSX_DEPLOYMENT_TARGET=15.0 IPHONEOS_DEPLOYMENT_TARGET=18.0 \
    cargo build --manifest-path "$crate/Cargo.toml" --release --lib \
    --target "$target" --target-dir "$target_dir"
done

lib() { echo "$target_dir/$1/release/libinline_speech_ffi.a"; }

mkdir -p "$work/headers" "$work/macos"
cp "$repo_root/vendor/tinyasr/include/tinyasr.h" "$repo_root/vendor/tinylid/include/tinylid.h" "$work/headers/"
cat >"$work/headers/module.modulemap" <<'EOF'
module CTinyASR {
  header "tinyasr.h"
  header "tinylid.h"
  export *
}
EOF

lipo -create "$(lib aarch64-apple-darwin)" "$(lib x86_64-apple-darwin)" -output "$work/macos/libinline_speech_ffi.a"
for slice in "$work/macos/libinline_speech_ffi.a" "$(lib aarch64-apple-ios)" "$(lib aarch64-apple-ios-sim)"; do
  strip -S -x "$slice" 2>/dev/null || true
done

rm -rf "$out"
xcodebuild -create-xcframework \
  -library "$work/macos/libinline_speech_ffi.a" -headers "$work/headers" \
  -library "$(lib aarch64-apple-ios)" -headers "$work/headers" \
  -library "$(lib aarch64-apple-ios-sim)" -headers "$work/headers" \
  -output "$out" >/dev/null

echo "Built $out"
du -sh "$out"
