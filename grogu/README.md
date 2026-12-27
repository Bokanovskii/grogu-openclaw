# Grogu maintenance

Grogu is a private downstream of OpenClaw. Git is the record of every change:
`main` starts at the pinned stable upstream release in `upstream.json`, and all
Grogu behavior lands through reviewed pull requests. Nothing here is deployed by
merging; production keeps running its installed release until an explicit,
verified cutover.

Alcove replaced the personal Grogu Gateway. Keep the Gateway's data. Do not
start it.

For coding agents, start with the [Alcove and Grogu workflow](agent-workflow.md).
It maps repository owners, shared protocol updates, isolated checks, and host
debugging without replacing this maintenance runbook.

For component work, see [Grogu compaction](plugins/grogu-compaction/README.md),
[Grogu coordination](plugins/grogu-coordination/README.md), and
[Grogu UI assets](ui-assets/README.md).

## What lives where

| Kind                                  | Location                                         | Tracked |
| ------------------------------------- | ------------------------------------------------ | ------- |
| Runtime and UI changes                | normal source paths (`src/`, `packages/`, `ui/`) | yes     |
| Maintenance tooling and policy        | `grogu/`                                         | yes     |
| Pinned upstream release and toolchain | `grogu/upstream.json`, `grogu/toolchain.json`    | yes     |
| Private deployment settings           | operator-owned configuration outside the repo    | never   |
| Secrets                               | native OpenClaw secret refs only                 | never   |
| State, sessions, temporary receipts   | OpenClaw state dir and the private recovery dir  | never   |

Upstream GitHub workflows are kept for reference under
`.github/upstream-workflows/`; only `grogu-ci.yml` and `grogu-upstream.yml` run.
Focused pull requests need `pnpm check:changed` and targeted tests for the
touched contract. Use full `pnpm check` for broad changes: dependencies, the
toolchain, shared config or tooling, or changes in several areas. Run one
focused review after the change is complete. Review later fixes only for what
they changed, and do not rerun checks when their inputs did not change.

## Repository history

`main` carries the real upstream history (about 7 GiB packed at `v2026.10.7`),
so each stable release is recorded as a merge parent and keeps its canonical
commit ID. Upstream cuts every stable release on its own release branch, so
consecutive releases diverge (v2026.10.10 is 842 commits behind v2026.10.7). The
integration therefore merges with the pinned release as the explicit merge base:
only Grogu's own changes since that release are carried onto the new one. On a new machine, clone with `git clone --filter=blob:none` to skip
historical file contents. GitHub rejects single pushes over 2 GB, so seeding a
new private origin means pushing `main` in first-parent steps that each stay
under that limit (`git rev-list --objects --disk-usage <next> ^<previous>`
sizes a step), then pushing the Grogu branches.

## Alcove feedback and usage

Alcove members can rate their own saved replies and privately report a problem.
A report requires explicit evidence consent, sets the reply's rating to down,
and notifies the configured owner with only `{tag:"issue-report"}`. Submitting
the same report ID again returns the original report; a second report for the
same reply is rejected.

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

The existing state worker keeps usage metadata and report records without
automatic expiry. Report evidence expires after 90 days, even if the chat
still exists. Chat deletion or member removal revokes access sooner and removes
ratings. The owner can still read the report description and its review status.
Member removal clears turn references and replaces the stored member label.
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
happened. The owner report list pages 50 records. The server revalidates the
configured owner for these reads.

Protected shared-state schema 22 prevents old builds from reopening the
database and applying their 90-day pruning rule. The startup worker updates
the version markers without rewriting retained records. Only roll back to
a compatible build that keeps these records.

Full-chat reports additionally require explicit `includeChat:true` alongside
`includeEvidence:true`.
`GET /admin/reports/<id>/chat?cursor=<opaque>` returns up to 128 items per page;
continue with `nextCursor` until it is `null`. The existing report-detail shape
does not change. `capturedAt` identifies server capture time; an encrypted
reference pins the exact transcript prefix and file metadata, excluding later
additions. A rewritten or unavailable prefix returns `not_retained`, never a
live-chat fallback. Reports without this consent return `not_included`.
Tool inputs/results and compaction summaries are included, but secrets, private
reasoning and replay fields are excluded. `redactions:null` means the exact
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
[protected cleanup procedure](protected/legacy-imports.md#remove-legacy-web_fetch-spill-files).

Grogu must not retain backups. Updates and standalone Doctor runs with an
admitted `GROGU_PROFILE_FILE` skip optional full-state copies for manual recovery.
Configuration writes also skip the rotating `.bak` copies for the root and included
files. The `.pre-update` configuration copy remains available to update recovery.
Temporary snapshots required for transactional rollback remain under their
update or repair owner until that operation finishes. Already-admitted recovery
lineage remains valid when an older installed updater starts the operation.
Git preserves source, not conversations, credentials, or databases.
Removing recovery copies permanently loses the ability to restore those earlier
states.

### GroguBot host scratch cleanup

The host job runs every five minutes and at 03:15 local time. Each run removes finished scratch
and leased run media without an age wait. Leases are the custody record:
the job removes a directory only when no process holds its lease. Legacy
release media has a one-hour grace period.

Quarantined worker disks have a seven-day grace period. The host job removes
them only after release and recovery settle and no process holds the disk.
It logs the quarantine name, inode, and size and saves any panic or root-check
receipt. See [worker disk recovery](protected/member-worker-installation.md#recover-a-stopped-worker-disk).

The job sends a warning after two hours of readings below 30 GiB. A reading
of 30 GiB or more resets that timer. After a warning, free space must reach
36 GiB before the job can start another warning timer. This prevents repeat
warnings when a test ends and free space returns to about 35 GiB.

The scheduled job makes its first critical check before cleanup. It sends a
critical push on the first reading below 20 GiB. Free space must reach
30 GiB before another critical push. The job does not retry an uncertain
send. The job asks the running Alcove service to send the push through its
private control socket. A failed push does not undo cleanup.

Run each build, measurement, or probe through the installed helper. Use
`stage build`, `stage proof`, `stage soak`, or `stage release FULL_SOURCE_COMMIT`
followed by the command. For P0 worker scratch, use `stage p0-builder`,
`stage p0-overlay`, or `stage p0-qualify`. The helper creates the stage under
`~/.grogu-release-scratch` and exports it as `GROGU_STAGE`. The producer holds
the stage lease for as long as it runs. When it exits on success, failure, or a
signal, the helper settles the stage and removes it. If a child process still
holds the lease, the five-minute job removes the stage after that process
exits. Scheduled and release sweeps cover the operator and `groguQualification`
scratch roots under their respective accounts, including abandoned stages.
The host sweep defers deletions during a release, worker recovery, or when
Alcove is not ready. It also waits until the native installer has retained the
verified vendor root for the current worker pin. That single pristine image
contains no member data and is not proof media or a worker-disk backup.
Do not create scratch elsewhere. The job also retires the old
`~/member-sdk-image-d5a6274b` SDK scratch and the verified
`~/grogu-wm-096e4cf1` window-manager proof when no process has them open.
The old proof must match its known files and pass the one-hour grace period.
Other home directories are not adopted by name.

The job also removes top-level `grogu-*` scratch directories in
`/private/tmp`. It requires 24 hours without changes anywhere in the tree.
It keeps directories with a held lease or open files. The directory must
belong to root, the operator, `groguProtected`, or `groguQualification`.
Group and other users must not have write access to the directory.

Before a live release, candidate, or proof needs an old scratch directory,
record its exact basename in the keep list. Keep the directory or copy
small logs and failure receipts to the release evidence location within
24 hours. A registered candidate does not pause cleanup of unrelated
temporary scratch.

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  tmp-scratch charlieward keep GROGU_SCRATCH_BASENAME
```

Use `unkeep` when the last consumer no longer needs the directory. If the
keep file is missing or invalid, the job does not remove temporary scratch.
If a tree becomes open or changes during the removal handoff, the job
reports its private path under `/private/var/db/ai.grogu.host-storage/tmp-retiring`.
It keeps that tree for inspection and does not retry the removal there.
Continue to use the managed stage or media helper for new work.

After a release settles or is rejected, its owner can remove its controller
from `/private/tmp` without waiting 24 hours. Save the small release receipts
first. Release all producer leases and remove the controller from the keep list.
Run closeout only for the exact controller from that release:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  closeout-controller charlieward GROGU_SCRATCH_BASENAME
```

Closeout uses the same release custody, keep, lease, and open-file checks.
It does not sweep other paths.

For the first upgrade, run the verified helper from the source checkout.
Record all live and candidate keeps in one `keep` command before installation.
Use `keep` with no basenames only when there are no paths to keep.
Export the failure receipts and logs. Run `preview charlieward` with the
same source helper. Preview lists eligible temporary paths in `removed`
without deleting them. Make sure that all required paths appear in `kept`.
Then replace only the installed helper if the LaunchDaemon already runs.
The next scheduled pass uses the new code without a Gateway restart.

After a release installs and passes its live checks, let the producer exit.
If a release script holds its stage for a later consumer, signal that script
to finish after the last consumer. Do not leave the producer waiting for its
timeout after the release is live.

Before a stage starts, the helper removes the operator's finished scratch. It
refuses to start if free space is still below the 33,564,160 KiB build floor.
The error names the next step.

Hold `cache-use` around operator builds that use the default package caches.
The daily run prunes the pnpm store and cache and verifies the npm cache as that
same operator. It also runs early, at most hourly, while free space is below
34 GiB. The job also runs `pnpm store prune` as `groguProtected` against only
that account's package store, under the protected release lock. The five-minute
job also prunes this store after each settled backend activation. It waits for
Alcove to report ready and records the activation only after the prune succeeds.

### Retire proof and release media

Run each proof or measurement that writes worker media under
`/private/var/db` through the helper as root:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  media FULL_SOURCE_COMMIT COMMAND...
```

The helper creates `/private/var/db/ai.grogu.media-<commit>-<suffix>`, holds its
lease, and exports it as `GROGU_MEDIA`. When the command exits for any reason,
the helper removes the directory. If a process still has it open, the
five-minute job removes it later.

Run disposable matched measurements and clock-resume proofs inside
`GROGU_MEDIA`. Put worker-pair and scheduler scratch in `GROGU_STAGE` from
the managed `proof` wrapper. Installer rollback copies belong to the
enclosing release operation: keep them until it settles, then remove the
exact copies or keep them in that operation's leased media. Do not create
new proof roots or backups alongside the managed directories.

The same sweep retires old `ai.grogu.legacy-once-<commit-prefix>` maintenance
builds after the release-media grace period. It requires a matching backend
release manifest and keeps builds that are pinned, leased, or open. Unknown
proof and worker recovery directories are not covered by this rule.

The job keeps release media for every commit that the live and predecessor
releases name: `/Users/groguProtected/service` and `releases/previous`.
A release names its host commit in `grogu-release.json`
and its guest, relay and seal commits in the worker media pins it ships
(`grogu/deploy/member-worker-media.py`). Host-only releases move the host commit
but not the guest, so the job reads every full commit from both files.

Before building a candidate, the release owner registers the full commits
whose media the operation still needs, including its readiness witness:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  register-candidate-media RELEASE_ID FULL_CANDIDATE_COMMIT FULL_WITNESS_COMMIT
```

Use a unique `RELEASE_ID` for each release operation. Registration expires
after six hours. Renew it before expiry if the operation is still active, or
run the command with the same release ID and no commits after settlement. A
different release cannot replace an unexpired registration. An abandoned
`releases/candidate` does not keep media on its own. On upgrade, the release
owner must initialize the registration using the new helper with only verified
in-flight references, or a new release ID with no commits if none exist. Do not copy the historical
`/Users/groguProtected/release-media.json` list wholesale. Until initialization,
or if the new registration is unreadable, cleanup records a failure and keeps
legacy release media, but still finishes disposable run media.

The job also keeps any media whose `.grogu-media-lease` a running process holds.
Commit-keyed media from older proofs (`ai.grogu.matched-*`,
`ai.grogu.aiare-timeout-*`, `ai.grogu.aiare-browser-source-*`,
`ai.grogu.member-worker-cap-*`) outside that set is removed after one hour when
no process has it open. This includes the historical `-clock-diag-measurement`
and `-clock-pause-measurement` variants.
The live worker disk (`ai.grogu.member-worker`) and payload are always
kept. Other names are reported as unmanaged and left alone. If the live manifest
is missing or invalid, the job removes no release media and records a failure.

After a paired cut, the job can retire `grogu-cold-<commit>/previous-input`.
It removes only the old ingress files, not the transaction records. The
transaction must name the installed or immediate predecessor host commit and
match the live member disk. Cleanup requires ready entry, settled release and
worker custody, an independent recovery root, and no open transaction files.
The paired operator uses the same release cleanup step for closeout.
The release wrapper must use `host-storage-cleanup.py paired-disk-witness`
to write the transaction's `disk` file and report `DISK=` in its completion line.
The command prints the inode and size. Do not copy the full `stat` output.

For an older paired cut, the operator can supply its original `LIVE_UTC=...`
completion line, prefixed with the reviewed SHA-256 of that cut's
`member-worker-install.py` and one space. Provide one line per completed cut:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  closeout-paired charlieward < reviewed-paired-receipts.txt
```

Use the native operator's completion output, not a reconstructed line. The
historical closeout keeps the live and immediate predecessor sets. It checks
candidate registrations and current custody, confirms the reported boot and
media in a later native transaction on the same disk, and verifies every
previous input against the reviewed installer. If the preceding cut staged
only changed files, include that cut's native completion line and installer
hash too. Its boot, disk, and installer pins must prove the exact inventory:
the recovery root plus the files it changed. Partial or unverified sets stay
in place. This command runs only paired closeout; the normal release floor
still applies.

For the retired pre-December 8, 2026 worker aliases, the release operator can
run `host-storage-cleanup.py closeout-legacy-worker charlieward preview`, then
`apply` with the same reviewed inventory on stdin. The JSON maps each exact
alias name to `[inode, pins]`. For a payload directory, `pins` maps every
filename to its SHA-256 from the historical release; for a standalone
installer, it is the SHA-256 of the historical installer. Unlisted paths and
disk images are never eligible. Apply uses the same worker, entry, and release
custody checks as the scheduled cleanup and refuses any registered candidate.
New paired cuts settle through `previous-input` instead of these old aliases.

The guest worker prunes its own OCI image cache to the live and predecessor
images at boot and during maintenance.

For the personal reader, the job keeps the exact Node and source release
directories pinned by the installed launcher and newest rollback launcher.
Other source trees under `ai.grogu.personal-reader-releases` are eligible
after one hour if no process has them open. Cleanup leaves the launchers,
reader databases, and personal data untouched. If it cannot establish the
pins, it records a failure and leaves all reader releases in place.

### Release cleanup step

Every release and activation runs cleanup first:

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  release charlieward
```

This waits for a running scheduled pass, then runs the same cleanup. It exits
with an error if free space stays below the 33,564,160 KiB build floor or if
the protected release lock is held. Do not continue the release after that
error. Read the telemetry to see what was kept and why.

After production proof passes, remove the release's temporary checkouts and build copies as the last step. Keep the proof and any files needed for active recovery.

### Cleanup telemetry

Each run appends one JSON line to `/private/var/log/ai.grogu.host-storage.jsonl`.
The record has `freeBefore`, `freeAfter`, `freedBytes`, `logicalBytes`,
`buildFloor`, the `releases` keep set, and `removed`, `kept`, and `failures`
lists. `freedBytes` is the real gain, `freeAfter - freeBefore`; it can be
negative when other writers use space during the run. `logicalBytes` is the
total size of removed items, which can be much larger because APFS clones
share blocks with kept media. Each item names the path, the reason, and the
bytes for removals. Read the last run with
`tail -n 1 /private/var/log/ai.grogu.host-storage.jsonl`. The file is trimmed
when it passes 4 MiB.

The disk log reports free bytes after each sweep. Below 34 GiB free, the
job also estimates how much disk space the Spotlight index occupies. The
`spotlightIndexEstimateBytes` field counts allocated blocks. It does not
promise the same gain in free space on APFS. A failed measurement does
not block cleanup or change the release floor.

Install only from a verified release revision. Install the protected runtime
and the compatible Alcove service worker before enabling the host job. The
job uses the installed GroguBot Node 26.12.1 and pnpm 12.15.0 tools. Preview
makes sure that the files match their pinned SHA-256 hashes. If a tool upgrade
changes a path or hash, update the pin before enabling the job. If the
operator differs from `charlieward`, set the last argument in the plist to the
approved login.

```sh
sudo install -o root -g wheel -m 0555 grogu/deploy/host-storage-cleanup.py \
  /Library/PrivilegedHelperTools/ai.grogu.host-storage.py
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  preview charlieward
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  setup charlieward
sudo install -o root -g wheel -m 0644 grogu/deploy/ai.grogu.host-storage.plist \
  /Library/LaunchDaemons/ai.grogu.host-storage.plist
sudo plutil -lint /Library/LaunchDaemons/ai.grogu.host-storage.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/ai.grogu.host-storage.plist
```

Host setup disables Spotlight indexing on Grogubot's Data volume. Run it
only on the dedicated host. When a `.Spotlight-V100` store remains, setup
also erases it with `mdutil -X` so a leftover index cannot fill the disk.

Preview prints the cleanup record without removing files, pruning caches, or
sending alerts. Use `sudo launchctl print system/ai.grogu.host-storage` to check
the installation. Read `/var/log/ai.grogu.host-storage.log` and the telemetry
file for cleanup and send failures. To stop the job, use
`sudo launchctl bootout system/ai.grogu.host-storage`. Keep the root-owned alert
state so that reinstallation does not repeat a warning. If forced termination
leaves the protected release lock in place, follow the protected release lock
recovery procedure. Do not remove the lock while either operation is active.
The job finishes interrupted removals on its next run.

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

## Taking in upstream releases

1. `grogu-upstream.yml` runs daily (or on dispatch) in the private repository.
   It finds the newest stable OpenClaw release, applies Grogu's delta to it with
   `git merge-tree --merge-base=<pinned release>`, commits the result with `main`
   and the release as parents in the rolling `grogu/upstream` branch, archives any new upstream workflows, updates
   `upstream.json`, and opens or refreshes one draft PR. It never enables
   auto-merge, deploys, or makes model requests.
   - It needs the `GROGU_UPSTREAM_TOKEN` secret: a fine-grained token limited to
     this repository with Contents, Pull requests, Actions, and Workflows write.
     The built-in `GITHUB_TOKEN` cannot push upstream commits that touch
     `.github/workflows`.
   - Install scripts are skipped and Git hooks are disabled, so no
     upstream-controlled code runs while that token is present.
   - Checkout and the named upstream remote use `blob:none` partial clones.
     Merge analysis retains full commit/tree ancestry and fetches only blobs
     needed for the candidate tree. Disk and Git object-size checkpoints make
     runner pressure visible without printing repository content.
2. It dispatches `grogu-ci.yml` for the exact prepared commit, so the CI
   evidence is pinned to that SHA.
3. If the merge conflicts, the run fails, lists the conflicting files in the
   job summary, and leaves the remote branch unchanged. Resolve it locally on a
   branch from `main` with the same base:
   `git merge-tree --write-tree --name-only -z --merge-base=<pinned commit> main <release commit>`
   shows the conflicts; resolve them, record the release as the second parent,
   update `upstream.json`, and open the PR by hand.
4. Review the PR and CI. Merge only when green.
5. Use the [protected Alcove release procedure](protected/release-cutover.md).
   A merge does not deploy the release.

## Invariants checked in code

- Sparky requests keep at most two images without rewriting conversation history.
  Images attached to the latest user message take priority; remaining slots keep
  the newest historical or tool images. Older images are replaced with an
  explicit omission notice in the request only. Browser research can therefore
  continue after multiple screenshots. Attaching more than two images to one
  user message still returns an actionable validation error.
