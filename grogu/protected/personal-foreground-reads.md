---
summary: "Find Calendar, Messages, and Gmail read contracts."
doc-schema-version: 1
read_when:
  - "Find Calendar, Messages, and Gmail read contracts."
title: "Personal foreground reads"
---

# Personal foreground reads

[Protected runtime index](README.md)

### Exact-operation approval (synthetic only)

An explicitly opted-in `foregroundApproval: "synthetic"` source can exercise
this contract with synthetic Calendar or Seaglass data. Status-only sources
and Gmail cannot enable the route. An admitted member sees
`capabilities.personalConnectionReadApproval: true` on
`GET /api/protected/v1/me` only for that member's available synthetic source.
This capability does not mean a given run or tool is eligible.
Only the injected fixture supplies the operation in this slice. Status and turn
events do not advertise tools or arguments. Do not infer operations from model
text or expose a general-purpose tool editor; a member-facing action needs its
own typed, reviewed operation source.

1. Use the `runId` from the originating turn stream's `start` event. While
   that stream is open, send
   `POST /api/protected/v1/chats/:chatId/runs/:runId/private-connection-read`
   with `{ connectionId, tool, arguments }`. The `201` JSON response is
   `{ id, expiresAt, provider, operation: { connectionId, tool, arguments } }`.
   `expiresAt` is Unix milliseconds, at most 60 seconds from preparation.
   Present the returned operation, not a local draft or provider-supplied text.
2. Send `POST` to the same URL with `/approval` appended and the closed body
   `{ id, decision: "allow_once" | "deny" }`. A denial returns `204`; an allowed
   read returns up to 32 KiB as `200 text/plain`. Both responses are no-store.
   Do not send arguments again or retry an answer. An unavailable source or a
   non-owning run is `404`; invalid bodies are `400`; an unavailable, expired
   or consumed operation is denied without leaking provider details.

Both requests need the current `x-grogu-profile`
header, and the same human sign-in session that started the active turn.
The broker holds one immutable operation in memory per run. It consumes the
answer before awaiting revalidation and rechecks authority before dispatch
and release. Logout, cancellation, disconnect, connector revocation, or a
deadline blocks release, but cannot undo work a provider already accepted.
No provider result or provider form enters the approval, chat, model input,
storage, sharing, notifications, or logs.

Alcove must pair against the exact built protocol archive and isolated
HTTP fixture before enabling a private approval UI. To capture the actual
responses, set `OPENCLAW_PERSONAL_APPROVAL_CAPTURE_FILE` to a new absolute
file path and run:

```sh
bash grogu/protected/test-http-isolated.sh --file revocation-http.test.ts \
  --test-name-pattern='removal denies and interrupts the person.*legacy store'
```

The synthetic contract does not authorize any Google operation. A Gmail
integration must bind the account credential and live authority to the exact
operation, preserve Google's
original `McpElicitationHandler` choices and continuation state, and revalidate
before resumption and result release. Synthetic answers cannot substitute for
a Google form. Scheduled operations require separate grant admission and
revocation; they must never reuse this foreground approval.

### Standalone Calendar event list

The protected HTTP fixture can inject `syntheticForegroundCalendarList` for one
owner. The source supplies one to eight reviewed pairs of display labels and
already selected native calendar IDs. It must not enumerate calendars. Duplicate
IDs, labels that match after case and Unicode normalization, and labels that
contain a selected native ID are rejected. The installed runtime does not supply
this source or register a connector or model tool.

On `GET /api/protected/v1/me`, the flag `capabilities.foregroundCalendarList` is `true`
only for the signed-in human owner with a matching, unrevoked source. A host
source also needs a current verified observation. Without a source, the flag
is absent and the routes return `404` to otherwise authorized requests. The
separate chat approval capability does not enable these routes.

With the exact `x-grogu-profile` header, send
`GET /api/protected/v1/personal-connections/calendar-events/choices`. The no-store
response is `{ expiresAt, choices: [{ choiceId, label }] }`. The random choice
IDs work only for that login and source instance, for up to two minutes.
The source keeps at most eight login lists and drops the oldest if it needs room.
Fetch choices again if a choice is no longer available.

With the same login, headers, and configured `Origin`, send
`POST /api/protected/v1/personal-connections/calendar-events` with
`{ choiceId, start, end, limit }`. The window must be positive and no longer than
31 days. The limit is required (1–100). The no-store `201` disclosure is
`{ id, expiresAt, operation: { kind: "calendar_events", calendarLabel, start, end, limit } }`.
Present the returned label, dates, and limit before asking for approval.
Only the broker receives the native ID for the selected calendar. The request
does not accept a native ID or label. Only one action can be pending or in flight.

The same human sign-in session sends `POST` to the route with `/approval`
appended, using the existing `{ id, decision }` answer. Denial returns `204`;
approval returns a no-store `200 text/plain` reply of at most 32 KiB. A
`DELETE` against the route with `/:id` appended cancels pending or in-flight work.
Approval is single-use and expires after 60 seconds. Logout, member revocation,
connector revocation, shutdown, answer disconnect, and deadlines prevent dispatch
or release as applicable; cancellation cannot undo an already dispatched read.
Neither approval nor result is saved to a conversation or persisted by this action.

The approval body contains JSON text with `events` and `truncated`. Each event
contains `title`, `start`, `end`, and `isAllDay`. All-day events also contain
`startDate`, `endDateExclusive`, and `timeZone`. The dates must match the event
timestamps in that time zone. An empty result has no events and
`truncated: false`. A truncated result contains exactly the approved limit.

The broker reads one Calendar MCP text item of at most 32 KiB. It checks every
row against the selected calendar ID and date window, then copies only the
fields listed above. Events that cross a window boundary can still overlap it.
Malformed, oversized, or mismatched results return `403 read_unavailable`
without any event data. The fixture uses synthetic native-shaped replies only.
This result handling does not connect or enable the native Calendar provider.

The host registration supplies `localForegroundCalendarList`, which uses the same
approval and result handling. The ordinary release launcher does not set it.
The host registers the connector for the exact owner and login. The runtime
sends a fresh grant generation and the approval ID only after the owner allows
the read. The helper uses that approval ID as its run ID.

The operator must prevent reuse of a grant across runtime restarts.
Retirement uses the original binding, even if admission fails or returns a
different binding. If retirement is uncertain, the application withholds the
result and blocks new launches. See
[owner-only host registration](personal-reader-control.md#owner-only-host-registration-off-by-default)
for the host contract. This option does not install a launcher or pair a live provider.

The isolated HTTP fixture exercises this option from Calendar choices through
approval and loopback mTLS to a fake stdio provider. It checks that only the
approving login gets the ID-free result after helper retirement, and that
canceling pending admission prevents a late launch. Run it with
`test-http-isolated.sh --file local-connection-rpc.test.ts --test-name-pattern='^foreground Calendar admits one exact approved action'`
using the [isolated verification prerequisites](isolated-verification.md#isolated-verification). This
does not qualify an installed connection or native provider.

For paired synthetic fixtures, set `OPENCLAW_FOREGROUND_CALENDAR_CAPTURE_FILE` to
a new absolute file path and run:

```sh
bash grogu/protected/test-http-isolated.sh --file revocation-http.test.ts \
  --test-name-pattern='standalone foreground Calendar read'
```

### Standalone recent Messages read (source only)

The installed runtime does not register a source for this read. With a fixture
source, only the admitted human owner receives
`capabilities.foregroundRecentMessages: true` on `/me`. If eligibility
fails, the flag is absent and the routes return `404`.

With the configured `Origin` and the matching `x-grogu-profile`, send
`POST /api/protected/v1/personal-connections/recent-messages` with
`{ sinceTs, beforeTs, limit }`. Specify both endpoints as whole Unix seconds.
The inclusive window must be positive and no longer than 24 hours. The limit
is an integer from 1 to 10. The no-store `201` response contains
`{ id, expiresAt, operation: { kind: "recent_messages", sinceTs, beforeTs, limit } }`.
Show the operation, window, and limit before asking for approval.

Use the same login to send `{ id, decision }` to `POST .../recent-messages/approval`.
Denial returns `204`. Approval expires after 60 seconds and works once.
`DELETE .../recent-messages/:id` cancels a read. Logout, revocation, shutdown,
and disconnecting the answer request can prevent dispatch or release.

The broker dispatches `search_messages` with no query, the window as ISO `since` and
`until`, the limit, and `include_text: false`.
The no-store `200 text/plain` response contains JSON with only
`{ messages: [{ ts, isFromMe }], hasMore }`. It omits text, identifiers,
addresses, attachment data, and native paging state. Malformed or out-of-scope
replies return `403 read_unavailable` with no message data. The action does not
send the data to a chat, a model, storage, or notifications.

The opt-in `localForegroundRecentMessages` source uses the same operator
admission and retirement as foreground Calendar. It is bound to the exact
human login, connector generation, and approval ID. For the standalone Settings
read, only explicit approval can start the helper. Only confirmed retirement
can release the metadata. The installed entry point does not supply this source. Do not configure it
together with `syntheticForegroundRecentMessages`.

The local source's operator can also supply a read-only `observeStatus`
callback. It must report the current state for the exact profile, login,
connection, and generation without starting the helper. The operator must
signal revocation through the source's revocation signal. For this composed
source, status v1 and v2 report a connected row only for a matching, current
observation. The server requires that observation again to prepare, dispatch,
and release a read. Without this callback, the existing independent injection
behavior is unchanged.

The loopback fixture uses an admitted fake shaped from the
[pinned Messages-only source](https://github.com/Bokanovskii/seaglass/blob/ce4d6c4ea972239744508a0c89d4a91f403109c2/seaglass/mcp_server.py#L355-L408).
It does not start Seaglass, open Messages, or enable provider access.

```sh
bash grogu/protected/test-http-isolated.sh --file revocation-http.test.ts \
  --test-name-pattern='standalone foreground recent Messages'
```

The local Messages HTTP cases share the Calendar loopback mTLS and fake stdio
fixture. These cases do not qualify a live provider or installed pairing.

```sh
bash grogu/protected/test-http-isolated.sh --file local-connection-rpc.test.ts \
  --test-name-pattern='^foreground Calendar admits one exact approved action'
```

### Standalone reviewed Messages conversation (source only)

The installed runtime does not register this source. The trusted host binding
supplies one reviewed label and native chat ID for one connection, owner,
login, and source generation. Replacing the source invalidates its choices.
The isolated HTTP fixture uses a synthetic process, not Messages.

Only the bound human login receives
`capabilities.foregroundMessagesConversation: true` on `/me`.
With the required `Origin` and `x-grogu-profile`, use
`GET /api/protected/v1/personal-connections/messages-conversation/choices`.
It returns one label and an opaque `choiceId` that expires after two minutes.
Send only `{ choiceId }` to `POST .../messages-conversation`. The proposal
discloses the reviewed label and a fixed limit of 10, not the native ID.
Send `{ id, decision }` to `POST .../messages-conversation/approval` from the
same login. Consent applies once and expires no later than the choice.
`DELETE .../messages-conversation/:id` cancels a pending or active read.

[Pinned Seaglass](https://github.com/Bokanovskii/seaglass/blob/ce4d6c4ea972239744508a0c89d4a91f403109c2/seaglass/mcp_server.py#L756-L775)
has no metadata-only option for `get_conversation`.
Its [native query](https://github.com/Bokanovskii/seaglass/blob/ce4d6c4ea972239744508a0c89d4a91f403109c2/seaglass/imessage/conversation.py#L126-L163)
reads bodies and sender handles. The sealed dispatcher removes them before
writing its reply. The protected broker checks the exact chat ID and releases
only timestamps and direction in the no-store response. It does not release bodies, handles,
identifiers, or attachments. Seaglass does not return a continuation field.
Invalid replies and loss of authority prevent release.

The isolated HTTP fixture exercises this route with the fixed host control
substituted and the one-shot adapter running a synthetic executable. It does
not start Seaglass or access real Messages.

### Gmail in owner chats and automations

The owner's Gmail connection is read-only. Without a query, `gmail_search_threads`
returns up to 10 inbox previews from the last seven days. A Gmail query searches
outside the inbox unless it includes `in:inbox`. Each page includes sender, date,
subject, snippet, and thread ID when available. Pass `nextPageToken` back as
`pageToken` with the same query to continue. For a personal delivery or tracking
question, search Gmail for the relevant message even if the request does not
mention email. `gmail_read_thread` takes a thread ID and returns plain text for
up to five messages, with at most 4 KiB per body and 6 KiB
across the thread. The result flags truncation and excludes HTML and attachments.
These tools are available without tool search. Each Gmail call starts its own
bounded read rather than spending that time while the model is thinking. The
grant stays on the host, which rechecks the grant and run before releasing each result.

In an interactive owner chat, `alcove-reports --chat-id` can return a
`gmail-proof:` turn diagnostic. It counts the sender, subject, and date fields
present in the delivered search result. Compare `firstThreadRef` and
`readThreadRef` from the same chat to make sure the read used the first result.
These references are only comparable until the runtime restarts. The diagnostic
does not store Gmail IDs or email content and does not appear in member replies.

### Standalone Gmail search

The installed protected release uses the owner's admitted Google grant with
the hosted Gmail MCP endpoint. It never uses the synthetic fixture source.
`/me` advertises `capabilities.foregroundGmailSearch: true` only for
the verified human owner of the live source. Without eligibility,
the flag is absent and the routes return `404` to otherwise authorized requests.
Require a connected Gmail row before showing the search control.
Use the input and frame validators from
`@openclaw/gateway-protocol/protected`.

With the exact configured `Origin`, human owner login, and `x-grogu-profile`,
send `POST /api/protected/v1/personal-connections/gmail-search` with
`{ query, limit }`. The query is required and has at most 256 characters.
The limit is an integer from 1 to 10. The request accepts no account, tool,
or pagination fields. There is one action slot for the source.

Keep the original no-store response stream open. It carries one JSON object per
line. Gmail reads are always auto-approved: when Google asks for per-read
approval, the adapter in `gmail-mcp.ts` answers `ALLOW_ONCE` itself and replays
the call. The stream never carries an approval prompt, and there is no answer
or cancel route; close the stream to cancel. Disconnecting the original stream, logout, revocation, shutdown, or the
deadline ends the action. The deadline is at most 60 seconds after the start.

The terminal object has `kind: "result"` and `threads` with only `subject`
(up to 256 characters) and `messageCount`. Missing values are `null`. Before release, the server revalidates the login and
makes sure that the same Gmail grant is still current.
A failed action returns `kind: "unavailable"` without mail. The adapter keeps the opaque continuation
private. The result is not persisted or sent to a conversation or model.
This fixture does not test real Google access or consent.

The protected runtime writes a bounded `protected-gmail-read` JSON line with
`surface: "settings"` to stderr when the start POST is refused or the stream
ends. Owner chat and automation inbox reads write the same line with
`surface: "main"`; a failed main read also returns a plain reason built from
these fixed fields (for example the HTTP status and Google reason) to the model
instead of a generic error. It records
the furthest stage reached (`received` before authorization), the latest
provider call (`initial-tool-call` or `approval-replay`), its observed HTTP
class and parse outcome, and any server-side deadline that ended the attempt.
A successful HTTP response can still contain a provider error (`provider-error`),
result data in the wrong format (`schema-mismatch`), or an invalid RPC reply
(`invalid-reply`). A response body that fails while Alcove reads it records
`body-read-failed`. These codes do not include response content.
An unsupported approval request records `invalid-approval`. An `authority-*`
code identifies the local access check that stopped the read. The codes separate
cancellation, login checks, grant reads, grant changes, grant fences, and expired
credentials. A grant fence makes sure that the approved grant is still current.
The adapter records the response, approval, or synchronous check if its caller
did not identify the cause. The older `authorization-lost` code does not name a
check. Other transport failures after successful HTTP headers record
`transport-failed`.
A failed Main read includes the turn's `runId`. When a recognized network error
stops the fetch before headers, the record includes `providerTransport: "network"`.
For HTTP 400–599 it also records the exact status, known Google error status
and reason, known JSON-RPC error code, and fixed categories for fields in
Google `BadRequest` details. Missing, unknown, or unreadable values become `other`.
The optional JSON read is capped at 8 KiB and 100 ms. It never records raw
field paths, descriptions, messages, or metadata. `access-token-available`
does not mean a new token exchange. The line never includes user identifiers,
request or provider content, or credentials. Cancel requests do not emit their
own line.
Each listener allows at most 24 refused lines per minute. Admitted searches
use the existing owner-only action slot and each emit one line. The diagnostic
does not affect read behavior.

Run the isolated boundary fixture with:

```sh
bash grogu/protected/test-http-isolated.sh --file revocation-http.test.ts \
  --test-name-pattern='standalone foreground Gmail search'
```

For a client fixture, set `OPENCLAW_FOREGROUND_GMAIL_CAPTURE_FILE` to a new
absolute output path. The test captures the projected `/me` flag, synthetic
inputs, actual NDJSON, and selected response headers without login or provider data.
