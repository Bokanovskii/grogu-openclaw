---
summary: "Understand maintenance, prepare artifacts, or adopt and upgrade the stable entry."
doc-schema-version: 1
read_when:
  - "Understand maintenance, prepare artifacts, or adopt and upgrade the stable entry."
title: "Release entry and maintenance"
---

# Release entry and maintenance

[Protected runtime index](README.md)

## Entrypoint

The prepared-release entry keeps the public loopback port, client files, and
maintenance response available while the protected runtime restarts. It opens
no member database. The runtime remains the only owner of member state.
The tunnel, Access policy, hostname, and personal Grogu Gateway stay unchanged.

### Maintenance contract

`GET /api/protected/v1/service-status` returns HTTP 200 with exactly
`{"status":"ready"}`, `{"status":"maintenance"}`, or
`{"status":"unavailable"}`. Responses use `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. The shared protocol exports
`ProtectedServiceStatusSchema`, `ProtectedServiceStatus`, and
`isProtectedServiceStatus` from its existing `protected` entry.

`ready` means global recovery finished and any configured guest worker passed a recent readiness check.
Each member's automations and Main inbox remain unavailable until that
member's startup recovery finishes. Member startup does not block chat.
`maintenance` means that the entry is holding admission during startup or a deployment.
`unavailable` means that runtime readiness failed outside maintenance.
The response contains no member identities, work identifiers, or counts.

On entry startup, maintenance stays in place until the runtime and configured
guest pass public readiness and there is no native release lock, staged
candidate, or unsettled generation, entry adoption, or entry upgrade. The entry rechecks
release custody immediately before reopening. It never removes release records
or reopens maintenance explicitly started by a deployment. If maintenance
continues for five minutes without a release lock, the entry logs one
`protected-maintenance-unowned` alert for that episode.

If script custody is uncertain, the host blocks new work and logs
`protected-script-broker-fenced` with the phase and a bounded error code.
Guest health alone does not clear this block. After all script workspaces
close, a successful guest readiness check clears a workspace failure block.
The host does not replay the failed work.

`GET /healthz` uses the same readiness check. For each HTTP 503, the entry or
runtime writes a `protected-readiness-503` record with a UTC timestamp, source,
and reason. For `worker-unavailable` at the entry, use the corresponding runtime
record to find the worker refusal. Neither the record nor the response includes
request content or member identifiers.

The runtime samples the guest without waiting for a health request.
The host reserves one connection for that sample, so busy work slots do not
make a healthy worker fail readiness. Each sample has a five-second limit, and the
runtime waits ten seconds before the next sample. The runtime logs one alert
when failed samples span at least 30 seconds, then waits for recovery before
it can alert again. Deployments without a configured worker check only listener
readiness. Release controls still check listener readiness, independent of the
guest and of the personal Grogu Gateway.
When deploying this readiness change, update the stable release entry before the
runtime. The older entry cannot tell guest readiness from listener readiness.

The runtime emits `protected.scheduler-workload` after scheduler startup. The
receipt gives the number of admitted members and an anonymous workload for each
member who completed startup. Each workload counts automations, enabled
automations, publication rows from the first recovery read in each lane, and
Main inbox items. A `null` Main count means that storage limits prevented the
read. The receipt does not contain names, identifiers, or content.
Poll every three seconds while the app is visible, with one request in flight.
Only verified `ready` clears a maintenance banner. A network or sign-in error
does not establish or clear maintenance.

Maintenance rejects new API mutations with HTTP 503, `Retry-After: 3`, and
`{"error":{"code":"service_maintenance","message":"The service is updating. Try again shortly."}}`.
During the drain, reads and accepted streams remain available.
Only `POST /api/protected/v1/logout` and
`POST /api/protected/v1/chats/:chatId/runs/:runId/stop` pass through the mutation
gate. Their existing authentication and live run checks still apply.
When the runtime stops, these requests also receive the maintenance response.

The deployment owner stops scheduler admission immediately.
It waits at most 120 seconds for accepted user requests and their saved replies.
Automation execution does not join this wait, including manually started
automation runs. The release interrupts automation execution through its normal
stop path and records the update as the reason while settling within the same
drain window. Unexpected shutdown and orphan recovery keep their existing
interruption outcomes. No command kills processes or writes member databases.
The runtime has a private, mode 0600 deployment socket in its configuration
directory. It exposes no drain operation on the public HTTP listener.

The entry uses its own private socket for empty `begin`, `ready`, and `status`
requests. Runtime control accepts only empty `drain`, `member-worker-acceptance`,
and `qualify-owner-copilot` requests. Trusted startup code selects each socket
target once. Request paths, headers, and bodies cannot change that target.

### Restricted worker acceptance

The same private deployment socket supports the fixed, empty-request
`member-worker-acceptance` operation through
`ai.grogu.protected-maintain run member-worker-acceptance`. It uses the existing
isolated service-account custody, not a public HTTP route or a new privilege
rule. Matching reviewed artifacts and administrator installation remain
prerequisites; source coverage does not authorize an installed run.

The service lease admits one current, explicitly operator-synthetic invocation
with fresh identities and no member records, inputs, library, or file-publication
capability. Its existing broker may prepare internally for this invocation while
member availability and ordinary `openSession` remain disabled. Enabled member
mode, concurrent tests, stale authority, cancellation, and unresolved cleanup
refuse admission. The browser loader remains part of runtime preparation.
Every invocation checks native readiness again, even if an earlier test passed
in the same listener. If retirement also fails, `failedStageBeforeRetirement`
records where the test first failed. Cleanup still remains unconfirmed.

The fixed operation first checks Bash and Node calculations and scratch files.
Its Python case checks NumPy/pandas calculations, an openpyxl workbook round
trip, and a Pillow image round trip. The host reads small deterministic results
through the existing worker file tool and confirms cleanup after each case.
Python guest clocks and the traffic-free 601-second workspace idle interval
follow these checks. This is not browser, proxy, durable publication, or
every-member acceptance. Each Job retains its 60-second deadline.
Disconnect and shutdown cancel the owned test.

One current in-memory result, bounded to 8192 bytes, is returned privately with
`ownership: "operator-synthetic"` and
`scope: "ordinary-runtime-clock-idle-expiry"`. Its `runtimeChecks` list records
only completed and cleaned-up cases. It is not a
member artifact, persistent evidence store, or generic log receipt. Failed
acceptance returns explicit failed evidence and a nonzero maintenance-client
exit status. Unconfirmed cleanup keeps the admission held; it never enables
members or claims settlement.

Failed admission also returns `evidence.admissionFailure` with a fixed `phase`
and allowlisted `code`. Phases are `broker-admission`, `current-authority`,
and `native-readiness`. Typed transport and worker
errors retain only their known codes. Untyped or unrecognized errors use
`unknown`, never their message, path, or cause. The phase identifies the failed
boundary, not a diagnosis of an untyped exception. Previously latched failures
still refuse admission; this diagnostic does not reset them or retry work.
Existing receipt fields, failed outcomes, cleanup, and deadlines are unchanged.
When a chat or automation turn hits a native transport refusal, its operator
diagnostics retain the worker operation and a fixed transport reason, such as
`endpoint-directory-custody` or `endpoint-changed`. They do not retain
socket paths or raw system errors.
For `program-settlement`, `evidence.settlementFailure` names each failed check
and records the terminal status flags, exit code, and output byte count.
It contains no program output. The maintenance client checks this shape and
still returns a nonzero exit status for a failed acceptance.
The clock probe reports fixed failure codes for output format, invalid fields,
nonce mismatch, and wall time outside the host interval. The limits are unchanged.
The receipt does not include rejected output or timestamps.

### Prepare exact artifacts

Build each backend archive from one clean, reviewed source revision.
Build from that checkout with the target runtime's Node version and platform.
This command runs the production build and both protected startup builds:

```sh
bash grogu/deploy/build-protected-backend.sh "$BACKEND_SHA"
```

Build the [entry archive](#upgrade-the-installed-entry) from the same commit
for backend preflight. Compare the compiled modules, including bundled
dependencies, rather than checking only the entry source filenames.

Before hashing the backend archive, include the complete `dist/` and required workspace
build outputs with their matching source. Check that the archive contains
`dist/protected-runtime-source/{manifest.json,source.bin}` and
`dist/protected-startup-plugins/` with its manifest and five entries.
Include `grogu-release.json` at the archive root:

```json
{
  "kind": "backend",
  "sourceCommit": "<full reviewed backend commit>",
  "entry": {
    "entrySha256": "<entry.mjs SHA256 excluding the source banner>",
    "releaseSha256": "<release.mjs SHA256 excluding the source banner>"
  },
  "rollbackCompatibleWith": "<full installed backend commit>"
}
```

For the `entry` digests, hash the bundled bytes without the first banner line
(`tail -n +2 entry.mjs | shasum -a 256`, and the same for `release.mjs`).
These differ from the whole-file hashes passed to the native upgrader. Backend
preparation rechecks the manifest pins under the deployment lock, before
maintenance, so a separate entry change cannot slip in after preflight.

Add `rollbackCompatibleWith` only when review proves compatibility with that
exact predecessor. Record the paired-revision compatibility test and both full
commits in the release PR. Matching schema numbers alone do not certify recovery.
Stored-format changes require migration and recovery qualification for the exact
paired revisions, with documented recovery limits. If recovery needs
`rollback-prepare-v1`, qualify the installed entry and the
[artifact restore](legacy-artifact-restore.md#restore-legacy-artifacts-before-a-rollback) before activation.
Do not certify unproven compatibility, schema-version or update-admission changes,
or code-only recovery that cannot read current data. Without certification, failed
startup keeps maintenance active until the operator resolves compatibility.
Never add private configuration, credentials, state, or member files to an archive.

Release G's optional [personal reader companion](personal-reader-release.md#personal-reader-release-companion)
is built from the same reviewed revision on arm64 macOS and delivered separately
from the backend transport archive. The backend installer does not install or
enable it.

An approved, qualified deployment includes its tested data migrations and
automatic rollback within the documented recovery limits. These tested steps do
not need separate approval. Ask the user only for sudo authentication or other
steps that need credentials. Never collect credentials in chat or reuse cached
administrator authentication. Required platform permissions and safety gates
still apply.

A frontend archive contains only its built client files and
`grogu-release.json` with `kind: "frontend"` and its full reviewed source commit.
Keep its hashed asset names. The publisher refuses a retained asset name with
different bytes and replaces entry HTML last. Old hashed assets remain available
for already open tabs. Frontend publication never drains or restarts either backend.

### Compare Send to the SDK RPC

Run both Send arms in sequence on the same host with the reviewed
`member-worker-warm-lane.mjs` proof driver. Use separate disposable worker
boots with the same media seal and Copilot SDK version. On each lane, run the
same Send probe with `x-alcove-native-sdk-timing: 1`.

Before starting the arms, record the installed backend commit from its release
receipt. Verify the baseline artifact against that commit. Verify that the
candidate commit has the baseline as its parent and contains only the reviewed
change. Record the verified artifact digest and commit for each arm alongside
its lane receipt. Before merging, match the scored arms to both artifacts.
The collector does not verify backend artifacts.

The scored proxy is **Send → `nativeSdk.sdkSendStartMs`**, the boundary just
before the guest calls the SDK Send or journal continuation RPC. The collector
joins each Send to its SQLite timing span by request ID. The host writes that
span only if the Send claimed a warm worker before dispatch. The span adds host
time from ingress to dispatch and worker time from receipt to the SDK RPC.
It excludes client-to-host loopback and host-to-worker transit, and doesn't use
stdout delivery time or compare the two machines' clocks. A missing or
inconsistent boundary fails the arm.

This is a same-SDK comparison of time before SDK entry, not a measure of model
call start or provider dispatch. Report SDK RPC to HTTP dispatch separately when
the SDK exports the HTTP span. SDK 2.0.4 omits that span on reopened and
save-and-continue Sends, so its absence does not affect the score.

On the worker host, export the two transit observations for the full arm window:

```bash
/usr/bin/log show --style ndjson --start "$arm_start" --end "$arm_end" \
  --predicate 'subsystem == "ai.grogu.member-worker" AND (eventMessage BEGINSWITH "GROGU_SEND_TRANSIT_HOST:" OR eventMessage BEGINSWITH "Guest diagnostic: GROGU_SEND_TRANSIT_GUEST:")'
```

Run the comparison where both telemetry databases are readable:

```bash
python3 -B grogu/deploy/send-gate-sdk-send.py \
  "$baseline_rows" "$baseline_db" "$candidate_rows" "$candidate_db" \
  --baseline-sdk-package "$baseline_sdk" --candidate-sdk-package "$candidate_sdk" \
  --baseline-worker-log "$baseline_worker_log" --candidate-worker-log "$candidate_worker_log" \
  --baseline-lane-evidence "$baseline_lane_evidence" --candidate-lane-evidence "$candidate_lane_evidence"
```

The comparison reads SQLite without writing to it. The gate permits up to
150 ms of increase in SDK entry p95. It also requires transit bounds that
rule out a p95 increase greater than 150 ms. Use the live run as supporting
evidence, not as the scored baseline.

For a paired release with new worker media, add
`--baseline-paired-release "$baseline_seal" "$baseline_host_timing"` and
`--candidate-paired-release "$candidate_seal" "$candidate_host_timing"`.
Save each arm's `host-timing.log` before cleanup. The reducer checks each
arm against its own reviewed seal and scores **Send to model call start
(derived)**: client time to first output minus SDK time to first output.
It joins the logs and completed Send receipts by request ID and requires
one model request without tools or fallback. Both arms must use a driver
that records `toolOrFallback` from the Send stream, including native tool
activity, answer resets, and the final reply's fallback markers. The SDK's
guest-side marks rule out estimates earlier than SDK Send start, allowing
5 ms of rounding.
The host-side estimate is diagnostic only. This is not a measurement of
provider egress, and it does not need the HTTP span. The p95 and transit
limits remain 150 ms.

### Forward-only personal-automation release decision

On November 30, 2026, the repository owner approved temporary downtime and a
forward-only release of the personal-automation model changes. The owner was told
that the previous live backend cannot read the new automation settings.
The owner's directions, forwarded by the coordinating project, were:

> also no need to blcok on rollback issues or undo the release issues. it's okay to take the service down rn and fix things if it makes it faster

When asked about a one-time database copy as a last-resort restore point, the
owner explicitly replied:

> No copies. make it happen!

This decision removes the proposed release-admission bridge (D-N) and proof of
rollback to the previous backend as prerequisites for this release. It does not
authorize database copies, exports, snapshots or backups. Preserve the canonical
member data and repair forward if the new backend cannot start. Do not weaken
member authorization, native permission checks or the required forward build and
behavior checks.

The initial packaging input is commit
`062034ca73239faaba53498d3a087002ed367b15`, tree
`8310493f6ac8b0b9555666f5da0315c7fbc8d2bb`. This records a source selection,
not a completed package, deployment or live acceptance. Keep the separate
exact-generation resume work and the paused bridge out of that artifact.

Use the existing backend manifest with its exact `sourceCommit`, and omit
`rollbackCompatibleWith` because compatibility with the predecessor is not
certified. Do not invent a `forwardOnly` manifest field or add a false
compatibility declaration to pass a guard. Keep the existing recovery checks.

The current installed wrapper can perform the healthy forward deployment without
an installer or native permission change. If native start or readiness fails
after activation, the wrapper stops the runtime when loaded and attempts recovery.
The omitted compatibility declaration refuses recovery before predecessor
preparation, checks or a code swap. With native stop confirmed, the candidate stays
installed and stopped, and entry maintenance stays active. If native stop fails,
report the runtime state as uncertain rather than claiming that it is stopped.

Preparation failure can leave the unchanged old backend running. An activation
check or rename failure can restart the unchanged old installation before the
candidate starts. These are preactivation outcomes, not permission to restore
old code over data written by the new backend.

A failed startup can retain the candidate archive. Ordinary preparation and ready
refuse that residue, and begin still needs the runtime drain socket. There is no
complete already-stopped fix-forward continuation in the installed caller.
That limitation does not block the approved healthy release. If it occurs, keep
the exact outcome and owned residue for the deployment owner. Do not retry
blindly, fabricate a receipt, remove files arbitrarily or mutate databases.

### Adopt the stable entry once

First deploy the runtime maintenance and scheduler-readiness changes through the
existing protected deployment owner. Make sure that
`ai.grogu.protected-maintain run drain` is available. This command starts
maintenance, so use it only during the approved adoption window.

Build the separate entry artifacts from that reviewed backend source:

```sh
node_modules/.bin/esbuild grogu/protected/release-entry-main.ts \
  --bundle --platform=node --format=esm \
  --banner:js='import { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' \
  --outfile=/absolute/private/entry/entry.mjs
node_modules/.bin/esbuild grogu/protected/prepared-release-main.ts \
  --bundle --platform=node --format=esm \
  --banner:js='import { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' \
  --outfile=/absolute/private/entry/release.mjs
COPYFILE_DISABLE=1 tar --format ustar -cf /absolute/private/entry.tar -C /absolute/private/entry entry.mjs release.mjs
tar -tvf /absolute/private/entry.tar
chmod 600 /absolute/private/entry.tar
shasum -a 256 /absolute/private/entry.tar
```

Make sure that `tar -tvf` lists exactly two regular files: `entry.mjs` and `release.mjs`.
Use a private operator-owned staging directory on the protected Mac.
Coordinate this one-time adoption with the current live deployment owner.
The installer accepts only the reviewed predecessor helper digests:

```sh
sudo /bin/bash grogu/deploy/protected-release-bootstrap-macos.sh \
  USER /absolute/private/entry.tar <reviewed archive SHA256>
```

The installer prepares the entry and copies the installed client while runtime
still runs. It drains user requests, then stops runtime through its fixed control
helper. It retires legacy receive, install, update, dependencies, and toolchain
provisioning commands. Native state maintenance and runtime control remain available.
Service commands run with a clean environment and the isolated service account's
home, never the operator's inherited `HOME`. Adoption and native entry upgrades
require native authentication. Backend preflight uses that same native owner
to check or refresh the entry before invoking the fixed `sudo -n` backend helper.
Native control waits for confirmed unload before returning from stop or restart.
Adoption also waits when using the reviewed older, asynchronous control helper;
it never treats an accepted bootout request as completed shutdown.

If adoption fails before runtime stops, inspect the installed helpers, listeners,
deployment lock, and any newly created `entry/` and `client/` staging. The deployment
owner may remove verified, settled staging from that failed attempt while leaving
the running runtime and member state untouched. Do not blindly repeat the installer:
it refuses preexisting paths, and artifacts from an active or completed adoption
must remain with their owner.

The runtime moves to loopback port 19791. The new entry keeps port 19789.
It starts both listeners and waits up to ten minutes for runtime readiness.
This startup wait is separate from the 120-second user drain.
It never restarts a candidate merely because startup exceeds the drain budget.
The entry starts in maintenance after a process restart. When no release is
pending, it reopens automatically after public readiness succeeds. To settle
maintenance explicitly through the native release owner, use:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready
```

This command verifies the unchanged runtime without restarting it.
It refuses an unsettled candidate and never clears failed runtime readiness.

### Upgrade the installed entry

Entry code is separate from `service/`. The backend release preflight checks
this pair before activation. Build both standalone modules from the same
reviewed source revision as the backend archive. Preserve
the existing two-file archive; bind the source in each module's first banner line:

```sh
source_commit='<full reviewed source commit>'
banner="$(printf '// grogu-entry-source: %s\nimport { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' "$source_commit")"
node_modules/.bin/esbuild grogu/protected/release-entry-main.ts \
  --bundle --platform=node --format=esm --banner:js="$banner" \
  --outfile=/absolute/private/entry/entry.mjs
node_modules/.bin/esbuild grogu/protected/prepared-release-main.ts \
  --bundle --platform=node --format=esm --banner:js="$banner" \
  --outfile=/absolute/private/entry/release.mjs
COPYFILE_DISABLE=1 tar --format ustar -cf /absolute/private/entry.tar -C /absolute/private/entry entry.mjs release.mjs
tar -tvf /absolute/private/entry.tar
chmod 600 /absolute/private/entry.tar
shasum -a 256 /absolute/private/entry.tar /absolute/private/entry/entry.mjs /absolute/private/entry/release.mjs
```

The standalone modules must not load runtime files. The prepared release test
extracts only these two modules and runs `release.mjs ready` with a local test socket.

On macOS, plain `tar -cf` can add AppleDouble metadata entries (`._entry.mjs` and
`._release.mjs`). The upgrader rejects these extra entries. Before proceeding,
make sure that `tar -tvf` lists exactly two regular files (lines starting with
`-`): `entry.mjs` and `release.mjs`.

Record the full source commit, transport digest, both new module digests, and
both installed module digests in the reviewed release handoff. Verify the native
bootstrap script's exact reviewed bytes too. Coordinate native authentication
and the deployment window with the current live owner, then use that same owner:

```sh
sudo /bin/bash grogu/deploy/protected-release-bootstrap-macos.sh \
  --upgrade-entry USER /absolute/private/entry.tar \
  <archive SHA256> <full reviewed source commit> \
  <installed entry.mjs SHA256> <installed release.mjs SHA256> \
  <new entry.mjs SHA256> <new release.mjs SHA256>
```

Use `--upgrade-entry` for a separately approved entry-only window. Backend
preflight uses `--sync-entry` with the same pins and native authentication.
It skips the restart when neither compiled module changed, ignoring only the
source-commit banner. The standalone command still installs the exact pair
requested by the operator.

The command holds the ordinary deployment lock throughout. It rejects unexpected
helpers, launch definitions, source banners, digests, archive entries, links,
unsettled backend candidates, and unloaded entries before replacement. It checks
the new modules' syntax as the service account while the installed entry runs.
It also verifies that the new release caller supports the locked entry-pin
check before it admits either module. After adoption, use a pin-aware entry
bundle for entry-only upgrades as well.
It replaces the fixed release wrapper with the one generated from this
checkout, which also publishes the pending-upgrade guard, and then the entry
modules. Run it from the reviewed checkout whose wrapper you want installed;
an older checkout reinstalls its older wrapper. No new helper or sudo
permission is installed.

The owner briefly unloads and reloads only the entry, using its existing native
launch definition. Its atomic directory exchange never exposes a mixed module
pair. The protected runtime, its scheduler, personal Gateway, tunnel, Access
policy, client files, and member state do not move or restart. Entry connections
can be interrupted during this native upgrade; stream continuity is not promised.
The new entry starts in maintenance, and only verified runtime readiness clears it.

Success reports the source and all three new digests and removes the previous
entry code. Failed exchange after confirmed unload or failed new-entry readiness
attempts recovery of the complete old pair; even successful recovery returns failure.
An uncertain native stop, failed recovery, or interruption keeps
the full deployment lock and the root-owned
`/Library/PrivilegedHelperTools/.ai.grogu.protected.entry-upgrade/` staging.
The owner forwards interruption to its replacement transaction and waits for it
to exit before returning; it does not remove the retained lock.
The guarded release wrapper refuses
all ordinary actions while that directory remains, even after a reboot loses
the `/var/run` lock. Do not blindly retry, break a live lock, copy individual
modules, or restart an unknown pair. The native owner must inspect and settle
the retained complete bundles and active work before removing its staging or lock.
