#!/usr/bin/env bash
# Unpacks Sparkle's release zip, only when its SHA-256 matches the pin below. The framework
# ships inside Inline signed with our Developer ID, and sign_update from the same zip handles
# the update signing key.
#
# A folder this script unpacked has a marker and is used as is. Any other folder, such as one
# unpacked before the pin existed, is unpacked again from a zip that matches the pin: the one
# beside it if it matches, otherwise a new download.
# Usage: fetch-sparkle.sh <version> <dir>
set -euo pipefail

version="${1:?usage: fetch-sparkle.sh <version> <dir>}"
dir="${2:?usage: fetch-sparkle.sh <version> <dir>}"

case "$version" in
  # The release asset's digest on GitHub, matched by a copy downloaded before.
  2.9.3) expected=3a5d7fd698acc39c122e75764ed3614b472b284cc483f32ae7006d86c513370c ;;
  *)
    echo "No SHA-256 pinned for Sparkle $version. Add it to scripts/macos/fetch-sparkle.sh from the release asset's digest: gh api repos/sparkle-project/Sparkle/releases/tags/$version" >&2
    exit 1
    ;;
esac

marker="$dir/.sparkle-sha256"
if [[ -f "$dir/Sparkle.xcframework/Info.plist" && -f "$marker" && "$(<"$marker")" == "$expected" ]]; then
  exit 0
fi

sha256() { shasum -a 256 "$1" | awk '{print $1}'; }

mkdir -p "$dir"
# The marker goes before anything changes and comes back last, so an unpack that stops
# halfway is never trusted.
rm -f "$marker"
staging=$(mktemp -d "$dir/.sparkle-unpack.XXXXXX")
trap 'rm -rf "$staging"' EXIT

zip="$dir/sparkle.zip"
if [[ ! -f "$zip" || "$(sha256 "$zip")" != "$expected" ]]; then
  curl -fsSL --retry 3 "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-for-Swift-Package-Manager.zip" -o "$staging/sparkle.zip"
  actual=$(sha256 "$staging/sparkle.zip")
  if [[ "$actual" != "$expected" ]]; then
    echo "The Sparkle $version download has SHA-256 $actual, not the pinned $expected. It was not used." >&2
    exit 1
  fi
  mv -f "$staging/sparkle.zip" "$zip"
fi

# Replace each top-level entry of the zip whole, so nothing from an unchecked copy stays inside.
mkdir "$staging/tree"
unzip -q "$zip" -d "$staging/tree"
for entry in "$staging/tree"/*; do
  name=$(basename "$entry")
  rm -rf "${dir:?}/$name"
  mv "$entry" "$dir/$name"
done
printf '%s\n' "$expected" > "$marker"
