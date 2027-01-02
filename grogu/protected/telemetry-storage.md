---
summary: "Find the telemetry store, retention, and reporting contracts."
doc-schema-version: 1
read_when:
  - "Find the telemetry store, retention, and reporting contracts."
title: "Telemetry storage and reporting"
---

# Telemetry storage and reporting

[Protected runtime index](README.md)

### Protected telemetry storage

The telemetry writer opens `telemetry/telemetry.sqlite` under the protected
state directory on first use. One worker commits traces, spans, and events
together using SQLite's write-ahead log (WAL). A write succeeds only after
commit.
The existing five-minute cleanup removes traces more than 90 days after
their start. It removes at most 500 traces at a time, along with their
spans and events. Reports do not extend that deadline. An exact report
can return `telemetry.traceStatus: "expired"` when its linked run predates
the trace window. The report, authorized chat evidence, and any remaining
legacy diagnostics still follow their own rules.

`failures` records non-2xx HTTP replies and app-reported crashes, connection
failures, and unreadable responses or streams. A server-issued `trace_id`
links a Send refusal to its run when one exists. `request_id` is a client
alias, not a trace identity; HTTP failures keep it when the server has parsed
a valid Send request ID. Routes and schema paths are
templates; error classes and build IDs are bounded. The table contains no
messages, request bodies, identifiers extracted from routes, or member names.
Sum `count` for occurrences. Report `test_traffic = 1` separately: only the
server's admitted owner-test identity sets it. NULL includes historical and
pre-admission failures, so it is not proof of member traffic. Schema 3 adds
the nullable column in place without rewriting existing evidence.
Identical HTTP failures without trace or request IDs are coalesced within
their traffic group over roughly one second, keeping the latest time and
largest header latency.
App retries with the same report ID count once.

Schema 5 puts details that apply only to certain failure kinds in `facts_json`.
Read `$.field` for a rejected HTTP input and `$.schema_path` for an app
schema path. Read `$.file`, `$.line`, and `$.column` for an app crash location.
Health groups crashes by those three values. The file is a JavaScript
basename, not a path or URL. Its stem contains 1 to 100 ASCII letters,
digits, underscores, or hyphens. Line and column are integers from 1 to
9,999,999. If any location value is missing or invalid in a new report,
the writer stores the crash without a location.

The query columns still include `trace_id` for run joins and `request_id`
for request lookup. `build` identifies the app version across failure kinds.
`error` identifies the error class across app failures. `latency_ms` keeps
the header latency used when the writer combines repeated HTTP failures.
The `at_ms` index supports recent reads and cleanup.

One transaction moves every old row and non-null value. It keeps the same
retention and removes the five old columns. Update the public entry and
runtime together. This migration is one way. After it runs, older runtimes
cannot open the store, and queries that name the old columns no longer work.

`chat.run_stream` records one event per admitted live reply join when the reader
ends. It records a count, catch-up bytes, and the time until the host queues the
first catch-up bytes. That time is null if there are no catch-up bytes. The event
also records the end reason and whether the reader used an owner test lane.
It contains no member ID, run ID, or reply content.

`kind = 'host'` records runtime and entry startup failures, observed tunnel
readiness drops, worker kernel panics, and bounded guest storage faults. The entry samples the local tunnel
readiness endpoint during its existing maintenance check; an interruption
between samples is not observable. The host cleanup job forwards the worker's
latest durable panic receipt and its bounded reason as the service user.
A stable receipt ID prevents double counting; a second panic before the next
sample can replace the previous receipt. For storage faults, the cleanup job
forwards the latest receipt of each kind from the current worker disk.
The worker saves at most one receipt per kind per boot. A new boot can replace
a receipt before the cleanup job reads it. Other VM exits are not covered.
No raw logs, guest boot IDs, paths, sectors, or exception text are copied.
Find the reason codes in `telemetry_catalog`.

### Guest memory

The existing boot and maintenance probes collect `worker.memory` at first guest
readiness and about every five minutes. The runtime receives these samples on
its regular worker readiness check. It retains them for 90 days. The native
worker holds only the first and latest samples until the runtime reads them.
If the guest stops before delivery, the unsent samples are lost. A missing
sample does not mean that memory use or OOM kills were zero.
An opaque sample series ID links samples from one boot so the store can count
kills across missed deliveries. It does not identify a member or workspace.

Anonymous bytes come from Linux `AnonPages`. Kernel bytes sum `Slab`,
`KernelStack`, `PageTables`, and `Percpu`. This sum is not total guest use.
The pressure fields show the ten-second Linux stall percentages in hundredths
of a percent. Open workspaces still hold guest resources. Idle workspaces are
the open workspaces without active file work or a running job.
A prepared spare counts as idle until the guest claims it for a turn.
The balloon target is a request, not measured capacity. Mac free memory is
the byte count of free pages, not an estimate of reclaimable memory.

Linux counts OOM kills when it stops a process to free memory. An increase
observed in a delivered sample appears as `worker_oom_kill` under
`apiResponses.hostFailures` in Health. Its time is the sample time, not
the time of the kill. If an OOM kills the guest service before the next
sample, the native death log can show it, but Health cannot count it.
Sampled kills and kernel panics are distinct evidence.
Install the native worker before the new seed and control media. The guest
runtime OCI archive does not change.

This System telemetry query compares daily idle memory at the same workspace
counts. It excludes boot samples because startup can use more memory.

```sql
SELECT date(at_ms / 1000, 'unixepoch') AS utc_day,
       json_extract(facts_json, '$.open_workspaces') AS open_workspaces,
       count(*) AS samples,
       round(avg(json_extract(facts_json, '$.anonymous_bytes'))) AS avg_anonymous_bytes,
       round(avg(json_extract(facts_json, '$.kernel_bytes'))) AS avg_kernel_bytes
FROM events
WHERE type = 'worker.memory'
  AND json_extract(facts_json, '$.boot') = 0
  AND json_extract(facts_json, '$.idle_workspaces') = json_extract(facts_json, '$.open_workspaces')
GROUP BY utc_day, open_workspaces
ORDER BY utc_day, open_workspaces;
```

### Failure handoffs

Only the runtime opens a SQLite writer. The public listener asynchronously
publishes owner-only handoff batches, including during maintenance while the
runtime is stopped. The runtime ingests them at startup and every five seconds
while available. It removes each handoff only after the write settles; stable
IDs prevent double counting after an uncertain cleanup. A normal listener stop
flushes its pending batch. A crash before an asynchronous batch is published
can lose that in-memory batch. Handoff files are not a reporting source.
The five-minute retention pass also removes up to 500 failure rows older than
90 days. Schema version 2 adds the table to existing databases in place. Old
outcome logs are not imported. Deploy the updated entry and runtime together.
After migration, fix forward: version 1 runtimes cannot use a version 2
telemetry database.

Failed `model.request` attempt summaries can include
`sparky_continuation_blocked`, the bounded gate that prevented recovery from
the Sparky journal. If the host already selected a continuation model, its
failed attempt records the gate under the same trace as the Sparky attempt.
Install a runtime that accepts the new receipt before updating the guest.

The pending `automation.lifecycle` event for a new run includes `automation_id`.
Research keeps its own feature. The System SQL tool
can read these facts and link them to `model.request` events by `trace_id`.
The Usage report joins the IDs to recorded turn totals. Runs without a recorded
turn do not count toward this ranking. The report shows the 50
automations with the most turns and looks up their current names. It includes
Research under the automation filter without changing the Research group.
Older turns and turns outside trace retention have no automation attribution.
Removing a member excludes their turns from the ranking without removing their
turns from historical totals. If the trace store is unavailable, the ranking
is null and the rest of the Usage report remains available.
`byAutomationSinceAt` gives the start of the report window in milliseconds
since the Unix epoch. It is the later of the selected range and the
90-day trace cutoff. It does not imply that older software recorded IDs.
This change needs no database migration.

Native chat `turn.timing` records `journal_bytes` for the saved generation.
It records `journal_scratch_bytes` for the guest allocation, or the requested
allocation if the guest refuses it. On admission, `journal_limit_bytes` records
the usable journal limit after the guest reserves space for temporary work.
Use that limit, not the image size, to flag a chat above half its allowance.
`journal_scratch_refusal = 'guest_disk'`
marks a scratch request that cannot fit before inference. `journal_limit`
marks a saved journal above the per-chat limit. Startup diagnostics record both
as `storage-full`. Space held by other workspaces produces a retryable
`capacity` refusal instead. These fields do not contain chat content.

For Sends with JPEG, HEIC, or HEIF uploads, `photo_original_bytes` and
`photo_model_bytes` record the total original and model input bytes for those
photos before SDK processing. `photo_prepare_ms` records host preparation
time, including the shared queue and any batch size retries. These fields
contain no names, paths, or image content. System telemetry can query them
through `turn.timing` in the same store as other turn measurements.

When a host tool throws, the saved Activity row shows a failure even if the
SDK accepts the text reply and the model continues. The `tool.call` event
records the operation, host stage, and a stable failure code. Unexpected
errors include the allowlisted error class and, when available, a host source
filename and line. These facts never include raw error messages or tool arguments.
Native host calls record `dispatch_wait_ms` from the first observed tool start
to host dispatch. It includes any host wait before dispatch, not tool service
time or the separate `messages_queue_ms` connector lease wait.
Native browser calls record `browser_timing`. Its `admit_wait_ms` measures the
wait for the previous browser action. If the relay waits for the browser to
start, `startup_wait_ms` measures that wait through MCP and Chromium readiness.
`backend_ms` measures Playwright dispatch through the relay result. It includes
tab creation, network work, page readiness, and result construction, but does
not separate those stages. For script calls, `browser_timing.script` records
elapsed time in navigation, explicit `waitForTimeout` sleep, state waits, page
reads, and screenshots. It also records the highest observed open tab count.
The times measure Playwright operations, not network time alone. They exclude
unrecognized operations and can overlap across categories. Calls without script
measurements omit `browser_timing.script`. System telemetry reads these numbers from
`tool.call`; the receipt contains no URLs, arguments, or page data.
The phases do not add up to the full SDK call duration. Install a host that
accepts this optional receipt before you update the guest image.
Failed admin SQL results also use `host_failure_code` to distinguish unavailable
data, revoked access, read-only policy, multiple statements, prepare or execution
errors, and result limits. These codes never contain SQL or SQLite error text.
For automation tools dispatched by the host, `earlier_identical_calls` counts
prior calls with the same tool and arguments, ignoring object key order.
Counts carry across model continuation. Other calls record null; argument
comparison keys exist only in memory until the run ends. Guest compaction
progress does not distinguish success from a failed summary, so it is not used
to split the count.
Host calls with a schema-declared action can record that action even when their
arguments are rejected. Validation records the schema location, not the name of
an unexpected input key; `root` means the input object itself. A generic failure
with no more specific evidence has `cause_code: "unmapped_failure"`.
If an automation proposal passes the input schema but contains invalid settings,
the row records the first known error code and field path. It records the count
if there is more than one error. It omits the submitted values and error messages.
If the saved automation version differs from the requested version, the row
records `host_failure_code: "version_mismatch"`. The host does not create a card
for that request.
The shared `outcome` field distinguishes success, empty results, truncation,
refusal, failure, and interruption. It is `unknown` when the host only knows that
the tool call finished. Older rows can lack this field.
For `notification_decision`, `notification_notify` records the Boolean the host
accepted. It does not show whether a post was attempted or delivered. Rejected
decisions, other tools, and older rows omit the field. No arguments or post
content are retained.
For `search_messages`, `messages_mode` distinguishes listing from literal search.
`messages_explicit_dates` records whether the call supplied `day`, `since`, or
`until`, without retaining the value. `messages_truncated` records whether a
successful reply reports an unfinished search, not whether it has another page.
For both Messages tools, a rejected time window records its specific code in
`cause_code` without recording the submitted dates.
For native calls, `attempt_id` identifies the `model.attempt` event that owned
the call. It does not change if another model takes over the run.

For Bash, `exit_code` is the number that the SDK reports when the shell command
ends. Zero sets `outcome` to `ok`. Any other recorded code sets it to `failed`.
The visible tool status and reply stay the same. If the SDK supplies no valid
exit code, the row omits `exit_code`. View, Grep, and Glob have no documented
result count or content size in this SDK version. The host does not read result
text to infer those facts.

The listener records regular chat Sends, including side chats and known
admission refusals. The server assigns one run ID per Send attempt and uses it
as the trace ID. The client request ID is a separate alias for receipts and
duplicate detection within one chat. Running and newly saved receipts return
the server run ID. Health can find a duplicate refusal by its own ID, but an
alias lookup prefers the original admitted run. Errors record a phase and
reason, not the message text.
Each observed turn ending adds one `turn.timing` event. Its offsets count
from listener entry for a Send and from turn entry for a background run.
`provider_start_host_ms` marks the first host send, not a network request.
`worker_queue_wait_ms` matches the worker wait shown in Health. It includes
startup work. `native_workspace_fifo_ms` counts only the wait for a place in
the host queue.
`native_workspace_open_ms`, `native_journal_restore_ms`,
`native_worker_admission_ms`, and `native_sdk_open_ms` separate workspace
provisioning, journal transfer, worker admission, and SDK open. These
intervals do not cover all host work before the first send.
On a warm join, these four durations cover the full refresh attempt that supplied
the worker, including work that started before Send. `native_warm_lookup_ms`
and `native_warm_claim_ms` mark lookup and successful claim relative to Send.
`first_output_attempt` identifies which attempt first sent text or reasoning.
An unobserved mark is null. A background turn has no client-visible output.
`first_reasoning_host_ms` and `first_text_host_ms` mark the stream at the
host, using the same clock as entry. `first_reasoning_guest_ms` and
`first_text_guest_ms` count from the guest SDK send to the first public
reasoning or text frame in the retained SDK timing window. A fallback can
replace that window. These fields do not measure the provider's raw stream
or the app's render time. Missing guest measurements are absent.
`sdk_model_settings_ms` and `sdk_tool_binding_ms` measure guest setup before
inference. The model measurement is absent when the worker keeps its current
settings. Neither measurement includes time inside the SDK after Send.
Update the listener before a worker that reports new timing fields.
`turn_request_lookup_ms` measures the host's duplicate Send check, including
any journal read needed for a generation without saved request IDs.
`last_text_to_done_ms` measures the host finish delay.
`journal_publish_ms` covers staged journal verification and commit.
`journal_first_message_save` and `journal_reply_save` describe separate saves.
`journal_bytes` counts plaintext bytes in the sealed snapshot. `written_bytes`
counts plaintext bytes staged on the host, including discarded copies from
retries. It excludes encryption overhead and does not measure guest transfer.
The `staging` object separates the work before projection. `elapsed_ms` is the
total time for staging. `worker_read_ms` counts time spent reading from the
worker, and `worker_bytes` counts the bytes returned, including retries.
`chunk_write_ms` includes encryption and file creation. `chunk_hash_ms` counts
the checksum of each stored plaintext chunk, not other checksum work.
`flush_ms` counts the wait to flush staged files to disk. These times do not
include the page index, database commit, or cleanup after verification.
`prior_format` identifies a new journal (`none`), a journal without a chunk
map (`legacy`), or a journal with a chunk map (`chunked`).
`shared_prefix` is true when the host can use the prior map and the worker seal
to share chunks. It does not say how many chunks the host shared.
Older timing events omit `staging`.
When the guest seals an unchanged prefix and the previous journal has a chunk
map, the host writes only the new tail and any previous partial chunk.
With `verification: append`, the host projects only the new records.
With `verification: whole`, `reason` names the condition that required full
projection. The event records no journal content.
`seal_check_ms` counts checksum work after staging. The staging interval
already includes the initial seal check.
`stored_prefix_check_ms` counts the encrypted prefix read and hash on the
legacy full-copy path. `record_read_ms` counts reads that supply records to projection.
`projection_ms` covers decoding, projection, and reply checks, excluding those
reads and hashes. `access_check_ms` counts access revalidation before commit.
If a save fails before access revalidation starts, it has no save measurements.
`journal_reply_suffix_refusal` still records the reason when the append checks
refuse a suffix and full verification never reaches access revalidation.
`text_differs` means that the saved reply text was not the text that the guest
streamed. The host kept the journal's version. The field has both lengths and
the first differing position, in UTF-16 code units, and no text. The turn stays
complete, and its `turn.diagnostics` event has `degraded: true` with the journal
mismatch `terminal_text`. Each such event is a defect in one of the two text
rules. Compare the guest's `copilot-turn.mjs` with `sdk-journal-projection.ts`.
The first message has no saved prefix. Its reply and any continuation use
full projection to match the saved message or the continued reply.
For a later Send, the append path needs a growing event file with an unchanged
prefix and a complete last record. Shared chunks pass a stored-byte check on read.
The host can append a new message with photos. It uses the first valid asset
record for each photo, including assets in the saved prefix. If new bytes
could restore a missing photo on an old message, the host uses full projection.

The `suffix_*` reasons name the first check that refused append verification:

- `suffix_invalid_record`: A record lacks an ID or a data object.
- `suffix_duplicate_event` or `suffix_duplicate_user`: An event or user ID already exists in the prefix.
- `suffix_prior_user_reference` or `suffix_prior_image_reference`: The suffix can change an old reply or restore an old photo.
- `suffix_non_conversation_user` or `suffix_invalid_user_text`: A user record is not a visible conversation message or lacks text.
- `suffix_request_mismatch` or `suffix_unmatched_steering`: The first user record does not start this Send, or a later addition does not match an admitted addition.
- `suffix_prelude_event` or `suffix_missing_user`: The host cannot isolate the new turn before it finds its first user record.

`prior_projection_unavailable` means that the host had no prior projection
to compare with the new records. Older events used `unsupported_suffix` for
these refusals. A refusal does not establish that the worker rewrote history.

Collect one or two days of live saves by journal size and verification path
before choosing an optimization. Do not assume that a fast stage makes the
rest of a save fast. Compare read-back, projection, and access separately.

To reduce writes, prefer APFS copy-on-write clones of complete encrypted
chunks within the same member's storage. A clone creates a separate file
that shares existing disk blocks. Write only the partial boundary chunk
and new tail. Keep the existing generation commit and retirement rules.
Make sure that the exact bytes, order, and length of cloned chunks match the
admitted prefix before commit. On reopen, verify stored bytes before the SDK
can use them. Use a full write if cloning is unsupported or the prefix changed.
With a 6 MB tail, this avoids up to 16, 33, or 116 MB of payload writes for
prefixes of those sizes, minus any partial boundary chunk.
A saved hash state alone cannot find damaged or swapped bytes. A future
segment format needs an authenticated, ordered digest for each segment.
Even then, the reader must verify the segment's actual bytes before use.
`journal_publish_to_result_ms` covers the work between publication and the
saved result check, including `finish_artifact_scan_ms`. `result_to_done_ms`
covers the final checks and `outcome_save_ms` before the host sends done.
A missing boundary leaves its duration absent.
The event records whether the first native session opened fresh or reopened a
journal. It also records warm worker hit, join, miss, or no lookup.
`test_traffic` is true for an admitted owner-test Send, even with owner storage.
Ordinary Sends record false. Older rows and background turns omit the field.
`warm_miss_reason` distinguishes a worker bound to another chat from no
matching request in the broker. The latter does not prove the app sent no hint.
If a turn ends while the lookup is pending, with no claim or explicit miss,
the reason is `nativeHotMissPending`.
When the broker records a matching app hint, `warm_hint_timing` compares
its listener arrival with the Send. An earlier hint does not guarantee a ready worker.
`warm_capacity_phase` groups known workspace refusals into pressure, custody,
or maintenance. It records `unrecorded` when the refusal gives no known phase.
`worker.warm_retired` records why a ready worker left its slot or why the broker
cancelled an unfinished preparation. It identifies
the slot as `draft` or `saved_chat` and records the preparation origin when
known. If another preparation replaced it, the event also records that origin
when known. A `taken` event means Send took the slot, not that the guest
accepted the claim. Older rows record only `workspace_missing` without a slot.
These events contain no member or chat IDs and do not count as Health runs.
`worker.native_exchange_failed` records a failed exchange even if no Send
uses that worker. System telemetry shows the phase, the fixed failure code,
and the warm origin when known. The event has no member, chat, or request ID.
It does not store error messages, frame payloads, or journal contents.
An exchange stopped by the broker's own retirement signal records retirement,
not failure. An unrelated exchange abort still records a failure.

`journal.page_fallback` counts chat page requests that use the full journal.
It records a fixed reason for side chats and drafts (`whole_chat_contract`),
older storage (`legacy_storage`), an index rebuild (`index_rebuild`), or events
that the index cannot replay (`unsupported_history`). It records no chat ID
or message content. If Alcove cannot save a rebuilt index, the page still
uses the index from memory.

`journal.integrity_failed` records a saved journal that failed verification.
It records the chat ID and the fixed `journal_damaged` code. It does not store
history or count as a Health run.
For a warm preparation failure, `preparation` measures that attempt alone.
It stops the current phase at the failure and keeps completed intervals.
The later Send has separate intervals, even if it opens a new worker.
The SQLite writer assigns `turn_ordinal` to recorded turns within the trace, so a
resumed run keeps that order across restarts. If the host exits before it sees
the turn end, there is no timing event for that turn. The run lifecycle still
owns its outcome.
If a turn has additional failure evidence, `turn.diagnostics` links to its
timing event. It keeps fixed worker, SDK, journal, and run error codes, plus
HTTP status where known. `unlisted_code` means a code was present but not
approved for storage; `reason_unavailable` means there was no usable code.
A confirmed member Stop records `interrupted` even when it saves a partial
reply without a request error.
Worker startup evidence names the attempted operation and
bounded reason even when startup produced no receipt. An exchange with no
recognized exception records `exchange-exception` and its phase. Older rows
can show `unknown`. A control timeout also names its control phase.
It does not copy messages, stacks, or journal contents. `native_worker_failure`
names the operation, refusal code, and source. A host rejection names the known
frame type and, for `complete`, the guard that rejected it. A relay refusal
without exit evidence is not reported as a worker exit.
A reply saved with a delivery issue can add a degraded observation
without changing the trace outcome; automation delivery keeps its own events.
Regular Sends do not wait for SQLite. Owner qualification Sends wait so their
proof can immediately read the recorded timings. Health and existing stores
are unchanged.

The `sdk.compaction` event records one SDK compaction observed during a Send.
It records start and end times, duration, execution mode, outcome, and available
token counts. A worker close marks an observed start without a completion as
`cancelled`. Closing the SDK after a reply can cancel background compaction.
If the next Send in a long chat is slow, look for a `cancelled` event before it.
One Send in December 2026 waited 21 seconds for compaction. Background
compaction does not show member progress or add to
`sdkCompactionMs`, which measures blocking wait.

For Sends and automation turns, `model.attempt` links to `turn.timing` and records
the order of model choices. A skipped choice has a reason but no attempt number.
An attempt without a terminal report is marked unreported. A reported attempt
says whether it completed, failed, or was cancelled.

Several `model.request` events can link to one attempt. `attempt_summary` is
the existing host receipt used by legacy diagnostics. `guest_model_call` is a
separate observation from the SDK, with no host `request_id`. It does not count
as a separate usage charge. A failed guest call can still be present when the
attempt completes.
The host records when it received the report, along with known durations, token
counts, and failure codes, but no request or reply text. Events commit when the
turn settles. `wire_link: unavailable` means there is no trustworthy ID to join
the observation to a Sparky relay request. Relay header timings, transport
error codes, and cancellation reasons stay with the relay evidence.

The Send trace keeps tool receipts that reach the host even when the older
timing view reaches its display limit. These events include the tool name,
result, size, and failure code, but not tool arguments or returned text.
Browser failures keep a fixed stage and cause, plus the browser error class
and RPC phase when known. Argument failures keep a fixed code and the first
field name from the tool's schema. An undeclared field is stored as
`unknown_field`; a failure without a field omits it. If several fields failed,
the event keeps the field count. It never keeps the submitted values or browser
target.
The native worker streams these events as calls start and finish. The worker
does not cap the number of calls it reports per turn. If an older worker
reports a gap, the trace records `tool.capture_incomplete`.

An automation or Research run uses its lifecycle run ID as its trace ID.
The listener records queue, start, interruption, and final outcome as they
happen. Startup recovery records an interruption when it settles a run left
behind by the previous listener. An interruption leaves the trace open. A
restart under the same run ID adds another start event to the same trace.
Checks that skip or refuse work before admission get their own trace.

The same model and tool recorders attach events to the run trace. A failed
turn records its phase, reason, and any HTTP status. This slice does not record
per-turn timing spans for these runs. Inbox writes and known delivery failures
add separate events. They do not prove push delivery. An authenticated receipt
without a matching event returns `404 push_event_not_found`. The HTTP failure
recorder stores the reason without the receipt token or notification text.
The push payload binds a late retry to the intended profile. The client reports
an opaque receipt redirect separately as `connection / redirect_required`.
Each `automation.push`
event records the attempt before sending. The provider and the service worker
update the same event, even if they report out of order or the host restarts.
The event records the provider kind and acceptance, receipt, and display acknowledgment
times. `delivery_delay_ms` compares the device's receipt time to the host's provider
acceptance time, so clock skew can affect it. A missing worker receipt does not prove a
failed delivery. Receipt tokens, device identifiers, endpoints, and post content are not stored.
The worker accepts one acknowledgment per attempt within the push's 24-hour window.
These events follow the run trace's retention. Push delivery waits for the attempt
write, but the automation run does not. When a delivery failure has no reason code,
its event records `reason_unavailable`. The
writer does not store post text, results, commands, or tool arguments. The
existing lifecycle and result stores still own scheduling, delivery, and
history.

The `send_to_sdk_rpc` span stores the proxy score, not a provider timestamp.
It adds time on the host before dispatch to time in the guest before SDK
entry. It excludes host-to-guest transit. `sdk_rpc_to_provider_dispatch`
records the relative SDK interval only when the SDK reports HTTP dispatch.
`send_to_provider_request_sent` records the actual Sparky request send from
the host. The writer does not guess any missing boundary.

Each event type has a version and a fixed set of fields. If a trace, span, or
event fails validation or cannot link to its parent, the worker stores a
`telemetry.record_rejected` event instead. Valid siblings still commit, even
when spans arrive before their parents. Rejection receipts include the record
kind, usable IDs, the failed field path, and the error code. They can name
unrecognized fields but never include their values. If the original trace
exists, the worker links the receipt to it. The same rules apply to failed
writes saved for replay. A read-only test pins the database columns, types, and
keys.

If the worker cannot accept a batch or SQLite cannot write it, the writer saves
the evidence in the private `telemetry/failed-writes.jsonl` file. It records
the time, code version, and failure category. The writer retries the file before
its first new batch and after a write failure, so it saves older spans first.
Cleanup does not retry the file or require a successful replay.
Shutdown waits for pending writes. SQLite stores a batch receipt with the
evidence, so an exit between the commit and file removal does not create duplicates.
Do not delete that file while it holds pending evidence.

If an interrupted append leaves an unreadable line, the writer saves it to
`telemetry/failed-writes-unreadable.jsonl` before it removes the live file.
Readable entries still commit, and the next batch can write to SQLite.

An invalid batch gets a `telemetry.write_failed` event instead. If both SQLite
and the failure file are unavailable, the writer reports the loss to the host
log. It does not report the batch as saved.

### Record new behavior

When a change adds a step, failure, or new path, record it in the same PR.
Put recording in the shared code so that callers get it by default.
Use `traces` for runs, `spans` for intervals, `events` for steps and outcomes,
and `failures` for host and HTTP failure records. Link to the trace when one
exists. Do not create a second store or a counter for one bug. A log file
alone is not enough to explain a failure.

Name each field for what it measures. Use fixed codes, counts, sizes, and
times. Mark test traffic. Do not store message text, queries, or full tool
arguments in system telemetry.

Keep only fields that apply to every row in table columns, such as time,
trace, type, and reason; a column for one kind needs a schema change,
migration, and catalog change and stays empty in other rows.
Use `facts_json` for details specific to one event kind and a fixed code
in `reason` for a specific cause.

Add each field or table to `telemetry_catalog` so that the System telemetry
plugin can read it. Describe new events in the schema. Update
[`telemetry-store.test.ts`](telemetry-store.test.ts) when the contract changes.

### Compare Send timings

Use the approved read-only [System telemetry access](../member-runtime/system-admin/skills/system-admin/SKILL.md).
Compare equal windows of completed interactive Sends, not automation turns.
Group by model and fresh or reopened session. Keep test traffic separate.

Compare `turn.timing` `completion_ms` on complete turns. This is the host
completion time after the reply is saved, not the app render time.
Use `send_to_provider_request_sent` when the actual provider start is
available. If it is unavailable, report `send_to_sdk_rpc` separately as an
estimate of when inference can start. Do not use `provider_start_host_ms`
as a provider timestamp. Keep the same measurement in both windows.
Report the sample count, missing measurements, and p95, the value that
95 percent of observations do not exceed.
