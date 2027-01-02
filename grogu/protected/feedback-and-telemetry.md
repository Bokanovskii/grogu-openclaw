---
summary: "Find owner-granted reports, reporting consent, and member telemetry access."
doc-schema-version: 1
read_when:
  - "Find owner-granted reports, reporting consent, and member telemetry access."
title: "Feedback reports and privacy"
---

# Feedback reports and privacy

[Protected runtime index](README.md)

### Read feedback reports with an owner grant

The owner can issue one report-reader grant through the protected maintenance
command. Stop the listener, then run `report-reader issue`. Transfer its one
stdout line privately to the MacBook login Keychain. Use a generic-password
item with service `ai.grogu.alcove-report-reader` and account equal to the exact
HTTPS Alcove origin, with no trailing slash. Do not copy the token to logs,
chat, shell history, or source. Restart the listener to apply the grant.

The server stores only a digest bound to the configured owner and development
service identity. The Cloudflare Access service credentials remain required.
Issue a new grant and replace the Keychain token after upgrading from an
owner-only or summary-only reader. Those tokens do not permit this wider access.
From the MacBook, use `node scripts/alcove-reports.mjs --origin HTTPS_ORIGIN`.
Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` through the operator's
credential helper. The command lists open reports from all members. Add `--all`
to include reviewed reports. Use `--cursor` with `nextCursor` to read the next page.

Use `--health` to summarize recent failures and Sparky status. Add `--from` or
`--to` in Unix milliseconds to set the window. Use `--request RUN_OR_REQUEST_ID`
to read one record with the same grant. These modes require the Health API.
Exact host tool validation receipts show the declared field, failed rule, and
any measured size and limit without including submitted values.
Exact Gmail tool failures in the operator report include a bounded reason for
the failed read, such as a timeout or HTTP status, not provider error text.

Run `node scripts/sweep-send-compaction.mjs FROM_MS TO_MS` with the same window.
Use the [real-account proof configuration](release-verification.md#configure-real-account-proofs).
The sweep requires both the owner test grant and the reports reader grant
under the configured origin.
The script reports measured SDK compaction
p95 and maximum for interactive Sends, flags samples above 1 second, and reports
no measurement rather than zero when there are no samples. It counts Sends
with missing timing records separately from Sends with no SDK compaction event.
Native turn timing counts blocking attempts, not SDK background compaction.
The timing record uses the retained run ID when the client supplies no request ID.
Timing records without a match in the report grant count as unmatched. They do
not enter the Send totals. The `background` field reports the same compaction
measurements separately for each other feature, such as automation and
research. It lists timed, measured and unsettled runs, p95, maximum and samples
above 1 second, so slow automation compaction is visible.

Pass a report ID to read its description and retained evidence. New reports
show the saved chat up to submission time, even for the owner's own chat.
Reports, descriptions, and chat copies stop being available 90 days after
submission, even before the cleanup job deletes them. Deleting a chat removes
the chat copy at once, but the description stays until the report expires. Removing a member
deletes that member's reports at once. Daily usage counts do not expire.
The owner can read a linked automation result for their own reports.
For a saved automation post in Main, the owner reader returns the exact
`mainPost` from Main's delivery ledger. It does not need the run chat.
For other members, the response includes the transcript only if the member
attached the chat. It stops at the saved attachment boundary, before later messages.
Member automation results, tool arguments, and tool results are not part of telemetry.
Available telemetry includes timing, model and provider usage, and known tool
names and status. The reader filters credentials in supported formats from all
responses.
A run's `inputTokens` is the sum over every model call in the turn, so a
tool-heavy turn can exceed the chosen context size. Runs also carry
`contextTokens`, the prompt size of the turn's last model call, which is the
number to compare with the context size. It is `null` for turns without a completed reply and
runs recorded before this field.
Runs also carry three values derived from the stored turn landmarks. `worker`
says how a native Send got its worker: `claimed` (a ready warm worker),
`joined` (a warm-up still in progress), `cold:<miss reason>`, `cold:NoLookup`
when the turn opened its own worker without a warm lookup (automation and
Research runs, and Sends that cannot use a spare), or `none` when the turn opened
no native worker. `queueWaitMs` runs from the worker lookup, or from the prompt
being ready when there was no lookup, until the claimed or newly started worker
was ready. `deliveryMs` runs from the last reply text until the `done` event
reached the client, or for a background run until the run produced `done`; it
covers the journal commit and session close. Each is `null` when its landmarks are missing.

New native turns also retain bounded `toolCalls` evidence on the run. Each
call records its tool and operation, outcome, elapsed time, and measured
argument and result byte counts when the worker reports them. The report-reader
grant returns these receipts only for the grant owner's own runs. An interrupted
call has no assumed result. Fetch evidence can include the HTTP status and a
fixed outcome such as `javascript_shell`, not the result text, requested URL,
resolved URL, or SDK citations.
Native failure receipts distinguish SDK failures from host tool failures. They
retain a fixed error class and reason, not exception text. Validation can also
identify a declared field without retaining its value. A failed tool result
can be recorded as `error_result` even when its summary is empty and its HTTP
status is 200. HTTP 401 is recorded as `permission_denied`; other HTTP failures
can be `http_error`.
When the Messages reader reports invalid arguments, Health names the validation
failure instead of grouping it with other tool errors.
Host Research failures keep a fixed `researchFailureCode` for known ledger
refusals and storage errors. The receipt omits topic IDs, paths, and SQL text.
For the owner's own runs, Health groups Research and publication refusals by
their recorded codes instead of the generic exception reason.
Older workers do not provide argument and result sizes for SDK tools. Deploy
the accepting host before workers that emit new evidence fields.
`truncated` indicates that the turn exceeded the retained call limit. This
evidence does not contain raw arguments or results and expires with existing
chat evidence. Research `due`, `list`, and `lookup` calls record their requested
page limit and returned topic count when available. They do not record topic
IDs, queries, or result order.
Gmail search receipts count returned thread previews. Gmail thread and
Messages page receipts count the messages actually returned, not a provider
total. Unavailable reads have no returned count.
An oversized native Research list returns a shorter page that fits the worker
reply limit. Continue with `nextCursor` even when the page has fewer rows than
requested.
An oversized Research lookup returns the same ranked topic IDs and
titles with `compact: true`. Titles can be shortened. Use `lookup` with a topic `id` for full details.

Use `--run-id RUN_ID` for one chat, automation, or Research turn, or
`--chat-id CHAT_ID` for a chat's telemetry. Use `--from START_MS
--to END_MS` for a time window, with inclusive start and exclusive end in Unix
milliseconds. You can combine both filters. The matching API is
`GET /api/protected/v1/report-reader/telemetry` with `runId`, `chatId`, `from`, `to`, and
`cursor` query parameters. Only the owner gets retained tool arguments and
results for their own chats. Time-window queries find chats through retained
turn rows. The reader cannot recover expired or unrecorded evidence. Provider
request bodies are not retained in these rows. Detailed runtime timings,
worker diagnostics, and aggregate route decisions in process logs do not have
an exact chat or run link, so the reader does not return them. For a failed
native workspace start, the saved turn can include `workerFailure`. This field
reports the operation, refusal reason, and fixed error class. It includes an exit
code only when the worker reports it. The member sees a retry message, not these
fields or the worker's error text.
Native Research tool traces retain the action, topic ID, revision, and check
count when available. Refusals retain a safe message. The trace does not retain
observations, notes, fetch steps, or source content from the tool call.
The native Research tool lists its input fields in the SDK catalog. The host
still validates each action separately and names missing or invalid fields.
If the SDK rejects a call before dispatch, the receipt records the recognized
SDK reason and, for missing input, a field from the declared tool schema.
The receipt distinguishes an empty SDK argument object from JSON that the SDK
cleared. It records the model finish reason when the response ID matches.
For malformed JSON, it counts the bytes of the arguments shown in the SDK
diagnostic. It does not retain the text or parser message.
When a Research call arrives empty or the SDK clears malformed arguments, the
worker tells the model that no change was made and how to retry in the same turn.
The worker does not retry a write on its own.
Owner-only tool receipts include `hostFailureDetail` for Research input
validation, recognized Research or `sessions_send` refusals (including
Main posts during a quiet run or with no useful finding), fixed
`sessions_history` input errors, and scratch input or write exceptions.
An oversized Research note reports the affected field, its character count,
and the limit to the model and in Health. It does not include the note itself.
Scratch receipts retain known worker refusal codes,
operation names, or timeout phases. The detail does not copy topic IDs,
argument values, or arbitrary exception messages.
The owner's exact Health receipt records `postFailureCode` for refused
`sessions_send` posts. Known validation, authority, and publication conflicts
keep a bounded code and do not retain the post text or destination. An
unexpected failure records `post_outcome_unconfirmed`; it is not evidence that
the write is safe to repeat. If the SDK rejects an invocation before the host
sees its mode, the receipt retains the SDK's validation reason instead.
If recovery finishes with notification work pending, the run records a delivery
failure that distinguishes a missing decision, an unstaged Main post, and a
Main post whose outcome was not confirmed. Do not retry an unconfirmed post.
Native SDK `web_fetch` and Playwright failures show a fixed reason in Health's
Tools list and failure groups. Fetch reasons include DNS, TLS, timeout,
HTTP status, permission denial, blocked addresses, redirect limits, and size
limits. When the SDK does not identify a fetch cause, Health distinguishes an
opaque error from a failure with no reported error. Browser reasons distinguish
Playwright backend timeouts, MCP request timeouts and closed connections,
navigation timeouts, page crashes, and network errors. New browser and fetch
receipts keep bounded diagnostic fields, never raw SDK errors, requested URLs,
page content, or response bodies.
When the SDK cannot find a shell session for `read_bash`, the
receipt records `shell_session_gone` without retaining the shell ID or error text.
For `bash`, a nonzero exit records `shell_nonzero_exit` if no more specific reason is known.
When `view` or `grep` reports a missing path, the receipt records
`path_not_found` without retaining the path.
Other `view` refusals record `result_too_large` for oversized files or
directory listings and `invalid_arguments` for a missing path or an
out-of-range `view_range`.
MCP tool refusals that identify an invalid or out-of-range input record
`invalid_arguments` without copying the provider's error text into telemetry.
This includes leading provider codes such as `ERROR_DATE_RANGE_TOO_WIDE`.
Recognized quota and rate-limit refusals from the tool record `rate_limited`.
An MCP transport HTTP 429 records `http_error` with status `429`.
If a model request fails without a specific error code, its owner diagnostic
keeps a recognized SDK category, such as `query`. The category does not change
retry or fallback behavior.
When a Sparky response starts and its body read then fails at the transport,
Alcove records a disconnect separately from an idle timeout or worker failure.
A private worker disconnect stays a worker failure in both the model attempt
and the turn, even if the host cannot confirm workspace cleanup afterward.
The owner's exact Health receipt keeps a separate fixed worker cleanup reason
without replacing the original turn failure or retaining cleanup error text.
If a native send and its cleanup both fail, the receipt keeps the original SDK
failure code when it is on the allowlist, such as `EIO` for disk I/O.
Time-window queries omit member rows whose chat link was removed.

The human owner can read `/api/protected/v1/admin/health`. An authenticated
owner test grant can use this same GET route with `X-Grogu-Owner-Storage: owner`
for summaries and request details. The isolated test profile is denied, and
this Health permission does not authorize admin mutations. The owner-bound
report-reader grant uses `/api/protected/v1/report-reader/health`.
The overview reads the last 24 hours of traces from `telemetry.sqlite`.
Set `from` and `to` in Unix milliseconds for a window of up to seven days.
The start is included and the end is excluded. `historyStartsAtMs` marks
the oldest retained run, not a promise of complete coverage.
`apiResponses` summarizes HTTP and app failures from the same SQLite snapshot.
Its counts include coalesced occurrences, not just rows.
Health records HTTP refusal codes from the fixed list in `api-response-outcomes.ts`.
An unlisted code appears as `http_status`, not as raw error text.
Health groups model account refusals by cause and gives each cause a plain
label. The app still receives `401 model_account_reconnect_required`.
`sparkyHealth` reflects current inference health, not the time window.

Use `/admin/health/breakdown?modelKey=` or `?area=` for hourly counts and
causes. Each run counts once, under its initial model and current outcome.
Failed model attempts and tool calls in a completed run have separate counts.
Model request totals use host attempt summaries, not duplicate guest observations.
`warmWorkers` counts warm worker outcomes recorded by the turn timer.
Missing measurements stay unknown.

Use `/admin/health/runs` with exactly one of `causeKey` and `recoveredCauseKey`
for a page of runs, newest first. Keep the same filters and window when you pass
`nextCursor` back as `cursor`. Use `/admin/health/runs/{runId}` for one run and its
recorded events and spans. Set `requestId` on `/admin/health` to look up a client
alias. Reused aliases return `409` when several admitted runs match.
The operator can use `--request` for the alias or `--run-id` for the exact run.

Each tool call, model attempt and model request is written when it ends, while
its turn still runs, so a running run's detail already shows them.
`lastActivityAtMs` is the newest recorded event time, or `null`. The turn end
adds only calls that were not written yet. A chat that a host stop left
`running` closes as interrupted with cause `lifecycle:host_stopped` at the next
host start.

Health does not use legacy usage or report rows to fill missing traces.
If a trace is missing, a run lookup returns `404`. The route cannot tell if an
unknown trace expired. Saved reports and `/report-reader/telemetry` keep their
existing evidence and access rules. The trace response does not return chat text,
tool arguments, private targets, or account IDs. A saved automation result stays
complete if delivery fails. Look for an `automation.delivery` event on that run.

New failed or degraded turns can include `diagnostics`: the failure phase and
reason, a plain error summary, elapsed time, and the model attempts in order.
An unexpected native send error after output starts is reported as a stream
failure on both the failed attempt and the terminal diagnostic.
The turn stream and own automation run history use the same shape. These summaries
are built from structured events, not tool inputs, tool results, or exception text.
Chat owners can retrieve the latest 50 retained diagnostics at
`GET /api/protected/v1/chats/:chatId/turn-diagnostics` without slowing chat opens.
Owned chat reads include a
`latestTurnIssue` field next to `chat`. An issue contains its `runId` and
`failed` or `degraded` outcome, even if no reply was saved. A new turn hides the
previous issue while it runs. A healthy turn clears the field to `null` before
the stream sends `done`. Stopping a turn does not replace the last outcome.
Match details by `runId`, not by message or list position.
If detailed turn telemetry fails validation, Usage still counts the turn.
The host logs the bounded rejection reason instead of the rejected values.
If storage cannot accept a diagnostic, the host logs the run ID, phase,
reason, and observed timing or HTTP status after confirming member authority. It sends
the owner a rate-limited notification without chat or member details.
Owner turn telemetry can include a short `errorDiagnostic`. A private worker
refusal records the fixed reason and, for a bound worker reply, the control
operation. Native Copilot diagnostics contain the exception name and message,
plus the provider status and code when available. The worker masks credentials
before sending the Copilot diagnostic.
For an unexpected error during native send, the owner record includes the
error class, status when available, last decoded event and registered tool, and safe
code locations. It omits arbitrary exception text and full stack paths.
Native tool dispatch has no cumulative call limit. It reports an unavailable
tool or a repeated call ID separately. Repeated calls do not run again.
The diagnostic is only included for the owner's own chats in this reader. It
does not appear in member-facing error messages. It follows the existing
telemetry retention and is cleared when chat evidence is removed.

Deploy the host parser before the worker that sends these diagnostics. Repair
forward with a parser that can still clear the diagnostic on deletion and expiry.

Use `--resolve REPORT_ID` to mark a report as reviewed. The same grant permits
`PATCH /api/protected/v1/report-reader/reports/:id` with `{"status":"reviewed"}`
or `{"status":"open"}` to reopen it. The request requires the exact service
`Origin` and returns only the report ID and status. The reader can update
reports it can read, including reports on the owner's Main.
The listener records `protected_report_submission` with the time, phase,
reason, and HTTP status. Failed submissions include the internal member,
chat, and reply or post IDs where available. It does not log report text.
On an HTTP error, the command prints the method, API path, and status.

The grant cannot change report content or open an arbitrary member chat. It can read
the owner's private chats, such as chats with Messages or Gmail content.
Keep command output private. The API allows 30 requests per minute and logs
outcomes without the token or transcript.

To revoke access, stop the listener, run `report-reader revoke`, then restart
the listener. Issuing another grant replaces the old token.

The app asks for consent before it submits a report. It sends
`POST /api/protected/v1/reports` with `submissionId` and optional `description`.
For a saved reply, it also sends `chatId` and `responseId`. For a failed Send,
it sends `requestId` instead of `responseId` and includes `chatId` if known.
Repeating the same submission returns the first receipt. A second report on
the same target returns `already_reported`.

The server attaches the full saved chat as it was at submission time. This
includes reports on Main automation alerts, which also keep the exact
automation and run IDs. A report does not include later messages.
Existing reports stay readable and keep their original evidence.

The server looks for a Send only in the member's own records. A request ID from
another member and an unknown request ID both return no server facts. A member
can report a first Send even if the server did not save the chat. The report
chat route returns `no_chat` in that case. If the server cannot read the saved
chat, it accepts a report on the Send without attaching the chat. The report
chat route returns `not_retained`. If the server records the outcome later,
it saves the outcome with the report. Storage limits
still apply. A member can file up to 30 request reports in an hour.

A request report can include an app failure code. The allowed codes are
`network_error`, `timeout`, and `http_error`. Only `http_error` includes an
HTTP status. If the server has no saved result, the report says the app
reported the failure. A server result takes precedence, even if it arrives
after the report.

Report responses hold their exact chat targets at the runtime and public entry
until delivery finishes or is canceled.

### Member telemetry access

The System telemetry tool `admin_telemetry_sql` exposes a read-only
`telemetry_catalog`: query it for table, column, and event fact names. To see
what HTTP and app failures happened in the last hour and why:

```sql
SELECT kind, reason, SUM(count) AS occurrences
FROM failures
WHERE at_ms >= unixepoch('now', '-1 hour') * 1000
GROUP BY kind, reason
ORDER BY occurrences DESC;
```

Group HTTP failures by `route` to see which endpoint refused a request.
The route stores a fixed template, such as `/api/protected/v1/chat-activity`
or `/api/protected/v1/admin/access-invites/:invite`. It never stores an invite
ID or a query string. `/:unmatched` means that no template matched the route.

Read details with `json_extract(facts_json, '<path>')`. Use `$.field` for a
rejected HTTP input and `$.schema_path` for an app schema path. Use `$.file`,
`$.line`, and `$.column` for a crash location. Group by all three location
values to find repeated crashes at the same place.

For model account reconnects, group by `reason` and `test_traffic`. The
four reasons are `model_account_expired`, `model_account_not_connected`,
`model_account_permission_changed`, and `model_account_changed`. Older
rows use `model_account_reconnect_required` without a cause.

Find reported Send failures in `events` with `type = 'report.failure'`. The
event contains the recorded outcome, code, HTTP status, model, time, and
attempt trace ID when known. It does not contain the report text, message text,
chat ID, or member ID.

To count app Send failures in System telemetry or Health, use failures with
`kind = 'send'`. These events contain an event ID, code, optional HTTP status,
time, and app build. They contain no member, request, or chat ID and do not
link to a report. A repeat with the same event ID does not add to the count.

In **System admin → People**, the owner can give an approved member access to
the `system-admin` skill and its read-only SQL tool. The grant is off by
default. It gives the member's chat the same unfiltered telemetry query access
as the owner, not access to admin pages or routes. Automations and background
Research runs do not get the tool.

The grant is checked on every query. Turning it off blocks the next call even
in an ongoing reply. Removing the member clears the grant. The owner keeps
access in ordinary chats without a grant.

`GET /api/protected/v1/admin/people` includes `telemetryAccess` for eligible
members and omits it for the owner and ineligible rows.
`PUT /api/protected/v1/admin/people/{id}/telemetry-access` takes
`{"enabled": true}` or `{"enabled": false}` and returns `{"telemetryAccess": …}`.
Only the owner can use either route; the PUT returns `404` for an ineligible
or missing member.
