---
summary: "Find offline release gates, candidate proofs, and production smoke."
doc-schema-version: 1
read_when:
  - "Find offline release gates, candidate proofs, and production smoke."
title: "Release and production verification"
---

# Release and production verification

[Protected runtime index](README.md)

## Configure real-account proofs

On the operator Mac, use `~/.config/grogu-protected/test-service-token.json`.
Make the file operator-owned with mode `0600`. Set `origin` to the exact
HTTPS origin, without a path or trailing slash. Set `sshDestination` to that
installation's SSH host name or alias, without a user name or options.
Keep `client_id` and `client_secret` from the Access token for that origin.
If you already use this file, add the two target fields without printing the
credentials. Store any owner test grant in Keychain under the same origin.
The proof refuses redirects and does not send credentials to another origin.

## Verification and release gates

For a routine release, run offline preflight against the exact release inputs.
Make sure that the host and guest match the approved revisions and artifact
hashes. Keep the required stopped-listener checks during cutover.

Before each protected runtime release, stop the listener and run:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run release-check
```

The command holds the service-state lock and reads the canonical session and run
stores. It uses startup recovery's ownership, parent-generation, and run-record
rules. A missing parent passes only when startup can safely retire its transient
child. Ambiguous children refuse the release with an operator repair instruction.
The command does not retire children, change transcripts or files, or migrate storage.
Startup still performs recovery after the release.

Existing installations need this runtime command and the updated maintenance and
control helpers before the automatic gates are available.
Do not treat this child-recovery check as a complete release acceptance test.

After cutover, make sure that the expected host and guest are live and the
protected services are ready. In a serial Release window, send one Luna turn
in a new test chat and one after reopening that chat. Make sure that both turns
complete with search and fetch. Delete the test chat and make sure that it is gone.
If a change needs a separate live check, such as an attachment round trip, run
that check in the same window. Do not use latency from this smoke as a release gate.
Use the [paired latency rules](../member-runtime/README.md) only for changes
that affect when the worker starts the model request.

For broader production checks, run the request matrix in a serial Release
window with the ordinary service-token test member:

```sh
node scripts/alcove-production-matrix.mjs \
  --host FULL_LIVE_HOST_SHA --until WINDOW_END_UTC \
  --witness NEW_PRIVATE_JSON
```

Use `--model PROVIDER/ID --tools` for the separate public tool cases with an
admitted model. The runner verifies actual streamed and saved replies, measured
latency, tool activity where available, and fixture deletion. Keep the
permission-restricted witness outside the repository. Stop on an unsettled
fixture and reconcile that fixture before another run.

Record refused, failed, and uncovered cases separately. A listed model that
cannot start a turn is not verified. An ordinary member without a telemetry grant cannot use the
telemetry tool, and ordinary members cannot use owner-only personal connectors. Do not weaken those access
rules to fill gaps in this matrix.

### Candidate proof lane

When proving an automation, inspect its tool outcomes and the facts it
reported. A successful run status does not show that it read useful data.
To prove a learning change, use an automation with no hand-tuned instructions
for the task. Run it twice. Make sure that the second run uses the method
saved by the first.

Keep native qualification separate from the real-account check. Use the
supervised disposable worker drivers for the candidate. They abort their own
child if the serving worker's `/healthz` fails. They never operate the installed
worker. Run the real-account check after installing the exact reviewed release:
the public origin cannot prove a candidate that is not serving yet.

If an approved live proof needs the hidden client's delegated GPT-6 Luna
grant, stop the protected listener and use the fixed maintenance helper's
`luna-test-grant grant` command. After the proof, stop the listener and use
`luna-test-grant revoke`. The command only changes the configured owner-to-test
grant and never prints credentials.

Use `grogu/deploy/proof/candidate-tool-rerun-proof.mjs` with an admitted
`member-worker-warm-lane.mjs` lease. Pass `--stage`, `--host`, `--host-commit`,
`--inputs`, `--pin`, and a new private `--receipt` path. The proof checks tool
calls in regular, side, Main, and automation chats, then observes one restart
with both an enabled and a paused automation. Each interrupted run must rerun
once with a new run ID and post one result. Never run this proof on an installed
host or with a real member profile.

Before a browser proof, sign in with the candidate client and call
`prepareBrowserProfile()`. It saves a synthetic display name on the disposable
loopback account if setup is required. Without a name, the app shows account
setup instead of the chat list.

For the seeded managed Research proof, use the candidate client's
`observeScheduledResearch(automationId, deadlineMs)`. Pass the already-admitted
Research ID and the absolute deadline after
reserving cleanup time. It binds the scheduled run to the automation's armed
`nextCheckAt` and requires ten minutes after that wake for the run to finish.
It never uses Run now. A timeout preserves the last observed lifecycle status
so an unadmitted check is not mistaken for a running or failed run.
For a failed or skipped run, copy the observer's `failure` field into the
durable proof receipt before pausing the automation or removing the disposable
state. It records the run error code and timestamps, plus available provider
reason, HTTP status, and up to four attempt outcomes. Do not export the raw run
or diagnostic summaries, model IDs, or message text.

From the operator Mac, use the [real-account proof configuration](#configure-real-account-proofs).
The full proof requires connected owner Gmail. That connector still admits
only the original deployment origin. Run the proof with its owner test grant:

```sh
node grogu/deploy/proof/candidate-proof-lane.mjs --host FULL_LIVE_HOST_SHA \
  --evidence /private/new-candidate-receipt.jsonl \
  [--gmail-query 'in:inbox newer_than:30d']
```

Keep the new evidence file outside disposable state, in an operator-private
directory. The proof waits for terminal Health evidence and flushes a receipt
before deleting a fixture. If the evidence does not arrive by the deadline,
the proof records the last evidence it saw, or that none was available, and
keeps the fixture. It omits request content, raw errors, and
model IDs. If evidence export fails, reconcile the reported disposable state
before running another proof.

The regular chat proof warms a draft and sends its first turn with the same
request ID, as the app does. If admission is uncertain, use the saved request
ID and `GET /first-turns/:requestId` to find the chat without sending again.
The side chat is forked only after the parent Send settles.

In Release's Research, WebKit, timing, and parity drivers, use the same
`openCandidateProofEvidence` writer in `grogu/deploy/proof/candidate-proof-evidence.mjs`.
Collect existing bounded receipts under the candidate's own owner grant. Flush
them before fixture cleanup, then stream those JSONL files into the private
operator receipt before the managed media lease ends. Keep a settled fixture
when its expected evidence is missing; a rejected request that never started
should instead record its refusal and the absence of a run.

The proof verifies that the same live listener runs from the reviewed release
directory before and after the checks. It reads the owner's connection status
and runs one Gmail search through the
normal authenticated endpoints. The receipt excludes Gmail results, and no
connector grants or runtime-control sockets are used by the client. The
regular, side, Main, and automation Sends exercise the owner's model and tools
but use the isolated test profile for all fixture writes. It removes only
settled proof fixtures after saving their matching Health evidence. Use the
separate production warm-path check below for the timing matrix.

Production configuration never sets `loopbackOwnerDigest`, `candidatePort`, or
`memberWorkerEndpoint`; the host refuses them behind the release entry. Telemetry
marks candidate requests as `testLane: "candidate"`.

#### Ordinary upload release gate

Start `grogu/deploy/proof/member-worker-warm-lane.mjs` with
`--member-files --ordinary-upload` on the unmodified candidate host and guest.
This prepares the account and mount without forcing a Bash tool call.

```sh
node grogu/deploy/proof/candidate-upload-proof.mjs \
  --stage "$GROGU_STAGE" --host "$HOST" --host-commit "$CANDIDATE_SHA" \
  --inputs "$PINNED_INPUTS" --pin "$PIN" --receipt "$NEW_RECEIPT"
```

The gate runs one ordinary upload per model: Luna and Haiku 5.5. Each turn
must finish and include the file's random marker in the saved answer. The
strict two-line prompt runs separately and does not block release. The gate
does not retry.

Keep the receipt even on failure. A failed turn records the request and chat
IDs, tool events, and saved messages before verified deletion. Tool events
show completion, not the path or result bytes. If a read completed but the
answer lacks the marker, the gate does not infer where it was lost.

### Production warm path

For changes that need broader warm path coverage, run this check in a serial
Release window. A warm worker is a signed-in worker with tools ready when Send claims it. Use the
isolated owner test lane, which has owner permissions but uses the test member's
storage. Do not use the owner's real Main chat.

```sh
node scripts/alcove-production-warm-path.mjs \
  --host FULL_LIVE_HOST_SHA --until WINDOW_END_UTC \
  --witness NEW_PRIVATE_JSONL
```

Use the [real-account proof configuration](#configure-real-account-proofs).
`--host` selects the expected backend revision, not the SSH host.
Keep the private
witness outside the repository. If a fixture does not settle, reconcile its
exact identifiers from the witness before another run.

The check sends with Luna and Claude Haiku in fresh, resumed, Main, and side
chats. It also changes the model, reasoning level, and context size on the same
chat in both directions. Each chat needs an exact `nativeHotClaimed` mark and
tool registration. These records do not show whether Send waited for preparation.
The client records the first reasoning and text tokens separately. An isolated
automation must finish without a spare or resident worker claim. If any required
case fails or lacks evidence, record the check as failed.

### First adoption of the release check

The canonical bootstrap provides `--adopt-release-check` for the reviewed
`groguProtected` predecessor. It accepts only the pinned installed control and
maintenance helper bytes, with root ownership, mode 0755, and one link.
It refuses other installations without replacing their files.

On the protected Mac, stage the qualified candidate as `runtime.tar` in the
operator's private staging directory. The directory must have mode 0700.
The archive must be an operator-owned regular file with mode 0600 and no links.
Use its independently recorded release SHA256, not a new digest of an unknown archive.
Keep the qualified fallback artifact available to the deployment owner.

Authenticate through native sudo while the listener is still running.
Only after authentication succeeds, stop it through the installed fixed helper.
From the reviewed source checkout on that Mac, run:

```sh
sudo -v &&
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime &&
sudo -n /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator USER --staging-dir /absolute/private/staging \
  --adopt-release-check --archive-sha256 REVIEWED_SHA256
```

Replace `USER`, the staging path, and `REVIEWED_SHA256` before running the commands.
The native authentication authorizes the bootstrap's root-owned helper replacement.
It does not add a sudo permission. If the cached authorization expires,
`sudo -n` refuses instead of asking for a password after the listener stops.

The operation requires an unloaded runtime. It privately captures the pinned
archive, prepares its dependencies as the service user, and checks that candidate
against the existing isolated state. A failed candidate check leaves the installed
runtime and helpers unchanged. After the check passes, the installed maintenance
owner receives and installs the same captured archive. The operation prepares
dependencies and checks the installed candidate again with the explicit storage-key
environment that the older launcher does not supply.

Finally, it replaces only `ai.grogu.protected-control` and
`ai.grogu.protected-maintain` with the exact generated bytes, owned by root:wheel
with mode 0755. It does not change sudoers, configuration, secrets, other helpers,
or LaunchDaemon definitions. It leaves the runtime stopped. The deployment owner
handles startup separately through the fixed control helper.

A helper publication failure restores the predecessor pair. The candidate runtime
can already be installed at that point, but it remains stopped. An uncertain updater
outcome or failed restoration retains the private operation directory and bootstrap
lock for authenticated operator inspection. Do not remove active custody or retry
blindly. Successful and safely refused operations remove their temporary candidate
and rollback files. No settled backup is retained.
