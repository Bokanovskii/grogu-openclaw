---
summary: "Find turn lifetime, concurrency, provider timing, and exact-run diagnostics."
doc-schema-version: 1
read_when:
  - "Find turn lifetime, concurrency, provider timing, and exact-run diagnostics."
title: "Turn execution and timing"
---

# Turn execution and timing

[Protected runtime index](README.md)

## Add a message to a running reply

The active chat run accepts up to 16 text additions with `POST /chats/:chatId/runs/:runId/steer`.
The request includes `id`, `text`, and optional `replyTo`. The app uses one UUID per addition.
`200 { "queued": true }` means that the host accepted the text in memory. It does not mean that the SDK took it.
Resubmit only the same draft with the same UUID.
`409 steering_unavailable` means that the run did not accept the draft. Keep it for the next turn.
`DELETE /chats/:chatId/runs/:runId/steer/:id` returns 204 only if it withdrew the addition before delivery.

The guest sends additions to the active Copilot SDK session in order. The SDK leaves running tools alone.
If an addition misses the final model request, the SDK starts a follow-up in the same Alcove run.
The host waits for that work before publishing the SDK journal.
Saved additions appear before the answer that uses them. Any earlier completed answer stays in place.
Unchanged history stays in the journal. Alcove does not rebuild the next model prompt from the rendered chat.
The SDK can carry attachments, but this route does not accept uploads or bind files mid-run.
The app must send a message with attachments as the next turn.

Update the app and backend together. Keep each queued draft, including its UUID, until a terminal result or chat read settles it.
When `done` includes `takenSteeringIds`, discard only those UUIDs and additions that the app withdrew.
On a successful reply, send the remaining additions in order as normal turns with their original UUIDs as `requestId`.
On `done.stopped: true`, return remaining additions to the draft instead.

A confirmed Stop always saves the turn: the question, the delivered additions, the finished tool work, and the partial answer.
The saved reply has the status `interrupted`. Its text is empty if Stop came before the first word.
The SDK journals a message only when it ends, so an abort drops the text streamed so far.
The guest therefore appends that text with `history.importConversation` after the abort.
The projection adds a message without a turn that follows an `abort` to the stopped reply.
The next turn continues from this journal. The SDK itself marks a tool call that Stop cut off.
If the guest does not confirm Stop, or the member presses Stop again, the host cancels the run and saves nothing.
The stream then ends with the error `interrupted`, and the app returns the question and additions to the draft.
Automation runs have no Stop confirmation and are always canceled this way.
When the SDK recovers a reply from saved history, the guest honors Stop but does not take new additions.
On error, disconnect, or reload, read the chat before restoring text. A saved user message with the same `requestId` settles that addition.
If the run is still active, keep waiting. If the run ended without a confirmed successful result, restore unmatched additions as unsent.
Do not resend unmatched additions automatically after an uncertain result. The SDK can take a message before the guest loses its unsaved journal.
Other devices read delivered additions from chat history. They do not replay drafts from the sending device.

The System telemetry catalog documents `turn.steering`. One event counts one accepted addition.
The event records an outcome and the elapsed time to SDK delivery when the host received that receipt.
It contains no message content.

Before a scheduled automation creates its SDK session, a transport failure or
HTTP 5xx during GitHub identity lookup can trigger one retry in a fresh
workspace. The first workspace must settle and run authority must still be
valid. No retry applies to HTTP 4xx, manual runs, interactive turns, or journal
resumes. Run Health records the lookup failure even if the retry succeeds.

Alcove accepts one active turn per chat. Independent chats can run together.
If a reply is saving, one follow-up Send can wait up to ten seconds before
admission. Another Send gets the usual busy response. The waiting request
keeps its text, files, and request ID. Its receipt says admission is in progress.
If the request disconnects before admission, the host does not start it.

Alcove does not limit concurrent model requests or hold an execution slot while
a provider responds. The host still controls local work such as storage writes,
and each provider controls which model requests it accepts.

Chat, automation, and Research turns do not expire because a provider or tool
is quiet. Stop, automation cancellation, and worker failure still end the turn.
A provider can still time out or disconnect. Setup, transport handshakes, and
connector grants keep their own bounds.

Sparky schedules concurrent requests and can queue them or reject them when busy.
If Alcove and personal Grogu share a Sparky key, they also share its provider-side
scheduling and quotas. A busy Grogu does not by itself mean that Alcove requests
will fail. The installed listener retries a confirmed concurrency refusal up to
twice before the provider accepts the request. The retry window is four seconds.
The listener does not shorten a provider's wait hint to fit the window. It does
not replay an accepted stream. If Sparky still refuses the request, Alcove
asks the member to try again later or choose another model. The same message
also covers upstream rate limits that do not qualify for retry.

The private runtime log records one `sparky-refusal` event per non-OK Sparky
response. It contains the HTTP status, parsed retry delay, boolean retry hint,
and allowlisted error code and type. Unknown descriptors appear as `other`.
It does not include error messages, raw headers, or request identifiers.

Native Sparky also records structured provider errors inside successful HTTP
streams in the turn timing log and telemetry. These receipts keep the bounded
error code and HTTP status, not the provider's message.

Sparky's context window is 262,144 tokens, the limit its server enforces. The
picker and native SDK use the same window. The SDK computes compaction pressure
against the prompt budget after reserving 8,192 tokens for output, rather than
using its generic 128,000-token prompt budget. A long prompt that is
not in Sparky's cache can need several minutes before the first streamed event,
so Sparky requests wait up to 300 seconds for each event instead of the default
120 seconds.

Check model time first when a Sparky run is slow. In December 2026, the median
Sparky call took 22 to 28 seconds at 18 to 23 tokens per second. Luna took
2.3 seconds and Haiku took 1.7 seconds. Model calls accounted for 84 to 97%
of the time in Sparky automation creation tests. Switching one automation
to Haiku cut its run time from 7 to 18 minutes to 16 to 26 seconds.

Tool calls share the space left before the SDK blocks to compact the chat.
Alcove uses the SDK's 95% threshold, reserves 4,096 tokens for the next reply,
and allows three bytes of result text per remaining token. Without a usage
measurement, Alcove leaves results alone.

Each result gets a share of the space left for unfinished calls. Unused space
goes to the remaining calls. Alcove keeps results of 1 KiB or less intact,
including short write receipts. A longer result that exceeds its share lists
the number of bytes omitted. If a preview does not fit, Alcove sends only the
notice. Success, attachments, and failure text stay intact.

If a journaled Sparky reply reaches its response limit during a tool call,
Alcove drops the unfinished batch before the SDK can save or run it. When a
reply stops this way or contains only reasoning, authorized Luna fallback can
finish the turn in the same session without repeating completed tools.
Private run diagnostics keep the provider error code and HTTP status when
available. They omit messages that could echo tool arguments. The user-facing
response does not include provider error text.
If the SDK stops making progress without an answer, Alcove stops its work first.
It can then use the same fallback if the journal has no unfinished tool calls.
Private request timings retain the open and close offsets, finish reason, and
reported completion and reasoning token counts when available. They also show
whether a Sparky relay exchange was open when the SDK watchdog fired. An open
exchange does not prove that the provider was still generating. Grogu requests Sparky's
8,192-token budget; the provider rejects higher values.

After admission, a turn continues if the browser disconnects or the phone sleeps.
The runtime saves the reply without an attached reader. Request credentials stay
in memory for that turn, never in the saved chat. Redaction protects request
credentials while a turn is active and releases their entries when the last
turn using them ends, unless another owner registered them. Stop, logout,
revoked access, session expiry, the turn timeout, and listener shutdown still
interrupt work.

One run-owned authority gates every published text, source, widget, and widget
draft with synchronous expiry, local revocation, logout, and cancellation checks.
Remote Access validation and its canonical SQLite access-record check run at the
existing five-second lifecycle interval and explicit run boundaries, not once
per chunk. Overlapping validations share one pending operation. A failed remote
validation aborts the run; completion still requires a remote validation. Remote
revocation is detected at the next lifecycle check, including its bounded network
request, while locally published invalidation takes effect immediately.

Each admitted turn, including private Main, writes one `[protected-turn-timing]` console record on
completion. `admissionMs` counts from
request handling start; `providerRequestStartMs`, `firstProviderOutputMs`,
`firstClientVisibleOutputMs`, and `completionMs` count from the end of admission.
For a native SDK turn, `providerRequestStartMs` marks the host's call to the
worker, not the outbound network request.
`nativeSdkModel` names the provider and initial model for the retained SDK timing
window. It is not the final answering model when that window includes a fallback.
The exact run's Health detail retains up to 128 SDK-reported model calls for
automations, visible only to the run's owner. Each receipt keeps the reported model,
the success or failure, the completion timestamp, and any reported token counts.
Start and first output timestamps are reconstructed from the SDK's call duration and
time to first output. If the reported duration is shorter than the first-output
delay, the call interval extends to keep that measurement. Missing measurements
stay absent. `gapBeforeMs` is time
outside the observed call windows, not proof the run was idle: it may include
tools, retry waits, or SDK work. Gaps are omitted for incomplete timelines.
The detail includes cache reads and writes when the SDK reports them. Failed
calls retain the SDK's API or transport failure kind and HTTP status, if known.
When the SDK supplies no recognized kind, the receipt records `unreported`.
Internal transport retries that the SDK does not report separately are not counted
as separate calls. These diagnostics do not change usage or billing totals.
If the client supplied a UUID request ID, `requestId` links the record to that request.
On a native SDK failure, the timing record keeps the selected provider/model,
recognized error code and class, and known host frames when available. It keeps
only allowlisted static exception messages; arbitrary SDK text can contain
private inputs. If worker cleanup fails after a native reply has already
failed, the turn keeps the original failure rather than reporting cleanup as
the cause. A failure while saving the first message or final reply to the SDK journal includes
`sdkFailure.journal` with phase `journal_publish` and a bounded reason.
For `projection_mismatch`, its `mismatch` field identifies the failed comparison
without storing any of the compared messages or attachments.
For first-message attachment failures, `checkpointAttachments` counts expected
model images, SDK attachment entries, accepted references, and projected
images. It classifies the first rejected entry without retaining filenames,
hashes, MIME values, or file contents.
The SDK can name a re-encoded image using the digest of the bytes it received
(which can be a prepared JPEG copy), rather than the digest of the saved derivative.
The first checkpoint checks that source digest against the admitted input.
Downloads separately verify the saved derivative's bytes against the digest
from the sealed journal, plus its size and detected type.
If an SDK image has no saved asset ID, the receipt distinguishes inline
data, a known SDK omission reason, and a missing asset with no known reason.
It never records raw omission details or accepts an image without a valid asset.
The detail distinguishes a final reply that disagrees with the sealed journal
from `no_response`, where the SDK produced no final reply at all. Both use fixed
messages rather than saving provider output or exception text.

The guest can seal the final journal after Docker reports a clean exit and
Linux confirms that no chat process remains in the workspace control group.
A control group is a set of processes that Linux tracks together.
If the guest cannot prove both conditions, it removes the container before
sealing, as before. Older hosts still wait for cleanup before reading the seal.

The host commits the sealed journal before sending `done`. It starts cleanup
after sending `done` and does not wait for cleanup before admitting another
Send. If the host disappears, the guest resumes cleanup at its idle timeout.
Cleanup failures stay visible and the old workspace stays charged until
retirement succeeds.

After a reply, a journal refresh prepares a worker for the next Send. A
temporary startup failure gets one immediate attempt in a new workspace after
the failed workspace settles. The retry requires current authority and uses
the same saved generation. Invalid replies, access refusals, and unconfirmed
cleanup do not qualify. The native exchange records its failure even if the
retry succeeds or the member never sends another message.

Once the journal commits, Send uses the verified reply and checks the saved
journal generation for the chat version. It does not read the full journal
again to confirm the reply. A reconnect still reads the committed journal.
For a new text turn, publication can project only the new records. The staged
journal must start with the exact bytes of the committed history and end that
prefix at a record boundary. The guest seals that prefix and the new tail
while it computes the whole-file checksum. The host compares the prefix seal
with the previous checksum, checks the boundary byte, and verifies the new tail
before commit. For a journal with a chunk map, reads verify the host's chunk
checksums. A guest's whole-file checksum cannot replace them.

The host keeps complete encrypted chunks in place. It writes only the new tail
and the previous partial chunk, if there is one. The database commits a chunk
map, which names the physical file and checksum at each byte position.
That map allows reads by byte position without reading earlier chunks.
The host flushes new files before it switches the journal pointer. The encrypted
agent database syncs the pointer commit to storage. On macOS it requests a full
hardware sync. The host waits for active readers before it removes old files.
Startup makes a durable checkpoint before cleanup. If cleanup finds a missing
or damaged committed chunk, it keeps all versions of that chat's files.
If a chat read fails this check, Alcove returns `journal_damaged`. The
`journal.integrity_failed` telemetry event records the chat ID and error code,
not the history. An existing chat reaches the model without an agent database
write. A new chat commits its first-message checkpoint before inference.
Members can still report a failed Send without the damaged history. The
report marks that history as unavailable, not deleted.
The committed map is the only authority for a generation. Files without a map
cannot be promoted as a replacement. Forks store their own chunks. Deleting a
chat removes its journal generation by generation.

A journal without a chunk map or a guest prefix seal uses the full save path.
Rewrites use the full save path. Continuations, images in the new turn, and
records that refer to older replies can still require full projection.
For a retried Send, the host checks the request IDs stored with the committed
journal. It does not open the journal unless the generation predates those IDs.
The next verified publication saves a complete list for that chat. Turn
telemetry records this lookup as `turn_request_lookup_ms`.
The timing log remains usable after chat deletion.
The host checks ready warm workers every five seconds until Send takes them or
they expire. When a status check finds a missing workspace, the broker records
`worker.warm_retired` with reason `workspace_missing`. It refills a draft slot
after the old workspace settles. It does not refill a saved chat slot on a
status check. A timeout or temporary refusal leaves the worker in place.
The host expires a ready lease 10 seconds before the guest's 600-second idle
limit. `nativeHotMissNoLeaseWorkspaceLost` means the host found the workspace
missing. It does not mean another chat or a newer lease replaced it.

When a turn takes a warm spare, `nativeWarmPreparationMs` measures its full
background preparation; the worker launch and SDK open notes describe that
earlier work. `nativeSdkWarmModelCatalogMs`, `nativeSdkWarmGithubMcpMs`, and
`nativeSdkWarmGithubToolsMs` break down SDK preparation on guests that report it.
These are not additive to Send latency: use `nativeHotLookupStarted` to
`nativeHotLeaseReady` for the portion the turn actually waited for.
`nativeWarmStartToLookupMs` and `nativeWarmStartToReadyMs` count from when the
broker starts that worker. `new_worker_starting` and `exact_worker_starting`
measure only the time Send waits for an already-opening worker in that slot.
`nativeWarmWaitRetirementMs` measures the wait for a replaced worker to settle.
`nativeWarmWaitBeforeSdkMs` and `nativeWarmWaitSdkOpenMs` measure the portions
of the wait before and during SDK open. SDK open includes GitHub discovery and
tool validation. These notes do not attribute the entire wait to GitHub.
`nativeWarmStartToWorkspaceMs`, `nativeWarmStartToNativeStartMs`, and
`nativeWarmStartToWorkerReadyMs` separate workspace allocation, job acceptance,
and worker admission before SDK preparation.
`nativeWarmControlWaitMs` records time the prepared worker's exchanges spent
waiting for the host's foreground control reserve to clear.
`nativeHotLookupPending` marks a lookup that joined an open in progress.
`nativeHotMissNoLeaseAfterClaim` marks an empty slot since its last claim.
`nativeHotMissClaim*` identifies why a prepared worker could not be claimed.
The same mark appears in Health and `turn-timings`; for example, `ClaimPreempted`
is guest reclamation, while `ClaimWarmAuthorityRevoked` is a host-side check
before the claim was sent. This reply shape requires a paired release: qualify
the host and Swift service with guest media pinned to the same relay change
before activation. Do not deploy the host change alone.
The other `nativeHotMiss*` marks describe a mismatch, refusal, or a different
reason for an empty slot.
The authenticated owner test can send `X-Alcove-Stream-Probe: 1` on a chat
turn with a UUID `requestId`. Look up that ID in `[protected-stream-probe]`
records in `state/logs/runtime.stdout.log` and `state/logs/entry.stdout.log`.
Each socket records local ingress and write completion for the first complete,
nonblank reasoning or text frame up to 64 KiB; it does not log stream text.
The entry is the first local hop after the Cloudflare tunnel, not a Cloudflare
edge timestamp. A socket-write callback is not a client receipt; use the probe
client's first parsed frame for that boundary. Compare elapsed times unless
the client and host clocks have a measured offset. Upgrade the stable entry
before probing through it; a backend-only release does not add the entry mark.

The Health summary includes `apiResponses` for non-2xx app API replies. The
public entry records forwarded replies once and records its own refusals.
An installation without an entry records at its public runtime socket.
The [telemetry database](telemetry-storage.md) stores the time, method, route
template, status, reason code, and time to response headers. Unknown routes,
methods, and reasons use fixed labels. Health groups rows by method, route,
status, and reason. `oldestRecordedAt` marks the first retained failure, not
the start of complete coverage. Cloudflare edge replies never reach the listener.
Exact run lookups do not include these counts.

An operator can run `turn-timings REQUEST_ID` to read the restricted
`sdkErrorDiagnostic` for that run while the chat evidence exists. A terminal
SDK receipt names the provider and model of the attempt that failed, even after
a fallback. SDK exception text is withheld after a tool call, including
across journal continuation. Sparky invalid-request messages are also withheld
because they can quote rejected arguments. Host exceptions use allowlisted details; a journal
publish failure includes its bounded reason without the compared content.
The command does not print this receipt in its bulk output. Treat it as private.
Native SDK turns can include `sdkToolExposure`. The first root SDK turn-start
event triggers an asynchronous catalog read; sending does not wait for it.
The guest also takes a snapshot after the first model response. The trace
keeps tool names, the SDK's deferral flags
(`null` when not reported), and a SHA-256 hash of each sorted list. It excludes
descriptions, schemas, arguments, and tool output. A null list means usable
metadata was not captured before the turn ended. The trace is bounded and can
omit later snapshots; a guest that exits without a terminal frame cannot
report them. These snapshots show the SDK catalog, not the exact tools sent to
the provider. Native Copilot uses the same builtin allow-list across inference
sessions and skips SDK instruction-file discovery. SDK Tool Search is disabled, so
every model family starts with the shared host base; the SDK still picks each
family's own builtin file tools. `load_plugin` appends admitted plugin tools.
Unloaded authoring tools are not counted as missing. Playwright
tools are available on the first request and start the browser on demand.

The shared system message is the same on every route. Selected agent guidance
and needed turn data such as attachments, reply context, or new Main posts go
before the member's message. The model sees no trailing Alcove reminder. Tool
guidance belongs to the tool that uses it. Chats and scheduled runs share the
`load_plugin` catalog, including `automations/automations`. Only turns with
authoring tools can load that skill. The turn context lists System Admin only
when the host grants access to it.

For a question with a few answers, the shared prompt asks the model to end
with an `options` code fence. Each line reads as the member's own reply.
A tap sends that line as a normal message. The same format works in Main
posts from automations. Open questions and finished answers stay in plain text.

Completed native authoring turns also log `[protected-automation-authoring]`.
It contains the request ID and a final kind, not reply text or tool arguments.
`tool_call` means a proposal tool was invoked, not that it issued a card or
saved anything. Otherwise `clarification` means the text ended in a question;
this is a diagnostic hint. Other replies are `narration` or `empty`.

The first-response snapshot also carries `promptProfile`, without a trace or
sampling flag. It counts Alcove's UTF-8 prompt inputs (including the shared and
turn-specific plugin catalog), SDK-attributed context tokens, and each
catalog tool's description and JSON schema bytes. These are not provider-wire
bytes or billed tokens. The SDK does not expose byte counts for the assembled
system message or SDK-rendered skills list. Null fields mean unavailable, not
zero. The reply does not wait for these lookups or for optional SDK timing
spans. Ordinary turns report only measurements available at settlement.
The private `turn-timings` reader exports the validated profile without tool
descriptions, schemas, or transcript content. `registeredTools` lists the SDK
dispatch catalog with deferral flags: `true` means deferred, `false` means eager,
and `null` means the SDK did not report the flag. A null catalog means the
dispatch snapshot did not complete. These fields do not describe the
Copilot provider request. A request UUID lookup also includes `toolEvidence` when
the feedback store still retains it. It lists observed calls with names,
operations, outcomes, durations and sizes. The timing log does not copy this
evidence; chat deletion and evidence expiry still remove it.
If the SDK catalog omits an expected base tool for the model and turn,
`missingTools` lists its stable name and reason. Missing registrations do not
fail a reply. The notice stays with chat replies and automation run history.
Registered deferred tools count as available. An unavailable catalog alone
does not establish a missing tool; an explicit fallback without GitHub Search
still records why search is unavailable. The comparison covers SDK base tools
and host registrations admitted for that turn, not optional image model access
or browser discovery (which has its own diagnostic).
For Sparky, `sparkyRequestTools.requests` lists tool names for each relayed
provider request in order. An empty list means no tools; a null list means the
request did not have a valid, bounded list of function names. `truncated` means
the turn exceeded the 16-request telemetry limit. Tool arguments and definitions
are not recorded.
Deploy the accepting host before the guest media, and roll back
that media before rolling back the host.
It also has `accessChecks`, `accessValidationMs`, and the fixed `complete`,
`failed`, or `interrupted` outcome. Failed turns include a fixed `failurePhase`
and `failureReason` when known. A failed native workspace start also includes
the fixed `workerFailure` fields, without raw error text. Missing timing phases
are `null`. Provider start is model lifecycle dispatch,
not a wire-level fetch timestamp; provider output is the first SDK tool-call start
or nonempty text, reasoning, or tool delta, not headers or a keepalive. Client-visible output marks
the first content event successfully enqueued for an attached reader, not browser
receipt or paint. Detached completion therefore may have no client-output time.
`marks` lists fixed step names (for example `memberResolved`, `storageAdmitted`,
`runnerStarting`, `contextAssembled`) with the milliseconds from request handling
start at which the request first reached each step, in the order it reached them.
`admissionSteps` reports elapsed time and the longest observed event-loop stall
within each measured admission step. The stall is process-wide. The step name
does not identify the code that blocked the loop. A
`[protected-chat-list-unavailable]` line identifies a 503 from the protected
runtime's chat list, not a 503 from the release entry or a tunnel upstream.
The gap between two steps is what the later one cost; a step that did not happen
is absent. The gap from `executionQueued` to `executionAdmitted` measures time
waiting for shared execution. The gap from `executionAdmitted` to
`runnerEntered` measures runner setup, not queue wait.
`turnOrdinal` counts admitted turns since the listener started,
`activeTurns` counts the turns running when this one was admitted (including
itself), and `finishedAtSec` is the Unix time it finished. `storageQueueMs` is the
time the turn waited behind other storage admissions, which share one queue, and
`storageScanMs` is the time it spent measuring stored data. It is zero on the
initialized listener. Both values fall between the `aliasesPrepared` and
`storageAdmitted` steps and require configured storage limits.
A `storageScan*` mark identifies a full scan in an admission outside the
initialized listener. The mark contains no member or storage entry identifiers.
An idle storage refresh does not occupy the admission queue. A new chat turn,
follow-up, or bounded storage write can use the previous measurement plus
settled charges while the refresh runs. Confirmed chat and automation
deletions and removal of an unchanged memory note update that measurement.
So does cleanup of attachments created by the same turn. A turn still checks
live free space and reserves additional quota as it writes. Unconfirmed
cleanup stays charged until the background refresh measures it. A committed
stored-data retirement updates the totals without forcing a new scan.
Clearing a rating frees its charge
without preventing the same reply from being rated again. Rating and report
writes settle before chat removal can retire the same rows. An idle scan that overlaps an
admission cannot publish its old totals.
Native turns mark when host tools and the prompt are ready, when the scratch
workspace and worker socket are ready, and when the SDK session acknowledges
open. `nativeStartAccepted` marks the worker's acknowledgement of the start
request, after any capacity retries. The next gap, to `nativeWorkerReady`,
includes waiting for worker admission and polling the control channel.
For a cold SDK open, the `nativeSdkOpen` marks distinguish preparing the host
exchange, dispatch, its first acknowledgement, polling (when required), and
receiving the terminal open frame. `nativeSdkReady` follows receipt validation.
The guest reports its own numeric durations: `nativeSdkRuntimeStartMs` is
the full in-process SDK startup, `nativeSdkRuntimeWaitMs` is only the portion
awaited after open delivery, and `nativeSdkSessionOpenMs` is session creation
or resume. The last two are included in `nativeSdkGuestOpenMs`; full runtime
startup can overlap host work and must not be added to the guest open total.
The private `turn-timings` reader exposes these values without SDK tracing.
For a foreground workspace open, `nativeReadinessStarted` → `nativeReadinessReady`
includes retries when the guest reports `not-ready`. If readiness does not
recover, the run receipt identifies that refusal. No workspace or model request
is started while the host waits. `nativeWorkspaceQueued` → `nativeWorkspaceDequeued`
measures the host FIFO wait. When capacity is refused, `nativeWorkspaceCapacityRefused`
marks the first refusal; the gap from there to `nativeWorkspaceOpenDispatched`
includes retry delays and any further refused attempts. `nativeWorkspaceOpenDispatched`
is the dispatch time of the successful `workspace.open` RPC. The gap to
`nativeWorkspaceReady` includes guest provisioning, any wait for reclaimed
capacity in the guest, control transport, and the host's final authority check;
it is not an isolated guest timer.
These setup marks describe only the first open attempt in a turn, even
if a cache miss or provider fallback triggers another open.
Native turns with a configured provider reuse the confined model runtime
prepared at listener startup. Each turn still admits its own host tools and
checks its current authority. If the shared runtime is unavailable, the turn
prepares its requested model as before.
`modelFirstOutputMs` includes the SDK's provider-side first output when
available; `nativeFirstRequestBytes` is the uncompressed body size from the
first SDK usage event, when reported. Neither field logs prompt content, tool
arguments, or request IDs.
`nativeSdkFirstTextMs` measures the time from the SDK send to its first
nonempty text delta. It excludes tool setup before the send.
`nativeFirstRequestWebSocket` is `1` for WebSocket and `0` for HTTP.
`nativeFirstRequestStartedWsFallback` is `1` if fallback started on that call
and `0` if the SDK reports that it did not. `nativeFirstRequestWsFallbackMs`
reports the elapsed time of a WebSocket attempt that fell back during that call.
The runtime omits measurements that it does not receive.

Native SDK turns report timing when worker scratch is available, even when
the turn is fast. For one authenticated owner test of a native GitHub Copilot
turn, send `X-Alcove-Native-SDK-Timing: 1` on Send. It uses the same worker
claim path as a normal Send and flushes the trace after saving the reply in
the SDK journal. Use `turn-timings REQUEST_ID` to read the result.
Neither report changes the transport, tools, or model settings. The SDK
writes without content capture to memory-backed scratch private to that worker.
The worker removes the raw trace and sends only fixed phase names and elapsed times.
`nativeSdk.sendMs` marks the start of worker-side turn preparation.
`sdkSendMs` marks the call to the SDK, `firstPublicDeltaMs` marks the first
nonblank reasoning or answer delta forwarded by the worker, and
`firstPublicTextMs` marks the first nonblank answer delta forwarded by the worker.
`nativeSdk.sdkSendStartMs` marks the first SDK call that can start inference.
For a fresh journal, it marks continuation after the saved input is acknowledged,
not the initial journal-only save. Subtract `nativeSdk.sendMs` to get elapsed
time within the worker. This is a worker landmark, not a provider dispatch time.
The report retains the first native HTTP `model_http_to_response_headers` span
after this call when the SDK exports it. SDK 2.0.4 does not expose a dispatch
span for the native WebSocket path. The timing gate uses the worker SDK call
for both transports without changing how the SDK sends requests.
For native Sparky turns, `sparkyRequestOutcomes` lists the last 16 HTTP requests
and all earlier failures and cancellations in order, even without a final answer.
Each entry carries the provider's allowlisted `finishReason`, `promptTokens`, and `completionTokens`
when reported, plus request open and close timing. `sentMs` measures when the
HTTP dispatcher finishes sending the request body, relative to the chat request
start. The runtime leaves it out if it did not observe a send. `requestedOutputTokens`
records the output budget sent to Sparky for that request. A `length` finish
describes the provider response, not a limit on the automation or its tools.
`headersMs` marks when upstream response headers arrive, before the host waits
for body data. It is absent if no upstream headers arrive. `termination`
distinguishes `sdk_cancelled`, `host_cancelled`, and upstream failures. When
a network error reports a Node or Undici code, `transportErrorCode` stores
the code, not the exception message or its private details.
A failed fetch records
`termination: upstream_fetch_failed`, not the 502 that the relay sends to the
SDK. An upstream HTTP error records the actual `httpStatus`. A response body read failure
or a Sparky SSE stream that closes without an observed finish reason or `[DONE]`
records an allowlisted `termination` and the count of response bytes read.
It omits unavailable fields rather than substituting turn totals. `truncated`
indicates that older requests without a recorded failure or cancellation were dropped.
When the SDK closes a relayed request during a turn, the host cancels that
upstream request and acknowledges its end before the guest sends the next
queued request. This does not stop the turn or cancel another request.
The guest reads authenticated uploads as they arrive, even while another request
uses the relay. It still sends requests in arrival order. If the first request
in the queue is still uploading, ready requests behind it wait. Up to eight
waiting requests can hold 14 MiB each, for up to 112 MiB of queued body data.
This excludes the active request, its temporary copies, and socket buffers.

The run's private Health detail can include `sparkyGuestCloses`. It keeps the
latest 64 requests that closed at the guest before it sent response headers.
The `dropped` count records older receipts that no longer fit. Each receipt
records the first observed closer, stage, wait, body bytes read, declared byte
count if known, and request number on the SDK connection. The active and queued
counts exclude the closing request. `sdk_peer` means the request socket closed
on the SDK side. It does not show why. `waiting_for_headers` means the guest was
waiting for the host's provider status.

These receipts contain no request content and do not determine the run outcome.
If the host receives a receipt after the run closes, it logs the fixed fields
instead. The host cannot recover a receipt if the control connection closes
before delivery. Deploy the host first or deploy the matching host and guest.

The exact `turn-timings REQUEST_ID` output can include `sdkTurnOrder`: the
ordered, elapsed event types for each
native attempt, with turn-local tool ordinals and a final or no-final
decision. Across attempts the host retains at most 128 events and marks
truncation. The receipt keeps no event IDs, message text, tool names, arguments,
results, or URLs. It uses the existing private timing-log retention and is
only returned for an exact request. A worker that disconnects before its
terminal frame cannot supply this evidence. The host accepts older worker
frames without it. Deploy the accepting host before enabling an emitting
worker, or qualify and deploy the pair together.

The exact `turn-timings REQUEST_ID` output can also include `replyRepeatEvidence`.
It reports adjacent repeated words in the first 64 Ki UTF-16 code units at the
Sparky response, unjoined SDK messages, and saved reply boundaries. It reports
at most eight repeated words and counts up to 128 final SDK messages in the
reply. An absent boundary was not observed. When Sparky makes several requests,
the provider field reports the largest repeat in any observed response. These
facts diagnose repetition; they do not include reply text or prove which model
request supplied a particular saved sentence.
For a fresh journal, `sdkSendMs` precedes the SDK's first-message admission.
`firstMessageSaveStartedMs` and `firstMessageSavedMs` mark the SDK save, and
`firstMessageAcknowledgedMs` marks when the worker receives the host's reply.
`firstMessageContinuationMs` marks the SDK call that allows inference. On the
host clock, `nativeFirstMessageCommitStarted` and
`nativeFirstMessageCommitSettled` bracket the journal read and durable commit.
`nativeFirstMessageJournalPublishStarted` and
`nativeFirstMessageJournalPublishSettled` isolate durable journal publication.
The worker continues only after the host acknowledges the saved message.
The host reads the checkpoint back and admits the final journal write when
the reply is ready, not before inference.
These offsets and span start times share one clock. The SDK's transport
spans can report HTTP response headers. The pinned SDK does not expose native
WebSocket handshake or first raw frame timing; missing spans cannot be used to
separate provider and SDK latency. An ordinary unflushed report can contain
only worker boundaries.
Spans can overlap. An absent span was not captured in this report.
An owner-requested trace still flushes the exporter. If the trace cannot be
collected, the report records `unavailable`.
Install a host that accepts `firstPublicTextMs` before you activate worker media
that sends it. The new host accepts older worker media without this field.
`modelRequests` counts the turn's finished model requests, and the other `model`
fields add them up:
`modelWallMs`; `modelFirstOutputMs`, the time from request start to the first text,
reasoning, or tool output; `modelFirstTextMs`, the time to the first text, so the gap
between the two is time spent on reasoning or tool calls before any text; and the token
counts `modelInputTokens`, `modelOutputTokens`, `modelCacheReadTokens`, and
`modelReasoningTokens`. A total is absent when no request measured it, and requests that
run side by side overlap, so a total can exceed the turn's wall time. When a member-memory
flush makes a model request of its own, these fields do not include it. If no native SDK
usage event reports a cache-read count, the field is omitted rather than recorded as
zero. `toolCalls` and
`toolMs` count the tool calls that finished, from their start to their result, across the turn;
calls that run in parallel overlap. `searchMs` and `fetchMs` are the
parts spent in web search and web fetch. These totals do not include arguments or results.

The host runs Alcove host tool calls from the same model step one at a time.
A 72-hour December 2026 sample found that parallel calls could help 17 of 612
turns, by 0.35 seconds at the median and 0.95 seconds at p95 per group.
That did not justify the risk to call order and Stop. Reconsider if host
tool waits become a large part of turn time.

`loopBusyMs` is the time the server's main thread spent running code during the turn, and
`loopMaxStallMs` is the longest delay of a 50 ms timer on it (delays under 100 ms count as
zero, and a stall that began before the turn counts from the turn's start).
`sqliteBrokerRequests` replaces `sqliteWrites` and still counts all completed requests on
the SQLite writer broker. `sqliteBrokerReads` and `sqliteBrokerWrites` count requests for
known read and write operations. `sqliteBrokerUnclassified` counts the rest. These counts
describe the requests, not committed transactions or rows changed. `sqliteWriteQueueMs`
and `sqliteWriteMs` still measure queue time and time after dispatch for all requests on
this broker, including any wait for admission on the main thread. `transcriptTasks`,
`transcriptQueueMs`, and `transcriptMs` give the same three totals for the transcript worker,
and `workerTasks`, `workerQueueMs`, and `workerMs` for every other worker (for example state
reads, read-only snapshots, and memory). These fields cover the whole server, not only
the turn: they include other members' work in the same period, and requests that overlap add
up, so a total can exceed the turn's wall time. A request's wait counts for the turn in which it
starts and its count and time for the turn in which it finishes; events reach the totals a moment
after the request ends, so the last request before a turn finishes can count toward the next turn.
The worker totals come from the server's diagnostic events, so they stay at zero when the server
config sets `diagnostics.enabled` to `false`.
The record has no content, credentials, provider/model names, or user/session/run
identifiers. Protected model-request telemetry remains disabled. Reasoning and
provider startup are separate from publication overhead; these timings do not
change the model or its reasoning defaults.

The optional `scripts` timing field records only fixed script tool names.
`offered` lists names seen in prepared provider requests during the turn.
An empty list means no script tools were present. `null` means no request was
observed. `called` lists script tools with a result that confirms execution
started. `workerOutcome` records the last observed execution status. Without
one, it can record a tool rejection, a tool error, or `not-observed`.
The field does not contain prompts, arguments, output, or user identifiers.

On the macOS host, the operator can read up to 20 recent timing records with
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run turn-timings`.
Append a request UUID to read the latest matching record in the retained runtime
log, including records outside the recent window. Exact lookup asks the running
service to read retained calls through its state worker. The command returns validated
timings, request UUIDs, outcomes, tool names and bounded tool metadata. It does not
return prompts, tool arguments or output. It prints nothing if no record matches.

`workerFailure` records refusals and control disconnects during native startup.
`native.exchange` means the workspace opened but the chat worker did not become
ready. `warmWorkerFailure` records a refusal from the spare's preparation, even
if preparation recovers and the Send claims that spare. For `workspace.open`
capacity refusals, `workspaceOpenDiagnostic` distinguishes the memory shrink
fence from memory pressure, scratch space, custody limits, and allocation
contention. During a shrink, foreground workspace opens use the lower memory
budget without waiting for the host to confirm the shrink. Speculative opens
still wait. A guest startup failure can include its stage, an observed Docker
attach exit status or signal, and a fixed classification of the last 4 KiB of
stderr. Raw stderr never leaves the guest.

## Where the start time goes

On December 30, 2026, the last 60 R39.1 opens in the host timing log had a
median guest open of 2,079 ms. The SDK runtime started in 14 ms, with 8 ms
of that on the open path. Session create or resume took 489 ms. In the 38
opens with warm preparation notes, GitHub MCP took 1,070 ms, tool validation
took 908 ms, and the model catalog took 531 ms. These are medians, not
addends. The model catalog loads in parallel, and reopened workers already
start MCP and validation together. Use `turn-timings` to compare phases on
the same open. A local pinned-SDK probe spent about 0.1 to 0.2 s of CPU on
imports. That probe did not measure the production GitHub connection.

On December 30, one production Send on R40 joined a warming worker for a 131 MB
chat: journal restore took 1,130 ms (3,988 ms before raw frames), SDK open took
2,223 ms, admission took 299 ms, and model start took 3,723 ms (6,634 and 7,708 ms
before). Opening the chat with the index took 0.11 s (1.5 to 1.6 s before).

From December 26 at 11:06 UTC through December 30, production turn telemetry
recorded 563 chat turns after excluding tests. Model start took a median of
0.27 s overall, 2.0 s at p90, and 2.9 s at p95.

| Worker lookup              |       Turns | Median model start |
| -------------------------- | ----------: | -----------------: |
| Ready                      | 486 (86.3%) |             0.26 s |
| Joined an open in progress |  61 (10.8%) |  2.2 s (p90 8.1 s) |
| None ready                 |   12 (2.1%) |              3.6 s |
| No lookup                  |           4 |       Not reported |

[Separate slots per saved chat](https://github.com/Bokanovskii/grogu-openclaw/pull/1954)
fixed the shared-slot cause of 59 of 83 misses in the older traffic sample.
The remaining priority is to shorten joins right after a reply or chat open.
Start warm preparation earlier where possible. Measure time to model start
for joins, not just how long background preparation takes.

- Keep GitHub MCP on. Disabling it removed native `web_search` ([#1357](https://github.com/Bokanovskii/grogu-openclaw/pull/1357), restored in [#1374](https://github.com/Bokanovskii/grogu-openclaw/pull/1374)).
- Do not move preparation behind Send. Deferring GitHub authentication added 0.9 to 2.3 s on warm Sends ([#1396](https://github.com/Bokanovskii/grogu-openclaw/pull/1396)). Background discovery can also omit search from the first request.
- SDK 2.0.4 starts the built-in server on a live session. It has no supported API to pre-start it or share the connection across sessions.
- A cached credential or tool list does not prove readiness. A local MCP server reported connected after refusing `tools/list`. Validation returned, but the live catalog had no search tool.
- Reopened workers already overlap both RPCs ([#1414](https://github.com/Bokanovskii/grogu-openclaw/pull/1414)). The pinned SDK probe sent one `tools/list`, after `initialized`, with either order.
- A December 2026 test rejected parallel SDK tool preparation: 1,668 ms versus 1,664 ms.
- A Node compile cache saved tens of milliseconds on local create and did not speed up resume.
- Direct host access trades the copy for a plaintext share or a filesystem that decrypts on demand. The host still needs to check authority and commit an immutable generation.
- Keeping only sealed guest files avoids a repeat copy but not SDK resume. Keeping the SDK open also needs a trusted way to stop writers, seal both files, and rebind tools and credentials.

Revisit this when the SDK can pre-start MCP, reuse a live connection, or use a
tool snapshot without losing live authorization and eager `web_search`.
Public release notes were unavailable on December 30, 2026. A check of the
published [2.0.16 package](https://www.npmjs.com/package/@microsoft/copilot-sdk/v/2.0.16)
and 2.0.17-preview.18 found a live-session `startServer` and a tool-list status
that can reflect an SDK snapshot. Neither documents pre-session start or
cross-session connection reuse. Before changing readiness, prove that the
first request keeps the same tools, schemas, order, and prompt bytes, and
that a connection without access still fails correctly.
