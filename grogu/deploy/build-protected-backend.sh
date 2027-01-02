#!/bin/bash
set -euo pipefail

usage() {
  echo "Usage: bash grogu/deploy/build-protected-backend.sh FULL_BACKEND_SHA [--host-only-from PREVIOUS_SHA | --fresh-install ABSOLUTE_STAGING_DIR]" >&2
  exit 64
}
[[ "${1-}" =~ ^[a-f0-9]{40}$ ]] || usage
case "${2-}" in
  "") [[ $# == 1 ]] || usage ;;
  --host-only-from) [[ $# == 3 && "$3" =~ ^[a-f0-9]{40}$ ]] || usage ;;
  --fresh-install) [[ $# == 3 && "$3" == /* ]] || usage ;;
  *) usage ;;
esac
cd "$(dirname "$0")/../.."
if [[ "$(git rev-parse HEAD)" != "$1" || -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Build the protected backend from the clean reviewed source commit." >&2
  exit 65
fi
if [[ "${2-}" == --host-only-from ]]; then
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
if [[ "${2-}" == --fresh-install ]]; then
  uid="$(id -u)"
  if [[ "$uid" == 0 || ! -d "$3" || -L "$3" || "$(stat -f '%u:%Lp' "$3")" != "$uid:700" ]]; then
    echo "Build as the operator with an operator-owned staging directory, mode 0700, not a link." >&2
    exit 77
  fi
  GROGU_STAGE="$(mktemp -d "$3/backend-build.XXXXXX")"
  build "$1"
  exit
fi
if [[ ! -f "$storage_helper" || -L "$storage_helper" ]]; then
  echo "Install the reviewed host storage helper before building a backend release." >&2
  exit 69
fi
export -f build
/usr/bin/python3 -I -S "$storage_helper" cache-use \
  /usr/bin/python3 -I -S "$storage_helper" stage release "$1" \
  /bin/bash -ec 'build "$1"' bash "$1"
