#!/usr/bin/env bash
# Unpacks Sparkle's release zip, only when its SHA-256 matches the pin below. The framework
# ships inside Inline signed with our Developer ID, and sign_update from the same zip handles
# the update signing key.
#
# Every run checks the zip (the copy kept beside the files if it matches the pin, otherwise a
# new download), unpacks it to a staging folder and compares that with the files here: every
# path, file content, execute bit and link target. Whatever differs is replaced from the
# checked zip, so a file changed since an earlier run is never used, and matching files are
# left alone.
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

sha256() { shasum -a 256 "$1" | awk '{print $1}'; }

# Every path under <root>/<name> without following links: folders, link targets, file
# SHA-256s and which files the owner can execute, sorted. A path that cannot be read shows up
# as an error line, so it differs.
listing() (
  cd "$1" || exit 0
  {
    find "./$2" -type d -print | sed 's/^/d /'
    find "./$2" -type l -print0 | while IFS= read -r -d '' link; do printf 'l %s -> %s\n' "$link" "$(readlink "$link")"; done
    find "./$2" -type f -exec shasum -a 256 {} + | sed 's/^/f /'
    find "./$2" -type f -perm -u+x -print | sed 's/^/x /'
    find "./$2" ! -type d ! -type l ! -type f -print | sed 's/^/? /'
  } 2>&1 | LC_ALL=C sort || true
)

mkdir -p "$dir"
staging=$(mktemp -d "$dir/.sparkle-unpack.XXXXXX")
trap 'rm -rf "$staging"' EXIT

# Work from a copy in staging, so the bytes checked are the bytes unpacked.
zip="$dir/sparkle.zip"
if [[ -f "$zip" ]]; then cp "$zip" "$staging/sparkle.zip"; fi
if [[ ! -f "$staging/sparkle.zip" || "$(sha256 "$staging/sparkle.zip")" != "$expected" ]]; then
  curl -fsSL --retry 3 "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-for-Swift-Package-Manager.zip" -o "$staging/sparkle.zip"
  actual=$(sha256 "$staging/sparkle.zip")
  if [[ "$actual" != "$expected" ]]; then
    echo "The Sparkle $version download has SHA-256 $actual, not the pinned $expected. It was not used." >&2
    exit 1
  fi
  cp -f "$staging/sparkle.zip" "$zip"
fi

# Replace a top-level entry of the zip whole when anything inside it differs.
mkdir "$staging/tree"
unzip -q "$staging/sparkle.zip" -d "$staging/tree"
for entry in "$staging/tree"/*; do
  name=$(basename "$entry")
  if [[ "$(listing "$staging/tree" "$name")" != "$(listing "$dir" "$name")" ]]; then
    rm -rf "${dir:?}/$name"
    mv "$entry" "$dir/$name"
  fi
done
