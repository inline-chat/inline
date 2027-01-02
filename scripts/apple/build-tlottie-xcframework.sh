#!/bin/bash
# Builds tlottie (Telegram's Lottie renderer, MIT) into the static CTLottie.xcframework that
# apple/InlineKit links to play animated stickers.
# To update: change the commit below, rerun, run the StickerMediaTests, commit the result.
# Needs Rust with the aarch64-apple-ios and aarch64-apple-ios-sim targets. Pass a tlottie checkout
# at that commit as the first argument to build without cloning.
set -euo pipefail

tlottie_commit="b6488610e87b568b58786af51c06d6c81acc57e1" # 1.0.7

script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH='' cd -- "$script_dir/../.." && pwd)"
out="$repo_root/apple/InlineKit/Frameworks/CTLottie.xcframework"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

src="${1:-}"
if [ -z "$src" ]; then
  src="$work/tlottie"
  git -c advice.detachedHead=false clone --quiet https://github.com/dkaraush/tlottie.git "$src"
  git -C "$src" -c advice.detachedHead=false checkout --quiet "$tlottie_commit"
fi
src="$(CDPATH='' cd -- "$src" && pwd)"
if [ "$(git -C "$src" rev-parse HEAD)" != "$tlottie_commit" ]; then
  echo "tlottie is not at $tlottie_commit" >&2
  exit 1
fi

# One binary can have three exception handlers ("Too many personality routines"), and the Mac app has them.
# So this must not bring its own, though it never unwinds: it is built without Rust's standard library,
# and without `format!`, whose precompiled half has one.
cp -R "$src" "$work/source"
src="$work/source"
/usr/bin/sed -i '' 's/let key = format!(\(.*\));$/let mut key = String::new(); let _ = core::fmt::write(\&mut key, format_args!(\1));/' \
  "$src/src/composition/json.rs"

# What CLottie calls. Everything else is made private to the object, so another Rust library in the app
# can't clash with it.
symbols=(
  _tlottie_new_with_options _tlottie_drop _tlottie_width _tlottie_height
  _tlottie_frame_rate _tlottie_frame_count _tlottie_render
)
printf '%s\n' "${symbols[@]}" > "$work/symbols"

build() { # slice, Rust target, linker platform, minimum version
  (cd "$src" && MACOSX_DEPLOYMENT_TARGET=15.0 IPHONEOS_DEPLOYMENT_TARGET=18.0 \
    cargo rustc --quiet --locked --lib --profile release-nostd --no-default-features --features c-api,no-std \
    --crate-type staticlib \
    --target "$2" --target-dir "$work/target")
  mkdir -p "$work/$1"
  xcrun ld -r -arch arm64 -platform_version "$3" "$4" "$4" \
    $(printf -- '-u %s ' "${symbols[@]}") -exported_symbols_list "$work/symbols" \
    "$work/target/$2/release-nostd/libtlottie.a" -o "$work/$1/tlottie.o"
  if nm "$work/$1/tlottie.o" | grep -q "_Unwind_\|gcc_except_tab" || otool -l "$work/$1/tlottie.o" | grep -q __gcc_except_tab; then
    echo "tlottie for $1 has an exception handler" >&2
    exit 1
  fi
  strip -S -x "$work/$1/tlottie.o"
  libtool -static -o "$work/$1/libtlottie.a" "$work/$1/tlottie.o"
}

build macos aarch64-apple-darwin macos 15.0
build ios aarch64-apple-ios ios 18.0
build simulator aarch64-apple-ios-sim ios-simulator 18.0

# No module map: only CLottie includes the header, and a second static framework with a module map
# at the top of its headers collides with CTinyASR's in Xcode.
mkdir -p "$work/headers/tlottie"
cp "$src/include/tlottie.h" "$work/headers/tlottie/"

rm -rf "$out"
xcodebuild -create-xcframework \
  -library "$work/macos/libtlottie.a" -headers "$work/headers" \
  -library "$work/ios/libtlottie.a" -headers "$work/headers" \
  -library "$work/simulator/libtlottie.a" -headers "$work/headers" \
  -output "$out" >/dev/null
cp "$src/LICENSE" "$out/LICENSE"

echo "Built $out from tlottie $tlottie_commit"
du -sh "$out"
