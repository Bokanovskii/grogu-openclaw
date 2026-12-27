#!/bin/bash
set -euo pipefail

if [[ "$#" != 1 || ! "$1" =~ ^[a-f0-9]{40}$ ]]; then
  echo "Usage: bash grogu/deploy/build-protected-backend.sh FULL_BACKEND_SHA" >&2
  exit 64
fi
cd "$(dirname "$0")/../.."
if [[ "$(git rev-parse HEAD)" != "$1" || -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Build the protected backend from the clean reviewed source commit." >&2
  exit 65
fi

storage_helper=/Library/PrivilegedHelperTools/ai.grogu.host-storage.py
build() {
  if [[ -n "${GROGU_STAGE:-}" ]]; then export TMPDIR="$GROGU_STAGE"; fi
  node --import ./scripts/tsx.mjs scripts/build-all.mts alcoveHost
  node grogu/protected/build-runtime-source.mjs "$1"
  node grogu/protected/build-startup-plugins.mjs "$1"
}
if [[ -f "$storage_helper" && ! -L "$storage_helper" ]]; then
  export -f build
  /usr/bin/python3 -I -S "$storage_helper" cache-use \
    /usr/bin/python3 -I -S "$storage_helper" stage build \
    /bin/bash -ec 'build "$1"' bash "$1"
else
  build "$1"
fi
