---
summary: "Build, sign, qualify, and activate the reader companion."
doc-schema-version: 1
read_when:
  - "Build, sign, qualify, and activate the reader companion."
title: "Personal reader release"
---

# Personal reader release

[Protected runtime index](README.md)

#### Personal reader release companion

The fixed native launcher runs only in the UID 501 console login. For normal
launches it accepts no arguments, reads the controller's fixed `manifest.json`,
and executes the existing service with an empty environment. It checks the fixed admission
directory, port `18792`, and reader-side TLS path pins. Calendar still
requires the same fixed provider path, empty environment, and signature.
Only the distinct native Messages mode can select the one-shot adapter, and
only after the fixed launcher verifies the sealed payload below. An older
launcher, a launcher without the seal, or the legacy Messages MCP mode cannot
start that native executable through this companion. The existing service
owns manifest validation, mutual TLS, and child settlement; the controller
still owns host retirement.

The release lead can check a prepared Seaglass payload without running it:

```sh
/usr/bin/python3 grogu/deploy/integrations/personal-reader-build.py check-seaglass-payload \
  --payload "$G_SEAGLASS_PAYLOAD" --manifest "$G_SEAGLASS_MANIFEST" \
  --manifest-sha256 "$G_REVIEWED_SEAGLASS_MANIFEST_SHA256"
```

Use an unchanged, private `0700` payload directory and a manifest outside it.
Take the manifest digest from the release review, not from the candidate files.
The manifest has `sourceRevision`, `pythonVersion` (major.minor), and `files`.
`sourceRevision` must be `92151bb6cb2bc3b30a9354f142bd32f986b863ec` for a new release.
The host and signed reader must cut over together: neither revision supports
the other revision's Messages request contract.
`files` maps every slash-separated payload path to its lowercase SHA-256 digest.
Place the native entry at `bin/ai.grogu.seaglass-reader` and CPython at
`lib/libpython<version>.dylib`. Place the standard library and extensions under
`lib/python<version>/`, with one `_sqlite3` extension in `lib-dynload/`. Place Seaglass and
its runtime dependencies under `deps/`. No extra files or startup hooks are
allowed.

The `--manifest-sha256` check proves file inventory and byte identity only. It
does not check architecture, binary linkage, code signing, or macOS privacy grants.

For private signing qualification, point at the plain archive's extracted,
unchanged top-level `payload/` and keep the post-sign manifest and release pins
outside it. Run from the reviewed backend revision:

```sh
/usr/bin/python3 -I -S -B grogu/deploy/integrations/personal-reader-build.py check-seaglass-payload \
  --payload "$G_SEAGLASS_PAYLOAD" --manifest "$G_SEAGLASS_POST_SIGN_MANIFEST" \
  --release-pins "$G_REVIEWED_SEAGLASS_RELEASE_PINS"
```

The private release-pins JSON has `manifestSha256`, `team`, `leafSha1`,
`intermediateSha1`, `leafCommonName`, and `identifiers`. Use independently
reviewed values: the post-sign inventory SHA-256, 10-character Team ID,
lowercase SHA-1 fingerprints for the exact Apple Development leaf and WWDR
intermediate, and the complete leaf common name. `identifiers` maps these
three native paths to exact code signing identifiers:

- `bin/ai.grogu.seaglass-reader` (identifier `ai.grogu.seaglass-reader`)
- `lib/libpython3.13.dylib`
- `lib/python3.13/lib-dynload/_sqlite3.so`

The dedicated reader requires hardened runtime and no entitlements. Do not
re-sign the candidate during qualification or disable library validation.
In the private receipt, record the exact backend and Seaglass source revisions,
the archive, post-sign manifest and release-pins SHA-256 digests, the isolated
checker result, and the independently reviewed arm64 linkage and designated
requirements. Keep the receipt and pins out of Git and shared logs.

The same launcher serves Calendar and Messages, so every companion build
for a host with Messages must seal those verified files and signature requirements. Add these
three arguments; do not change its Calendar signing options. The build refuses
to omit them unless `--calendar-only` is given, which produces a launcher that
refuses every Messages launch (the reader then fails with `reader-not-ready`):

```sh
--seaglass-payload "$G_SEAGLASS_PAYLOAD" \
--seaglass-manifest "$G_SEAGLASS_POST_SIGN_MANIFEST" \
--seaglass-release-pins "$G_REVIEWED_SEAGLASS_RELEASE_PINS"
```

This does not copy, sign, run, or install the Seaglass payload. Keep the
generated launcher and companion private because they contain the pins.
The fixed verification root is
`/Library/PrivilegedHelperTools/ai.grogu.seaglass-reader/payload`. Verification
requires root-owned `0755` directories and native entry, `0644` for every
other file, no extended ACLs, and an exact byte inventory with no links.

The [pinned Seaglass dispatcher](https://github.com/Bokanovskii/seaglass/blob/92151bb6cb2bc3b30a9354f142bd32f986b863ec/tools/reader/dispatcher.py) calls the pinned
`imessage.window`, `imessage.source`, and `imessage.conversation` functions
without importing Seaglass's MCP server or CLI. It accepts only
`count_messages`, `search_messages`, and `get_conversation`. The trusted host
supplies the connection, not the request. Count and search take
one window: `day` (`today`, `yesterday`, or `YYYY-MM-DD`) or `since`/`until`.
Calendar dates use the Mac's local time zone. A date-only `until` includes that day.
The chat and automation tools require a time zone for date-times, such as
`2026-01-02T15:00:00Z` for UTC.
The automation prompt gives the model the time zone of its cron schedule.
For interval schedules, it gives the model the Mac's time zone.
Count and search can filter by `chat_id` or `handle`. Leave `query` out to list recent messages
(past 24 hours by default). With `query`, the reader matches literal text
without regard to case and searches all history if no dates are given. It does
not load an index or a model. Lists and searches page with `limit` (1 to 50)
and the opaque `next_cursor` from the previous page. A `search_incomplete`
reply still needs another page; `undecodable` counts skipped message bodies.
Paging is not snapshot-stable. Owner reads return message text (capped at 2,000
characters and 6 KiB) and the sender handle by default. Only the internal
Settings listing sends `include_text: false`. Count returns totals by direction.
Each incoming message also carries `sender`, the owner's Contacts name for its
handle, or `null` when no contact matches; a count filtered by `handle` adds
`contact` with that name. Recent and search replies list `chats`, one
`{chat_id, name}` entry per chat on the page, and a conversation reply carries
`name`. The name is the group's own name, else its members' Contacts names or
handles, capped at 256 characters, or `null` for a chat with neither. The dispatcher reads names from the
`AddressBook-v22.abcddb` files under the same home as `chat.db`, which the
launcher's Full Disk Access covers. It matches email addresses without case and
phone numbers by digits, treating a leading North American `1` as optional. An
unreadable Contacts database is skipped, so names fall back to handles.
Replies are capped at 16 KiB, counted after the host's ASCII JSON and the
tool result's second JSON encoding, so they fit the 24 KiB owner tool limit.

The [pinned native host](https://github.com/Bokanovskii/seaglass/tree/92151bb6cb2bc3b30a9354f142bd32f986b863ec/tools/reader)
takes no arguments. It reads one UTF-8 JSON object (`name` and `arguments`,
at most 16,384 bytes) from stdin through EOF. Its only operations are
`count_messages`, `search_messages`, and `get_conversation`. Success is one JSON value followed
by a newline on stdout and exit 0. A failed request returns a generic stderr
diagnostic and exit 1; an unexpected argument returns exit 2. This is not an
MCP stdio session. The adapter starts the fixed executable with no arguments
and an empty environment only on the approved operation, not on readiness.
It bounds the request, reply, diagnostics, and time; it rejects a second
operation in the same admission. It holds the response until child settlement.
When the signed reader emits a recognized database failure code, owner health
retains that code for the failed Messages read without retaining stderr.
If the reader rejects the arguments, the tool reply gives the model the time
window and paging rules without repeating the rejected values.

Owner `recent_messages` and `search_messages` telemetry records host wall time in
`messages_queue_ms`, `messages_admission_ms` (launch through readiness),
`messages_rpc_ms` (including native reader startup and query), and
`messages_retirement_ms`. An attempted phase includes time until success,
failure, or cancellation; skipped phases are absent. If cancellation returns
before retirement settles, the same tool-call row is updated afterward.
When a connector read fails at a known host stage, `tool.call` records the
fixed stage code (for example, `reader-not-ready`) as `cause_code` unless a
more specific cause is available. This also applies when a Messages reader
throws a classified error. Gmail search and read-thread record the specific
Gmail code when available, such as `gmail-invalid-request`. These codes do not
include error text. An unclassified Messages failure stays unclassified. The
host does not retry the read without a known cause.

For reads that use fixed reader control, `messages_sudo_admit_ms` measures the
privileged launch request. `messages_registration_ms` totals registration checks,
and `messages_sudo_status_ms` lists the time for each privileged status request
in call order. `messages_ready_ms` measures the time from the launch receipt to
the first valid TLS readiness reply. `messages_ready_retries` counts readiness
requests after the first. The host does not observe when the listener opens.
An older reader still returns an unclassified database failure.
The foreground broker also requires confirmed host retirement and current
owner authority before returning metadata. The trusted `messagesReader`
registration uses the existing fixed host control with its live enablement
check and the shared foreground slot. Leave Messages disabled until the
release lead qualifies the exact private artifact and matching companion.
The source fixtures do not qualify macOS privacy grants.

Seaglass owns the [native reader proof](https://github.com/Bokanovskii/seaglass/blob/92151bb6cb2bc3b30a9354f142bd32f986b863ec/docs/native-reader.md).
The release lead runs it at the pinned revision against a generated SQLite
database, not the owner's Messages store.

Build from the reviewed backend revision as an unprivileged arm64 macOS build
user. For a production build that stays on Grogubot, use `--signing local`
with the same dedicated, valid code-signing identity on every release. The
release owner provisions the identity in a host Keychain accessible to the
build user; the private key stays on that host. Check that
`/usr/bin/security find-identity -v -p codesigning` lists the approved
certificate fingerprint before staging. If the identity is missing or cannot
sign, stop the companion upgrade and leave the installed reader in place.
Use a canonical absolute, private `0700` staging directory:

```sh
/usr/bin/python3 grogu/deploy/integrations/personal-reader-build.py \
  --signing local --stage "$G_PRIVATE_STAGE" --pins "$G_READER_PINS_JSON" \
  --identity "$G_READER_SIGNING_SHA1" \
  --seaglass-payload "$G_SEAGLASS_PAYLOAD" \
  --seaglass-manifest "$G_SEAGLASS_POST_SIGN_MANIFEST" \
  --seaglass-release-pins "$G_REVIEWED_SEAGLASS_RELEASE_PINS"
(
  cd "$G_PRIVATE_STAGE/personal-reader" &&
  /usr/bin/shasum -a 256 -c SHA256SUMS &&
  /usr/bin/codesign --verify --strict --all-architectures \
    "-R=identifier \"ai.grogu.calendar-reader\" and certificate leaf = H\"$G_READER_SIGNING_SHA1\"" \
    'Grogu Calendar Reader.app' &&
  /usr/bin/codesign --verify --strict --all-architectures \
    "-R=identifier \"ai.grogu.personal-reader\" and certificate leaf = H\"$G_READER_SIGNING_SHA1\"" \
    ai.grogu.personal-reader
)
/usr/bin/shasum -a 256 "$G_READER_PINS_JSON" "$G_PRIVATE_STAGE/personal-reader/SHA256SUMS"
```

Record the exact backend revision, signing requirement, reviewed pins and
their digest, and the `SHA256SUMS` digest. The designated requirements bind
each identifier to the same certificate across different builds. Key or
certificate replacement is a new signing identity, not a normal release.
Keep local output on Grogubot. Ad-hoc signing is limited to the no-read dry
witness. Do not strip quarantine or change Gatekeeper settings. The local
launcher still checks the exact bundle layout, all three file digests
(executable, `Info.plist`, and `CodeResources`), and the strict signature.

The pins file has exactly `node`, `source`, `nodeSha256`, `loaderSha256`,
`entrySha256`, and `tls` (`ca`, `cert`, `key`). `node` is the canonical installed
Node executable. `source` is the canonical release-specific, immutable source
root, with its matching dependencies and build outputs. Do not pin a movable
`current` alias, symlink, or the protected service account's writable checkout.
Use lowercase SHA-256 digests of the Node executable, `scripts/tsx.mjs`, and
`grogu/protected/personal-mcp-service-main.ts` respectively. The release owner
must verify the rest of the source tree, loader dependencies, and all ancestors
are root-owned and not writable by either service account, including via ACLs.
The three TLS paths must be distinct and match `host.json`: runtime-peer trust
bundle, reader certificate, and reader private key. Use separate runtime-side
trust and credentials. Do not include private keys, manifests, config, or data
in the companion.

For distribution, omit `--signing local`. The default still requires a
Developer ID Application certificate fingerprint and Team ID. It verifies
both signatures against the pinned Team ID and their distinct identifiers
before staging the launcher, app, and `launch.plist`. Package that companion
for G separately:

```sh
/usr/bin/python3 grogu/deploy/integrations/personal-reader-build.py \
  --stage "$G_PRIVATE_STAGE" --pins "$G_READER_PINS_JSON" \
  --identity "$G_DEVELOPER_ID_APPLICATION_SHA1" --team "$G_APPLE_TEAM_ID" \
  --calendar-only
/usr/bin/ditto -c -k --keepParent \
  "$G_PRIVATE_STAGE/personal-reader" "$G_PRIVATE_STAGE/personal-reader.zip"
/usr/bin/shasum -a 256 "$G_PRIVATE_STAGE/personal-reader.zip"
```

Record the source revision, reviewed pins, signing requirement, and delivered
archive digest in G's handoff. Qualify notarization and Gatekeeper on the
delivered bytes before installation. The normal backend archive and installer
remain unchanged.

For a separately authorized install, use a root-owned, verified, extracted
companion under a canonical absolute path `$G_REVIEWED_READER_DIR` and a
precreated controller root. The host owner must hold the protected release
lock directory (`/private/var/run/ai.grogu.protected.release`) from before
publishing any immutable reader source tree through launcher verification
or verified rollback. Acquire it with an exclusive `mkdir`; stop if it
already exists, and release it only after the operation settles. After launcher
verification, the reader release owner retires unpinned trees under that same
lock. Remove only exact trees that no launcher, rollback, or active reader uses.
The host sampler does not retire reader trees. Mark rollback publication by updating the rollback
directory's modification time after writing and verifying its launcher. Older
rollback launchers are not usable recovery points. Check the existing destinations for trusted
ownership, mode and layout before updating. Verify the candidate's reviewed
signatures and verify installed signatures before comparing. Leave identical
files and bundles in place. Run this block from a root shell so it can
compare the plist inside the private controller root. Stop on a comparison
error:

```sh
(
  set -e
  install_reader_file() {
    if [ -e "$2" ]; then
      /usr/bin/cmp -s "$1" "$2" && return 0
      [ "$?" -eq 1 ] || return 2
    fi
    /usr/bin/install -o root -g wheel -m "$3" "$1" "$2"
  }
  install_reader_file "$G_REVIEWED_READER_DIR/ai.grogu.personal-reader" \
    /Library/PrivilegedHelperTools/ai.grogu.personal-reader 0755
  reader_app="$G_REVIEWED_READER_DIR/Grogu Calendar Reader.app"
  installed_app='/Library/PrivilegedHelperTools/Grogu Calendar Reader.app'
  if [ ! -e "$installed_app" ]; then
    /usr/bin/ditto --noacl "$reader_app" "$installed_app"
  elif /usr/bin/diff -qr "$reader_app" "$installed_app"; then
    printf '%s\n' 'Calendar reader is unchanged.'
  else
    [ "$?" -eq 1 ] || exit 2
    /usr/bin/ditto --noacl "$reader_app" "$installed_app"
  fi
  install_reader_file "$G_REVIEWED_READER_DIR/launch.plist" \
    /private/var/db/ai.grogu.personal-reader/launch.plist 0644
)
```

For local builds, before activation, compare the installed launcher, launch
plist, and all three app files to the digests in the reviewed `SHA256SUMS`
record. Verify the app and launcher signatures again at their installed
paths. Give the app, launcher, Node, loader, service entry, and their path
ancestors no extended ACLs; the local launcher rejects them. The controller
manifest's separate read-only traversal arrangement below is unchanged.

Keep the fixed controller root root-owned and mode `0700`. On the intended
host, qualify a non-inherited named-user `search` ACL for `charlieward` only.
As UID 501, verify that a synthetic `0644` manifest can be read by exact path
and that the existing `0700` reader-owned admission directory works; verify no
root directory listing or write and no access to `host.json` or the ledger.
As `groguProtected`, verify it cannot traverse or read the manifest. Do not
widen POSIX mode to make startup work. The release owner must still qualify
the role-specific TLS files and mTLS connection, exact-grant launch and
retirement, and native privacy attribution on the installed host.

Set the Calendar provider `command` to
`/Library/PrivilegedHelperTools/Grogu Calendar Reader.app/Contents/MacOS/ai.grogu.calendar-reader`.
The app stays outside `/Applications`, which can be group-writable on macOS
and would fail the reader's immutable-path check.

Keep the Calendar registration disabled. Install the matching reviewed release
helper, personal reader controller, signed launcher, and signed app before
qualification. The release helper is the `$stage/release` script in
`grogu/deploy/protected-release-bootstrap-macos.sh`; the next `--upgrade-entry`
from a reviewed checkout installs it. To install only that helper outside an
entry release, extract it from the same root-owned reviewed checkout, compare
its digest to the release record, and replace the installed file:

```sh
/usr/bin/awk "/^cat > \"\\\$stage\/release\" <<'SCRIPT'/{f=1;next} /^SCRIPT\$/{if(f){exit}} f" \
  grogu/deploy/protected-release-bootstrap-macos.sh > "$G_PRIVATE_STAGE/release"
/bin/sh -n "$G_PRIVATE_STAGE/release"
/usr/bin/shasum -a 256 "$G_PRIVATE_STAGE/release" \
  /Library/PrivilegedHelperTools/ai.grogu.protected-release
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0755 "$G_PRIVATE_STAGE/release" \
  /Library/PrivilegedHelperTools/ai.grogu.protected-release
```

Install the controller from the same reviewed checkout. It must be a regular
root-owned `0755` file with one link:

```sh
/usr/bin/shasum -a 256 grogu/deploy/integrations/personal_reader_control.py
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0755 grogu/deploy/integrations/personal_reader_control.py \
  /Library/PrivilegedHelperTools/ai.grogu.personal-reader-control
/usr/bin/shasum -a 256 /Library/PrivilegedHelperTools/ai.grogu.personal-reader-control
```

The existing operator release command accepts this fixed action with no
operands:

```sh
/usr/bin/sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release calendar-authorization-status
```

Before granting access, require `notDetermined` or `denied` from this command.
It uses the release lock to launch the fixed app in the UID 501 GUI session.
The app checks authorization without opening an EventKit store or displaying a
prompt. The controller checks the responding process and confirms that the
child and its dedicated launchd job are gone before reporting a status.
The app returns status only on the fixed socket from the root controller.
This action does not publish an ordinary read grant or start the read service.

In the `charlieward` GUI session, launch the exact installed app using
`/usr/bin/open '/Library/PrivilegedHelperTools/Grogu Calendar Reader.app'`.
Click **Request Full Access** in the app, then allow macOS's Calendar prompt.
Run the same release command again and require `fullAccess`. For a mismatch,
revoke the Calendar grant and stop the pilot. If a probe leaves `/private/var/db/ai.grogu.calendar-status`
or retains the release lock, do not retry. The release owner must settle the
exact `gui/501/ai.grogu.calendar-status` job and recorded child before clearing
the probe state and lock.

The status proves that the controller-launched status-only app sees the grant.
It does not prove which process macOS treats as responsible for the ordinary
reader, or that no other app has a grant. Record process identity and retirement
separately for the first owner-approved read in the pilot. When replacing a
locally built app, keep the path and signing requirement unchanged. Run the
status command first; request access again only if macOS no longer reports
`fullAccess`. The continuity check is two different signed builds at the
same installed paths with no grant change between them. Do not grant Full
Disk Access to the Calendar app.
There is no supported Messages permission step until the intended Messages
reader's responsible identity is qualified.
