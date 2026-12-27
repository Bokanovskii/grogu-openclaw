---
summary: "Restore parked artifacts for a rollback."
doc-schema-version: 1
read_when:
  - "Restore parked artifacts for a rollback."
title: "Legacy artifact restore"
---

# Legacy artifact restore

[Protected runtime index](README.md)

### Restore legacy artifacts before a rollback

Use this procedure only for a release that certifies its exact predecessor.
For a forward-only release, leave maintenance active and repair forward.

The artifact migration moves chat files and widgets into
`artifacts/artifact-<uuid>/` and records them in the encrypted
`protected_artifacts` table. Releases before the migration, such as `46a1c78d`,
read only the chat paths. After a code-only rollback to such a release, every
migrated item is hidden. These releases also refuse to start when any member
file is larger than 2 MiB.

The release owner restores the older layout as part of recovery. Both
`protected-release recover` and the automatic recovery after a failed candidate
start run the restore. They run it under the same deployment lock, after the
runtime stops and before code moves. No separate manual step and no backup are
necessary.

Add both fields to the backend manifest that
[Prepare exact artifacts](release-entry.md#prepare-exact-artifacts) describes:

```json
{
  "rollbackCompatibleWith": "<full predecessor backend commit>",
  "rollbackPreparation": "rollback-prepare-v1"
}
```

`rollback-prepare-v1` is the only supported value. The manifest selects this
fixed version and never supplies a command, a path, or a program. Recovery
refuses any other value and keeps maintenance active. Without the field,
recovery only moves code, as before. Declare the field only together with
`rollbackCompatibleWith` for the exact predecessor that the restore targets.

#### Update the release entry first

The restore runs from the installed release entry, not from `service/`.
Installed entries built before this change cannot run it. A candidate that
declares `rollbackPreparation` refuses activation by such an entry:

```text
Release refused: this release needs a release entry that runs rollback-prepare-v1 during recovery. Nothing was changed. Update the release entry, then prepare this release again.
```

The deploy exits with failure. The installed release starts again, and no
candidate files remain. Update the entry with
[Upgrade the installed entry](release-entry.md#upgrade-the-installed-entry). Build it from a
reviewed source revision that includes this restore. Do not certify or activate
such a candidate before that entry upgrade is reviewed and qualified.

#### What recovery does

1. The release owner checks the exact predecessor certification and the storage
   metadata, as [Release through one command](release-cutover.md#release-through-one-command)
   describes.
2. The code in `service/` runs its fixed command
   `maintain.ts rollback-prepare --predecessor <predecessor commit>`. The
   command owns member state, so it runs only while the listener is stopped.
3. The command moves each eligible item back to the chat path where the older
   release reads it. Each item keeps its encrypted row as a parked move journal.
4. The release owner accepts only a complete receipt for that exact
   predecessor. It writes the receipt to `releases/rollback-preparation.json`.
5. The previous code must pass `release-check`. Only then does code move.

If a step fails, code does not move and maintenance stays active.

The receipt file has `schemaVersion`, `preparation`, `candidate`,
`predecessor`, `completedAt`, and `receipt`. Recovery deletes an earlier receipt
before it starts. A receipt is present only after a complete restore. Keep it
with the release record.

The `receipt` object has `preparation`, `predecessor`, `dryRun`, `complete`,
`profiles`, `oversizedFiles`, and `totals`. The `totals` entry counts all
member profiles together:

- `restoredFiles` and `restoredWidgets` count items that moved in this run.
- `alreadyRestored` counts items that an earlier run moved.
- `settledJournals` counts interrupted artifact writes that the command
  finished first.
- `convertedFiles` counts saved files that became chunks.
- Each other key counts retained items by reason.

Retained items have no place in the older layout. The reasons are:

- `standalone`: the item has no chat reference, for example a standalone note.
- `linked-to-other-chats`: the item is attached to a chat other than its source chat.
- `saved-by-new-release`: a member created or replaced the item on the new release.
- `chat-missing`: the source chat no longer exists.
- `no-legacy-name`: the item has no older chat filename.
- `legacy-path-occupied`: another file already uses the older chat path.
- `larger-than-older-release-limit`: a saved file is larger than 2 MiB.

The command does not delete retained items. They keep their bytes and encrypted
rows, and they return after the roll-forward. The older release does not show
them and does not count them toward member storage.

#### Files larger than 2 MiB

Before it changes anything, the command finds each member file larger than
2 MiB. A saved file of that size stays in the registry. The command rewrites it
as 1 MiB chunks under the same artifact ID and version. The older release does
not read chunks. The conversion uses the same journal as a file replacement, so
storage counts the file once after it finishes. Later rollbacks leave the chunks
in place.

Other large files cannot stay hidden from the older release. The working files
of `web_fetch` are an example. These files block the rollback, and recovery
changes nothing:

```text
1 member file(s) other than saved files are larger than 2 MiB, so the older release cannot start. Nothing was changed, and this release stays installed. Start it again with the runtime control and protected-release ready. Remove those files or their chats, then run recover again.
```

After an explicit `protected-release recover`, the listener is stopped and
maintenance is active. To start the current release again, run:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready
```

After a failed automatic recovery, the candidate files remain. The `ready`
action refuses them, so maintenance stays active and the listener stays stopped.
Other failed automatic recoveries behave the same way. The deployment owner
must inspect the release before the next action.

To preview the restore, stop the listener first. The preview changes nothing.
It reports `"dryRun": true`, `"complete": false`, and the number of blocking
files in `oversizedFiles.blocking`:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run rollback-prepare --predecessor <full predecessor commit> --dry-run
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready
```

The command refuses to run when the installed manifest does not declare
`rollback-prepare-v1` together with that exact predecessor.

#### Reruns and roll-forward

The restore is idempotent (safe to run twice). A second run reports
`alreadyRestored` and moves nothing. Each move is journaled before it starts.
If recovery stops with an error, do not start the older release by hand. Run
`protected-release recover` again, or start the current release again. A rerun
or the next start of the current release finishes each move.

To roll forward, deploy a release that includes `rollback-prepare-v1` with the
ordinary backend command. That release reopens the parked rows of a member at the
first chat turn or artifact request of that member. Each row keeps its artifact
ID, and the release imports files that the older release saved.

Earlier registry releases, such as `3b56d125`, cannot read parked rows. They
start and pass the readiness check. Then each request that reads a parked row
fails with HTTP 500 and the error code `operation_failed`. The internal cause is
`Stored artifact metadata is invalid.`, which the response does not include.
These requests include the artifact requests of that member. They also include
each request that measures storage, because a storage measurement reads the rows
of all members. The failure occurs before any change, so no data is lost.

Changes on the older release follow the files:

- An unchanged file keeps its artifact ID, version, name, and bytes. This is
  also true for a file that the new release renamed. The older release shows it
  under its original chat filename.
- An edited file keeps its artifact ID and gets a new version after the roll-forward.
- A deleted file or a deleted chat removes the item on the roll-forward.
- A new file that the older release saves becomes one new artifact. If a
  retained item already uses that filename in the same chat, the filename stays
  with the retained item. The new file keeps its bytes and its storage charge,
  but it does not become an artifact.

Do not remove a member while the older release runs. The older release does not
retire the member's parked rows. Storage accounting stays exact through the
restore and the roll-forward, and the roll-forward charges no item twice.
