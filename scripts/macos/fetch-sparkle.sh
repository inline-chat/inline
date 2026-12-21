#!/usr/bin/env bash
# Downloads and unpacks Sparkle's release zip, only when its SHA-256 matches the pin below.
# The framework ships inside Inline signed with our Developer ID, and sign_update from the
# same zip handles the update signing key.
# Usage: fetch-sparkle.sh <version> <dir>
set -euo pipefail

version="${1:?usage: fetch-sparkle.sh <version> <dir>}"
dir="${2:?usage: fetch-sparkle.sh <version> <dir>}"

# A folder unpacked earlier is used as it is.
[[ -f "$dir/Sparkle.xcframework/Info.plist" ]] && exit 0

case "$version" in
  # The release asset's digest on GitHub, matched by a copy downloaded before.
  2.9.3) expected=3a5d7fd698acc39c122e75764ed3614b472b284cc483f32ae7006d86c513370c ;;
  *)
    echo "No SHA-256 pinned for Sparkle $version. Add it to scripts/macos/fetch-sparkle.sh from the release asset's digest: gh api repos/sparkle-project/Sparkle/releases/tags/$version" >&2
    exit 1
    ;;
esac

mkdir -p "$dir"
download=$(mktemp "$dir/.sparkle.zip.XXXXXX")
trap 'rm -f "$download"' EXIT
curl -fsSL --retry 3 "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-for-Swift-Package-Manager.zip" -o "$download"
actual=$(shasum -a 256 "$download" | awk '{print $1}')
if [[ "$actual" != "$expected" ]]; then
  echo "The Sparkle $version download has SHA-256 $actual, not the pinned $expected. It was not used." >&2
  exit 1
fi
mv -f "$download" "$dir/sparkle.zip"
unzip -qo "$dir/sparkle.zip" -d "$dir"
