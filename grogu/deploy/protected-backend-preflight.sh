#!/bin/bash
set -euo pipefail

if [[ ! ${1-} =~ ^[0-9a-f]{40}$ ]] ||
  { [[ $# -gt 1 ]] && [[ $# -lt 11 || $2 != --sync-entry || ${10} != -- ]]; }; then
  echo "Usage: bash grogu/deploy/protected-backend-preflight.sh COMMIT [--sync-entry OPERATOR ENTRY_ARCHIVE ARCHIVE_SHA OLD_ENTRY_SHA OLD_RELEASE_SHA ENTRY_SHA RELEASE_SHA -- DEPLOY_COMMAND ARG ...]" >&2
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
  local pattern=$1 file=$2
  shift 2
  # Match the send-path test budget so cold host imports do not cancel the assertions.
  require_guard_selection "$pattern" node --test-reporter=tap "$@" --test --test-timeout=90000 \
    --test-name-pattern="$pattern" "$file"
}

require_guard_selection() {
  local pattern=$1 result selector
  local -a selectors
  shift
  if ! result=$("$@" </dev/null); then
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
  run_guard 'fresh and reopened warm workers|cold, refused, and cancelled|native web and Playwright activity crosses|native SDK loads bundled skills|a Sparky 502 after a settled tool' \
    grogu/member-runtime/copilot-native-auth.test.mjs
  run_guard 'a warm-claimed new chat Send|a warm-claimed reopened chat Send|native turn types share the same base tool prefix' \
    grogu/member-runtime/send-path-invariants.test.mjs --import ./scripts/tsx.mjs
  # Automation orchestration: GitHub MCP web_search, eager base tools and a scheduled run.
  run_guard 'register the host catalog with GitHub MCP web_search|a scheduled run searches, fetches, updates a topic and saves its result|the native SDK guides a model to retry empty or malformed Research arguments' \
    grogu/member-runtime/copilot-native-auth.test.mjs
  if [[ $(uname -s) == Darwin || $# -gt 0 ]]; then
    restart_push='a run whose two Main posts are deferred sends one push after restart'
    require_guard_selection "$restart_push" bash grogu/protected/test-http-isolated.sh \
      --file sharing-http.test.ts --test-reporter=tap --test-name-pattern="$restart_push"
  else
    echo 'Isolated macOS HTTP guard not run here; the offline sharing-http CI shard owns Linux coverage.' >&2
  fi
  run_guard 'every model family receives one identical Alcove system prompt and host tool set' \
    grogu/member-runtime/copilot-native-prompt-parity.test.mjs
  run_guard 'fresh and reopened Sends claim separate workers|new focus hint prepares a lease|interactive spare claims reuse' \
    grogu/protected/member-scripts.test.ts \
    --experimental-test-module-mocks --import ./scripts/tsx.mjs
  # Warm-path guards: every new chat claims the warm worker, whatever its model or provider.
  run_guard 'Haiku and Sparky after a shared Copilot default prime|Haiku and Sparky after a Sparky default prime|refills at once, and a capacity-refused refill retries|joins that worker and never starts a second cold one|does not depend on the Send|every cold path names its reason|reaches the provider request within its budget' \
    grogu/protected/warm-path-guards.test.ts \
    --experimental-test-module-mocks --import ./scripts/tsx.mjs
)
require_candidate
printf 'Backend preflight passed for %s.\n' "$candidate" >&2
if [[ $# -gt 0 ]]; then
  /usr/bin/sudo /bin/bash "$checkout/grogu/deploy/protected-release-bootstrap-macos.sh" \
    --sync-entry "$2" "$3" "$4" "$candidate" "$5" "$6" "$7" "$8" </dev/null
  shift 9
  require_candidate
  exec "$@"
fi
