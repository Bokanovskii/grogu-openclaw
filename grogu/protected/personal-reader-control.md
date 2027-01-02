---
summary: "Find owner-only registration, readiness, and recovery of the host slot."
doc-schema-version: 1
read_when:
  - "Find owner-only registration, readiness, and recovery of the host slot."
title: "Personal reader registration and control"
---

# Personal reader registration and control

[Protected runtime index](README.md)

## Personal MCP connection foundation

The protected HTTP owner can release one transient personal read to the signed-in
owner of the connection. The chat runner does not receive a broker handle or
the result. The ordinary release launcher does not configure a broker, and
the connections never register model tools.
There is no credential flow or worker network access. Development identities,
Automation authoring, automation run chats, and side chats are ineligible.

### Owner-only host registration (off by default)

Leave `localPersonalConnections` absent or `false` in protected settings.
With the listener stopped, change it through the maintenance helper:
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run personal-connections status|true|false|none`.
It follows the `member-scripts` setter rules and prints only the setting.
Enabled startup requires the
[fixed Seaglass registration pins](#stage-the-installed-seaglass-registration).
An optional [`calendar` pin](#installed-calendar-registration) adds the
installed Calendar reader beside Messages. Native owner chats then get
`calendar_list_events`, which reads up to 10 events from the first pinned
calendar over the next 7 days. Like Messages, its authority is the configured
owner's current admission plus the unchanged root pin file: `assertEnabled`
rechecks both for status, before dispatch, and after retirement, and rejects
any other registration generation. The root registration's `enabled` bit is a
second operator gate. The entrypoint cannot consume synthetic sources.

The host must supply the exact configured Access issuer and owner subject, the
owner's canonical protected profile ID, and the current human login's verified
session ID (the Access verifier's token hash, never the token). It must provide
a public-safe opaque ID (letters, digits, `_`, or `-`) for each connector,
one registration generation and revocation signal per connector, and the
same reviewed Calendar IDs used in the native manifest, with public-safe
labels. A browser refresh or sign-in that supplies a different Access assertion
fails closed rather than rebinding. No approved durable rebind mechanism is
provided here. Client-supplied account or source data cannot select a binding.

The source `messagesReader` binding can run without Calendar. The host opts
into the Main read with `main`, a reviewed Settings conversation with
`reviewedConversation`, or both. The existing recent Messages Settings read
still requires explicit approval. All these reads use the same registration,
revocation signal, and helper slot. For a reviewed conversation, the host
supplies one native chat ID and a public-safe label. The client chooses its
opaque, login-bound choice ID, not a native chat ID. Approval fixes the native
chat and row limit. Seaglass reads text and sender handles internally for
`get_conversation`; the protected reply contains only timestamps and direction.
The recent Messages preview uses `search_messages` without a query and requests
no text. The signed reader supports literal text search through the owner's
assistant, not through this Settings binding. The binding does not grant index
status, sync, writes, contact access, unmarked chats, or scheduled runs. The
separate scheduled Messages-only MCP policy is unchanged.

The fixed Messages operator checks exact registration readiness without
launching, binds each approved read to the one-shot service over local mTLS,
and confirms retirement before release. The fixed controller does not report
a legacy MCP Messages registration as ready or launch it. The startup binding does
not qualify the reader artifact or prove that macOS grants access to that artifact.
Live activation requires separate approval.

For each connector the host must observe current readiness for that registration
without launching a helper or querying the provider. `connected` means the
operator can attest readiness of the registration, not that a helper is running.
Missing, stale, or revoked observations cannot enable a read. Abort the
registration's revocation signal when its live authority ends. After each
`allow_once` approval, the protected runtime supplies a fresh grant generation
and uses the approval ID as the helper run ID. The host must recheck the exact
login and registration generation before it issues that grant and launches the
helper. Return the exact binding and runtime-side mutual TLS configuration only
after readiness. The login and registration generation stay at the host
boundary. The helper uses only the profile, connection, grant generation, and
run ID.
Retirement must fence any pending launch and confirm that the helper, provider
child, listener, and live grant are gone before the result is released. The
runtime holds one launch slot across both connectors until retirement succeeds.
If retirement is uncertain, it blocks both connectors for the life of that
runtime. The root control keeps its own fence across runtime restarts until
it can prove the previous grant and reader are gone.
Use one fixed private admission directory for both connectors and keep the used
markers. A later read needs its own approval and grant.

#### Stage the installed Seaglass registration

For a disabled stage, set `localPersonalConnections` to `false` in protected settings.
Keep the native Messages registration disabled in root-only `host.json`.
Keep Calendar disabled. The runtime does not open the pin file or call the controller.
It offers no Seaglass status or tool and cannot start the reader.

Provision `/private/etc/ai.grogu.personal-reader-runtime.json` as root, mode `0644`.
Use an ordinary file with one link. Use root-owned ancestor directories with no group or other write access.
Do not grant extra access to `host.json`, the manifest, or the retirement ledger.
Keep review records and login digests out of Git and shared logs.

The pin file has exactly `profileId`, `sessionId`, `connectionId`, `registrationGeneration`, and `tls`,
plus an optional `calendar` entry.
Match the first four fields to the native Messages registration in `host.json`.
Use the SHA-256 digest of the current verified Access assertion for `sessionId`, never the assertion.
Use exactly `ca`, `cert`, and `key` in `tls`, with distinct canonical absolute paths.
Do not include certificate or key bytes in the file.

Use the runtime's trust bundle for the reader, the runtime client certificate, and its private key.
Use root-owned mode `0644` for the bundle and certificate.
Use root-owned mode `0640` for the key, with the dedicated `groguProtected` group.
Use ordinary files with one link and the same ancestor custody as the pin file.
Do not use the reader-side certificate or key for the runtime.
Do not grant extra access through extended ACLs.

Keep both gates off until the release owner qualifies the exact signed payload,
native privacy attribution, TLS roles, and launch and retirement on the installed host.
The fixed, no-argument controller and existing sudo rule remain unchanged.
Enabled startup validates the runtime pins. Missing or unsafe pins prevent enabled startup.
Valid pins alone do not enable reads. The installed route requires the exact
private Copilot origin, the owner's own server account, and `github-copilot/gpt-6-luna`.
The separate synthetic route still requires a loopback model.
Changed pins invalidate a running binding.
Rotate the registration generation when the login or TLS files change.

The runtime derives issuer, subject, profile, and revision from the configured human owner's admission.
Only that owner's pinned login can read for the existing native Main.
The read requires current consent for that admission and native Main lifecycle.
The runtime does not rebind a login. The Settings control cannot
install or start the native reader.
The controller must report readiness before a Main turn receives the tool.
Readiness does not launch a reader. A read still requires exact launch and retirement receipts.

#### Installed Calendar registration

To add Calendar, put a `calendar` object in the same pin file with exactly
`connectionId`, `registrationGeneration`, and `calendars`. Match the first two
to the Calendar registration in `host.json`; the connection ID must differ from
the Messages one. By default, `calendars` is `[]` and the Calendar provider's
`selectedCalendarIds` is `[]`: the reader then launches with `--all-calendars`
and native chats read every calendar that macOS grants, with no owner
pre-selection. Each event carries its calendar's runtime name as
`calendarName`. To narrow reads instead, list `{calendarId, label}` objects
with the same reviewed EventKit calendar IDs that the provider receives and
unique, public-safe labels that do not contain an ID; native chats then read
the first entry. Calendar shares the pin file's
profile, session digest, and runtime TLS with Messages, because one reader
service serves both registrations.

On the host, enable the Calendar registration in `host.json` with the signed
Calendar Reader provider and grant it macOS Calendar access. Changing the
calendar pin, like any pin change, invalidates the running binding until the
next start. Rotate its registration generation when the login or TLS files change.

#### Dry acceptance for disabled Seaglass

The fixed release helper's `seaglass-dry` action takes no operands or stdin.
It requires the existing operator sudo rule, the release lock, and the exact
disabled Messages registration. It checks the macOS console login and the
installed registration pins. The stored Access hash does not prove a fresh login.

Dry acceptance uses its own launchd label and Unix socket. It starts the same
sealed launcher and requires both pinned TLS roles to authenticate. For dry
launches, the reader-side CA and certificate must remain root-owned. Only the
pinned reader-side key must belong to UID `501`, with mode `0400`. All three
files must be regular files with one link, no symlinks, and no extended ACLs.
Their parent directories must be root-owned, with no group or other write
permission and no extended ACLs. The runtime-side TLS rules do not change.

The signed reader receives EOF with no arguments or environment. After the reader exits,
the dry service accepts only `SEAGLASS_NO_READ_V1\n` on stdout, empty stderr,
and exit 0. The release helper matches the socket peer to the launchd process
and confirms its retirement before reporting success.

This path uses no read manifest, read RPC, grant, or settlement database.
An uncertain result leaves root-owned state in
`/private/var/db/ai.grogu.seaglass-dry`. Do not retry or remove the fence until
the release owner confirms that the exact dry process and service retired.
Normal reader recovery does not clear this dry fence.
Dry acceptance does not qualify normal admission or macOS Messages permissions.

Build the dry companion only on its intended host with `--signing local`. Pass
`--seaglass-dry-manifest-sha256` with the independently reviewed post-sign
inventory digest and the signed payload, manifest, and release pins described
below. The digest must match both the release pins and the manifest that the
launcher seals. The signed witness must use Apple Development team `32NXR5CK7C`
and the [EOF witness host from Seaglass #7](https://github.com/Bokanovskii/seaglass/pull/7).
Review the native EOF implementation against the same inventory; the host
digest alone does not identify the signed executable. Stock and unsigned
payloads and distribution builds are refused. The build adds
`ai.grogu.seaglass-dry.py`, `ai.grogu.seaglass-dry.mjs`, and
`ai.grogu.seaglass-dry-client.json` to the companion. A separately authorized
install puts those artifacts beside the fixed launcher under root ownership
without extended ACLs. The launcher still verifies the root-owned witness
payload, its complete byte inventory, and each native signature before launch.
Use modes `0644`, `0644`, and `0600`, respectively. Do not copy test fixtures or
enable either read gate. The standalone entry bundle stays unchanged.

#### macOS host control source (not installed)

[`personal_reader_control.py`](../deploy/integrations/personal_reader_control.py) is the
root-side command. It accepts no arguments and reads one JSON object, at most
4096 bytes, from standard input. Requests have only `action` and `binding`.
`status` takes `profileId`, `sessionId` (a lowercase SHA-256 hex digest),
`connectionId`, and `registrationGeneration`. `admit` and `retire` also take
`generation` and `runId`, both lowercase version-4 UUIDs. The other IDs are
1–256 ASCII letters, digits, underscores, or hyphens. Responses are
`{"status":"unavailable"}`, status-only `{"status":"connected"}`, or
`{"status":"launched","binding":...}` / `{"status":"retired","binding":...}`
with the exact grant binding. `launched` acknowledges the native command; it does not attest mTLS readiness.
The runtime checks the exact receipt and then uses loopback mTLS at
`127.0.0.1:18792` to verify the reader's exact profile, connector, grant and
run after the service is ready. This check calls no provider tool and cannot
dispatch a read. Status never launches or contacts a provider.
`connected` confirms the current registration, not a free launch slot. During
an active launch it is available only for that exact, enabled registration
while its grant is unexpired. Launch admission checks the slot separately.

The optional `scheduledCalendar` entry in root-only `host.json` pins a separate
`kind: "scheduled-calendar"` registration: `profileId`, `automationId`,
`definitionRevision`, `connectionId`, `connectionGeneration`, `policyId`, and
`epoch`, plus its own `enabled` and reviewed Apple Calendar `provider` with an
empty environment. Only this registration accepts `mode: "apple-calendar-scheduled-v1"`;
legacy `apple-calendar` remains valid. The policy ID must change if the reviewed
operation, calendar scope, or provider mode changes. Its `profileId` must match the
pinned `host.json` owner profile. Scheduled `status` takes the tagged registration only;
`admit` and `retire` also take `scheduledAtMs`, the exact occurrence's `runId`,
and a fresh launch `generation`. The two request shapes cannot substitute for
one another. Neither accepts provider paths or tool arguments on stdin.

The trust principal is the whole `groguProtected` Unix account. It must enforce
owner Settings, current human login, and either exact `allow_once` approval
or current marked Main authority before admitting a read. Code under that UID can fabricate a request within the
configured owner, connector, and rate limits. The helper does not distinguish
processes under that UID or independently prove human presence. It also checks
the configured login and registration fields and requires the `charlieward`
console login (UID 501) to launch. The policy helper and its sudo rule do not
grant access to reader control.

The fixed directory is `/private/var/db/ai.grogu.personal-reader`. Its root-only
`host.json` pins `profileId`, `sessionId`, `runtimeUid`, reader-only `readerTls`
paths (`ca`, `cert`, `key`), and `connectors`: Calendar, optionally followed by
a Messages registration. The sealed native Messages provider is exactly
`{mode: "seaglass-native-one-shot-v1", stateDir}`; the controller accepts no
command, arguments, environment, or database-source override for this mode.
It refuses status and admission for the legacy MCP provider but can still retire
an outstanding exact grant.
Each registration pins `connectionId`, `registrationGeneration`, explicit `enabled`,
and its reviewed `provider` from the existing reader manifest contract. Keep both
disabled until qualified. Rotate registration generations when rebinding a
login. Requests never supply paths, arguments, or provider fields.

The command publishes one `manifest.json` to the root-owned directory, then
loads and starts `gui/501/ai.grogu.personal-reader` using the pinned
`launch.plist`. The plist can name only the fixed no-argument
`/Library/PrivilegedHelperTools/ai.grogu.personal-reader` launcher. The reader
listens on `127.0.0.1:18792` with the existing mutual TLS roles. A root-only
lock and SQLite settlement ledger cover both connectors and survive protected
runtime restart. The command records the run before publication and a launch
intent before calling launchd. It accepts at most one new grant per second.
Retirement can fence a delayed admit before it starts. Under the root control
lock, an uncertain slot can return to idle only when the manifest matches a
recorded run and its grant expired. Any active marker needs a matching used
marker. Launchd must have no job, no reader process can remain, and the RPC port
must be free. Root control removes the stale active marker and manifest, but
keeps used markers and replay rows. If any check fails, leave the slot fenced
and contact the release owner. At the replay ledger's size limit, new runs
fail closed rather than evicting old approvals.
Scheduled bindings use an additive exact-binding table in that ledger. The
existing run and generation fences and active slot are shared; existing
foreground records are not rewritten or treated as scheduled receipts. An
already retired scheduled request can be acknowledged again only with its
original complete binding.

This source does not install any executable, sudo rule, or privacy grant. For
a future qualified release, the reviewed controller is the fixed root-owned
`/Library/PrivilegedHelperTools/ai.grogu.personal-reader-control` executable
(0755, with a trusted system Python supporting its isolated interpreter mode).
The only sudo rule needed for this command is for `groguProtected` to run
that exact root command with **no arguments** (`""` in sudoers). The runtime
uses `/usr/bin/sudo -n --` with that fixed path and sends only bounded JSON on
stdin. The controller checks sudo's authenticated caller UID. Supply the
separate reviewed runtime mTLS credentials to the trusted binding and use the
matching reader release, since older readers cannot attest readiness. Keep
Calendar disabled until the durable owner Settings authority and exact session
provisioning are available and qualified. Leave Messages absent or disabled.

For an enabled native Messages read, the reader service's config loader adds
host layout rules:

- `stateDir` must be its own directory, owned by UID 501 with mode `0700`, such as
  `/private/var/db/ai.grogu.personal-reader/seaglass-state`. It cannot be the
  admission directory or one of its ancestors.
- The reader-side TLS directory must be owned by UID 501 with mode `0700`, and
  the reader key must be mode `0600`. The dry lane's root-owned parent and
  `0400` key layout fails here, so restore that layout before running the dry
  lane again.
- macOS holds the fixed launcher, not the Seaglass executable, responsible for
  Full Disk Access. Grant Full Disk Access to
  `/Library/PrivilegedHelperTools/ai.grogu.personal-reader`. Otherwise
  Seaglass is denied access to the Messages database and the read fails.
  Keep the install path and signing requirement fixed across builds. After
  migrating an ad-hoc install, check the existing grant before asking for a
  new one. If macOS rejects it under the new identity, grant access once to
  the new build and verify it across the next rebuild.
