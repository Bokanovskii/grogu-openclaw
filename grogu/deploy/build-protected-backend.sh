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

pnpm build
node grogu/protected/build-runtime-source.mjs "$1"
node grogu/protected/build-startup-plugins.mjs "$1"
