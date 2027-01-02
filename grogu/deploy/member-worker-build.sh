#!/bin/bash
set -euo pipefail
umask 077
[ "$#" -ge 1 ] && [ "$#" -le 2 ] &&
  [ "${2-}" = "" -o "${2-}" = --tests -o "${2-}" = --service -o "${2-}" = --retained-proof ] &&
  [ "$(uname -s):$(uname -m)" = Darwin:arm64 ] && [ "$(id -u)" -ne 0 ] || {
  echo "Usage: bash member-worker-build.sh /absolute/private/stage [--tests|--service|--retained-proof] (arm64 operator, no sudo)" >&2
  exit 64
}
stage="$1"
[[ "$stage" = /* ]] && [ -d "$stage" ] && [ ! -L "$stage" ] &&
  [ "$(stat -f '%u:%Lp' "$stage")" = "$(id -u):700" ] || exit 77
source_dir="$(cd "$(dirname "$0")" && pwd)"
if [ "${2-}" = --retained-proof ]; then
  [ ! -e "$stage/member-worker-retained-proof" ] &&
    [ ! -L "$stage/member-worker-retained-proof" ] || exit 73
  xcrun swiftc -O -warnings-as-errors -parse-as-library -D MEMBER_WORKER_TEST \
    "$source_dir/member-worker.swift" "$source_dir/member-worker-service.swift" \
    "$source_dir/member-worker-network.swift" "$source_dir/member-worker-json.swift" \
    "$source_dir/member-worker-boot.swift" "$source_dir/proof/member-worker-retained-proof.swift" \
    -o "$stage/member-worker-retained-proof"
  /usr/bin/codesign --force --sign - --entitlements "$source_dir/member-worker.entitlements.plist" \
    "$stage/member-worker-retained-proof"
  /usr/bin/codesign --verify --strict "$stage/member-worker-retained-proof"
  chmod 700 "$stage/member-worker-retained-proof"
  exit 0
fi
if [ "${2-}" = --tests ]; then
  [ ! -e "$stage/member-worker-tests" ] && [ ! -L "$stage/member-worker-tests" ] &&
    [ ! -e "$stage/main.swift" ] && [ ! -L "$stage/main.swift" ] || exit 73
  for media in root.img kernel initrd seed.iso control.iso; do
    if [[ ! -f "$stage/$media" || ! -r "$stage/$media" ]]; then
      printf 'Swift tests require prepared boot media: %s is missing or unreadable.\n' "$stage/$media" >&2
      exit 66
    fi
  done
  cp "$source_dir/tests/member-worker-tests.swift" "$stage/main.swift"
  trap 'if [ "$?" -eq 0 ]; then rm -f "$stage/main.swift"; fi' EXIT
  xcrun swiftc -O -warnings-as-errors -D MEMBER_WORKER_TEST \
    "$source_dir/member-worker.swift" "$source_dir/member-worker-service.swift" \
    "$source_dir/member-worker-network.swift" \
    "$source_dir/member-worker-json.swift" \
    "$source_dir/member-worker-boot.swift" \
    "$stage/main.swift" -o "$stage/member-worker-tests"
  /usr/bin/codesign --force --sign - --entitlements "$source_dir/member-worker.entitlements.plist" "$stage/member-worker-tests"
  /usr/bin/codesign --verify --strict "$stage/member-worker-tests"
  exchange_status=0
  exchange_result=$("$stage/member-worker-tests" "$stage" workspace-open-eof 2>&1) ||
    exchange_status=$?
  if [[ $exchange_status != 70 ]] ||
    ! printf '%s\n' "$exchange_result" |
      grep -Eq '^Guest exchange or job settlement is unconfirmed \(workspace\.open\): .* Worker stopped\. Installed disk retained; member readiness is not implied\.$'; then
    printf '%s\n' "$exchange_result" >&2
    exit 1
  fi
  echo "A stalled workspace exchange escalated to a forced stop and retained custody until the terminal VM callback."
  "$stage/member-worker-tests" "$stage" release-stop
  "$stage/member-worker-tests" "$stage" disk-growth
  "$stage/member-worker-tests" "$stage"
  panic_status=0
  panic_result=$("$stage/member-worker-tests" "$stage" kernel-panic 2>&1) || panic_status=$?
  if [[ $panic_status != 69 ]] ||
    ! printf '%s\n' "$panic_result" | grep -Fxq \
      'Guest kernel panic. Worker will restart on demand. Worker stopped. Installed disk retained; member readiness is not implied.'; then
    printf '%s\n' "$panic_result" >&2
    exit 1
  fi
  echo "Kernel panic retired the worker through native stop settlement."
  filesystem_status=0
  filesystem_result=$("$stage/member-worker-tests" "$stage" root-check-failed 2>&1) ||
    filesystem_status=$?
  if [[ $filesystem_status != 69 ]] ||
    ! printf '%s\n' "$filesystem_result" | grep -Fxq \
      'Guest root check failed (ERROR_FS). Disk recovery is required. Worker stopped. Installed disk retained; member readiness is not implied.'; then
    printf '%s\n' "$filesystem_result" >&2
    exit 1
  fi
  "$stage/member-worker-tests" "$stage" root-check-blocked
  rm "$stage/root-check-test.img"
  echo "Failed root check stopped the worker and fenced the unchanged disk across process exit."
  exit 0
fi
if [ "${2-}" = --service ]; then
  [ ! -e "$stage/worker" ] && [ ! -L "$stage/worker" ] || exit 73
  xcrun swiftc -O -warnings-as-errors -parse-as-library -D MEMBER_WORKER_SERVICE \
    "$source_dir/member-worker.swift" "$source_dir/member-worker-service.swift" \
    "$source_dir/member-worker-network.swift" "$source_dir/member-worker-json.swift" \
    "$source_dir/member-worker-boot.swift" -o "$stage/worker"
  /usr/bin/codesign --force --sign - --entitlements "$source_dir/member-worker.entitlements.plist" "$stage/worker"
  /usr/bin/codesign --verify --strict "$stage/worker"
  echo "Built candidate entrypoint source. Ad-hoc signing is not final distribution or installed acceptance; installer payload pins remain required."
  exit 0
fi
[ ! -e "$stage/member-worker" ] && [ ! -L "$stage/member-worker" ] || exit 73
xcrun swiftc -O -warnings-as-errors -parse-as-library \
  "$source_dir/member-worker.swift" "$source_dir/member-worker-service.swift" \
  "$source_dir/member-worker-network.swift" "$source_dir/member-worker-json.swift" \
  "$source_dir/member-worker-boot.swift" -o "$stage/member-worker"
/usr/bin/codesign --force --sign - --entitlements "$source_dir/member-worker.entitlements.plist" "$stage/member-worker"
/usr/bin/codesign --verify --strict "$stage/member-worker"
echo "Built ad-hoc entitled prototype. This is not a production service installation."
