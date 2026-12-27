---
summary: "Find the earlier archive layout and runtime configuration."
doc-schema-version: 1
read_when:
  - "Find the earlier archive layout and runtime configuration."
title: "Earlier runtime installations"
---

# Earlier runtime installations

[Protected runtime index](README.md)

### Earlier installations

Place the reviewed client build output in `protected-client/` at the installed
service root, alongside `grogu/` and `scripts/`. Install only the compiled
`dist` contents there, not the separate client checkout. Keep the build's hashed
entry and shared asset names unchanged; they do not have to start with `index-`.
The listener requires
`protected-client/index.html` before it starts. Then use Node 26.12.1:

```sh
OPENCLAW_STATE_DIR=/absolute/private/state \
OPENCLAW_CONFIG_PATH=/absolute/private/config/openclaw.json \
node --import ./scripts/tsx.mjs grogu/protected/main.ts /absolute/private/config/protected.json
```

For a production archive, use the [protected backend build](release-entry.md#prepare-exact-artifacts).
Include the complete generated root `dist/` and workspace package build outputs
in the runtime archive, alongside that source and the client build. The source
entry point uses the production workers when `dist/` is present. An incomplete
build stops startup. Without `dist/`, source-only development uses TypeScript
workers. Do not combine workers and source from different builds. The installed
launcher does not need to change.

The prepared release includes precompiled runtime and plugin code in the backend
archive. The launcher keeps the original module paths, package resolution, and
SDK identity. It uses tsx for older releases and for missing, unreadable, or
mismatched runtime code. The private startup log reports how many runtime
entries the launcher admitted.

The prepared-release runtime checks the five compiled plugins against its own
source, build inputs, Node version, platform, and compiled bytes. A missing or
mismatched set falls back to the normal source loader. Other configured plugins
still use the normal loader. The `protected.compiled-plugins` startup trace
reports five admitted entries on a match and zero on fallback.

The fixed macOS maintenance helper runs pinned pnpm 12.15.0 through its
`bin/pnpm.mjs` Node fallback. Its install scripts are disabled, so do not assume
that the package's top-level native launcher was installed or use the older
`bin/pnpm.cjs` path. An already provisioned service needs only the root-owned
maintenance helper corrected, not another account bootstrap or source install.

`install` accepts only an empty `service/`. Later releases use `update`, which
runs as the service account with no added privilege. Stop the runtime, then run
`receive`, `update`, `dependencies`, and `restart runtime`. Before replacing
`service/`, `update` runs the installed runtime's read-only `release-check`.
It refuses unrecoverable child chats and preserves the installed runtime and archive.
The control helper repeats the check with the candidate runtime before `start`
or `restart runtime` loads its LaunchDaemon. A refusal leaves the listener stopped,
not in a launchd restart loop. Tunnel control does not run this check.
The protected HTTP runtime and entry use `ProcessType=Interactive` so launchd
does not throttle requests as background work. The member worker uses `Standard`
because it also runs longer guest jobs. The tunnel keeps its background policy.
An ordinary backend archive does not replace an installed LaunchDaemon plist.
The release owner applies reviewed plist changes through native maintenance.
The native worker installer accepts the reviewed older Background definitions
for stop and replaces the worker definition through `replace-worker`.
`update` then extracts `inbox/runtime.tar` into a fresh staging directory under the service home. It
checks for the runtime entry point, `scripts/tsx.mjs`, `pnpm-lock.yaml`, and
`protected-client/index.html`. It then swaps the staged tree into `service/`
and removes the previous tree and the archive. Nothing durable lives in
`service/`, so no backup is kept. Leftover `service-update.*` staging state
stops the next update until someone inspects it.

The configuration is a non-writable-by-group/others JSON file with these keys:

| Key                     | Value                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stateDir`              | Existing absolute private state directory; identical to `OPENCLAW_STATE_DIR`.                                                                                                                                                                                                         |
| `origin`                | Exact HTTPS client origin, without a trailing slash.                                                                                                                                                                                                                                  |
| `port`                  | Unprivileged loopback listener port.                                                                                                                                                                                                                                                  |
| `accessIssuer`          | Exact `https://<team>.cloudflareaccess.com` issuer origin.                                                                                                                                                                                                                            |
| `accessAudience`        | Access application audience.                                                                                                                                                                                                                                                          |
| `allowedSubjects`       | Legacy subjects imported once into admission storage; not a runtime allowlist.                                                                                                                                                                                                        |
| `ownerSubject`          | Optional verified Access subject permitted to administer access. Admin is unavailable without it.                                                                                                                                                                                     |
| `testClientId`          | Optional Access service-token client ID for the hidden test user.                                                                                                                                                                                                                     |
| `memberScripts`         | Optional boolean. Only `true` enables the native member script broker for this instance at startup.                                                                                                                                                                                   |
| `ownerCopilotChat`      | Optional existing chat UUID for the interactive single-chat pilot. Requires `ownerSubject` and qualified worker media.                                                                                                                                                                |
| `ownerCopilotAllChats`  | Optional boolean, off by default. `true` replaces the single-chat pilot with SDK routing for eligible foreground turns from the human owner. Requires `ownerSubject` and qualified worker media. Marked private chats, delegated accounts, and scheduled runs do not use this switch. |
| `ownerCopilotScheduled` | Optional boolean, off by default. `true` routes eligible scheduled owner automations to the SDK without a run-chat allowlist. Requires `ownerSubject` and qualified worker media.                                                                                                     |
| `sparkySecret`          | `{"source":"env","provider":"default","id":"SPARKY_API_KEY"}`.                                                                                                                                                                                                                        |
| `storageLimits`         | Integer byte limits: `userBytes`, `globalBytes`, and `freeFloorBytes`.                                                                                                                                                                                                                |

Main, ordinary, side, and automation chats use the native SDK journal. Install
matching worker media before starting the runtime. Remove `nativeDispatcher: false`
from older settings. A missing journal or unavailable worker fails closed rather
than replaying the turn on a legacy runner. Reading a chat does not wait for an SDK worker.
The interactive spare starts with an empty journal mount. Its first claim binds
that journal to the new chat; an existing chat instead claims a worker prepared
with its exact committed generation. Automation runs do not claim interactive
workers.

The SDK restores the committed history and builds the model request. The host
keeps account credentials and admits attachments against the current member and
chat. Document reads remain bounded host tool calls. Supported images travel
with the current input and stay associated with that message in the journal.
An eligible early Sparky refusal can switch models using the exact committed
first input. Output, tool execution, or unconfirmed worker retirement prevents
this retry.

If GitHub's identity check times out, fails to connect, or returns HTTP 5xx
before a scheduled run creates its SDK session, the host waits briefly and tries
once with a fresh workspace. It does not retry if the first workspace could not
be closed, the run lost authority, or GitHub returned 401 or 403. This does not
apply to manual runs, interactive chats, or journal resumes.

Run Health shows the owner the identity endpoint, HTTP status or transport
failure, and any recognized error code, even when the retry succeeds. It records
the response size reported by the SDK up to 1 KiB, not the response text.
Older runs cannot recover details that were not recorded. This change requires
matching host and guest worker releases.

Set `ownerCopilotScheduled` only after the scheduled worker media is qualified.
`ownerCopilotChat` applies only to interactive chats; scheduled runs always get
a new chat ID. Only a scheduled occurrence using the owner's own Copilot account
and matching worker media is eligible for owner SDK routing. Manual runs,
connector-marked runs, delegated accounts, and configured fallbacks are outside
owner SDK routing.

The pilot has fresh context, a 60-second worker limit, and up to four tool calls.
The host applies notification, pacing, and completion decisions. The worker
can request one marked post to Main; the host must confirm staging, and the
existing scheduler delivers only after the run result commits. This grants
no connector, cross-chat read, or linked-chat write access.

With `ownerCopilotScheduled` enabled, matching member-context worker media
also supports ordinary owner automations that use member context. This includes
older definitions that omit `contextAccess`. The host gives the worker up to
eight tool calls, including bounded, read-only memory and chat history on
request. The host does not include those reads in the starting prompt.
History excludes private chats, side chats, authoring chats, and other
automations' run chats.

Managed Research runs as a member automation. It uses the shared SDK runner
with its current topic, pacing, and notification tools. A finding can be
staged for Main or an exact linked chat using the topic's current delivery
context. The host checks, commits, and delivers the result.

Chats, Main, side chats, and automation runs use the native SDK session builder
and its built-in `web_fetch`. The host does not register a replacement tool.
If the runtime enables fresh browsing and admits the turn, the host also offers
`browser_open`, `browser_snapshot`, `browser_follow_link`, and `browser_back`.
These tools use the existing read-only browser. The browser does not share logins
or persist after the turn. Old worker software keeps the SDK route without these
tools. Private and delegated turns do not gain any access. Public search is unchanged.

Before the journal cutover, the private runtime stdout log recorded
`[protected-owner-route-counts]` batches for the owner pilot and rollout.
Each batch contains a UTC date and counts by
fixed route rule. Add counts with the same date and rule to get daily totals.
`sdk` means the runtime selected the SDK, not that the provider succeeded.
Other rules name the first reason the turn stayed on its existing route.
`managed-member-research-embedded` identifies managed member Research sent
directly to the embedded runner. Worker reasons distinguish a missing broker,
missing scheduled tool bindings, and negative document or scheduled readiness
checks. Older log batches can still contain the broader `worker-unavailable`.
The host excludes the hidden test grant, other members, and requests that never
reach route selection. When the scheduled switch is on, it includes only
scheduled occurrences, not manual runs.

The host writes the batch within five minutes or during a clean shutdown.
A crash can lose the current batch. The counters use the existing log retention
and contain no turn IDs, model names, messages, file names, or tool details.
On Grogubot, read the daily totals with
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run owner-route-counts`.
If the output says `truncated: true`, the totals cover only the last 4 MiB of
the current log and can omit earlier batches.

The native runner binds personal connectors only when the current member and
turn have access. Connector availability does not change the public web tools.

When member scripts and the hidden Access test account are enabled, the owner
can grant GPT-6 Luna to that account in **Model accounts → Delegated model accounts**.
The test account stays out of the people directory. It can use the confined
worker for a plain-text turn in an existing test chat with that exact grant.
It can also use that grant for an isolated scheduled automation, without a
fallback model. This test lane does not require the owner rollout switch.
Manual runs cannot use the test grant.
Revoke the grant after the test. The Copilot credential stays on the host.

Public web search is off by default. Only after search-capable worker media
passes installed acceptance, set `copilotTestWebSearch` to `true` for the
hidden test account. Its agent must also allow `web_search`. The host runs at
most three searches per turn. A completed reply saves the search activity and
source links, not the raw search output. The owner chat pilot does not get this
tool.

For approved unattended tests, stop the protected listener and run
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run luna-test-grant grant`.
The command selects only the configured owner, hidden test identity, and
GPT-6 Luna. It logs the action and returns status without credentials. Restart
the listener, run the proof in an existing non-Main chat, then stop it and run
the same command with `revoke`. The test grant cannot run a first turn,
automation or fallback through the ordinary runner.

Provision the Sparky key from the isolated service secret source. Never put a
key, token, or refresh credential in this JSON file. Do not copy personal Grogu
state or configuration. The profile/session stores are OpenClaw's canonical
stores inside this isolated state directory.

Initialization measures free space on the state volume. It reserves a 512 MiB
free-space floor and takes one-sixteenth of the remaining space as the shared
member budget (`globalBytes`). The default member limit (`userBytes`) is
512 MiB, or the shared budget if that is smaller. The owner can set a different
limit for one member; see "Member storage limits" below. The owner has no member
limit and is not stopped by the shared budget, but the owner's data still counts
toward it, and the free-space floor applies to everyone. When the shared budget
is full, members get `413 quota_exceeded` with a message that names the server's
shared storage, not their own limit. The runtime counts canonical chat/transcript bytes and
independent member artifacts, including widgets and fetched files. Several chats
can reference one artifact without duplicating its content charge. It also counts
member memory notes, even after their chats are deleted, and counts
each saved automation definition against its owner profile and the global
budget. Automation storage uses its stored ciphertext bytes and the same 4 KiB
entry overhead as stored files. Generic file actions have no per-file storage
ceiling or per-operation growth ceiling. Other operations keep their existing growth limits.
File replacements reserve net growth and check space for temporary encrypted content.
Committed shrink and deletion release their charges. Renaming does not charge content twice.
The runtime reserves quota before writes so concurrent requests stay within the configured
limits. If a quota is reached, delete a chat or reduce a saved automation
definition to free space, or contact the server operator. The runtime does not
evict chats or keep backups. Deleting a chat retains its artifacts by default.
Delete unwanted artifacts separately to release their storage. A volume below its floor stops accepting writes
until space is available. Chat deletion remains available.

Member removal retires deleted response ratings, sharing links and grants in the warmed quota
ledger as part of committed removal publication, including grants charged to
other members. Clearing a whole-chat report reference releases its ciphertext
charge immediately; its retained consent row keeps the existing entry overhead.
Report descriptions and retention are unchanged. No restart or rescan is needed.

Alcove saves new visual deliverables as HTML files, not inline widgets. Existing
widget replies still render, including tool-only replies completed by a saved
receipt and any closing note recorded with that receipt.

A model's explicit completion or a qualified terminal receipt also completes
earlier visible tool-call fragments in the same user turn. A child result or
a later user turn does not complete unfinished parent output. Saved errors
and interrupted replies keep their failure or interruption status.

`GET /api/protected/v1/artifacts` lists saved widgets, fetched files, and
generated files for the signed-in member. Send the current profile ID in
`X-Grogu-Profile`. Each page contains at most 100 entries and an optional
`nextCursor`. Pass that value as `cursor` to read the next page. Entries use the
contract described in
[Independent files and retained artifacts](chat-files.md#independent-files-and-retained-artifacts).
Chat messages can still reference files through
`GET /api/protected/v1/files/:id` and widgets through
`GET /api/protected/v1/chats/:chatId/widgets/:id`. These routes check chat
ownership again. File responses are downloads, not HTML pages.

Open `/files/` to browse saved files. A chat folder uses its chat ID and shows its
title in the list. The `saved/` folder holds files without a chat, including files
kept after chat deletion. Every listing links directly to `/files/<artifact-id>`.
The link stays the same if you rename the file, attach it to another chat, or
delete a chat and keep its files. To open the file, you must own it or have
current access to a shared chat that contains it.

Set `filesOrigin` to `https://files.bokanovski.com` to open the same paths on
a second host. `/me` advertises it as `capabilities.filesOrigin`. This host
serves only `/files/`, not the app or API. Use a proxied `files` CNAME pointing
to the existing tunnel, route that exact hostname to the existing protected
entry without rewriting `Host`, and add it to the existing Access app without
changing the audience. An Access logout can still sign out both hosts.

The browser opens files inline where it supports the format. Byte ranges support
media seeking. Listings prohibit scripts and forms without sandboxing downloads.
HTML, SVG, XML, and unknown file types use a sandbox that gives them no access to
Alcove's origin or storage. Pages can load remote resources and open links.
The API rejects requests from the sandbox's opaque origin, so these pages do not
need a blanket network block to protect Alcove data. Remote sites can still receive
data that the saved page sends them. Known inert formats such as PDF and video
omit the sandbox so native browser viewers can open them. No file can be framed.

`GET /api/protected/v1/chats/:chatId/artifacts` returns the same page shape for
one chat. It needs `X-Grogu-Profile`, returns the same 404 as the chat for a
foreign or missing chat. `GET /shared/chats/:owner/:chat/artifacts`
returns entries with `version` too, under the existing shared-chat checks.
