#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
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
    ProtectedScriptActivitySchema: "object",
    isProtectedScriptActivity: "function",
  };
  const missing = Object.entries(required)
    .filter(([name, type]) => typeof protocol[name] !== type)
    .map(([name]) => name);
  if (missing.length) {
    console.error(`Stale protected HTTP test protocol artifact: ${missing.join(", ")}`);
    console.error("Run pnpm --dir packages/gateway-protocol build before this fixture.");
    process.exitCode = 1;
  }
'

mkdir -p .artifacts
proof="$(mktemp -d "$PWD/.artifacts/protected-proof-XXXXXXXX")"
trap 'rm -rf "$proof"' EXIT
mkdir -m 700 "$proof/home" "$proof/state"

exec_command=(
  env -i
  PATH="$PATH"
  HOME="$proof/home"
  TMPDIR="$proof"
  OPENCLAW_STATE_DIR="$proof/state"
  OPENCLAW_CONFIG_PATH="$proof/state/openclaw.json"
  OPENCLAW_PROTECTED_ISOLATED_TEST=1
  OPENCLAW_MEMBER_SCRIPTS_CAPTURE_DIR="${OPENCLAW_MEMBER_SCRIPTS_CAPTURE_DIR:-}"
  OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR="${OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR:-}"
  OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE="${OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE:-}"
  node --experimental-test-module-mocks --import ./scripts/tsx.mjs --test --test-timeout=90000
  "$@"
  grogu/protected/http.test.ts
  grogu/protected/capacity.test.ts
  grogu/protected/automations-store.test.ts
  grogu/protected/revocation-http.test.ts
  grogu/protected/sharing-http.test.ts
)
/usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))' "${exec_command[@]}"
