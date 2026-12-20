#!/bin/bash
# Builds libvpx (VP8 and VP9, decoding only, BSD) into the static CVPX.xcframework that
# apple/InlineKit links to convert WebM videos to MP4 before they are sent.
# To update: change the tag and commit below, rerun, run the WebMVideoTests, commit the result.
# Pass a libvpx checkout at that commit as the first argument to build without the network.
set -euo pipefail

vpx_tag="v1.17.0"
vpx_commit="6df3ec34557879fff673706f4a1d9fbd0f3a6f0e"

script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH='' cd -- "$script_dir/../.." && pwd)"
out="$repo_root/apple/InlineKit/Frameworks/CVPX.xcframework"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

src="${1:-}"
if [ -z "$src" ]; then
  src="$work/libvpx"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$vpx_tag" \
    https://github.com/webmproject/libvpx.git "$src"
fi
src="$(CDPATH='' cd -- "$src" && pwd)"
if [ "$(git -C "$src" rev-parse HEAD)" != "$vpx_commit" ]; then
  echo "libvpx is not at $vpx_tag ($vpx_commit)" >&2
  exit 1
fi

# 10-bit video and anything over 5120 pixels on a side is refused by the decoder; the apps send
# those files as they are.
flags=(
  --disable-examples --disable-tools --disable-docs --disable-unit-tests
  --disable-vp8-encoder --disable-vp9-encoder
  --disable-postproc --disable-vp9-postproc --disable-vp9-highbitdepth
  --disable-webm-io --disable-libyuv
  --size-limit=5120x5120
)

build() { # slice, libvpx target, compiler flags
  mkdir -p "$work/$1"
  cd "$work/$1"
  if ! { "$src/configure" --target="$2" "${flags[@]}" --extra-cflags="$3" && make -j4; } >build.log 2>&1; then
    tail -40 build.log >&2
    return 1
  fi
  strip -S "libvpx.a" 2>/dev/null || true
}

build macos arm64-darwin24-gcc "-mmacosx-version-min=15.0" &
macos=$!
build ios arm64-darwin-gcc "-miphoneos-version-min=18.0" &
ios=$!
wait "$macos"
wait "$ios"

# libvpx has no arm64 simulator target. Its code has nothing device-only in it, so the simulator
# slice is the device one with its objects marked as built for the simulator.
mkdir -p "$work/simulator/objects"
cd "$work/simulator/objects"
ar x "$work/ios/libvpx.a"
if [ "$(ls ./*.o | wc -l)" -ne "$(ar t "$work/ios/libvpx.a" | grep -c '\.o$')" ]; then
  echo "Two libvpx objects share a name, so the simulator slice would be missing one" >&2
  exit 1
fi
for object in ./*.o; do
  xcrun vtool -set-build-version iossim 18.0 18.0 -replace -output "$object" "$object"
done
libtool -static -o "$work/simulator/libvpx.a" ./*.o

# No module map: only CWebM's C++ includes these, and a second static framework with a module map
# at the top of its headers collides with CTinyASR's in Xcode.
mkdir -p "$work/headers/vpx"
cp "$src"/vpx/{vp8,vp8dx,vpx_codec,vpx_decoder,vpx_frame_buffer,vpx_image,vpx_integer}.h "$work/headers/vpx/"

rm -rf "$out"
mkdir -p "$(dirname "$out")"
xcodebuild -create-xcframework \
  -library "$work/macos/libvpx.a" -headers "$work/headers" \
  -library "$work/ios/libvpx.a" -headers "$work/headers" \
  -library "$work/simulator/libvpx.a" -headers "$work/headers" \
  -output "$out" >/dev/null
cp "$src/LICENSE" "$out/LICENSE"
cp "$src/PATENTS" "$out/PATENTS"

echo "Built $out from libvpx $vpx_tag"
du -sh "$out"
