#!/bin/bash
set -euo pipefail

if [[ ! "${1-}" =~ ^[a-f0-9]{40}$ ||
      ( "$#" != 1 && ( "$#" != 3 || "${2-}" != --host-only-from || ! "${3-}" =~ ^[a-f0-9]{40}$ ) ) ]]; then
  echo "Usage: bash grogu/deploy/build-protected-backend.sh FULL_BACKEND_SHA [--host-only-from PREVIOUS_SHA]" >&2
  exit 64
fi
cd "$(dirname "$0")/../.."
if [[ "$(git rev-parse HEAD)" != "$1" || -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Build the protected backend from the clean reviewed source commit." >&2
  exit 65
fi
if [[ $# == 3 ]]; then
  /usr/bin/python3 -B -I -S grogu/deploy/check-host-only-guest.py "$3" "$1"
fi

storage_helper=/Library/PrivilegedHelperTools/ai.grogu.host-storage.py
build() {
  # The installed helper still sets up the stage, but may predate this release's floor.
  /usr/bin/python3 -I -S grogu/deploy/host-storage-cleanup.py check-release-space "$GROGU_STAGE"
  export TMPDIR="$GROGU_STAGE"
  node --import ./scripts/tsx.mjs scripts/build-all.mts alcoveHost
  node grogu/protected/build-runtime-source.mjs "$1"
  node grogu/protected/build-startup-plugins.mjs "$1"
}
if [[ ! -f "$storage_helper" || -L "$storage_helper" ]]; then
  echo "Install the reviewed host storage helper before building a backend release." >&2
  exit 69
fi
export -f build
/usr/bin/python3 -I -S "$storage_helper" cache-use \
  /usr/bin/python3 -I -S "$storage_helper" stage release "$1" \
  /bin/bash -ec 'build "$1"' bash "$1"
