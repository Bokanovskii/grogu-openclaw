---
summary: "Find key custody and upgrades for existing installations."
doc-schema-version: 1
read_when:
  - "Find key custody and upgrades for existing installations."
title: "Storage encryption and upgrades"
---

# Storage encryption and upgrades

[Protected runtime index](README.md)

## Encrypted storage

The protected runtime requires the host-owned 32-byte key at
`$SERVICE_HOME/secrets/storage-key`, outside the state directory and readable
only by the `groguProtected` service account. The bootstrap creates it with mode
`0600`; protected runtime startup and initialization refuse a missing or invalid
key. Never replace an existing key to recover access. Losing the key makes
encrypted chats and files unrecoverable.

The protected shared-state database encrypts stored automation definitions,
secret-store values, and retained Cron content, including job definitions,
state, history, scratch, receipt errors, and diagnostic quarantine payloads.
Storage metadata needed for routing and scheduling remains readable. Personal
Grogu shared state remains plaintext at the upstream schema version.

The service encrypts chat transcript events, session titles and summaries,
session snapshots, queued messages and completion results, trajectories, ACP
parent-stream events, and archived transcripts. Each value uses AES-256-GCM
with its own fresh data key, wrapped by the service key and bound to its owner.
Widgets and other per-user files use the same per-file data-key design. The
server admin can read chats; this protects copied storage files, not a running
service or its administrator.

Subagent task and terminal-result text are excluded from this encryption path:
the companion transient-run lifecycle repair removes their durable retention
and keeps only cleanup identity in `subagent_runs`.

Protected transcript search decrypts a bounded window in the existing reader
worker. It never saves a plaintext search index. Each search reads at most 4,000
recent active message rows and 4 MiB of transcript payloads from permitted chats.
Matches return newest first, without full-text relevance scores. If the scan
reaches a limit, `truncated: true` signals that older matches can be missing.
Narrow to one chat or use `sessions_history` to read older text. In native turns,
history returns the newest messages that fit the tool reply. Pass `nextOffset`
as `offset` to continue with older messages.
Session reference lookup and deletion safety still use the non-content
projection. User-requested exports can be readable to the user who requested them.

The forward migration verifies encrypted read-back before replacing plaintext
user files. It keeps only a transient encrypted staging copy, atomically
replaces the plaintext file after verification, and removes the staging
directory before startup completes. It checkpoints and vacuums SQLite after
conversion, but this cannot promise forensic erasure from filesystem snapshots,
storage-device remapping, or copies outside the managed state. Grogu keeps no
backups. Interrupted migration can be retried; missing or wrong keys and
unsupported schema versions fail closed rather than reopening the store as
plaintext. Shared-state migration verifies the stored ciphertext within the
transaction before committing it and removing the committed plaintext. If
cleanup is interrupted, startup resumes it before admitting readers.
Secret-store values must fit the existing 64 KiB limit after encryption. A
large plaintext value can prevent migration; the transaction rolls back without
removing it. Reduce the value before retrying.
Protected runtime startup requires an existing encrypted agent database with a
valid key and encryption marker. It refuses a missing or plaintext database
instead of creating or migrating it. Stop the listener and use the maintenance
command below to provision or migrate plaintext state.
Protected encrypted agent databases use schema version 26 so older builds
refuse them. Protected shared-state databases use schema version 26. Ordinary
personal Grogu databases keep the upstream schemas and versions. When merging
this fork with upstream, select unused protected versions above the updated
upstream versions. Update the protected-version contracts, migration checks,
and tests together. Never reuse an upstream number.

### Upgrade an existing installation

Stop the protected listener before running maintenance. The installed
service-owned helper can provision the key and migrate existing plaintext
shared state, the agent database, and per-user files without replacing the root
launcher:

```sh
sudo -n -u groguProtected \
  /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run provision-storage-key
```

The command derives the key path from the validated service home when an older
launcher does not export `OPENCLAW_PROTECTED_STORAGE_KEY_FILE`. It preserves an
existing key, verifies encrypted files before changing the database, and
migrates through the shared-state, agent database, and user-file owners. If the
key is missing but encrypted database or user-file data exists, the command
refuses to create a replacement; restore the original key instead. An interrupted plaintext
migration can be retried with the same key. Startup resumes shared-state cleanup
and repeats the idempotent file migration before opening the listener. Start the
listener again only after maintenance succeeds.
