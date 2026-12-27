---
summary: "Import old Research and memory data or remove legacy fetch files."
doc-schema-version: 1
read_when:
  - "Import old Research and memory data or remove legacy fetch files."
title: "Legacy imports and cleanup"
---

# Legacy imports and cleanup

[Protected runtime index](README.md)

### Import the owner's personal Research topics

`run research-end-states --json` repairs old active topics while the listener
is stopped. Supply `email` and `endStates`. Each entry names `lane`, `id`,
and `expectedRevision`, with a concrete `completionRule` or `expiresAtMs`.
Derive each rule or deadline from that topic's goal. Run with `dryRun: true`
first. Do not use a common date or a placeholder rule. For a goal with no
clear end, use the 14-day inactivity rule. The repair starts that timer when
it saves the rule. A material finding can extend it. A routine check cannot.
Research also checks the saved automation for a topic linked to its end.
A committed completion or a missing automation ends the topic. A manual
pause does not end it.

`run research-titles --json` renames active topics while the listener is
stopped. Supply `email` and up to 50 `titles` with `lane`, `id`,
`expectedRevision`, and a two-to-five-word `title`. Run with `dryRun: true`
first. The repair keeps the original title in the brief and leaves other
topic fields unchanged.

`run research-import --json` copies the owner's own personal-Gateway Research
topics into that member's encrypted Research **member** lane, once. It uses the
same offline lock, member matching, and JSON stdin/stdout/stderr contract as
`run automations --json`. Stop the protected listener first.

The personal ledger belongs to another macOS user. First make a consistent
read-only snapshot that the protected user can read, for example with
`sqlite3 ~/.openclaw/research-topics/ledger.sqlite ".backup '/path/snapshot.sqlite'"`
as the personal user, then pass its absolute path:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run research-import --json <<'JSON'
{"email":"owner@example.test","sourceLedger":"/path/snapshot.sqlite","dryRun":true}
JSON
```

The snapshot is opened immutable and read-only; a snapshot with a non-empty
`-wal` or `-journal` sidecar is refused. Only `active` and
`completion_pending` topics are read. Each becomes an `active` topic through the
plugin's normal `add` request under the member's storage quota, keeping its id,
title, brief, why, notes, priority, purpose, work state, completion rule,
monitoring schedule, origin, notify bar, aliases, and tags. Personal session
links, sources, completion destinations, and receipts are not copied. Nothing
is shared, posted to Main, or sent to a model.

The result is `{ dryRun, imported, exists, skipped }`. An id already present in
the member lane is reported in `exists` and left unchanged, so rerunning is
safe. A topic the schema rejects, or one already closed in Alcove, is listed in
`skipped` with its reason. `dryRun` reports what would be imported and writes
nothing. A failed write stops the run; rerun it after fixing the cause.

### Import the owner's personal Grogu memory notes

`run memory-import --json` copies the owner's personal Grogu memory notes into
that member's encrypted Alcove memory, once. It uses the same offline lock,
member matching, and JSON stdin/stdout/stderr contract as
`run automations --json`. Stop the protected listener first. Only the member
bound to `ownerSubject` can import; other members are refused with `owner_only`.

The command never reads the personal Gateway or its workspace. As the personal
user, write an export file the protected user can read, review it, and record
its SHA-256:

```json
{
  "format": "grogu-personal-memory-export",
  "version": 1,
  "notes": [{ "path": "MEMORY.md", "content": "..." }]
}
```

Each `path` is relative to the personal workspace: `MEMORY.md`, `memory.md`,
`USER.md`, or a Markdown file under `memory/`. Then run:

```sh
shasum -a 256 /path/memory-export.json
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run memory-import --json <<'JSON'
{"email":"owner@example.test","sourceExport":"/path/memory-export.json","sha256":"<64 hex>","dryRun":true}
JSON
```

The export is refused unless its bytes match `sha256`, it is at most 4 MiB, and
it has at most 500 notes with unique paths. A note is listed in `skipped`, not
imported, when its path is not a memory note, it is empty, it exceeds 256 KiB,
or the built-in secret redaction patterns match it. Remove secrets from the
export and rerun. Imported notes are written under
`memory/imports/personal-grogu/` with the member's storage quota, so they are
searchable and reviewable like other member notes without changing existing
ones.

The result is `{ dryRun, imported, exists, skipped }`. A note whose imported
copy already has the same text is reported in `exists`, so rerunning is safe; a
different existing copy is skipped and left unchanged. `dryRun` reports what
would be imported and writes nothing.

### Remove legacy `web_fetch` spill files

Older runtimes saved truncated `web_fetch` output under each chat's
`web-fetch/` directory. The artifacts API discovers files directly from the
member file owner and skips missing files; it has no spill manifest to repair.
Chat transcripts remain unchanged.

Stop the listener before updating the protected runtime. Before restarting it,
preview matching paths with:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run cleanup-web-fetch-spills --dry-run
```

Run the same command without `--dry-run` to delete only files named
`web-fetch-<uuid>.log` with a canonical lowercase UUID v4 under
`chats/<chat-uuid>/web-fetch/` for every member. Other files and nonmatching
directories survive. An emptied `web-fetch/` directory is removed
non-recursively. Removal is immediately reflected in the live file-based quota;
no transcript, chat, shared database, or artifact manifest is modified. The
operation is idempotent and needs no schema migration or backup. The installed
maintenance helper dispatches to the updated runtime source, so no helper
reinstallation is needed after `update`; restart the listener after the
operation.
