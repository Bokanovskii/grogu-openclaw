#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

test_files=(
  grogu/protected/http.test.ts
  grogu/protected/capacity.test.ts
  grogu/protected/automations-store.test.ts
  grogu/protected/revocation-http.test.ts
  grogu/protected/sharing-http.test.ts
  grogu/protected/owner-copilot-chat.test.ts
)
selectable_test_files=("${test_files[@]}" grogu/protected/local-connection-rpc.test.ts grogu/protected/owner-gmail.test.ts)

selects() {
  [[ "$1" == "$2" || "$1" == "${2##*/}" ]]
}

# Launcher options are consumed here; every other argument reaches the Node
# test runner unchanged. Bash 3.2 treats empty arrays as unset under `set -u`,
# so optional arrays expand through `${name[@]+...}`.
preflight=0
selected=()
node_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --preflight) preflight=1 ;;
    --file=*) selected+=("${1#--file=}") ;;
    --file)
      if [[ $# -lt 2 ]]; then
        echo "--file needs a protected HTTP test file name." >&2
        exit 2
      fi
      selected+=("$2")
      shift
      ;;
    *) node_args+=("$1") ;;
  esac
  shift
done

run_files=("${test_files[@]}")
if [[ ${#selected[@]} -gt 0 ]]; then
  for name in "${selected[@]}"; do
    known=0
    for file in "${selectable_test_files[@]}"; do
      if selects "$name" "$file"; then
        known=1
      fi
    done
    if [[ $known -eq 0 ]]; then
      echo "Unknown protected HTTP test file: $name" >&2
      printf 'Choose one of: %s\n' "${selectable_test_files[*]}" >&2
      exit 2
    fi
  done
  run_files=()
  for file in "${selectable_test_files[@]}"; do
    for name in "${selected[@]}"; do
      if selects "$name" "$file"; then
        run_files+=("$file")
        break
      fi
    done
  done
fi

for file in "${run_files[@]}"; do
  if [[ "$file" = grogu/protected/sharing-http.test.ts || "$file" = grogu/protected/owner-copilot-chat.test.ts ]]; then
    for artifact in grogu/plugins/research-topics/dist/{index,store.worker}.mjs; do
      if [[ ! -f "$artifact" ]]; then
        echo "Missing protected HTTP test build artifact: $artifact" >&2
        echo "Run npm run build --prefix grogu/plugins/research-topics before this fixture." >&2
        exit 1
      fi
    done
  fi
done

if [[ "$(uname -s)" != Darwin || ! -x /usr/bin/sandbox-exec ]]; then
  echo "This fixture requires the macOS sandbox-exec isolation launcher." >&2
  exit 1
fi

missing=()
for artifact in \
  dist/plugin-sdk/plugin-entry.js \
  dist/plugin-sdk/tool-results.js \
  dist/plugin-sdk/security-runtime.js \
  packages/gateway-protocol/dist/protected.mjs; do
  if [[ ! -f "$artifact" ]]; then
    missing+=("$artifact")
  fi
done
if [[ ${#missing[@]} -gt 0 ]]; then
  printf 'Missing protected HTTP test build artifact: %s\n' "${missing[@]}" >&2
  echo "Run pnpm build:plugin-sdk:strict-smoke before this fixture." >&2
  exit 1
fi

node --input-type=module -e '
  const protocol = await import("@openclaw/gateway-protocol/protected");
  const required = {
    ProtectedFileActionSchema: "object",
    ProtectedFileMutationResponseSchema: "object",
    isProtectedPersonalConnectionsStatus: "function",
    isProtectedPersonalConnectionRead: "function",
    isProtectedPersonalConnectionReadAnswer: "function",
    ProtectedPersonalConnectionReadApprovalSchema: "object",
    PROTECTED_FOREGROUND_CALENDAR_LIST_CAPABILITY: "string",
    ProtectedForegroundCalendarChoicesSchema: "object",
    isProtectedForegroundCalendarListInput: "function",
    ProtectedForegroundCalendarListApprovalSchema: "object",
    PROTECTED_FOREGROUND_GMAIL_SEARCH_CAPABILITY: "string",
    PROTECTED_OWNER_GMAIL_CONNECTION_CAPABILITY: "string",
    isProtectedForegroundGmailSearchInput: "function",
    isProtectedForegroundGmailSearchFrame: "function",
    PROTECTED_FOREGROUND_RECENT_MESSAGES_CAPABILITY: "string",
    PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS: "number",
    isProtectedForegroundRecentMessagesInput: "function",
    ProtectedForegroundRecentMessagesApprovalSchema: "object",
    isProtectedForegroundRecentMessagesResult: "function",
    PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_CAPABILITY: "string",
    PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT: "number",
    isProtectedForegroundMessagesConversationInput: "function",
    ProtectedForegroundMessagesConversationChoicesSchema: "object",
    ProtectedForegroundMessagesConversationApprovalSchema: "object",
    ProtectedForegroundMessagesConversationResultSchema: "object",
    ProtectedScriptActivitySchema: "object",
    isProtectedScriptActivity: "function",
    PROTECTED_OWNER_AUTOMATION_INVENTORY_CAPABILITY: "string",
    ProtectedOwnerAutomationInventoryResponseSchema: "object",
  };
  const missing = Object.entries(required)
    .filter(([name, type]) => typeof protocol[name] !== type)
    .map(([name]) => name);
  if (missing.length) {
    console.error(`Stale protected HTTP test protocol artifact: ${missing.join(", ")}`);
    console.error("Run pnpm --dir packages/gateway-protocol build before this fixture.");
    process.exitCode = 1;
  }
  if (protocol.PROTECTED_FOREGROUND_CALENDAR_LIST_CAPABILITY !== "foreground-calendar-list-v2") {
    console.error("Build the v2 foreground Calendar protocol before running this fixture.");
    process.exitCode = 1;
  }
'

if [[ $preflight -eq 1 ]]; then
  printf 'Protected HTTP test preflight passed for: %s\n' "${run_files[*]}"
  exit 0
fi

mkdir -p .artifacts
proof="$(mktemp -d "$PWD/.artifacts/protected-proof-XXXXXXXX")"
socket_dir=
finish_proof() {
  local result=$?
  if [[ $result -eq 0 ]]; then
    rm -rf -- "$proof"
    if [[ -n "$socket_dir" ]]; then rmdir -- "$socket_dir"; fi
  else
    printf 'Proof failed. Retained isolated evidence at %s.\n' "$proof" >&2
  fi
  return "$result"
}
trap finish_proof EXIT
mkdir -m 700 "$proof/home" "$proof/state"
# The native disclosure control uses Unix sockets with a short path limit.
socket_dir="$(mktemp -d /tmp/gmp-XXXXXXXX)"
socket_dir="$(cd "$socket_dir" && pwd -P)"

exec_command=(
  env -i
  PATH="$PATH"
  HOME="$proof/home"
  TMPDIR="$proof"
  OPENCLAW_STATE_DIR="$proof/state"
  OPENCLAW_CONFIG_PATH="$proof/state/openclaw.json"
  OPENCLAW_PROTECTED_ISOLATED_TEST=1
  OPENCLAW_PROTECTED_ISOLATED_SOCKET_DIR="$socket_dir"
  OPENCLAW_MEMBER_SCRIPTS_CAPTURE_DIR="${OPENCLAW_MEMBER_SCRIPTS_CAPTURE_DIR:-}"
  OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR="${OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR:-}"
  OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE="${OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE:-}"
  OPENCLAW_PERSONAL_APPROVAL_CAPTURE_FILE="${OPENCLAW_PERSONAL_APPROVAL_CAPTURE_FILE:-}"
  OPENCLAW_FOREGROUND_CALENDAR_CAPTURE_FILE="${OPENCLAW_FOREGROUND_CALENDAR_CAPTURE_FILE:-}"
  OPENCLAW_FOREGROUND_GMAIL_CAPTURE_FILE="${OPENCLAW_FOREGROUND_GMAIL_CAPTURE_FILE:-}"
  OPENCLAW_OWNER_GMAIL_CAPTURE_FILE="${OPENCLAW_OWNER_GMAIL_CAPTURE_FILE:-}"
  OPENCLAW_FOREGROUND_RECENT_MESSAGES_CAPTURE_FILE="${OPENCLAW_FOREGROUND_RECENT_MESSAGES_CAPTURE_FILE:-}"
  node --experimental-test-module-mocks --import ./scripts/tsx.mjs --test --test-timeout=90000
  ${node_args[@]+"${node_args[@]}"}
  "${run_files[@]}"
)
/usr/bin/sandbox-exec -D "PROTECTED_TEST_SOCKET_DIR=$socket_dir" \
  -p '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*")) (allow network-outbound (remote unix-socket (subpath (param "PROTECTED_TEST_SOCKET_DIR"))))' \
  "${exec_command[@]}"
