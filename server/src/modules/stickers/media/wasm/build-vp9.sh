#!/bin/bash
# Builds vp9.wasm: libvpx's VP9 decoder (BSD, see vp9.LICENSE and vp9.PATENTS) with the small interface in vp9.c.
# libvpx is pinned to the version the Apple apps link (scripts/apple/build-vpx-xcframework.sh).
# Needs Zig 0.13 as the C compiler: pass its path, or have `zig` on PATH. `pip download ziglang==0.13.0` has it.
#
# tlottie.wasm is not built here. It is the browser build of https://github.com/dkaraush/tlottie at
# 758c7cb74444f1c3c9923065c40fdb3aad8b7d60 (MIT, see tlottie.LICENSE), as vendored by Telegram's web client.
set -euo pipefail

vpx_tag="v1.17.0"
vpx_commit="6df3ec34557879fff673706f4a1d9fbd0f3a6f0e"

here="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
zig="${1:-zig}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$vpx_tag" \
  https://github.com/webmproject/libvpx.git "$work/libvpx"
if [ "$(git -C "$work/libvpx" rev-parse HEAD)" != "$vpx_commit" ]; then
  echo "libvpx is not at $vpx_tag ($vpx_commit)" >&2
  exit 1
fi

mkdir "$work/shim" "$work/build"
cat > "$work/shim/setjmp.h" <<'H'
#ifndef INLINE_SETJMP_H
#define INLINE_SETJMP_H
// WebAssembly has no setjmp. libvpx jumps only when a file is damaged: trap, and the caller drops the instance.
typedef int jmp_buf[1];
#define setjmp(env) ((void)(env), 0)
_Noreturn static inline void longjmp(jmp_buf env, int value) { (void)env; (void)value; __builtin_trap(); }
#endif
H
wrap() { printf '#!/bin/sh\nexec "%s" %s "$@"\n' "$zig" "$2" > "$work/$1"; chmod +x "$work/$1"; }
wrap cc "cc -target wasm32-wasi -I $work/shim"
wrap cxx "c++ -target wasm32-wasi"
wrap ar "ar"

cd "$work/build"
CC="$work/cc" CXX="$work/cxx" AR="$work/ar" LD="$work/cc" "$work/libvpx/configure" --target=generic-gnu \
  --disable-examples --disable-tools --disable-docs --disable-unit-tests \
  --disable-vp8 --disable-vp9-encoder --disable-postproc --disable-vp9-postproc --disable-vp9-highbitdepth \
  --disable-webm-io --disable-libyuv --disable-multithread --disable-runtime-cpu-detect \
  --size-limit=1024x1024 --extra-cflags=-Os
make -j4 libvpx.a

"$zig" cc -target wasm32-wasi -mexec-model=reactor -Os -flto \
  -I"$work/shim" -I"$work/libvpx" -I. "$here/vp9.c" libvpx.a \
  -Wl,--strip-all -Wl,--gc-sections -Wl,-z,stack-size=1048576 -o "$here/vp9.wasm"
chmod 644 "$here/vp9.wasm"
