# Grogu maintenance

Grogu is the backend for Alcove. Changes land through reviewed pull requests.
Merging does not deploy anything. Production runs its installed release until
an explicit, verified cutover.

Alcove replaced the personal Grogu Gateway. Keep the Gateway's data. Do not
start it.

Alcove releases use [the protected release procedure](protected/release-entry.md).
The old `openclaw update` command, chat command, and updater recovery do not run
Alcove releases.

For coding agents, start with the [Alcove and Grogu workflow](agent-workflow.md).
It maps repository owners, shared protocol updates, isolated checks, and host
debugging without replacing this maintenance runbook.

For component work, see [Grogu compaction](plugins/grogu-compaction/README.md)
and [Grogu coordination](plugins/grogu-coordination/README.md).

## What lives where

| Kind                                | Location                                        | Tracked |
| ----------------------------------- | ----------------------------------------------- | ------- |
| Runtime changes                     | normal source paths (`src/`, `packages/`)       | yes     |
| Maintenance tooling and policy      | `grogu/`                                        | yes     |
| Release toolchain                   | `grogu/toolchain.json`                          | yes     |
| Private deployment settings         | operator-owned configuration outside the repo   | never   |
| Secrets                             | native OpenClaw secret refs only                | never   |
| State, sessions, temporary receipts | OpenClaw state dir and the private recovery dir | never   |

Only `grogu-ci.yml` runs. The repository does not carry the upstream workflow definitions.
Focused pull requests need `pnpm check:changed` and targeted tests for the
touched contract. Use full `pnpm check` for broad changes: dependencies, the
toolchain, shared config or tooling, or changes in several areas. Run one
focused review after the change is complete. Review later fixes only for what
they changed, and do not rerun checks when their inputs did not change.

GitHub schedules the daily Linux job on `main` for 03:30 Pacific time. To run
the same jobs on demand, use **Run workflow** and enable `nightly`. Leave
`nightly` off to run the ordinary offline source gate. The portable job discovers
tracked Grogu Node and Python tests and runs at most three groups at once.
It leaves whole files covered by Grogu CI to their existing jobs. It still
runs files that those jobs cover only in part. The Research Vitest job
still owns its registered files. Native
Swift and macOS-only cases still need their platform fixtures. Run
`grogu/protected/http.test.ts` through `grogu/protected/test-http-isolated.sh`
on macOS, where the launcher can isolate its network. The browser composition
test `grogu/deploy/tests/member_worker_browser.test.py` needs the operator's pinned
browser module and network policy fixtures. If a file fails, the portable job
tries it once more. A file that passes on retry appears in the shard summary
with its first error. A file that fails twice makes the job fail.

The shipped-module job discovers offline tests under `src/` and `packages/`.
It uses the host build, the listener source manifest, and the two app packages.
A test qualifies if its name or a direct import points to a shipped source.
Qualified names such as `history.privacy.test.ts` can match `history.ts`.
The job starts with imports on the listener's startup path, imports from
protected code, and the workers they launch. It does not follow other lazy
branches solely because the build includes them. A deferred source cannot
hide a direct import that matches the priority set. The job reports both counts.
Each shard runs Vitest and Node suites with their own test runners. It reports
each file outcome and duration as the file finishes. It uploads those results
even if the test step fails or times out. Each job has 90 minutes. Its test
step has 70 minutes, which leaves time for setup and upload. If a job stops
before the upload, look for `[shipped-file]` in the job log. The shard
continues after test failures and lists failed, missing, and unexpected paths in the CI
summary. Any of these results or a runner error fails the shard. The summary
also counts skipped Vitest files. This lane excludes full-system tests,
provider live tests, and tests that import the retired Gateway boot fixtures.
Vitest identifies suites that need the full legacy build. This lane does not
select those suites because its jobs share the smaller Alcove host build.

To compare two runs, extract each `shipped-test-files` artifact into a
separate shard directory under its run directory. The report names are the
same in every shard. Make sure that each run directory contains one report
per shard. Trial 4 has 12 reports. From the repository root, run:

```sh
node grogu/compare-shipped-test-trials.mjs <baseline-reports> <candidate-reports> <candidate-commit-sha>
```

Use the full commit SHA from the candidate run. The script reports a file as
deleted only if Git does not track it at that commit. It lists files that
fail after passing or skipping. It exits with an error only if a previously
passing file fails, skips, or remains tracked but has no reported result.

An absent import does not prove that a file is unused. Look at build entries,
worker names, manifests, fixtures, and test selectors before deleting the file.
For each deletion, search retained code for references to the deleted path.
Include runtime reads such as `readFile`, paths built with `new URL`, and paths
under `docs/` or `templates/`. Include files copied into release packages and
guest images.
The import graph missed the team preset because the setup code opens it by path.
Run `node scripts/check-alcove-repo-paths.mjs` after removing a bundled plugin.
The guard verifies literal plugin loads against tracked manifests and source files.
If a later retirement owns a missing load, name that retirement in the guard.
Remove the exception with the load.
Equal build output does not prove that a test can go. Resolve qualified test
names to their final source owner and read what the test covers. Keep the test
if it covers behavior that Alcove still uses.

Alcove opens member browser sessions in the guest runtime. The host does not
close legacy Browser plugin tabs when a session ends. Host cleanup still
checks the current session owner and retires the session's MCP resources.

If a portable test needs a fixture that a public Linux runner cannot supply,
add `grogu-daily-requires: <reason>` as a source comment. The portable job lists
each such file and its reason. Do not use this marker for a failing
test that can run on Linux. The real browser case reports a separate omission
only if the runner refuses to start the pinned Chromium with its sandbox on.

## Repository history

The repository retains the [OpenClaw history](agent-workflow.md#find-the-owner).
Clone with `git clone --filter=blob:none` to skip downloading historical file contents.

## Alcove feedback and usage

Alcove members can rate their own saved replies and privately report a problem.
The app asks for consent before it sends a report. A reply report sets the
reply's rating to down. A Send report does not change ratings. The owner gets
only `{tag:"issue-report"}` in the notification. Repeating a submission returns
the original report. The server rejects a second report on the same target.

The runtime stores the report description with the existing protected-storage
codec. It stores evidence references, not copied prompts, replies, sources,
widgets, or files. The owner resolves evidence from the submitting member's
authorized saved reply; only file references, names, and sizes proven to belong
to that turn are included. This includes newly generated HTML files, using the
same IDs and display names as the artifact library. File HTML is not included;
widget evidence remains the saved reply's widget IDs and titles.
Descriptions and resolved evidence use the existing secret redactor. Ordinary
members cannot read other members' ratings, owner reports, report assets, or
cross-user telemetry.

Owner telemetry counts observed turns, model requests, and automation runs
separately. A turn can make several model requests, but these counts do not
include HTTP retries. The request store records the actual provider and model,
the outcome, token and cache counts, and wall time where measured. A missing
measurement is `null`, not zero. Older turn rows are unclassified because the
same writer served both chats and automations. Automation run totals start at
the recorded cutover and count terminal outcomes, including skips. No history
is reconstructed. Routine telemetry excludes prompts, replies, files, private
automation instructions, credentials, and hidden reasoning.

Usage metadata does not expire. Reports and their evidence expire 90 days
after submission. Deleting a chat removes its copy in a report and its ratings
at once. The report description and review status stay until the report expires.
Removing a member deletes their reports and ratings at once. It also clears
turn references and replaces the stored member label.
It moves automation counts into an unattributed total. Deleting an automation
does not change its aggregate counts or extend the native retention of its
results. Detailed telemetry and reports count toward existing storage limits.
The automation projection stores at most six count rows per active member per
UTC day, with no row per run. It uses no external service.

`/me` reports feedback capabilities, report retention fields, and owner-only
telemetry capabilities. Configured owners receive `ownerUsageV2` and can request
`days=all`. The All view uses UTC month or year buckets. Follow-up turn pages
contain only detail rows and the next cursor. Owner usage includes automation
counts in the People list and `providerRequests.sinceAt`. The date is the earliest retained timestamp for
a turn with a recorded model request, independent of filters. It can be null.
Earlier records can be missing. For large selections, the response includes the measurement
count but leaves latency percentiles empty. The owner People list returns total,
active, and paused automation counts for each current profile. It returns null
if a profile is unavailable. The People detail view pages 25 owned
automation definitions with schedule, current next check, and latest retained
outcome. The latest retained outcome does not prove that earlier runs never
happened. If `/me` reports `ownerAutomationInventoryByPerson`, the schedules
panel can use `GET /admin/automations?person=<admission ID>` without measuring
chat storage. The inventory counts and pages only that person's schedules.
Keep `person` on requests that pass a `cursor`. The owner report list pages 50
records. The server revalidates the configured owner for these reads.

Protected shared-state schema 22 prevents old builds from reopening the
database and applying their 90-day pruning rule. The startup worker updates
the version markers without rewriting retained records. Only roll back to
a compatible build that keeps these records.

New reports attach the full saved chat as it was at submission time. The app
asks for consent before it sends a report.
`GET /admin/reports/<id>/chat?cursor=<opaque>` returns up to 128 items per page;
continue with `nextCursor` until it is `null`. `capturedAt` identifies server
capture time. An encrypted
reference pins the exact transcript prefix and file metadata, excluding later
additions. A rewritten or unavailable prefix returns `not_retained`, never a
live-chat fallback. A report without a saved chat returns `no_chat`. An older
report that did not include the chat returns `not_included`.
Old transcript evidence can contain tool inputs, tool results, and compaction
summaries. Reports exclude secrets, private reasoning, and replay fields.
`redactions:null` means the exact
redaction count is unavailable. Files are produced-file metadata only with
`readable:false`; this does not add uploads or owner downloads. References count
toward storage quotas and clear on chat/member deletion; consent remains until
the report's existing 90-day expiry.

### Research Topics

The optional [Research Topics plugin](plugins/research-topics/README.md) provides
a private SQLite ledger for chat intake and a scheduled research planner.
Its `research_topics` tool tracks priorities, due times, shared source limits,
and fetch outcomes without reading large workspace files on every run.
Installation alone does not migrate private topics or change running jobs.

### Ongoing research and instruction ownership

Behavior instructions contain no changing interest or shopping list.
The [automation architecture](automation-architecture.md) describes Grogu's
reusable design, ownership, and extension points. The repository owns code,
generic policies, and worker templates. Private configuration owns installation
choices, source accounts, job identities, notification routes, and quiet hours.

`research_topics` owns research details, categories, priorities, conversation
links, fair selection facts, and completion. Chats push context into that owner.
The [researcher](templates/workers/research-planner.md) advances a fair batch of
questions. [Source producers](templates/workers/producer.md) make bounded passes
over new evidence. Main reviews explicit candidates and owns automatic texts.

Reconcile useful old facts before deleting enumerated obsolete research lists
and duplicate policy copies. Preserve current owner edits and original chats.
Do not create archives or backups of the retired copies.

The deployment owner applies the reviewed contracts with current configuration
revisions. Reconcile source templates, rendered triggers, exact tool caps, and
schema/hash pins together. A merge changes no live job. Prove the actual
job/tool flow after cutover before claiming working intake or delivery.

### Small-disk storage policy

Automation detail expires after seven days by default through
`cron.runDetailRetention`. The hourly sweep preserves personal chats and active
runs. Mixed chats require explicit cron provenance and matching reply run IDs.
Uncorrelated legacy replies remain intact. Runtime completions retain message
counts rather than repeated full message snapshots.
Pending or uncertain work remains protected. A running cron receipt defers
detail cleanup for the whole agent until a later sweep.

Existing owners also bound audit events to 30 days and 100,000 rows, retain
plugin captures while native code needs them, and reclaim free SQLite pages
incrementally. Terminal non-cron task records expire after seven days only when
delivery and lifecycle owners no longer reference them. These policies do not
delete durable research topics or sources.

For old protected `web_fetch` spill files, use the
[protected cleanup procedure](protected/legacy-fetch-cleanup.md#remove-legacy-web_fetch-spill-files).

Grogu must not retain backups. Updates and standalone Doctor runs with an
admitted `GROGU_PROFILE_FILE` skip optional full-state copies for manual recovery.
Configuration writes also skip the rotating `.bak` copies for the root and included
files. The `.pre-update` configuration copy remains available to update recovery.
Temporary snapshots required for transactional rollback remain under their
update or repair owner until that operation finishes.
Git preserves source, not conversations, credentials, or databases.
Removing recovery copies permanently loses the ability to restore those earlier
states.

<a id="grogubot-host-scratch-cleanup"></a>

### Deployment host scratch cleanup

Set `OPERATOR` to the maintenance account for this installation.

The host health job samples free space and reports worker disk faults and
pressure every five minutes. It does not delete files or take the release lock.
The [worker installer](protected/member-worker-installation.md#recover-a-stopped-worker-disk)
owns quarantine. Build, media, and release helpers remove the files they create.

The job sends a warning after two hours of readings below 30 GiB. A reading
of 30 GiB or more resets that timer. After a warning, free space must reach
36 GiB before the job can start another warning timer. This prevents repeat
warnings when a test ends and free space returns to about 35 GiB.

The job sends a critical push on the first reading below 20 GiB. Free space must reach
30 GiB before another critical push. The job does not retry an uncertain
send. The job asks the running Alcove service to send the push through its
private control socket.

Run each build, measurement, or probe through the installed helper. Use
`stage build`, `stage proof`, `stage soak`, or `stage release FULL_SOURCE_COMMIT`
followed by the command. For P0 worker scratch, use `stage p0-builder`,
`stage p0-overlay`, or `stage p0-qualify`. The helper creates the stage under
`~/.grogu-release-scratch` and exports it as `GROGU_STAGE`. The producer holds
the stage lease for as long as it runs. When it exits on success, failure, or a
signal, the helper settles the stage and removes it. If a child process still
holds the lease, the next managed stage under that account removes the
abandoned stage after the child exits. Do not create scratch elsewhere.

Before a live release, candidate, or proof needs an old scratch directory,
record its exact basename in the keep list. Save small logs and failure receipts
with the release evidence.

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  tmp-scratch "$OPERATOR" keep GROGU_SCRATCH_BASENAME
```

Use `unkeep` when the last consumer no longer needs the directory. If the
keep file is missing or invalid, controller closeout does not remove temporary scratch.
If a tree becomes open or changes during the removal handoff, closeout
reports its private path under `/private/var/db/ai.grogu.host-storage/tmp-retiring`.
It keeps that tree for inspection and does not retry the removal there.
Continue to use the managed stage or media helper for new work.

After a release settles or is rejected, its owner can remove its controller
from `/private/tmp`. Save the small release receipts
first. Release all producer leases and remove the controller from the keep list.
Run closeout only for the exact controller from that release:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  closeout-controller "$OPERATOR" GROGU_SCRATCH_BASENAME
```

Closeout uses the same release custody, keep, lease, and open-file checks.
It does not sweep other paths.

After a release installs and passes its live checks, let the producer exit.
If a release script holds its stage for a later consumer, signal that script
to finish after the last consumer. Do not leave the producer waiting for its
timeout after the release is live.

Before a stage starts, the helper removes the operator's finished scratch. It
refuses to start if free space is still below the 33,564,160 KiB build floor.
Release stages require 40 GiB. The error names the next step.

Hold `cache-use` around operator builds that use the default package caches.
Before a build uses these caches, the helper attempts a prune if free space is
below 40 GiB. It prunes and verifies only that operator's caches. The native
backend preflight prunes the same service store it uses to install dependencies.
It reports a failed prune without blocking release preparation.

### Retire proof and release media

Run each proof or measurement that writes worker media under
`/private/var/db` through the helper as root:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  media FULL_SOURCE_COMMIT COMMAND...
```

The helper creates `/private/var/db/ai.grogu.media-<commit>-<suffix>`, holds its
lease, and exports it as `GROGU_MEDIA`. When the command exits for any reason,
the helper removes the directory when it is safe to do so. The next `media`
run cleans abandoned run media after it establishes release and worker custody.

Run disposable matched measurements and clock-resume proofs inside
`GROGU_MEDIA`. Put worker-pair and scheduler scratch in `GROGU_STAGE` from
the managed `proof` wrapper. Installer rollback copies belong to the
enclosing release operation: keep them until it settles, then remove the
exact copies or keep them in that operation's leased media. Do not create
new proof roots or backups alongside the managed directories.

The [fixed-slot release controller](protected/release-cutover.md) owns the
packet through settlement. Producers keep candidate media in their leased
stages until the controller takes custody. New paired releases do not create
`grogu-cold-<commit>/previous-input`. That path belongs to older cuts.

For an older paired cut, the operator can supply its original `LIVE_UTC=...`
completion line, prefixed with the reviewed SHA-256 of that cut's
`member-worker-install.py` and one space. Provide one line per completed cut:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  closeout-paired "$OPERATOR" < reviewed-paired-receipts.txt
```

Use the native operator's completion output, not a reconstructed line. The
historical closeout keeps media referenced by the installed release sets. It checks
fixed release slots and native custody, confirms the reported boot and
media in a later native transaction on the same disk, and verifies every
previous input against the reviewed installer. If the preceding cut staged
only changed files, include that cut's native completion line and installer
hash too. Its boot, disk, and installer pins must prove the exact inventory:
the recovery root plus the files it changed. Partial or unverified sets stay
in place. This command runs only paired closeout; the normal release floor
still applies.

For the retired pre-December 8, 2026 worker aliases, the release operator can
run `host-storage-cleanup.py closeout-legacy-worker "$OPERATOR" preview`, then
`apply` with the same reviewed inventory on stdin. The JSON maps each exact
alias name to `[inode, pins]`. For a payload directory, `pins` maps every
filename to its SHA-256 from the historical release; for a standalone
installer, it is the SHA-256 of the historical installer. Unlisted paths and
disk images are never eligible. Apply uses the same worker, entry, and release
custody checks as paired closeout and refuses any registered candidate.

The guest worker prunes its own OCI image cache to the live and predecessor
images at boot and during maintenance.

Historical scratch, media, and reader releases need an exact inventory before
removal. Leave live, leased, and unknown paths in place.

### Install the storage helper and sampler

Before the first backend build on a fresh build Mac, install the helper from
the reviewed source. Do not load a launchd job on the build Mac.

```sh
sudo install -o root -g wheel -m 0555 grogu/deploy/host-storage-cleanup.py \
  /Library/PrivilegedHelperTools/ai.grogu.host-storage.py
```

On a fresh service host, install the helper as above. After the entry and
worker are ready, use the `OPERATOR` from setup to install the sampler.
Run these commands as that operator, from the reviewed backend checkout:

```sh
sampler="$(mktemp)"
plutil -replace ProgramArguments.5 -string "$OPERATOR" -o "$sampler" \
  grogu/deploy/ai.grogu.host-space.plist
plutil -lint "$sampler"
sudo install -o root -g wheel -m 0644 "$sampler" \
  /Library/LaunchDaemons/ai.grogu.host-space.plist
rm "$sampler"
sudo launchctl bootstrap system /Library/LaunchDaemons/ai.grogu.host-space.plist
```

### Cleanup telemetry

Each historical closeout appends one JSON line to `/private/var/log/ai.grogu.host-storage.jsonl`.
The record has `freeBefore`, `freeAfter`, `freedBytes`, `logicalBytes`,
`buildFloor`, the `releases` keep set, and `removed`, `kept`, and `failures`
lists. `freedBytes` is the real gain, `freeAfter - freeBefore`; it can be
negative when other writers use space during the run. `logicalBytes` is the
total size of removed items, which can be much larger because APFS clones
share blocks with kept media. Each item names the path, the reason, and the
bytes for removals. Read the last run with
`tail -n 1 /private/var/log/ai.grogu.host-storage.jsonl`. The file is trimmed
when it passes 4 MiB.

### Provision the build cache tools

The cache helpers use the installed Node 26.12.1 and pnpm 12.15.0
tools. Update their SHA-256 pins when a tool upgrade changes the executable.

On a fresh Apple silicon host, provision the cache tools as the approved
operator, not as root or as the service account. Use a fresh working directory
for the downloads. Do not replace an existing tool directory.

```sh
tools="$HOME/.local/share/grogu-runtime/tools"
mkdir -p "$tools"
test ! -e "$tools/node-v26.12.1" && test ! -e "$tools/pnpm-12.15.0" &&
  curl -fsSLO https://nodejs.org/dist/v26.12.1/node-v26.12.1-darwin-arm64.tar.gz &&
  curl -fsSLO https://nodejs.org/dist/v26.12.1/SHASUMS256.txt &&
  grep '  node-v26.12.1-darwin-arm64.tar.gz$' SHASUMS256.txt | shasum -a 256 -c &&
  tar -xzf node-v26.12.1-darwin-arm64.tar.gz &&
  mv node-v26.12.1-darwin-arm64 "$tools/node-v26.12.1" &&
  "$tools/node-v26.12.1/bin/node" \
    "$tools/node-v26.12.1/lib/node_modules/npm/bin/npm-cli.js" \
    install --ignore-scripts --no-package-lock --prefix "$tools/pnpm-12.15.0" \
    @pnpm/exe.darwin-arm64@12.15.0
```

The release controller keeps the operator from the installed sampler definition.
If the sampler fails to load after publication, correct the error and run
`resume` on the same release. The sampler keeps existing `state.json` alert claims.

Host setup disables Spotlight indexing on the host's Data volume. Run it
only on the dedicated host. When a `.Spotlight-V100` store remains, setup
also erases it with `mdutil -X` so a leftover index cannot fill the disk.

Use `sudo launchctl print system/ai.grogu.host-space` to inspect the installed
job. Read its launchd log for sampling and alert errors. If forced termination
of a release leaves the protected release lock in place, follow the protected release lock
recovery procedure. Do not remove the lock while either operation is active.
Each file producer finishes its interrupted removals when it next runs.

## Local microphone input

The [local voice plugin](plugins/grogu-local-voice/README.md) uses an installed
whisper.cpp executable and model through the existing transcription relay.
Tap the microphone, speak, stop, edit the transcript, and send it to the same chat.
Sparky remains the reasoning model. The plugin does not upload audio or download a model.
No speech model stays loaded. Each Stop starts one short `whisper-cli` process.
The operator must approve its live installation and configuration after source review.

The [Apple News skill](templates/workspace-grogu/skills/apple-news/SKILL.md) guides
bounded research through normal app controls and the existing subscription.
It distinguishes articles read in News from public-source evidence and blocked app access.
It creates original source-linked notes, not an article archive.

## Invariants checked in code

- Sparky requests keep at most two images without rewriting conversation history.
  Images attached to the latest user message take priority; remaining slots keep
  the newest historical or tool images. Older images are replaced with an
  explicit omission notice in the request only. Browser research can therefore
  continue after multiple screenshots. Attaching more than two images to one
  user message still returns an actionable validation error.
