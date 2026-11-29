#!/bin/bash
set -euo pipefail
umask 077
[ "$#" -ge 1 ] && [ "$#" -le 2 ] && [ "${2-}" = "" -o "${2-}" = --tests ] &&
  [ "$(uname -s):$(uname -m)" = Darwin:arm64 ] && [ "$(id -u)" -ne 0 ] || {
  echo "Usage: bash member-worker-build.sh /absolute/private/stage [--tests] (arm64 operator, no sudo)" >&2
  exit 64
}
stage="$1"
[[ "$stage" = /* ]] && [ -d "$stage" ] && [ ! -L "$stage" ] &&
  [ "$(stat -f '%u:%Lp' "$stage")" = "$(id -u):700" ] || exit 77
source_dir="$(cd "$(dirname "$0")" && pwd)"
if [ "${2-}" = --tests ]; then
  [ ! -e "$stage/member-worker-tests" ] && [ ! -L "$stage/member-worker-tests" ] &&
    [ ! -e "$stage/main.swift" ] && [ ! -L "$stage/main.swift" ] || exit 73
  cp "$source_dir/member-worker-tests.swift" "$stage/main.swift"
  trap 'rm -f "$stage/main.swift"' EXIT
  xcrun swiftc -warnings-as-errors -D MEMBER_WORKER_TEST \
    "$source_dir/member-worker.swift" "$stage/main.swift" -o "$stage/member-worker-tests"
  /usr/bin/codesign --force --sign - --entitlements "$source_dir/member-worker.entitlements.plist" "$stage/member-worker-tests"
  /usr/bin/codesign --verify --strict "$stage/member-worker-tests"
  "$stage/member-worker-tests" "$stage"
  exit 0
fi
[ ! -e "$stage/member-worker" ] && [ ! -L "$stage/member-worker" ] || exit 73
xcrun swiftc -warnings-as-errors -parse-as-library "$source_dir/member-worker.swift" -o "$stage/member-worker"
/usr/bin/codesign --force --sign - --entitlements "$source_dir/member-worker.entitlements.plist" "$stage/member-worker"
/usr/bin/codesign --verify --strict "$stage/member-worker"
echo "Built ad-hoc entitled prototype. This is not a production service installation."
