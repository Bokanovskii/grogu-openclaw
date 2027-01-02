---
summary: "Run protected HTTP checks with synthetic identities, loopback networking, and task-owned state."
doc-schema-version: 1
read_when:
  - "Run protected HTTP checks with synthetic identities, loopback networking, and task-owned state."
title: "Isolated HTTP verification"
---

# Isolated HTTP verification

[Protected runtime index](README.md)

### On-demand automation evaluations

List cases with `node scripts/alcove-eval.mjs --list`. For unreleased
changes, use lane JSON files with `kind: "sdk"`, the full `commit`, and the
pinned source directory `cwd`. For a verified archive, also set `archive: true`.
Use an authorized `GH_TOKEN` without printing it.

```sh
node scripts/alcove-eval.mjs \
  --baseline /private/baseline-lane.json --candidate /private/candidate-lane.json \
  --case creation-plain-morning --model luna --model haiku --repeats 3 \
  --witness /private/new-proof
```

The SDK lane uses real handlers and synthetic state, not deployed HTTP,
a guest VM, or Sparky. It grades saved outcomes and reports tool refusals
and failures separately.

For website access tests, use the guest's Linux ARM64 browser. In a December
2026 test, one store failed 7 of 7 times on macOS with
`ERR_HTTP2_PROTOCOL_ERROR`. The same page loaded 3 of 3 times in a local copy
of the guest browser.

For installed proof, use `--live`, one lane with `kind: "live"`, the installed
`commit` and approved UTC cutoff `until`, and a new private witness. Set up the
[real-account proof configuration](release-verification.md#configure-real-account-proofs)
and store the owner test grant under its exact origin. The runner only accepts
bundled live cases on the isolated owner-test profile. For chats,
the local Git history must show that the installed commit includes the
[selected-profile Research fix](https://github.com/Bokanovskii/grogu-openclaw/pull/2013).
The runner saves the assigned checker directly without a draft chat. On live
HTTP, a separate setup chat adds the synthetic topic but does not check it.
The bundled Research cases accept `luna`, `haiku`, and `sparky`. The runner
leaves time for each live turn or run to settle before the cutoff. After the
cutoff, the runner admits no new work except cleanup of owned fixtures.

Add cases in `scripts/fixtures/alcove-eval/` or load them with `--cases`.
Use `setup`, `steps`, and `expect`; `{"$ref":"savedName.field"}` reads a saved result.

For custom synthetic questions on an approved installed release, use
`scripts/alcove-production-matrix.mjs` with `--owner-test`, `--model`,
`--questions`, and `--grader`. The question file is a JSON array with up to 12
objects. Each object has a unique `id` and a `prompt`. The trusted local grader
reads a `{ question, reply }` JSON object from standard input. The reply
contains the streamed and saved answer, saved tool activity, and sources.
Print one JSON grade to standard output within five seconds. The grader must
not send this evidence elsewhere. To run a subset, repeat `--question-id`.

Use only public or synthetic inputs. Pin the accepted host revision and use
the approved time window. Coordinate with the release owner before each
batch. Use at most two concurrent invocations. Live proofs retry a held release
lock every five seconds for up to two minutes. They stop if the lock persists
or the installed commit changes. This check does not reserve the host. The
runner opens one disposable chat per question. A custom answer can run until
the approved window reaches its two-minute cleanup reserve. The witness records the elapsed time from Send to
the last reply text after the turn completes. The runner saves the grade or
grading error before it deletes the chat and confirms HTTP 404. Review the
grade separately from run and cleanup status.

### Isolated verification

For an isolated guest qualification, require at least 50% free host memory
before each boot. Record swap use at the start of that run. Stop if free
memory falls below 40% or swap grows by more than 500 MiB from that start.
Do not compare against an earlier run or change the production guard.

The focused HTTP boundary fixture uses loopback HTTP, synthetic identities, and
real profile and chat storage. On macOS, run it from the checkout with Node
26.12.1:

```sh
PATH="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin:$PATH" \
  caffeinate -ims "$HOME/.local/bin/heavy" -- bash grogu/protected/test-http-isolated.sh
```

The launcher denies non-loopback network traffic for the entire test process,
including work that outlives a test. Native disclosure control uses Unix sockets
in a private, launcher-owned directory. Direct and unsupported invocations fail
before the fixture runs. The launcher checks the built protocol's required
runtime exports before creating state. If that check reports stale artifacts, regenerate
them with `pnpm --dir packages/gateway-protocol build` before rerunning the fixture.

`/me` does not create Main or Research. Open Main through `/conversations/main`
and use its returned chat ID. Use known chat IDs, not list order.
Requests need the caller's own profile ID from `/me`, including foreign-chat
requests that expect `404`. Measure quota fixtures through `/storage/chats`
without raising the discretionary budgets.

For protocol qualification, canonicalize the original TypeBox schemas with
`Reflect.ownKeys` before removing explicitly allowed optional fields from the
canonical result. Object spread loses nonenumerable `~kind` metadata and creates
false differences. Compare every remaining field. Do not normalize the production
schemas or expand the allowed differences to accommodate the comparator.

Check those prerequisites before you queue a run. `--preflight` runs the same
sandbox, build-artifact, and protocol-export checks, prints the selected files,
and exits without creating state or starting tests. It needs no `heavy` slot:

```sh
PATH="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin:$PATH" \
  bash grogu/protected/test-http-isolated.sh --preflight --file http.test.ts
```

The default gate includes the owner Copilot native warm matrix. Pull request CI
builds the Alcove host and runs the chat, automation, and offline maintenance test
groups on separate runners. Each group runs its Node test files serially without
the local sandbox launcher. The required `protected-owner-chat` check passes only
when all three groups pass. To run a focused case locally, add
`--file` with the file that owns it, as a path or a file name. Repeat `--file`
to select more than one. An unknown name fails before any check runs. Other
arguments, such as `--test-name-pattern`, reach the Node test runner unchanged:

```sh
PATH="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin:$PATH" \
  caffeinate -ims "$HOME/.local/bin/heavy" -- bash grogu/protected/test-http-isolated.sh \
  --file http.test.ts --test-name-pattern='<case name>'
```

Run the administration boundaries with separate isolated state:

```sh
proof="$PWD/.artifacts/protected-proof-$$"
node26="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin"
mkdir -m 700 -p "$proof/home" "$proof/state"
trap 'rm -rf "$proof"' EXIT
caffeinate -ims "$HOME/.local/bin/heavy" -- env -i \
  PATH="$node26:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$proof/home" TMPDIR="$proof" \
  OPENCLAW_STATE_DIR="$proof/state" OPENCLAW_CONFIG_PATH="$proof/state/openclaw.json" \
  /usr/bin/sandbox-exec -p \
  '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))' \
  node --import ./scripts/tsx.mjs --test --test-concurrency=1 --test-timeout=90000 \
  grogu/protected/access-http.test.ts grogu/protected/policy-sync.test.ts \
  grogu/protected/usage-retention.test.ts
```

This example uses macOS network isolation; elsewhere, use an equivalent
network sandbox. Use a task-owned isolated HOME and state.
This proves neither a real provider nor the Access identity response. The
authoritative client DTOs are exported from `@openclaw/gateway-protocol/protected`.

The managed Research fixture uses the real runner and a loopback synthetic
provider. Research executes fresh normal Grogu automation turns, without child
agents, and uses member access and the same tool builder as chats and other
automations. Existing system-managed Research definitions are switched to
member access through the versioned definition writer. An explicitly isolated
automation retains its base tools but cannot read personal connections or
topics. The old isolated topic store is left in place; Research no longer
schedules a separate pass over it.
It creates a private HOME and configuration and
closes the native runtime and skill watchers before deleting its state.
The configured Research plugin can load its checked-out `index.ts` without a
standalone package build.
Run these commands from the repository root with the supported Node:

```sh
env -i PATH="$PATH" HOME="$PWD/.artifacts" \
  OPENCLAW_CONFIG_PATH="$PWD/.artifacts/empty-proof-config.json" \
  node --experimental-test-module-mocks --import ./scripts/tsx.mjs \
  --test --test-concurrency=1 --test-timeout=90000 \
  --test-name-pattern="protected managed Research admits" \
  grogu/protected/sharing-http.test.ts
```

The fixture uses only its synthetic provider key. The deferred-Main case proves
native linked delivery and restart replay without another Research turn.
It does not prove live provider behavior or production provisioning.

`grogu/protected/http-streaming.test.ts` is a network-free owning-boundary proof
with real isolated profile/chat storage and deterministic stub output. Run it
with the same isolated Node environment above instead of the full provider
fixture. It proves chunk publication and durable completion, immediate local
invalidation, coalesced validation, five-second remote revocation, and the timing
record's privacy boundary. Its synthetic identity-latency accounting is a model
of delivery overhead, not a measured Cloudflare or Copilot response time.

For native Sparky turns, ordinary text and reasoning frames use the local run
fence and the same five-second durable check. A frame waits for any check already
in progress. The host still checks current access before provider requests,
tool activity, response completion, and any provider bytes it cannot classify
as ordinary. This includes partial tool calls: not every guest route buffers
them until the response ends.

The isolated listener may be installed and checked with an empty admission
store. Keep admission deny-all until the Cloudflare
issuer/audience, live identity response, and reverse proxy have been verified.
Personal provider use additionally requires the user's consent and entitlement;
synthetic fixtures do not prove either. The GitHub Copilot device relay uses the
Copilot plugin. It hands a client-held token back only once and does not save that
token in chat history. No fallback to a host provider account is allowed.

Run `maintain.ts` under the isolated service account and environment.
The protected admission and usage tables are first-use state. Normal startup
accepts prior-version state without these tables or their indexes, then the
protected admission worker creates them before it migrates configured subjects.
Access session and denial tables follow the same first-use contract. Doctor
accepts older personal Gateway stores without them; the access worker creates
them when the feature first runs.
This upgrade keeps the shared schema version and existing state unchanged.
On each request, the listener checks the Access signature and expiry and contacts
Access to confirm the identity. It refreshes signing keys in the background every
four minutes after first use. An unknown key or a key set older than five minutes
requires a fresh key set before the request can proceed. The profile worker
records session admission and approved profile binding in the same transaction.
Every admission still checks the exact session expiry and revocation. While
requests continue, the worker refreshes the stored last-active time and sweeps
expired session rows at most once per minute; new bindings are written immediately.
`init --deploy-json FILE` creates the deny-all configuration; `add-subject UUID`
adds an exact subject to canonical admission storage. Stop the protected listener
before this maintenance and restart it afterward; active turns can be interrupted.
The deployment wrapper performs this stop and restart for `--add-subject`.
The command holds the native state-owner lock while it changes admission.
It refuses the change if the listener or another process owns that state.
`test-client CLIENT_ID` admits one Access service token as a hidden
development user, and `test-client none` removes it. Both take effect after a
protected listener restart. Strict Access gives a service token no cookie,
strips its `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers, and
refuses its assertion at `get-identity`. The test harness therefore sends those
headers to the exact protected origin together with test-only copies,
`X-Grogu-Test-Client-Id` and `X-Grogu-Test-Client-Secret`. The copies never
authenticate alone. The runtime accepts the request only when a valid Access
assertion names the configured client ID and the copied ID matches it. To check
that Access still accepts the credential, the runtime sends a new request to
`/api/protected/v1/access-proof` on that origin, with a random challenge and only
the standard credential headers. That route checks the newly issued assertion
locally and echoes the challenge with `no-store`. A redirect, a cacheable reply,
a different challenge, or a missing or different assertion denies the request.
The test session ID is a hash of the client ID and secret, so it stays the same
across assertions and changes when the secret is rotated. Signing out lasts
until the secret is rotated. The raw secret is
kept only in memory for the request. The
user gets the subject `service-token:CLIENT_ID`, which cannot match a person.
That subject gets its own profile and storage, like any other user. Sharing
excludes it. At startup the listener records an approved admission for that
subject when it is missing, so the test user can own automations and has a
storage limit like other members. The owner's People list shows this row.
Removing it there revokes the test profile like any member, and startup never
re-approves it; only a new client ID can test again. `test-client none` does not
delete the row; remove it from People if the credential is retired. To revoke the test user, delete
the service token or its Access policy, or run `test-client none` and restart.
For owner-driven revocation, stop the listener before invoking
`revoke-profile PROFILE_ID` and restart after it succeeds; the canonical denial
survives the restart. `GET /healthz` reports service readiness without user data.

### Run owner journeys without a browser sign-in

The owner test grant is off until issued. It is a production owner credential:
the approved Access test client and the separate grant must both be present, and
the owner and test-client admissions must both remain active. Requests act as the
owner, with the owner's models, model accounts, tools, connectors, and admin
rights, but they use the test client's profile as storage. Its chats,
Main, files, memory, Research topics, and automations never appear in the owner's Alcove, and
`GET /me` returns that storage profile, so clients send it as `X-Grogu-Profile`.
Research tools, topic lists, detail, and Close all use the selected storage profile.
This is a separate sign-in: existing connector permissions or approvals
that are tied to a particular browser session do not transfer. The grant does not
replace those checks. Use a dedicated journey chat for tests.

For unaltered production checks, the same grant can explicitly select the
owner's own storage with `X-Grogu-Owner-Storage: owner`. The agent then reads and
sends in the owner's real chats and Main, runs the owner's automations, and uses
the owner's Research topics, Health, and memory under a separate owner-agent
session. Without the header, requests keep the isolated test profile. Either
way, the lane cannot change sign-ins or the platform model setting, and it can
truncate only turns it sent.

During approved maintenance, stop the protected listener. Set `ALCOVE_HOST`
to the approved SSH destination and `ALCOVE_ORIGIN` to the installed HTTPS
origin. From the operator checkout, send the grant directly into the Keychain:

```bash
(set -o pipefail; ssh -T -o BatchMode=yes -- "$ALCOVE_HOST" 'sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run owner-test issue' | node scripts/alcove-owner-test.mjs --origin "$ALCOVE_ORIGIN" store)
```

The listener stores only a digest. The helper writes generic-password service
`ai.grogu.alcove-owner-test`, with the exact HTTPS origin as its account. Do not run
issuance with a terminal recorder, shell tracing, or a pipeline that copies
stdout. Restart the listener to apply the grant. To revoke it, stop the listener,
run the same maintenance command with `owner-test revoke`, then restart. Reissue
to replace a lost Keychain item; changing the configured owner or test client
also clears this grant.

Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` through the existing
credential helper. Use `node scripts/alcove-owner-test.mjs --origin
HTTPS_ORIGIN list`, `read CHAT_ID`, or `turn CHAT_ID --provider
PROVIDER --model MODEL` (prompt on stdin, response stream on stdout). Add
`--server-account` to use the owner's saved model account, and `--owner-storage`
to use the owner's own storage. Keep
chat output private. The listener logs a `protected-request` event tagged
`testLane: "owner"` for each request authenticated this way, with `testProfile`
`true` for the isolated profile and `false` for owner storage, a `protected-turn-started` event for each test-profile turn, and a
`native-connector-read` (or `native-connector-read-failed`) event with
`testProfile: true` for each connector call. The markers contain no credentials,
request path, or content.
