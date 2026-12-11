#!/bin/bash
set -euo pipefail

if [[ ! ${1-} =~ ^[0-9a-f]{40}$ ]] ||
  { [[ $# -gt 1 ]] && [[ $# -lt 3 || $2 != -- ]]; }; then
  echo "Usage: bash grogu/deploy/protected-backend-preflight.sh COMMIT [-- DEPLOY_COMMAND ARG ...]" >&2
  exit 64
fi
candidate=$1
shift
checkout=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)

require_candidate() {
  local head status
  head=$(git -C "$checkout" rev-parse HEAD)
  status=$(git -C "$checkout" status --porcelain)
  if [[ $head != "$candidate" || -n $status ]]; then
    echo "Backend preflight requires a clean checkout of $candidate." >&2
    exit 65
  fi
}

run_guard() {
  local pattern=$1 file=$2 result selector
  local -a selectors
  shift 2
  # Match the send-path test budget so cold host imports do not cancel the assertions.
  if ! result=$(node --test-reporter=tap "$@" --test --test-timeout=90000 \
    --test-name-pattern="$pattern" "$file" </dev/null); then
    printf '%s\n' "$result" >&2
    echo "Backend preflight guard failed for $candidate." >&2
    return 1
  fi
  printf '%s\n' "$result" >&2
  # Node can report one passing file even when no test matches a selector.
  IFS='|' read -r -a selectors <<< "$pattern"
  for selector in "${selectors[@]}"; do
    if ! awk -v selector="$selector" '
      /^ok [0-9]+ - / && $0 !~ / # (SKIP|TODO)/ && index($0, selector) { found = 1 }
      END { exit !found }
    ' <<< "$result"; then
      echo "Backend preflight guard did not pass '$selector' for $candidate." >&2
      return 1
    fi
  done
}

require_candidate
(
  cd -- "$checkout"
  run_guard 'fresh and reopened warm workers|cold, refused, and cancelled' \
    grogu/member-runtime/copilot-native-auth.test.mjs
  run_guard 'a warm-claimed new chat Send|a warm-claimed reopened chat Send|base tools stay present and undeferred' \
    grogu/member-runtime/send-path-invariants.test.mjs --import ./scripts/tsx.mjs
  # Automation orchestration: GitHub MCP web_search, eager base tools and a scheduled run.
  run_guard 'register the host catalog with GitHub MCP web_search|base tools are never deferred behind tool search|a scheduled run searches, fetches, updates a topic and saves its result' \
    grogu/member-runtime/copilot-native-auth.test.mjs
  run_guard 'every model family receives one identical Alcove system prompt' \
    grogu/member-runtime/copilot-native-prompt-parity.test.mjs
  run_guard 'fresh and reopened Sends claim separate workers|new focus hint prepares a lease|interactive spare claims reuse' \
    grogu/protected/member-scripts.test.ts \
    --experimental-test-module-mocks --import ./scripts/tsx.mjs
)
require_candidate
printf 'Backend preflight passed for %s.\n' "$candidate" >&2
if [[ $# -gt 0 ]]; then
  shift
  exec "$@"
fi
