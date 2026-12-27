---
summary: "Find scheduling, bindings, and permission for unattended reads."
doc-schema-version: 1
read_when:
  - "Find scheduling, bindings, and permission for unattended reads."
title: "Personal scheduled reads"
---

# Personal scheduled reads

[Protected runtime index](README.md)

### Scheduled personal reads

The private grant store records an owner's review and approval. It does not
permit connector execution. The protected automation worker verifies the
current owner admission and exact automation revision. A grant matches one
connection, connector generation, and immutable bounded read policy. The store
holds only their opaque IDs, not account details, arguments, or results.

An explicit review creates or replaces one slot for that connector kind.
Approval consumes the review token. Revoke and a committed job patch clear
the slot and change its token in the same transaction. Resume cannot restore
permission, even if the revision and timestamp did not change. Deletion
removes the slot. The private check returns `needs_review` for absent or
retired grants and `binding_mismatch` for a different token or read binding.
It has no review or revoke route or UI. A matching record alone does not
authorize an occurrence.

The worker installs the table on first review. No global schema version changes.
Existing databases receive no grants, and startup and ordinary job patches do
not create the table. Qualify the exact predecessor before rollout. Keep
execution off after rollback or restore unless a separate authority can prove
that retirement records are current. This change does not supply that proof.

Scheduled personal reads are default-off. A private synthetic host injection
matches the reviewed paused job, member, revision, connector, tool, and
arguments before enable. The worker rechecks that paused state and the exact
member admission inside the write. Only a settled enable binds the grant, using
the revision returned by that write. The protected listener holds the exclusive
state-owner lock shared with offline maintenance. Its definition mutation path
permanently closes the in-memory grant on a committed pause or uncertain write.
A later resume cannot revive it, even at the same revision and clock time.
The scheduler's timestamps are unchanged.

Only a fresh, settled scheduled start can supply a private occurrence scope.
It takes its identity and scheduled time from the committed queued row.
Queue-only, manual, replayed, and recovery operations cannot open a scope, and
a retained receipt cannot recreate one. Each synthetic check requires the
exact operation, an unexpired, unrevoked grant, a live host run, and a fresh
worker check of the member admission, enabled job, and running occurrence.
An optional test fixture binds one synthetic connector generation to this
scope. A fresh start dispatches the fixed read once through the personal MCP
broker. The broker checks the worker scope again before release. Synchronous
checks at dispatch and release also require the same live host run, grant,
definition edit generation, and connector lifetime. The private test sink
receives only the broker's text projection, up to 32 KiB. No production
connector, model input, transcript, notification, or result store receives it.
This fixture does not admit unattended Gmail reads.

The separate source-only Calendar seam accepts one trusted process binding:
owner profile, automation and revision, connection and generation, approved
grant epoch, and immutable policy ID for a fixed, bounded event-list request.
It is off without an injected host, independent revocation continuity, and a
trusted in-process private consumer. Restored grant rows cannot supply that
continuity. The runner checks the exact grant and live occurrence before launch
and dispatch, and again after exact retirement before handing the result to the
synchronous consumer. Readiness is observation only. An attempted launch always
requires an exact retirement receipt; uncertain retirement fences the process slot.

The grant worker uses the current saved definition to deny preparation, approval,
and matching for isolated automations across Gmail, Calendar, and Messages
(Seaglass). Owners can still revoke old grants. A matching grant is not read
authority on its own. Any future shared model-tool binding must independently
exclude isolated automations using the canonical saved context.

The broker accepts one text item up to 32 KiB. The scheduled projection validates
the selected calendar, event range and count, and passes only title, start, end,
all-day flag, and list truncation metadata by default. A reviewed policy ID can
pin `providerMode: "apple-calendar-scheduled-v1"` in the runtime binding, with
the matching mode in the root scheduled registration. That mode uses the
scheduled-only `calendar_list_scheduled_events_v1` tool and adds optional
location, calendar display name, and a nonnegative safe-integer attendee count.
The display name comes from the exact selected EventKit calendar, not its ID.
Missing fields are omitted, including missing counts; zero is retained. Each
text field is bounded to 1 KiB. Control characters, address-like or URL-like text,
and text containing selected calendar IDs are rejected in the opted-in result.
Text is untrusted data, not prompt instructions or executable input. No notes,
URLs, attendee identities, or IDs reach the private consumer. Older readers cannot
satisfy the opt-in catalog. Foreground and legacy scheduled readers keep their
existing tool and result shapes.

Only synthetic fixtures inject a consumer. The selected run does not enter the
ordinary model turn, and without private publication it settles as failed even if
the synthetic consumer ran. A future owner-only summary must use an isolated model
request and a reviewed private delivery path. Do not feed source data to ordinary
conversation or model history, tools, telemetry, saved results, or the shared
inbox/push pipeline. This slice publishes no summary and stores no Calendar data.

The source-only native adapter uses the tagged root registration and durable
run fence described above. It verifies the current occurrence before probing
the exact reader over fixed mTLS and again before handing the reader to the
broker; the broker still verifies authority before releasing a result. The
adapter is not installed or wired into runtime startup. Activation still
requires matching reviewed root and runtime configuration, a qualified reader
release and console/TCC setup, and independent continuity proof after release,
restart, or restore. There are no changes to native permissions or release
readiness.

The configured owner sees private personal read failure codes on
`GET /automations/:id/run-history`. A run chat
uses its existing `automationRun.automationId` link to that same private
history. No chat message, transcript, result, notification, or public/follower
activity is created for a personal read failure. Other members and admin
inventories see the generic `turn_failed` code.

| Private failure code                     | Suggested run-chat copy                                                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `personal_read_needs_review`             | This automation doesn't have a current read grant. Review what it can read before approving it again. |
| `personal_read_connection_unavailable`   | The personal connection is unavailable. Check it in Personal Connections.                             |
| `personal_read_reauthorization_required` | The personal connection needs permission again. Reconnect it in Personal Connections.                 |

These are `failed` outcomes of actual started scheduled runs. Missing, revoked,
or changed grants need review; retired occurrences and unrelated failures keep
their ordinary outcomes. The source-only synthetic path does not mount grant
review routes, turn on connectors, or change manual or recovery runs.

Protected schema 23 widens the existing lifecycle error field at startup. The
migration preserves retained rows, sequence, and indexes. Personal/global
schema 20 and the gateway wire version are unchanged. The schema-22 predecessor
([#542](https://github.com/Bokanovskii/grogu-openclaw/pull/542),
`7a30f120de03f4f4cff9d4f139e765fcb59025d7`) refuses protected schema 23 even when
no new failure codes have been written. Reinstalling the predecessor does not
roll back migrated state. Use forward recovery, keep connector execution off,
and do not trust grants from older writers or restored state without independent
revocation continuity. Release qualification is separate from this source change.

Protected schema 36 moves delivered Main posts from the automation inbox to the
encrypted conversation post ledger at startup. It keeps existing posts, IDs,
read markers, and turn cursors. Schema 35 builds refuse schema 36; recover with a
compatible build. Schema 35 removed unused owner-private chat markers at startup.
The migration does not change chats, sharing, or reports. Older protected
builds refuse schema 35. Use a compatible build for forward recovery.

Protected schema 37 adds the member telemetry grant at startup. Existing
members start with access off. Schema 36 builds refuse schema 37; recover
with a compatible build. The guest image and worker protocol are unchanged.

The protected runtime tracks active chat disclosures by owner and chat.
Shared reads, exports, and admin feedback evidence hold their targets until the
runtime response settles. When a request comes through the updated release entry,
the runtime also registers each target on the private entry control socket
before reading chat content. The entry holds the target until its public response
finishes or closes and its body settles, even if the runtime restarts.

The private status reports an exact active target or warns that an unconfirmed
response is still in flight. It does not grant permission to make a chat private.
The runtime can close admission for an exact tracked target and wait for its
response holds to settle. It refuses immediately if an export already holds the
target. The share creation request uses the same fence. The fence does not block
other targets, and a canceled wait does not count as a drain.

The private entry socket can hold the exact public admission closed around the
local fence. It refuses an exact export that is still delivering, waits for
earlier public holds and ambiguous responses to settle, and checks runtime
generation on the same live lease after the local fence closes. Other targets
on that runtime can keep serving. The socket stays open during the operation;
maintenance, cancellation, timeout, or disconnect invalidates the lease. A
completed or disconnected lease cannot be reused.

The same local fence blocks new ordinary foreground turns and steering admissions.
An admitted turn holds the exact chat
from before its first-input write through transcript saves, cleanup, and its
immediate result reconciliation. Losing the response does not release the turn.
Embedded transcript callbacks retain their own settlement even if runner teardown
ends first. If a native write outcome is unknown, the runtime refuses to close
admission for that chat until the runtime restarts.

The ordinary chat deletion route holds the exact parent through its native
delete, side cascade, and artifact, file, feedback, sharing, and quota cleanup.
Closing that target refuses new deletion without touching its data. A marker
alone does not stop the owner from deleting private content. An unknown native
outcome blocks closing that target.

Chat-source Research recovery checks the canonical member session key, identity,
and lifecycle before taking the exact source hold. It reuses the admitted turn
when it owns that source and holds through recipient writes and native Research
settlement. A closed source remains pending; a marked source cannot publish. A
bound publication can still recover when its run receipt was pruned, provided
its exact saved reply remains. The destination keeps its own admission checks.

This fence covers disclosure, exact ordinary chat reads including chat files
and widgets, and tracked writes. It does not close the member's independent
library UI. Reports and detailed Usage filter marked evidence; aggregate
pre-transition Usage has no chat content and is not rewritten. Marked replay
does not record Usage, use member memory, or expose cross-session tools.
Protected `sessions_send` resolves cross-chat access through the tracked
target hold before native steering; an admitted run keeps that hold through
settlement. Independent artifacts use the profile queue and their own
source and link policy. Main keeps its additional
[holds described above](automation-discovery.md#main-alerts-and-reply-destinations).

The [personal automation fixtures](personal-automation-mirrors.fixture.ts)
use placeholder schedules and synthetic inputs. They create paused records
owned by test members with isolated context. They are not seeds for live jobs.
All three use the existing intraday schedule contract, with no intake trigger.

| Fixture        | Native schedule           | Local proof and live gaps                                                                                                                                                                                                                                                    |
| -------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gmail Inbox    | Hourly at minute 7        | The adapter accepts `search_threads`, `get_message`, and `get_thread`. An unattended Google approval challenge stops after the first request. Live use still needs account restore or sign-in and a scheduled binding. Interactive approval cannot resume an unattended run. |
| Messages Inbox | Minutes 0, 15, 30, and 45 | The Messages-only policy allows `recent_messages` and `get_conversation`, not search. The test dispatches one `recent_messages` call. Live use still needs Seaglass launcher permission and a scheduled binding.                                                             |
| Daily Prep     | Hourly at minute 22       | The test dispatches one `calendar_list_events` call with a fixed window and calendar ID. Live use still needs EventKit access and a scheduled binding. Full parity also needs proof of the existing weather and web reads, Research producer, and Main summary.              |

Only the Messages and Calendar records are enabled briefly in temporary test
state. The tests pause them again. The tests do not register live jobs, request
model work, store personal data, or deliver output.

`personal-mcp-local.ts` owns one local provider launch attempt per connection
generation on macOS and Linux. The installation owner supplies a reviewed
absolute executable, fixed arguments, an exact environment, a private state
directory, and the exact allowed tool names. The connector copies these values.
The expected provider catalog defaults to those names. A fixed mode can
require a larger catalog without allowing calls to its other tools.
It never reads process settings from a request. If the manifest omits
`NODE_V8_COVERAGE`, the connector sets it to empty to block Node's automatic
inheritance. Startup rejects extra, missing,
duplicate, or paginated tool names. The connector accepts one call at a time
and rejects overlapping calls instead of queueing them.

Startup and calls each have a ten-second limit. A call can use a shorter
limit and takes a JSON object as text, up to 32 KiB. Bound the text at the
request entry point before handing it to the connector. The reader limits
each response frame to 64 KiB. Active call cancellation, timeout, revocation,
provider failure, or stop retires the generation and blocks late replies. `stop()`
waits for the OpenClaw process owner to confirm cleanup. If it cannot confirm
cleanup, `stop()` rejects. The caller must not create a replacement until
cleanup succeeds and the operator admits a new generation.

This source does not install or activate a provider. The installation owner
must establish trust in the executable and state paths and confirm native
permissions under the intended service identity. `personal-mcp-rpc.ts` pairs
the broker with the authenticated loopback transport and stdio supervisor for
one pre-admitted run and one connector generation. The dispatcher takes its
member binding from the operator, not the request. It rejects mismatched
connection, generation, or run identifiers, duplicate request IDs within
that admission, and tool arguments outside the operator's closed contract.
It checks live authority before dispatch and at the HTTP response write.
The RPC and broker carry cancellations to the active read.

The pairing is exercised only with synthetic data. Production still needs an
owner to admit runs to the connection service and manage connector generations,
plus host validation. No model tools, result persistence, or provider
installation is enabled. Hosted Gmail needs its own account-bound transport.

For Apple Calendar, the helper below uses the same reviewed calendar IDs
for the native executable and `createAppleCalendarReadPolicy(ids)`. A future
protected runtime caller must use the same policy with the same operator
selection. Do not construct it from the provider's tool list.
