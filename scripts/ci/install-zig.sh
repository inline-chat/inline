#!/usr/bin/env bash
# Installs the Zig that cargo-zigbuild links the Linux CLI with, only when its tarball matches
# the pinned SHA-256 (from https://ziglang.org/download/index.json). Nothing comes from the
# Actions cache. Community mirrors are tried first in random order, as the Zig project asks of
# CI, then ziglang.org; the checksum makes every source safe.
# Usage: install-zig.sh <install-dir>   Prints the directory to put on PATH.
set -euo pipefail

version=0.17.1
dest="${1:?usage: install-zig.sh <install-dir>}"

case "$(uname -m)" in
  x86_64) arch=x86_64 expected=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a ;;
  aarch64 | arm64) arch=aarch64 expected=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795 ;;
  *)
    echo "No Zig $version is pinned for $(uname -m)." >&2
    exit 1
    ;;
esac
tarball="zig-$arch-linux-$version.tar.xz"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

sources=()
if mirrors=$(curl -fsSL --max-time 20 https://ziglang.org/download/community-mirrors.txt); then
  while IFS= read -r mirror; do
    [[ "$mirror" == https://* ]] && sources+=("$mirror/$tarball")
  done < <(printf '%s\n' "$mirrors" | awk 'BEGIN { srand() } { print rand() "\t" $0 }' | sort -n | cut -f2-)
fi
sources+=("https://ziglang.org/download/$version/$tarball")

for url in "${sources[@]}"; do
  rm -f "$work/$tarball"
  if ! curl -fsSL --max-time 300 "$url?source=inline-cli-release" -o "$work/$tarball"; then
    echo "Could not download $url." >&2
    continue
  fi
  actual=$(shasum -a 256 "$work/$tarball" | awk '{print $1}')
  if [[ "$actual" != "$expected" ]]; then
    echo "Skipped $url: SHA-256 $actual, not the pinned $expected." >&2
    continue
  fi
  rm -rf "$dest"
  mkdir -p "$dest"
  tar -xJf "$work/$tarball" -C "$dest" --strip-components=1
  test -x "$dest/zig"
  echo "Zig $version from $url, SHA-256 checked." >&2
  echo "$dest"
  exit 0
done
echo "No source served Zig $version with the pinned SHA-256." >&2
exit 1
