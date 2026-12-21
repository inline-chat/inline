#!/usr/bin/env bash
set -euo pipefail

script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH='' cd -- "$script_dir/../.." && pwd)"
platform="${1:-}"

case "$platform" in
  macos)
    scheme='Inline (macOS)'
    # The Mac app ships for Apple silicon only, like scripts/macos/build-direct.sh. Without the
    # arch, xcodebuild takes the first of the arm64 and x86_64 Mac destinations it finds.
    destination='platform=macOS,arch=arm64'
    platform_settings=('ARCHS=arm64')
    product='Inline.app'
    ;;
  ios)
    scheme='Inline (iOS)'
    destination='generic/platform=iOS'
    platform_settings=()
    product='InlineIOS.app'
    ;;
  *)
    echo 'usage: build-ci-app.sh macos|ios' >&2
    exit 2
    ;;
esac

# Pull requests build Debug only; main and manual runs also build the shipping Release.
case "${APPLE_CI_CONFIGURATIONS:-Debug Release}" in
  "Debug") configurations=(Debug) ;;
  "Debug Release") configurations=(Debug Release) ;;
  *)
    echo "error: APPLE_CI_CONFIGURATIONS must be 'Debug' or 'Debug Release'" >&2
    exit 2
    ;;
esac

derived_data="${APPLE_CI_DERIVED_DATA:-$RUNNER_TEMP/inline-$platform-derived-data}"
report_dir="${APPLE_CI_REPORT_DIR:-$RUNNER_TEMP/inline-$platform-reports}"
mkdir -p "$report_dir"

bash "$script_dir/resolve-ci-packages.sh" \
  "$repo_root/apple/Inline.xcodeproj" "$scheme" "$derived_data" \
  "$report_dir/$platform-package-resolution.log"

# The shipped macOS app is the direct release, which compiles with SPARKLE and links Sparkle
# (scripts/macos/build-direct.sh). Build Release the same way so `#if SPARKLE` code is compiled here too.
release_settings=()
if [[ "$platform" == macos ]]; then
  sparkle_version="${SPARKLE_VERSION:-2.9.3}"
  sparkle_dir="${SPARKLE_DIR:-$repo_root/.action/sparkle/$sparkle_version}"
  if [[ ! -f "$sparkle_dir/Sparkle.xcframework/Info.plist" ]]; then
    mkdir -p "$sparkle_dir"
    curl -fsSL "https://github.com/sparkle-project/Sparkle/releases/download/$sparkle_version/Sparkle-for-Swift-Package-Manager.zip" \
      -o "$sparkle_dir/sparkle.zip"
    unzip -qo "$sparkle_dir/sparkle.zip" -d "$sparkle_dir"
  fi
  sparkle_framework_path="$sparkle_dir/Sparkle.xcframework/macos-arm64_x86_64"
  if [[ ! -d "$sparkle_framework_path" ]]; then
    echo "error: Sparkle framework path not found: $sparkle_framework_path" >&2
    exit 1
  fi
  # xcodebuild expands $(inherited), not the shell: the single quotes are intended.
  # shellcheck disable=SC2016
  release_settings=(
    'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) SPARKLE'
    "FRAMEWORK_SEARCH_PATHS=$sparkle_framework_path"
    'OTHER_LDFLAGS=-framework Sparkle'
  )
fi

for configuration in "${configurations[@]}"; do
  settings=(${platform_settings[@]+"${platform_settings[@]}"})
  if [[ "$configuration" == Release ]]; then
    settings+=(${release_settings[@]+"${release_settings[@]}"})
  fi
  echo "Building $scheme $configuration for $destination${settings[*]+ ${settings[*]}}"
  xcodebuild \
    -project "$repo_root/apple/Inline.xcodeproj" \
    -scheme "$scheme" \
    -configuration "$configuration" \
    -destination "$destination" \
    -derivedDataPath "$derived_data" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    ${settings[@]+"${settings[@]}"} \
    build 2>&1 | tee "$report_dir/$platform-$configuration.log"

  product_path="$derived_data/Build/Products/$configuration/$product"
  if [[ "$platform" == macos ]]; then
    if [[ "$configuration" == Debug ]]; then
      product_path="$derived_data/Build/Products/$configuration/Inline Debug.app"
    fi
    info_plist="$product_path/Contents/Info.plist"
  else
    product_path="$derived_data/Build/Products/$configuration-iphoneos/$product"
    info_plist="$product_path/Info.plist"
  fi
  if [[ ! -f "$info_plist" ]]; then
    echo "error: missing $info_plist" >&2
    exit 1
  fi
  /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$info_plist"
done
