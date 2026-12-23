#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 4 ]]; then
  echo 'usage: resolve-ci-packages.sh project scheme derived-data log-path' >&2
  exit 2
fi

project="$1"
scheme="$2"
derived_data="$3"
log_path="$4"
mkdir -p "$(dirname "$log_path")"
touch "$log_path"

# Retry only resolution; compilation errors must still fail on the first build.
# Packages come only at the versions in the checked-in Package.resolved. Without the flag,
# xcodebuild resolves a missing or out-of-date file on its own and builds with what it picked.
for attempt in 1 2 3; do
  echo "Resolving $scheme packages (attempt $attempt/3)"
  lines_before="$(wc -l < "$log_path")"
  if xcodebuild \
    -project "$project" \
    -scheme "$scheme" \
    -derivedDataPath "$derived_data" \
    -disableAutomaticPackageResolution \
    -resolvePackageDependencies 2>&1 | tee -a "$log_path"; then
    exit 0
  fi
  # A file that does not match the manifests fails the same way every time: no retry.
  if tail -n "+$((lines_before + 1))" "$log_path" \
    | grep -E 'out-of-date resolved file|resolved file is required' >/dev/null; then
    echo "error: Package.resolved does not match the package manifests. Resolve in Xcode and commit the file." >&2
    exit 1
  fi
  if [[ "$attempt" == 3 ]]; then
    echo "error: $scheme package resolution failed after three attempts" >&2
    exit 1
  fi
  sleep "$((attempt * 5))"
done
