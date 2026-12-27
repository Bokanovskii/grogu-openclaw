# Protected Alcove runtime

The Alcove API listens on loopback. It is not a Gateway or an administrator
endpoint. Run it under the dedicated unprivileged `groguProtected` account,
with a private `HOME` and state directory. Forward the hostname's traffic to
loopback port 19789. Cloudflare Access protects the private app and API; Cloudflare
owns `/cdn-cgi/access/*`. When the approved public policy is activated, only
`/request-access` and its necessary descendants bypass Access. The listener serves
the public entry and its assets separately from the private app shell. Public
assets are content-hashed `js`, `css`, `woff2`, or `png` files under
`/request-access/assets/`, such as a favicon that browsers fetch without cookies.
Content-hashed assets under `/assets/` and `/request-access/assets/` use
`Cache-Control: public, max-age=31536000, immutable`, so browsers and the
Cloudflare edge keep them; Access still checks each request before the edge
cache answers. The app shells, `sw.js`, the manifest, icons, and 404s stay
`no-store`.

For the public request route, the loopback listener uses a single valid
`CF-Connecting-IP` value for rate limiting only. Cloudflare Tunnel supplies
this header for external traffic. A local process or a same-zone Worker can
spoof it, so it is not authorization. Missing or invalid values share a
conservative limit. Global submission and stored-request limits also apply.

The owner can see when each person last made an admitted app request. Automatic
app refreshes also count as activity. The timestamp remains with the admission
record and contains no message or file content.

## Chat fallback and server model accounts

`GET /api/protected/v1/model-health` returns `{models: [{provider, id}]}` for
signed-in members. It lists only server models offered in chat. A model is
flagged after at least three recorded turns in 15 minutes with a majority
affected by provider availability or rate limits. Sparky uses the same cached
health as chat fallback. Neither endpoint probes providers on demand or reveals
counts or member IDs.

`GET /api/protected/v1/model-fallback` gives signed-in members the owner setting
(`enabled`, `replacementModel`) and `sparkyHealth` (`unknown`, `up`, or `down`).
The replacement includes its display `label` when available from the catalog.
The human owner can change the setting with `PUT` on the same resource. The
replacement is a `{provider: "github-copilot", id}` from the restricted shared
Copilot inference account, not the owner's personal account. When the owner
has not set a preference, fallback is enabled with GPT-6 Luna. An explicit
owner setting, including turning fallback off, takes precedence.
The owner and the owner-test grant can fetch supported replacements with
`GET /model-fallback?catalog=1`, which returns `{models: [{provider, id, label}]}`.

The owner can also send `{defaultModel: {provider: "github-copilot", id}}` to
`PUT /model-fallback` to set the chat default for members with no saved choice.
Send `{defaultModel: null}` to return those members to Sparky. This does not
change the outage backup or automation defaults. `GET /account/model-defaults`
includes the configured `sharedChatModel` and its capabilities for signed-in
people. The shared model defaults to medium reasoning or its catalog default
if medium is unavailable. It uses the smallest context size the model offers.
Clients send that model with `account: "server"` and `accountGrantId: "owner-shared-chat"`.
This selection uses the restricted shared Copilot account with no Alcove quota
or per-member grant. Only the current owner-selected model works with this
account, and automation runs cannot use it.

Members' regular chats, including Main, use the replacement automatically when Sparky is
selected and its cached health is down. A replay-safe first Sparky request
with a full fallback still switches immediately on HTTP 5xx or a failed
fetch. Where the SDK would otherwise retry, the Sparky relay retries these
failures for about one minute. It stops retrying at the deadline, but does
not cut off a request already waiting for a response. If Sparky recovers,
the turn stays on Sparky. Otherwise the fallback continues from the same
SDK journal without repeating completed tools. A saved Copilot model takes
precedence over the default Luna continuation. HTTP 429 keeps its immediate
fallback behavior. Rate limits and server failures mark health down; auth
errors make health unknown and do not trigger fallback.

The native Sparky bridge accepts up to 14 MiB of SDK request JSON, including
the prompt and base64-encoded images. This is separate from the chat upload
limit and the bridge's 4 MiB non-streaming response limit.

If Sparky returns no final answer after all tools finish, the configured GPT-6
Luna fallback can finish the reply in the same SDK session. Luna receives the
tool results already in the session. It cannot call tools, and the service does
not submit the original message again. The service saves the reply only if the
fallback account still has permission. The saved reply identifies Luna as the
answering model, Sparky as the requested model, and `no_response` as the fallback
reason.

If Sparky's response stream disconnects mid-response, the relay ends that
response as a disconnect instead of failing the turn. When no visible answer was
streamed and no tool or script is unsettled, Luna continues in the same SDK
session the same way, with `stream_disconnected` as the fallback reason and the
summary "Sparky's connection dropped mid-response; continued on GPT-6 Luna."
Otherwise the turn fails with the `stream_disconnected` provider reason.

If a native Copilot turn returns no final answer after all tools finish, it
gets one chance to finish the saved turn. This covers chats, Main, side chats,
and automations. It uses the same model and account, with tools disabled.
The original work does not run again.

If Sparky already streamed provisional text, `answer-reset` precedes the first
Luna delta. This event clears only the answer text. It leaves reasoning, tool
activity, and widgets in place.

Standard chat requests provide health evidence for two minutes. If that window
has no evidence, the service tries one authenticated inference heartbeat every
two minutes when no chat turn is active and spare worker capacity is available.
A new chat turn cancels the probe. The probe uses a disposable SDK session and
the same system prompt builder as a new chat. It sends no member data and does
not execute tools. The two-minute
interval limits idle traffic and gives the provider a chance to reuse cached
prompt tokens. Recovery from a recent failure takes two fresh successes. If no
fresh evidence arrives for three minutes, the service reports unknown.

For heartbeat evidence, filter the operator's `startup-log` output for
`protected.sparky-heartbeat`. Each record shows the phase, result, HTTP status
when known, timings, and a fixed error label. It does not show prompts or
credentials. A successful heartbeat can also show provider-reported cache reads.

The owner-test login uses the same chat
fallback as an ordinary owner login, but cannot change the platform setting.
Scheduled automations, Research, and development identities do not use chat
fallback. The final `done` event and the saved assistant message include
`modelFallback` with `requestedModel`, `effectiveModel`, and
`reason: "sparky_unavailable"` when the replacement answered.
`effectiveModel.label` preserves the catalog name from that reply.

GitHub Copilot accounts can use encrypted server storage with explicit member consent.
The permission belongs to one member and provider, not to an automation.
Host administrators can access server-held credentials.
Device-only and visit-only credentials stay separate and are not copied to the server.

The `/me` response reports `capabilities.modelAccounts`.
`GET /model-accounts` returns connection and permission status without credentials.
Statuses are `not-connected`, `not-permitted`, `ready`, or `reconnect-required`.
`POST /model-accounts/github-copilot/connect` requires
`{"storage":"server","consent":true,"allowUse":true}` and starts the existing device flow.
Poll with `GET /model-accounts/github-copilot/connect/:id` or cancel with `DELETE` on the same route.
Successful polling stores the credential through the canonical member account owner.
It returns account status, never the credential.
`DELETE /model-accounts/github-copilot` revokes the current permission link.

A member can instead paste a fine-grained GitHub personal access token with the
Copilot Requests permission. `/me` reports
`capabilities.modelAccounts.tokens`, and `PUT /model-accounts/github-copilot/token`
accepts `{"token":"github_pat_..."}`. The server checks
`api.github.com/copilot_internal/user` (Copilot access and the
`github-authentication-token-expiration` header) and then the Copilot `/models`
endpoint (Copilot Requests). It stores the token as that member's server account
with its expiry, replacing any earlier one without a restart. Errors use
`model_account_token_invalid`, `model_account_token_expired`, or
`model_account_token_permission`. Account status then adds `credential`,
`expiresAt`, and `tokenLastFour`; the token itself is never returned.

Every hour the Gateway checks each approved member's pasted token. It pushes
"Grogu · Copilot token" to that member 14, 3, and 1 days before expiry and when
it expires, linking to `/settings/models/github-copilot`. The check also runs at
Gateway startup. Protected shared state records the last alert delivered for
each token, so an alert that came due while the Gateway was down is sent once,
only the most urgent one is sent, and a failed push is retried by the next
check. A token with a new expiry starts its alerts again. An expired token fails
the member's own turns with `model_account_reconnect_required`. Members using
it through a grant get `model_account_grant_unavailable` with
"<grantor>'s GitHub Copilot access expired".

Protected storage is required before account reads or writes.
Generic plaintext secret storage cannot serve these routes.

New requests select the server account with `account: "server"` and no credential.
This selector works for ordinary chat and Copilot catalog discovery.
A second signed-in client uses the same member account without provider login.
Admission freezes the source, and revocation fences later provider requests and tools.
Replies durably queued before model access is revoked can still be delivered.
New requests must check model access.
Queued delivery still checks the member's access to the destination chat.
Requests use the member's own account or an explicitly selected model grant.
They never inherit agent credentials or silently choose another member's account.
Explicit device and visit credentials keep their existing request path.

Before upgrading the protected runtime, set `ownerCopilotDelegationCredentialFile`
in `protected.json` to the absolute path of the service's private
`copilot-requests-pat` file. Use a dedicated fine-grained PAT without repository
permissions. Startup refuses a missing, unreadable, or invalid credential.
Set `ownerCopilotDelegationPrivateRepository` to a private repository that the
credential owner can read. The default is `Bokanovskii/Alcove`. Verify that the
repository is private using the owner's GitHub account before provisioning.
Startup and storage provisioning require HTTP 403 or 404 when the delegated
credential requests that repository. This does not prove the token lacks
access to every other repository.
Delegated Copilot inference uses this file, not the owner's personal account.
The protected v32 migration keeps grant IDs and limits and removes the
old account binding. An older backend cannot read the migrated database.

When `/me` reports `capabilities.chatWarm`, clients
can `POST /chat-warm` with `chatId` or `draftRequestId` and the same `provider`
and `model` fields as Send. Send this on composer focus or typing. Use the same
draft ID as the later first-turn `requestId`. Include `accountGrantId` for a
delegated server Copilot account. Server Copilot and
Sparky can warm. Sparky defaults to the configured model if the client omits it.
The draft ID is a request nonce, not a chat ID. The server assigns the chat ID,
using the member's spare if one is available, and saves the nonce with the first
message. After a lost response, use `GET /first-turns/:requestId` to recover it.
Native Sparky chats and automations use the member's own permitted server
GitHub account or the default owner delegation. Extra Copilot models require
an explicit grant. Sparky still handles inference. Public web search uses
the SDK's GitHub MCP `web_search` with that GitHub account. Isolated automations do not gain
access to member memory, Research topics, or personal connections. The
managed Research job keeps its own topic access.
If GitHub admission fails, Alcove reports the error and does not send the prompt.
Service-token test profiles cannot use the default owner delegation. Use a test
profile with an approved connection for a live Sparky proof.
The server applies the same account and grant checks as Send. The worker can
keep one draft workspace and SDK session per recently active member, plus
an exact worker for each open chat, as memory and disk permit. Under pressure,
the relay reclaims the least recently used open-chat worker first, followed by
parked sessions and then draft spares. Compatible Copilot models share a spare for the
same account and grant. For a member using their own server GitHub account,
the spare also prepares the configured Sparky relay before reporting ready.
Changing providers on that account uses the existing worker, without granting
Sparky access to the Copilot turn's authority or sharing another account's tools.
This requires matching host and worker media; older workers cannot prepare both
providers in one session.
It does not create a chat, send a provider turn, or start Playwright. Ordinary
spares do not load a transcript. Before reporting ready, a warm worker checks the
model catalog, authenticates the SDK's GitHub MCP connection, and prepares the
eager `web_search` catalog. Send binds the tools authorized for the current turn.
If the owner has both a personal Copilot connection and a configured delegation,
an empty spare warms both model catalogs in one worker. The alternate catalog
warms in a temporary SDK session with no tools. The primary session keeps its
opening credential while it prepares GitHub tools. Send still checks the
selected account and installs its credential if it differs. If the alternate
account fails or takes too long, the spare can still become ready on its
opening account.

If GitHub web search preparation exceeds eight seconds during a turn's SDK open,
the host retires that worker before sending the message. It opens the same
committed journal with GitHub web search off for that open only. The reply
diagnostics record that web search was not available. The next open tries
web search again.
The deadline applies to search preparation, not to the turn or tool calls.
`turn-timings` lists the elapsed milliseconds for each deadline that fired.
The host and guest worker releases must match. Deploy a client that accepts
the new reply notice before releasing the host and guest changes.

After member admission, `/me` or opening an eligible chat can fully prepare
an empty SDK session for the member's own Copilot account, even without a
saved chat model. A saved Sparky default uses the same account-bound warm path.
Opening a saved chat starts a separate worker for it, with its exact journal
when one exists. It does not take the draft spare. These reads neither use a
delegated account nor wait for preparation. Member warm-up also prepares the
shared chat database's reader and writer without creating a chat or transcript.
An interactive turn can start warming its newly committed journal as soon
as it saves the reply outcome, before feedback and publication work finishes.
It does not wait for the chat to reopen or displace
another chat's prepared history.
Both Send routes can claim a
compatible worker without a prior `/chat-warm`
request.

Claiming the empty session starts its replacement without waiting for the
current turn to finish. If the member uses the app before the spare expires,
the broker refills it after the expired workspace closes. Idle spares do not
renew indefinitely.

At listener startup or after a member connects their own server account, the host
can start an empty Copilot spare before that member opens a chat. The member's
current account and credential must match at Send. Main journal restores,
delegated accounts, and traced turns do not claim this startup spare.

An interactive turn with a server Copilot account reuses a confirmed host
catalog for that member and credential. The host confirms saved public accounts
at startup and warms the catalog on member focus and account connection,
independent of worker capacity or the saved chat model. Catalog age starts a
background refresh instead of delaying Send. If no confirmed snapshot is
available, Send still checks with the provider. Account and grant checks still
apply to every turn.

The private turn timing report uses a bounded trace window with content capture
disabled. The worker does not stop the SDK or wait for a trace flush. A
`boundaries` report means that no SDK phase spans were available for that turn.
The report does not infer raw first-byte time or hidden retries from first output.

Only interactive Send may claim a warm worker. A first Send that creates a
chat takes the draft spare. An existing chat takes its own worker even if it
has no committed journal. The first real turn sets the
selected provider, model, and supported reasoning and context settings in the
existing session, and binds the tools authorized for that turn.
Send uses the restored lease only for the same journal generation and worker.
If the journal changed, Send opens the current generation instead.
An acknowledged hint is not proof that the spare is ready. When Send finds a
matching preparation in progress, it waits for it instead of opening a second
workspace. This includes an exact worker queued behind cleanup of the previous
worker in its slot. Send can cancel its wait without canceling the preparation. If
preparation fails, Send can still open a session through the normal cold path.
For a warm POST that does not return 204, the private runtime log records
`[protected-chat-warm]` with the public error code, HTTP status, and elapsed
time. It includes a validated saved chat ID when available, but no request body.
Other warm hints cannot replace a spare while Send waits for it.
Focus and typing hints reuse compatible preparation in the corresponding slot.
Opening a saved chat requests its own worker. If it replaces an old
warm worker, the guest can acknowledge cleanup on the first close request as
soon as it releases that workspace. The broker still waits for that receipt
before it opens the replacement.
A refused draft refill retries after a workspace closes or the next successful
guest health probe. A slow retry also covers recovery without either signal.
An evicted saved chat waits for its next open or warm hint instead of reclaiming
another chat's worker in the background.
A compatible warm hint renews a saved chat's ready worker in place and updates
its last-used time. A draft spare with recent member activity renews before
its idle deadline; inactive spares still expire. If the guest refuses renewal,
the broker waits for old custody to settle and then prepares a replacement.
The broker refills the empty slot as soon as the guest confirms custody or
settles a refused claim. It does not reopen an exact journal that Send consumed.
Unused warm workers follow the worker's ten-minute native idle lifecycle.
Automations and Research do not create or claim them.
If a foreground open is in progress, the broker keeps the latest warm hint
per slot briefly and tries it once foreground opens settle. This does not
block Send or skip the usual authority and resource checks.
If the worker refuses warm preparation because capacity is unavailable,
the broker keeps its refill request. A confirmed workspace release, including
resident expiry, wakes the request. Send can still open a foreground workspace.
An uncertain claim stops the turn rather than
trying a second session.
After a workspace-open refusal for capacity or readiness, the broker retries
once in the background if the spare is still pending and no foreground open
is active. A successful guest health probe also wakes a pending readiness
retry. A startup spare can recover without a member hint or a workspace release.
On restart, the listener waits for eligible new-chat spares before it admits
requests or starts scheduled work. During this bounded startup window, a
transient capacity or readiness refusal can retry without discarding the spare.
The listener can start after the budget expires, so an unavailable provider
does not prevent recovery. A Send joins a matching spare that is still starting.
Fresh spares wait for a released host control slot without taking the foreground
reserve. Turn timing identifies host control pressure separately from a guest
workspace capacity refusal, even when the spare recovers before the Send.
The broker keeps new speculative preparation behind foreground worker admission.
With guest memory and warm admission, it can start after the foreground worker
accepts the start, without waiting for its SDK to open.
When the control connections are busy, foreground requests and workspace
closes wait in arrival order until a slot opens or the caller cancels.
Warm preparation does not jump ahead of queued work.
If the caller cancels after dispatch, the host ignores the reply but keeps
the slot until the native connection closes or the drain times out.
An exact saved-chat hint can cancel an incompatible unclaimed spare during
preparation. The replacement waits for confirmed workspace close, not stale SDK readiness.
A Send already waiting for its exact spare keeps priority over a different journal.
For a cold workspace, `nativeWorkspaceOpenExchangeStarted` marks entry into
the successful control exchange after local admission and cleanup. The next
mark, `nativeWorkspaceOpenDispatched`, marks the socket write. Their difference
measures local control setup, not guest workspace creation.
On a successful cold open, the guest relay reports time from job admission to
container creation, Docker create time, time from Docker start to the
container PID lookup, and time from that lookup to verified socket admission.
The private `turn-timings` report keeps those durations separate from SDK
startup and the host's readiness polling. Install the host before the guest
that emits these fields.
The private `turn-timings` report distinguishes cold fallbacks due to a missing
lease, failed preparation, a binding mismatch, or a confirmed guest refusal.
For a missing lease, it records a matching recent admission or startup failure
when one is available. Warm and cold work use the same measured workspace
footprint for memory admission. A cold open keeps prepared spares unless the
worker needs to reclaim capacity. A spare cannot send before a claim, and the
guest rejects the claim if active work conflicts. If a spare was reclaimed, Send confirms
the refusal and opens a cold workspace. Cleanup retries run outside Send.
The spare starts without retained state. Where the worker
supports resident sessions, a completed Send can keep the claimed session for
a follow-up.

With resident-capable worker media, an eligible saved reply can leave its SDK
session connected for a follow-up. An attachment-free first turn can do this
only when its saved reply directly follows the exact admitted user message;
it does not seed or write the disk SDK cache. The next Send must match the saved
transcript, account, prompt, and tool catalog. A connected Copilot session can
apply a different Copilot model, reasoning setting, or context tier before
Send. Sparky routes and disk cache receipts still require the same settings.
Idle sessions cannot run tools, do not depend on disk-cache slots, still count
against worker memory, and yield to memory pressure. The private timing report
marks confirmed reuse as `nativeResidentClaimed`. Workers without resident
support keep the existing disk-retention behavior.

The worker frees the oldest speculative warm session before it frees hot
sessions left idle by a saved reply. It frees the least recently used hot
session first.
Status reads do not renew an idle session. Capacity stays charged until cleanup
settles. A cold chat has no live workspace and takes the normal Send path.
On a capacity-admitting guest, a foreground native workspace can request
admission while a previous close is in progress. A failed close still has to
be retried, and legacy workers still require the host to wait for settlement.
If capacity is tight and cleanup is in progress, the guest can hold a
foreground workspace request for up to half a second. It wakes the request
when cleanup settles and measures capacity again before it admits the
workspace. When nothing can free capacity or cleanup exceeds that bound, the
ordinary capacity refusal and retry still apply.
The worker uses its existing guest pressure and available-memory thresholds.
Admission counts measured use and expected growth against a shared ceiling.

An elastic worker uses one hard ceiling for all native SDK workspaces. The
ceiling leaves memory for the guest outside those workspaces. An admitted native
workspace has no fixed memory limit of its own. Under pressure, the worker
sets a soft limit on the heaviest eligible workspace, not on its peers. It
removes the limit after pressure clears. The soft limit slows allocation. It
cannot guarantee that a sudden allocation will not hit the shared hard ceiling.
Nonelastic workers and other job types keep their existing hard limits.

An explicit owner-test sample can collect SDK timing in private, memory-backed
worker storage. Only a matching Send can return the report after promotion.
The report labels spans that started before Send as `warm` and later spans as
`send`. It can break out SDK cache control, incremental input, message assembly,
and request capture within model request preparation. An absent span is not a
zero-duration phase. Ordinary warm-ups do not collect SDK traces.

Automations accept personal primary models and one optional
`fallbackModel: {provider, id, accountGrantId?}`, and reads always return both.
The catalog reports `capabilities.automations.models: true` independently of connected accounts.
Sparky remains the default. If a Sparky automation has no configured fallback,
it can continue on GPT-6 Luna when the SDK settles without an answer. This
includes Research. It uses the automation's existing server Copilot sign-in,
not the shared chat account. It does not change the saved definition or select
Luna before Sparky runs. A configured fallback takes precedence.
Configured models must be available to the member. Set `fallbackModel: null`
to clear the configured override.
If Sparky refuses the first request with a server error before producing output
or using tools, the run can use its configured fallback without waiting for SDK
retries. Run diagnostics retain the failed attempt's reason and HTTP status.
The catalog reports `capabilities.automations.modelSettings`, and clients
can set the primary `contextSize`, and the fallback's `thinking` and `contextSize`.
The automation catalog lists available context sizes.
Each model uses its own catalog's default (smaller) context size if it offers a choice
and none is set. `contextSize: null` in a patch restores the primary default.
Replacing a fallback without `thinking` or `contextSize` restores that model's defaults.
Shared automations execute once with their central owner's permission.
Followers do not supply credentials. Copies use the copying member's eligibility.

The canonical logical-turn owner admits fallback only when the first model
request fails with a rate limit, server error, overload, or provider timeout
before tool work or visible output.
A single Sparky request that returns no answer can also use the fallback if
it produced no visible output and did no tool work. Token usage alone does
not prevent this fallback or mark Sparky as down.
Authorization failure, cancellation, invalid user input, compaction, or uncertain work never starts a second model.
Completed tools and automation checks are not replayed.
If Sparky reaches its output limit without an answer, returns HTTP 5xx, or
rejects its next request with `invalid_request_error`, an eligible Luna
fallback can continue in the same SDK session after all tool calls settle.
Chats, Main, automations, and Research share this continuation path.
Luna receives the saved tool results. The service does not repeat those calls.
Protected chats and automation runs retry an individual HTTP 429 or 503 inference
rejection up to twice, honoring `Retry-After` within a one-minute retry window.
They do not retry accepted streams. Exhausted Copilot rate limits surface as
`provider_rate_limited` in the turn stream and `provider_busy` in saved automation history.
Chat messages and completion events report the actual `answeringModel` and optional `fallbackReason`.
The runtime's `model.failover` diagnostic records the source model, destination model, and reason.
Reload derives the same attribution from the canonical transcript.
Saved fallback replies carry `answeringModel`, `fallbackReason` and `requestedModel` for every client.
`requestedModel` names the model that started the turn. Older transcripts can omit it.
Replies without a fallback omit these model details.
Private result and lifecycle schemas remain unchanged.

The isolated HTTP fixture's server-account scenario exercises two clients and a scheduled run
with synthetic external endpoints and the canonical runner.
`OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR` saves sanitized response shapes for paired frontend proof.

## Give another member access to a server model

Any admitted member can grant a model from their own server GitHub Copilot account.
`/me` reports `capabilities.modelAccounts.delegation`.
Choose a recipient from the existing `/people` directory.
This feature does not give members access to the administrator directory.

`POST /model-accounts/grants` accepts `{"recipientPersonId":"<PERSON_ID>","provider":"github-copilot","modelId":"<MODEL_ID>"}`.
The response contains `{grant}` with an opaque ID, grantor, recipient, provider, model ID, and status.
Party objects contain `personId` and `displayName`, never credentials.
Only a model available to the grantor's own account can be granted.
An incoming grant cannot supply credentials for another grant.

`GET /model-accounts/grants` lists only the caller's incoming and outgoing grants.
Pages contain at most 100 grants and an optional `nextCursor`.
Pass that value as `?cursor=<CURSOR>` for the next page.
Status is `ready` when both parties and the exact unexpired account remain eligible.
Otherwise status is `unavailable`; provider catalog discovery also determines current model availability.
Only the grantor can use `DELETE /model-accounts/grants/:id`, which permanently deletes the row.

### Set daily limits on delegated models

The configured owner can list all outgoing grants in one request. Use
`GET /model-accounts/grants?groupBy=recipient`.
The grouped response has no cursor. Without `groupBy`, the existing paginated
response is unchanged.

```json
{
  "groups": [
    {
      "recipient": { "personId": "member-id", "displayName": "Member" },
      "grants": [
        {
          "id": "grant-id",
          "grantor": { "personId": "owner-id", "displayName": "Owner" },
          "recipient": { "personId": "member-id", "displayName": "Member" },
          "provider": "github-copilot",
          "modelId": "gpt-6-luna",
          "status": "ready",
          "limits": { "uncachedInput24h": null, "output24h": 10000 },
          "usage": { "uncachedInput": 123, "output": 456 }
        }
      ]
    }
  ]
}
```

Use `PUT /model-accounts/grants/:id/limits` to replace both limits on an outgoing
grant. Send `{"uncachedInput24h":null,"output24h":10000}`. Each value must be a
positive safe integer in tokens or `null` for unlimited. The response is
`{"grant": ...}` with the same grant shape as the grouped list.

The `24h` field names refer to a calendar day in `America/Los_Angeles`, not a
rolling window. Usage resets at Pacific midnight, including daylight saving time.
Usage includes only native turns that used delegated credentials. It is shared
across grants for the same member, provider, and model. Uncached input is input
tokens minus cache-read tokens. The service restores recorded totals on startup.
Usage from before this feature is not included because it does not identify grants.

Delegated catalog choices include `limitReached` and `resetsAt`. Personal
choices omit these fields. A reached limit
sets `resetsAt` to the next Pacific midnight in Unix milliseconds. Otherwise,
`resetsAt` is `null`. The current totals determine picker status.

At the start of a native turn, the service checks both totals and estimates the
uncached input from the assembled prompt. It does not stop an active turn.
If the limit is reached, the client receives HTTP `429` with an `error` object
or a stream event with `type: "error"`. Both use these fields:

```json
{
  "code": "delegated_limit_reached",
  "message": "This delegated model reached its usage limit for this turn. Choose another model.",
  "provider": "github-copilot",
  "modelId": "gpt-6-luna",
  "limit": "output24h",
  "resetsAt": 1796544000000
}
```

The `limit` value is `uncachedInput24h` or `output24h`. The reset time is `null`
if the estimated prompt exceeds the input limit even with no prior usage.
Without the new capability, the error contains only its code and message.

### Use a delegated model

Catalog choices include `accountGrantId` and `grantor` for delegated models.
The same provider and model from two sources remain separate choices.
Send `account: "server"` and the exact `accountGrantId`, without a credential.
Preserve that ID in chat choices and automation primary or fallback models.
A missing, revoked, or wrong-member/model grant returns `model_account_grant_unavailable`; it never selects another source.
Successful transcript attribution retains the answering model's grant ID.

A grant binds the exact canonical credential record, not only the provider name.
Renewing that record preserves grants.
Disconnecting its permission disables use immediately without changing existing encrypted credential retention.
A new connection creates a new record; old grants remain unavailable until the grantor explicitly creates new grants.
Removing a member deletes incoming and outgoing grants and retires their storage charges.
Merging profiles deletes merged-away grants instead of transferring them; existing target grants remain unchanged.

The recipient keeps their own chat, tool, file, and memory authority.
Supplying an account does not give the grantor access to the recipient's conversations.
Revocation fences subsequent provider work, tools, and new reply staging.
Already dispatched work can settle existing receipts but cannot replay after revocation.
Replies durably queued before revocation can still reach their authorized destination.
Shared automations still execute once under their owner's explicit source; followers supply no credentials.
Copies require a source for which the copying member is eligible.

The grant table uses the canonical lazy-additive state schema, protected storage, writer admission, and quota inventory.
It adds no revoked-row journal, backup, or cleanup scheduler.
The isolated delegation scenario records a second-client reply and a scheduled fallback in `model-account-delegation-runtime.json`.
The fixture does not use production accounts or make paid requests.

## Local connection RPC (source only)

`local-connection-rpc.ts` supplies a client and a listener for a future local
connection service. Nothing in the protected runtime starts or calls either
one. This transport does not authorize members, connections, or operations;
the private broker must validate the payload and own those decisions.

Both entry points take operator-provided `{ port, ca, cert, key }` with a fixed
nonzero port and explicit PEM credentials. They dial and bind only
`127.0.0.1`. TLS 1.3 validates the configured trust root and requires a single,
exact DNS SAN: `protected-runtime.localhost` for the client and
`connection-service.localhost` for the service. Neither hostname is resolved.
The client uses a new direct connection per call; it does not follow redirects
or use the system proxy.

The only request is HTTP/1.1 `POST /rpc/v1` with
`{ requestId, deadlineMs, payload }`.
`deadlineMs` is absolute Unix time in milliseconds, at most 30 seconds ahead.
The client generates a fresh UUIDv4 per call. HTTP 200 contains
`{ requestId, result }` with the matching ID. Header and body limits are 8 KiB
and 64 KiB in each direction. The listener accepts at most 32 concurrent
connections and one request per connection. Bodies are length-delimited UTF-8
JSON with `Content-Type: application/json`; compressed and chunked bodies
are rejected.
Invalid peers or envelopes are not dispatched or returned as success. The
client aborts on timeout or caller cancellation. The handler receives an abort
signal on deadline or disconnect and must cooperate; neither event proves an
operation was rolled back or makes a retry safe.

Before any activation, deployment must review port ownership and provision a
dedicated trust root and role-separated credentials, with private keys readable
only by their respective runtime accounts. Separate acceptance must prove
credential custody and rotation, correct listener ownership, and broker
authorization. This slice adds no bootstrap, configuration loader, listener
installation, or privilege changes.

### Personal Connections pilot host preflight

The pilot proposes a LaunchAgent under `charlieward`, separate from
`groguProtected`. The preflight does not select a launch label, domain, or port.
Record the reviewed label, domain, account-to-UID mappings, and artifact paths
in the deployment owner's handoff. Supply values from that handoff, not from
member requests. The command-line flags are for inspection, not a service
configuration format.

Run this command from the reviewed checkout. Use an approved observer
that can already inspect both sets of paths. Do not loosen permissions to run it.

```sh
python3 -B -I -S grogu/deploy/personal-mcp-host-preflight.py \
  --host 127.0.0.1 --port "$REVIEWED_PORT" \
  --service-uid "$SERVICE_UID" --runtime-uid "$RUNTIME_UID" \
  --launch-agent "$LAUNCH_AGENT" --service-executable "$SERVICE_EXECUTABLE" \
  --provider-executable "$PROVIDER_EXECUTABLE" --provider-state "$PROVIDER_STATE" \
  --service-ca "$SERVICE_CA" --service-cert "$SERVICE_CERT" --service-key "$SERVICE_KEY" \
  --runtime-ca "$RUNTIME_CA" --runtime-cert "$RUNTIME_CERT" --runtime-key "$RUNTIME_KEY"
```

Use absolute paths with no symbolic links. Each ancestor must belong to root
or the artifact's account. Groups and other users cannot have write access
under the mode bits. The service account must own the LaunchAgent file
and the provider state directory. The state directory must use mode `0700`.
Executables and public trust files can belong to root or their runtime account.
Mode bits must permit traversal, reads, and execution where required.
For root-owned paths, the observer must still confirm group access under the role.
Each key must be a separate file with mode `0600` in a `0700` directory.
The same role account must own the key and its directory.

Exit `0` reports `stage: "host-metadata-only"` and `featureReady: false`.
Exit `64` means the arguments are invalid. Exit `69` names the first failed
check without printing the path or file contents. The command reads file
metadata only. It does not open a network connection or reserve a port.
It does not inspect the [standalone helper admission directory](#source-only-personal-mcp-service).
The deployment owner must make sure that the native launcher uses the reviewed directory.

Before activation, the deployment owner must complete these checks:

1. Match the launch definition to the reviewed label, domain, account, and service artifact.
2. Match the provider executable, arguments, environment, state, and tool names to the reviewed process manifest.
3. Make sure that macOS access control lists do not grant extra access, and each role can read only its own key.
4. Prove that the two keys differ and that each matches its certificate and the exact role DNS name above.
5. Prove trust, credential rotation, native permissions, and ownership of the chosen listener under the actual accounts.
6. Prove that only the admitted broker can use the listener for an authorized member operation.

If any check fails, keep the pilot unavailable. Do not start a fallback listener
or reuse the other role's key. Correct the reviewed inputs and run the preflight
again. If a provider generation already exists, confirm that it stopped before
admitting a replacement.

## Native worker readiness

The native member worker is enabled by `"memberScripts": true` in
`protected.json`. Omission and `false` keep member worker mode disabled.
Other values reject runtime startup. Environment variables and member requests
cannot enable it. The runtime reads this setting once at startup.
There is no host execution fallback or public switch that enables the worker.
The deployment owner must accept the native worker and its isolation evidence before activation.

For an explicitly approved instance test, the existing deployment owner controls
the configuration change. This procedure does not grant live maintenance authority:

The owner runs a separate configuration window after the reviewed backend release
finishes its restart. Do not interleave these steps with an active release.
The owner must hold exclusive deployment custody for the complete window.
The command for step 1 uses the same service-account launcher as the release helper:

```sh
sudo -n -u groguProtected /usr/bin/env -i \
  HOME=/Users/groguProtected PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  /Users/groguProtected/runtime/node/bin/node \
  /Users/groguProtected/entry/release.mjs begin
```

1. Run the command above. It closes entry admission and drains accepted runtime requests.
2. Stop the runtime with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime`.
3. Run `sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run member-scripts status`. Record its single value: `none`, `false`, or `true`.
4. Run `sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run member-scripts true`.
5. Start the runtime with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime`.
6. Run `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready` to confirm runtime health and reopen admission.
7. Through real member authentication, request `/me` and require `capabilities.scripts.reason` to equal `ready`.
8. After testing, repeat steps 1 and 2. Run the same `member-scripts` command with the recorded value instead of `true`.
9. Repeat steps 5 through 7. Require `disabled` for prior `none` or `false`, and `ready` for prior `true`.

The fixed maintenance helper runs this existing configuration owner under the
isolated service account. All four operations require a stopped listener.
`status` prints only the setting, never private configuration or secrets.
`none` removes the field. Setters validate configuration and write atomically
with mode `0600`, the existing file lock, and no backup.

Do not continue the test when startup fails or the capability reports `unavailable`.
If the setter or startup fails, keep the entry in maintenance.
Confirm that runtime stopped through the existing control helper.
Run `member-scripts status` to reconcile a write with an unknown outcome.
Restore the recorded enum through the same setter, then start runtime and run `release ready`.
Record the explicit failure. Keep maintenance active if restoration or readiness fails.
Do not add test identities, call the restricted empty acceptance operation,
or change worker installation, Access policy, grants, isolation, limits, egress,
cleanup, or Stop to enable this test. The setting applies to the instance's
existing admitted members, not a new audience or a per-member permission.
Configuration remains outside the release tree, so code updates do not reset
the setting. Before rollback, restore it with the candidate's configuration
owner procedure. Older code that predates this setting keeps scripts disabled.

The `/me` response includes `capabilities.scripts` with `available` and `reason`.
The reason is `disabled`, `unavailable`, or `ready`.
The capability reports worker readiness for existing clients. Main, chats, and
automations execute programs with native Bash. Current uploads are mounted
read-only; tools save requested deliverables through `publish_workspace_file`.
Isolated automations still have no member-library or saved-memory access.

Cold preparation waits at most 120 seconds for native boot admission. It repeats
only an authenticated, request-matched `readiness` response with `error: "not-ready"`,
with 250 ms between requests. Cancellation or lost current authority stops the wait.
Malformed responses, transport failures, and other native errors remain latched.
No Job is retried, and each Job keeps its 60-second deadline.
Disabled member mode still requires the existing private test admission.

## Fixed policy helper

The policy helper is a separate, root-owned installation. In a private
operator-owned staging directory (mode 0700), place the reviewed
`protected-policy-helper.py` and `protected-policy-config.json` as regular,
operator-owned files with mode 0600. The JSON configuration contains exactly
`accountId`, `appId`, `policyId`, `policyName`, `ownerEmail`, and `token`.
Choose an allow policy dedicated to this app. A reusable policy must be attached
only to this app. The token needs Cloudflare's `Access: Policies Write`
permission. The token's Cloudflare
scope is not restricted to one application: the fixed helper supplies that
restriction. Never put the token in command arguments or logs.

On the protected Mac, with the reviewed system Python and Command Line Tools
installed, the administrator provisions the helper with:

```sh
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator USER --staging-dir /absolute/private/staging --install-policy-helper
```

The installer checks the helper's pinned digest, installs root-owned code and
root-only configuration, and removes the staged configuration after verifying
the copy. It makes no Cloudflare request. Existing helper paths require
inspection instead of being overwritten.

To update the previously installed helper, place the reviewed new
`protected-policy-helper.py` in the same private staging directory. Run:

```sh
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator USER --staging-dir /absolute/private/staging --update-policy-helper
```

The update replaces only the Python helper when the installed and staged
digests match the installer's pins. It preserves the wrapper, configuration,
and sudoers file. It makes no Cloudflare request.

Before each policy write, the app
records a recovery barrier in its state database. A crash or an unknown outcome
blocks later policy writes until the owner requests reconciliation. The helper
reads the policy before it applies the current admission. Cloudflare does not
provide an atomic cross-system commit here. Its policy can temporarily disagree
with the app during repair. The app denies a removed person throughout.
The owner sees a pending policy state during an active write. The blocked status
means that the barrier needs reconciliation, not that a write is in progress.

## Entrypoint

The prepared-release entry keeps the public loopback port, client files, and
maintenance response available while the protected runtime restarts. It opens
no member database. The runtime remains the only owner of member state.
The tunnel, Access policy, hostname, and personal Grogu Gateway stay unchanged.

### Maintenance contract

`GET /api/protected/v1/service-status` returns HTTP 200 with exactly
`{"status":"ready"}`, `{"status":"maintenance"}`, or
`{"status":"unavailable"}`. Responses use `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. The shared protocol exports
`ProtectedServiceStatusSchema`, `ProtectedServiceStatus`, and
`isProtectedServiceStatus` from its existing `protected` entry.

`ready` means global recovery finished and any configured guest worker passed a recent readiness check.
Each member's automations and Main inbox remain unavailable until that
member's startup recovery finishes. Member startup does not block chat.
`maintenance` means that the entry is holding admission during startup or a deployment.
`unavailable` means that runtime readiness failed outside maintenance.
The response contains no member identities, work identifiers, or counts.

On entry startup, maintenance stays in place until the runtime and configured
guest pass public readiness and there is no native release lock, staged
candidate, or unsettled generation, entry adoption, or entry upgrade. The entry rechecks
release custody immediately before reopening. It never removes release records
or reopens maintenance explicitly started by a deployment. If maintenance
continues for five minutes without a release lock, the entry logs one
`protected-maintenance-unowned` alert for that episode.

If script custody is uncertain, the host blocks new work and logs
`protected-script-broker-fenced` with the phase and a bounded error code.
Guest health alone does not clear this block. After all script workspaces
close, a successful guest readiness check clears a workspace failure block.
The host does not replay the failed work.

`GET /healthz` uses the same readiness check. For each HTTP 503, the entry or
runtime writes a `protected-readiness-503` record with a UTC timestamp, source,
and reason. For `worker-unavailable` at the entry, use the corresponding runtime
record to find the worker refusal. Neither the record nor the response includes
request content or member identifiers.

The runtime samples the guest without waiting for a health request.
The host reserves one connection for that sample, so busy work slots do not
make a healthy worker fail readiness. Each sample has a five-second limit, and the
runtime waits ten seconds before the next sample. The runtime logs one alert
when failed samples span at least 30 seconds, then waits for recovery before
it can alert again. Deployments without a configured worker check only listener
readiness. Release controls still check listener readiness, independent of the
guest and of the personal Grogu Gateway.
When deploying this readiness change, update the stable release entry before the
runtime. The older entry cannot tell guest readiness from listener readiness.

The runtime emits `protected.scheduler-workload` after scheduler startup. The
receipt gives the number of admitted members and an anonymous workload for each
member who completed startup. Each workload counts automations, enabled
automations, publication rows from the first recovery read in each lane, and
Main inbox items. A `null` Main count means that storage limits prevented the
read. The receipt does not contain names, identifiers, or content.
Poll every three seconds while the app is visible, with one request in flight.
Only verified `ready` clears a maintenance banner. A network or sign-in error
does not establish or clear maintenance.

Maintenance rejects new API mutations with HTTP 503, `Retry-After: 3`, and
`{"error":{"code":"service_maintenance","message":"The service is updating. Try again shortly."}}`.
During the drain, reads and accepted streams remain available.
Only `POST /api/protected/v1/logout` and
`POST /api/protected/v1/chats/:chatId/runs/:runId/stop` pass through the mutation
gate. Their existing authentication and live run checks still apply.
When the runtime stops, these requests also receive the maintenance response.

The deployment owner stops scheduler admission immediately.
It waits at most 120 seconds for accepted user requests and their saved replies.
Automation execution does not join this wait, including manually started
automation runs. The release interrupts automation execution through its normal
stop path and records the update as the reason while settling within the same
drain window. Unexpected shutdown and orphan recovery keep their existing
interruption outcomes. No command kills processes or writes member databases.
The runtime has a private, mode 0600 deployment socket in its configuration
directory. It exposes no drain operation on the public HTTP listener.

The entry uses its own private socket for empty `begin`, `ready`, and `status`
requests. Runtime control accepts only empty `drain`, `member-worker-acceptance`,
and `qualify-owner-copilot` requests. Trusted startup code selects each socket
target once. Request paths, headers, and bodies cannot change that target.

### Restricted worker acceptance

The same private deployment socket supports the fixed, empty-request
`member-worker-acceptance` operation through
`ai.grogu.protected-maintain run member-worker-acceptance`. It uses the existing
isolated service-account custody, not a public HTTP route or a new privilege
rule. Matching reviewed artifacts and administrator installation remain
prerequisites; source coverage does not authorize an installed run.

The service lease admits one current, explicitly operator-synthetic invocation
with fresh identities and no member records, inputs, library, or file-publication
capability. Its existing broker may prepare internally for this invocation while
member availability and ordinary `openSession` remain disabled. Enabled member
mode, concurrent tests, stale authority, cancellation, and unresolved cleanup
refuse admission. The browser loader remains part of runtime preparation.
Every invocation checks native readiness again, even if an earlier test passed
in the same listener. If retirement also fails, `failedStageBeforeRetirement`
records where the test first failed. Cleanup still remains unconfirmed.

The fixed operation first checks Bash and Node calculations and scratch files.
Its Python case checks NumPy/pandas calculations, an openpyxl workbook round
trip, and a Pillow image round trip. The host reads small deterministic results
through the existing worker file tool and confirms cleanup after each case.
Python guest clocks and the traffic-free 601-second workspace idle interval
follow these checks. This is not browser, proxy, durable publication, or
every-member acceptance. Each Job retains its 60-second deadline.
Disconnect and shutdown cancel the owned test.

One current in-memory result, bounded to 8192 bytes, is returned privately with
`ownership: "operator-synthetic"` and
`scope: "ordinary-runtime-clock-idle-expiry"`. Its `runtimeChecks` list records
only completed and cleaned-up cases. It is not a
member artifact, persistent evidence store, or generic log receipt. Failed
acceptance returns explicit failed evidence and a nonzero maintenance-client
exit status. Unconfirmed cleanup keeps the admission held; it never enables
members or claims settlement.

Failed admission also returns `evidence.admissionFailure` with a fixed `phase`
and allowlisted `code`. Phases are `broker-admission`, `current-authority`,
and `native-readiness`. Typed transport and worker
errors retain only their known codes. Untyped or unrecognized errors use
`unknown`, never their message, path, or cause. The phase identifies the failed
boundary, not a diagnosis of an untyped exception. Previously latched failures
still refuse admission; this diagnostic does not reset them or retry work.
Existing receipt fields, failed outcomes, cleanup, and deadlines are unchanged.
When a chat or automation turn hits a native transport refusal, its operator
diagnostics retain the worker operation and a fixed transport reason, such as
`endpoint-directory-custody` or `endpoint-changed`. They do not retain
socket paths or raw system errors.
For `program-settlement`, `evidence.settlementFailure` names each failed check
and records the terminal status flags, exit code, and output byte count.
It contains no program output. The maintenance client checks this shape and
still returns a nonzero exit status for a failed acceptance.
The clock probe reports fixed failure codes for output format, invalid fields,
nonce mismatch, and wall time outside the host interval. The limits are unchanged.
The receipt does not include rejected output or timestamps.

### Prepare exact artifacts

Build each backend archive from one clean, reviewed source revision.
Build from that checkout with the target runtime's Node version and platform.
This command runs the production build and both protected startup builds:

```sh
bash grogu/deploy/build-protected-backend.sh "$BACKEND_SHA"
```

Build the [entry archive](#upgrade-the-installed-entry) from the same commit
for backend preflight. Compare the compiled modules, including bundled
dependencies, rather than checking only the entry source filenames.

Before hashing the backend archive, include the complete `dist/` and required workspace
build outputs with their matching source. Check that the archive contains
`dist/protected-runtime-source/{manifest.json,source.bin}` and
`dist/protected-startup-plugins/` with its manifest and five entries.
Include `grogu-release.json` at the archive root:

```json
{
  "kind": "backend",
  "sourceCommit": "<full reviewed backend commit>",
  "entry": {
    "entrySha256": "<entry.mjs SHA256 excluding the source banner>",
    "releaseSha256": "<release.mjs SHA256 excluding the source banner>"
  },
  "rollbackCompatibleWith": "<full installed backend commit>"
}
```

For the `entry` digests, hash the bundled bytes without the first banner line
(`tail -n +2 entry.mjs | shasum -a 256`, and the same for `release.mjs`).
These differ from the whole-file hashes passed to the native upgrader. Backend
preparation rechecks the manifest pins under the deployment lock, before
maintenance, so a separate entry change cannot slip in after preflight.

Add `rollbackCompatibleWith` only when review proves compatibility with that
exact predecessor. Record the paired-revision compatibility test and both full
commits in the release PR. Matching schema numbers alone do not certify recovery.
Stored-format changes require migration and recovery qualification for the exact
paired revisions, with documented recovery limits. If recovery needs
`rollback-prepare-v1`, qualify the installed entry and the
[artifact restore](#restore-legacy-artifacts-before-a-rollback) before activation.
Do not certify unproven compatibility, schema-version or update-admission changes,
or code-only recovery that cannot read current data. Without certification, failed
startup keeps maintenance active until the operator resolves compatibility.
Never add private configuration, credentials, state, or member files to an archive.

Release G's optional [personal reader companion](#personal-reader-release-companion)
is built from the same reviewed revision on arm64 macOS and delivered separately
from the backend transport archive. The backend installer does not install or
enable it.

An approved, qualified deployment includes its tested data migrations and
automatic rollback within the documented recovery limits. These tested steps do
not need separate approval. Ask the user only for sudo authentication or other
steps that need credentials. Never collect credentials in chat or reuse cached
administrator authentication. Required platform permissions and safety gates
still apply.

A frontend archive contains only its built client files and
`grogu-release.json` with `kind: "frontend"` and its full reviewed source commit.
Keep its hashed asset names. The publisher refuses a retained asset name with
different bytes and replaces entry HTML last. Old hashed assets remain available
for already open tabs. Frontend publication never drains or restarts either backend.

### Compare Send to the SDK RPC

Run both Send arms in sequence on the same host with the reviewed
`member-worker-warm-lane.mjs` proof driver. Use separate disposable worker
boots with the same media seal and Copilot SDK version. On each lane, run the
same Send probe with `x-alcove-native-sdk-timing: 1`.

Before starting the arms, record the installed backend commit from its release
receipt. Verify the baseline artifact against that commit. Verify that the
candidate commit has the baseline as its parent and contains only the reviewed
change. Record the verified artifact digest and commit for each arm alongside
its lane receipt. Before merging, match the scored arms to both artifacts.
The collector does not verify backend artifacts.

The scored proxy is **Send → `nativeSdk.sdkSendStartMs`**, the boundary just
before the guest calls the SDK Send or journal continuation RPC. The collector
joins each Send to its SQLite timing span by request ID. The host writes that
span only if the Send claimed a warm worker before dispatch. The span adds host
time from ingress to dispatch and worker time from receipt to the SDK RPC.
It excludes client-to-host loopback and host-to-worker transit, and doesn't use
stdout delivery time or compare the two machines' clocks. A missing or
inconsistent boundary fails the arm.

This is a same-SDK comparison of time before SDK entry, not a measure of model
call start or provider dispatch. Report SDK RPC to HTTP dispatch separately when
the SDK exports the HTTP span. SDK 2.0.4 omits that span on reopened and
save-and-continue Sends, so its absence does not affect the score.

On the worker host, export the two transit observations for the full arm window:

```bash
/usr/bin/log show --style ndjson --start "$arm_start" --end "$arm_end" \
  --predicate 'subsystem == "ai.grogu.member-worker" AND (eventMessage BEGINSWITH "GROGU_SEND_TRANSIT_HOST:" OR eventMessage BEGINSWITH "Guest diagnostic: GROGU_SEND_TRANSIT_GUEST:")'
```

Run the comparison where both telemetry databases are readable:

```bash
python3 -B grogu/deploy/send-gate-sdk-send.py \
  "$baseline_rows" "$baseline_db" "$candidate_rows" "$candidate_db" \
  --baseline-sdk-package "$baseline_sdk" --candidate-sdk-package "$candidate_sdk" \
  --baseline-worker-log "$baseline_worker_log" --candidate-worker-log "$candidate_worker_log" \
  --baseline-lane-evidence "$baseline_lane_evidence" --candidate-lane-evidence "$candidate_lane_evidence"
```

The comparison reads SQLite without writing to it. The gate permits up to
150 ms of increase in SDK entry p95. It also requires transit bounds that
rule out a p95 increase greater than 150 ms. Use the live run as supporting
evidence, not as the scored baseline.

For a paired release with new worker media, add
`--baseline-paired-release "$baseline_seal" "$baseline_host_timing"` and
`--candidate-paired-release "$candidate_seal" "$candidate_host_timing"`.
Save each arm's `host-timing.log` before cleanup. The reducer checks each
arm against its own reviewed seal and scores **Send to model call start
(derived)**: client time to first output minus SDK time to first output.
It joins the logs and completed Send receipts by request ID and requires
one model request without tools or fallback. Both arms must use a driver
that records `toolOrFallback` from the Send stream, including native tool
activity, answer resets, and the final reply's fallback markers. The SDK's
guest-side marks rule out estimates earlier than SDK Send start, allowing
5 ms of rounding.
The host-side estimate is diagnostic only. This is not a measurement of
provider egress, and it does not need the HTTP span. The p95 and transit
limits remain 150 ms.

### Forward-only personal-automation release decision

On November 30, 2026, the repository owner approved temporary downtime and a
forward-only release of the personal-automation model changes. The owner was told
that the previous live backend cannot read the new automation settings.
The owner's directions, forwarded by the coordinating project, were:

> also no need to blcok on rollback issues or undo the release issues. it's okay to take the service down rn and fix things if it makes it faster

When asked about a one-time database copy as a last-resort restore point, the
owner explicitly replied:

> No copies. make it happen!

This decision removes the proposed release-admission bridge (D-N) and proof of
rollback to the previous backend as prerequisites for this release. It does not
authorize database copies, exports, snapshots or backups. Preserve the canonical
member data and repair forward if the new backend cannot start. Do not weaken
member authorization, native permission checks or the required forward build and
behavior checks.

The initial packaging input is commit
`062034ca73239faaba53498d3a087002ed367b15`, tree
`8310493f6ac8b0b9555666f5da0315c7fbc8d2bb`. This records a source selection,
not a completed package, deployment or live acceptance. Keep the separate
exact-generation resume work and the paused bridge out of that artifact.

Use the existing backend manifest with its exact `sourceCommit`, and omit
`rollbackCompatibleWith` because compatibility with the predecessor is not
certified. Do not invent a `forwardOnly` manifest field or add a false
compatibility declaration to pass a guard. Keep the existing recovery checks.

The current installed wrapper can perform the healthy forward deployment without
an installer or native permission change. If native start or readiness fails
after activation, the wrapper stops the runtime when loaded and attempts recovery.
The omitted compatibility declaration refuses recovery before predecessor
preparation, checks or a code swap. With native stop confirmed, the candidate stays
installed and stopped, and entry maintenance stays active. If native stop fails,
report the runtime state as uncertain rather than claiming that it is stopped.

Preparation failure can leave the unchanged old backend running. An activation
check or rename failure can restart the unchanged old installation before the
candidate starts. These are preactivation outcomes, not permission to restore
old code over data written by the new backend.

A failed startup can retain the candidate archive. Ordinary preparation and ready
refuse that residue, and begin still needs the runtime drain socket. There is no
complete already-stopped fix-forward continuation in the installed caller.
That limitation does not block the approved healthy release. If it occurs, keep
the exact outcome and owned residue for the deployment owner. Do not retry
blindly, fabricate a receipt, remove files arbitrarily or mutate databases.

### Adopt the stable entry once

First deploy the runtime maintenance and scheduler-readiness changes through the
existing protected deployment owner. Make sure that
`ai.grogu.protected-maintain run drain` is available. This command starts
maintenance, so use it only during the approved adoption window.

Build the separate entry artifacts from that reviewed backend source:

```sh
node_modules/.bin/esbuild grogu/protected/release-entry-main.ts \
  --bundle --platform=node --format=esm \
  --banner:js='import { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' \
  --outfile=/absolute/private/entry/entry.mjs
node_modules/.bin/esbuild grogu/protected/prepared-release-main.ts \
  --bundle --platform=node --format=esm \
  --banner:js='import { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' \
  --outfile=/absolute/private/entry/release.mjs
COPYFILE_DISABLE=1 tar --format ustar -cf /absolute/private/entry.tar -C /absolute/private/entry entry.mjs release.mjs
tar -tvf /absolute/private/entry.tar
chmod 600 /absolute/private/entry.tar
shasum -a 256 /absolute/private/entry.tar
```

Make sure that `tar -tvf` lists exactly two regular files: `entry.mjs` and `release.mjs`.
Use a private operator-owned staging directory on the protected Mac.
Coordinate this one-time adoption with the current live deployment owner.
The installer accepts only the reviewed predecessor helper digests:

```sh
sudo /bin/bash grogu/deploy/protected-release-bootstrap-macos.sh \
  USER /absolute/private/entry.tar <reviewed archive SHA256>
```

The installer prepares the entry and copies the installed client while runtime
still runs. It drains user requests, then stops runtime through its fixed control
helper. It retires legacy receive, install, update, dependencies, and toolchain
provisioning commands. Native state maintenance and runtime control remain available.
Service commands run with a clean environment and the isolated service account's
home, never the operator's inherited `HOME`. Adoption and native entry upgrades
require native authentication. Backend preflight uses that same native owner
to check or refresh the entry before invoking the fixed `sudo -n` backend helper.
Native control waits for confirmed unload before returning from stop or restart.
Adoption also waits when using the reviewed older, asynchronous control helper;
it never treats an accepted bootout request as completed shutdown.

If adoption fails before runtime stops, inspect the installed helpers, listeners,
deployment lock, and any newly created `entry/` and `client/` staging. The deployment
owner may remove verified, settled staging from that failed attempt while leaving
the running runtime and member state untouched. Do not blindly repeat the installer:
it refuses preexisting paths, and artifacts from an active or completed adoption
must remain with their owner.

The runtime moves to loopback port 19791. The new entry keeps port 19789.
It starts both listeners and waits up to ten minutes for runtime readiness.
This startup wait is separate from the 120-second user drain.
It never restarts a candidate merely because startup exceeds the drain budget.
The entry starts in maintenance after a process restart. When no release is
pending, it reopens automatically after public readiness succeeds. To settle
maintenance explicitly through the native release owner, use:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready
```

This command verifies the unchanged runtime without restarting it.
It refuses an unsettled candidate and never clears failed runtime readiness.

### Upgrade the installed entry

Entry code is separate from `service/`. The backend release preflight checks
this pair before activation. Build both standalone modules from the same
reviewed source revision as the backend archive. Preserve
the existing two-file archive; bind the source in each module's first banner line:

```sh
source_commit='<full reviewed source commit>'
banner="$(printf '// grogu-entry-source: %s\nimport { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' "$source_commit")"
node_modules/.bin/esbuild grogu/protected/release-entry-main.ts \
  --bundle --platform=node --format=esm --banner:js="$banner" \
  --outfile=/absolute/private/entry/entry.mjs
node_modules/.bin/esbuild grogu/protected/prepared-release-main.ts \
  --bundle --platform=node --format=esm --banner:js="$banner" \
  --outfile=/absolute/private/entry/release.mjs
COPYFILE_DISABLE=1 tar --format ustar -cf /absolute/private/entry.tar -C /absolute/private/entry entry.mjs release.mjs
tar -tvf /absolute/private/entry.tar
chmod 600 /absolute/private/entry.tar
shasum -a 256 /absolute/private/entry.tar /absolute/private/entry/entry.mjs /absolute/private/entry/release.mjs
```

The standalone modules must not load runtime files. The prepared release test
extracts only these two modules and runs `release.mjs ready` with a local test socket.

On macOS, plain `tar -cf` can add AppleDouble metadata entries (`._entry.mjs` and
`._release.mjs`). The upgrader rejects these extra entries. Before proceeding,
make sure that `tar -tvf` lists exactly two regular files (lines starting with
`-`): `entry.mjs` and `release.mjs`.

Record the full source commit, transport digest, both new module digests, and
both installed module digests in the reviewed release handoff. Verify the native
bootstrap script's exact reviewed bytes too. Coordinate native authentication
and the deployment window with the current live owner, then use that same owner:

```sh
sudo /bin/bash grogu/deploy/protected-release-bootstrap-macos.sh \
  --upgrade-entry USER /absolute/private/entry.tar \
  <archive SHA256> <full reviewed source commit> \
  <installed entry.mjs SHA256> <installed release.mjs SHA256> \
  <new entry.mjs SHA256> <new release.mjs SHA256>
```

Use `--upgrade-entry` for a separately approved entry-only window. Backend
preflight uses `--sync-entry` with the same pins and native authentication.
It skips the restart when neither compiled module changed, ignoring only the
source-commit banner. The standalone command still installs the exact pair
requested by the operator.

The command holds the ordinary deployment lock throughout. It rejects unexpected
helpers, launch definitions, source banners, digests, archive entries, links,
unsettled backend candidates, and unloaded entries before replacement. It checks
the new modules' syntax as the service account while the installed entry runs.
It also verifies that the new release caller supports the locked entry-pin
check before it admits either module. After adoption, use a pin-aware entry
bundle for entry-only upgrades as well.
It replaces the fixed release wrapper with the one generated from this
checkout, which also publishes the pending-upgrade guard, and then the entry
modules. Run it from the reviewed checkout whose wrapper you want installed;
an older checkout reinstalls its older wrapper. No new helper or sudo
permission is installed.

The owner briefly unloads and reloads only the entry, using its existing native
launch definition. Its atomic directory exchange never exposes a mixed module
pair. The protected runtime, its scheduler, personal Gateway, tunnel, Access
policy, client files, and member state do not move or restart. Entry connections
can be interrupted during this native upgrade; stream continuity is not promised.
The new entry starts in maintenance, and only verified runtime readiness clears it.

Success reports the source and all three new digests and removes the previous
entry code. Failed exchange after confirmed unload or failed new-entry readiness
attempts recovery of the complete old pair; even successful recovery returns failure.
An uncertain native stop, failed recovery, or interruption keeps
the full deployment lock and the root-owned
`/Library/PrivilegedHelperTools/.ai.grogu.protected.entry-upgrade/` staging.
The owner forwards interruption to its replacement transaction and waits for it
to exit before returning; it does not remove the retained lock.
The guarded release wrapper refuses
all ordinary actions while that directory remains, even after a reboot loses
the `/var/run` lock. Do not blindly retry, break a live lock, copy individual
modules, or restart an unknown pair. The native owner must inspect and settle
the retained complete bundles and active work before removing its staging or lock.

### Release through one command

Before building any candidate media, run the host helper's
`register-candidate-media RELEASE_ID FULL_COMMIT ...` command with the exact source commits
whose media the release needs (sealed candidate, readiness witness). Renew
before the six-hour expiration if still in flight, or clear after settlement
([retire proof and release media](../README.md#retire-proof-and-release-media)).
Then run the host cleanup step, and select the full source commit
and exact archive digest. Stop if the cleanup step fails; it means free space
is below the build floor after cleanup
([release cleanup step](../README.md#release-cleanup-step)).

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  release charlieward
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  frontend <full frontend commit> <archive SHA256> < frontend.tar
```

For every backend release, run backend preflight on the protected Mac from a
clean checkout of the exact archive commit. It runs the prepared chat Send guards and a hermetic
automation orchestration smoke: GitHub MCP `web_search` in the catalog, base
tools loaded eagerly and identically for every model family (including the configured Research plugin's actual schema),
and a scheduled run that searches, fetches, updates a topic and saves its result.
It also verifies the SDK's retry guidance for invalid Research arguments and
that deferred Main posts issue one push across a restart.
Use the pinned Node version and install
the checkout's frozen dependencies. Run `pnpm build:plugin-sdk:strict-smoke`
and `pnpm --dir packages/gateway-protocol build` to prepare the isolated HTTP
fixture's runtime artifacts. Install the guest test
dependencies with `npm ci --prefix grogu/member-runtime --ignore-scripts --include=optional`;
the Research retry test uses the platform-specific Copilot SDK runtime.
Supply the reviewed entry archive and its pins. The entry check uses native
authentication, so run from an approved maintenance session. A failed check
or upgrade stops before backend activation.

```sh
bash grogu/deploy/protected-backend-preflight.sh "$BACKEND_COMMIT" \
  --sync-entry "$OPERATOR" "$ENTRY_ARCHIVE" "$ENTRY_ARCHIVE_SHA" \
  "$OLD_ENTRY_SHA" "$OLD_RELEASE_SHA" "$ENTRY_SHA" "$RELEASE_SHA" -- \
  sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  backend "$BACKEND_COMMIT" "$ARCHIVE_SHA256" < backend.tar
```

The guard refuses a different or dirty checkout, failed tests, or an empty test
selection. In test-only mode it does not touch any service. The CI job that runs the same tests is
limited to private repositories, so its absence does not waive this step.

One deployment lock protects preparation, activation, and recovery.
The backend command extracts and checks the exact archive, installs frozen
dependencies, and runs synthetic candidate tests while the installed runtime runs.
The candidate also runs its own `release-check` in a disposable home that copies
the modes and group of the real service home, `state/` and `state/member-files/`
(the worker installer shares them). A candidate that refuses that layout fails
here, before any service stops. A failed `release-check` prints one bounded,
redacted `Release-check failure:` line with the reason.
It then starts maintenance and the bounded user drain.
After native stop, both installed and candidate code must pass `release-check`.
The check inspects child recovery without loading the chat runtime.
Each check uses its release's compiled runtime source when available. Without
a matching archive, the check runs from source.

For a read-only retry snapshot after the runtime has fully stopped, first
confirm neither `openclaw.sqlite-wal` nor `openclaw.sqlite-shm` exists. Open
`file:/Users/groguProtected/state/state/openclaw.sqlite?mode=ro&immutable=1`
with `sqlite3 -readonly`. Do not use `immutable=1` while a writer or WAL exists
or create sidecar files to make the snapshot work.

For paired media activation, compare the reviewed predecessor and candidate
installer pins. Stage only the files whose pins change in the installer's
input directory. For example, if only seed and control change, supply only
`seed.iso` and `control.iso`; the installer copies the unchanged signed worker
from the installed payload. Extra files cause a refusal before activation.

Only code moves between `service/` and `releases/previous/`.
State, secrets, configuration, and the independent client tree never move.
Retain one previous code release for recovery, not a copy of member data.

The publisher writes `protected.release-timing <phase> <start|end> <ns>` to
standard error. The markers time the installed and candidate checks, any
recovery checks, and the native start request. After successful activation,
`activate-installed-body` and `activate-candidate-body` report the inner
timestamps from each check that emits a valid pair. `release-check-body`
reports the inner timestamps for the check run by native control. Each body
interval is part of its enclosing phase, not additional time, and excludes
Node startup and module loading before the command starts. Compare timestamps only within
the same macOS boot. An end marker records settlement, not success. The markers
contain no member data. The publisher, entry bundle, and backend must each
contain the instrumentation for a complete receipt.

Failed candidate startup triggers automatic recovery only when the exact
predecessor certification and storage metadata agree. The previous code must
also pass `release-check` against the current stopped state.
Recovered runtime readiness clears maintenance, but the release command still
fails and reports that the candidate did not deploy.
Unknown compatibility leaves maintenance active and the listener stopped.
An explicit recovery uses the same checks:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release recover
```

Failed preparation leaves the installed runtime running and removes only its
own settled candidate files. Existing or interrupted custody requires inspection.
Do not remove a deployment lock or staging files owned by active work.
Resolve the reported failure before another release.

During postflight checks, the tunnel's `/ready` `readyConnections` count is a
live metric, not a byte-stable service identity. Normal reconnection can change
it, for example from `4` to `3`. Readiness must still pass with HTTP `200`.
When inspecting the JSON body, require `status: 200` and a positive integer
`readyConnections`, not a boolean. Keep the connector identity, unrelated
service/process expectations, and every other explicitly stable field unchanged.
Never edit saved observations or recapture just to recover the earlier count.

For current process observations, select the configured unaffected service
identities and their service roles, not historical numeric PIDs alone.
Compare PID, UID, PPID, process start time, and executable path against the
expected service identity. Require a direct service process with the expected
parent relationship. Reject unknown, foreign, or non-direct service processes.
A numeric PID identifies a process only during that process's lifetime.

After a temporary probe is positively observed absent, preserve that result
with its observation time and original process identity. Keep it separate from
current service observations. Do not require the same numeric PID to stay absent
forever. An unrelated later process can reuse that number without invalidating
the earlier cleanup result or blocking deployment. Reuse does not establish
service ownership or authorize an action against the later process.

Keep the existing readiness, exact launch argv, clock, and source guards.
Keep default-off capabilities disabled unless separately authorized.
This observation rule does not authorize another probe, process control,
or a service change.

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

For a production archive, use the [protected backend build](#prepare-exact-artifacts).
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
[Independent files and retained artifacts](#independent-files-and-retained-artifacts).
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

### First message in a new chat

If `/me` returns
`capabilities.firstTurn: true`, send the first message to `POST /first-turns`
with the current `X-Grogu-Profile`. Use the usual turn fields, a required
UUID v4 `requestId`, and optional `title` and `selectedAgentId`.

Browser clients can include `timeZone` from
`Intl.DateTimeFormat().resolvedOptions().timeZone` on first turns and on
`POST /chats/:id/turns`, including side chats and authoring turns. The server
rejects invalid zone names. It uses this context only for the current turn and
does not save it as the member's home location.

Do not call `POST /chats` first. The server saves the chat and its first
message in one transaction. A rejection before that transaction leaves no
saved chat. The `start` event includes `chatId`, `runId`, and `requestId`.
Use the existing chat routes for later messages. `POST /chats` still creates
an explicitly requested empty chat.

Keep the draft, its attachments, and its request ID until the server confirms
the first message. If the connection drops, read `GET /first-turns/:requestId`
with the same profile and capability. HTTP 200 returns the normal chat
response. HTTP 409 `busy` means that creation is in progress. Read again.
After HTTP 404, retry the same draft with the same request ID. If a repeat
send returns `turn_already_admitted`, read the chat instead of sending again.
A later model error does not remove the chat or the accepted message.

The server marks each first upload until the transaction settles. If the
server stops, it checks those marks before it accepts requests again.
It removes files only for marked uploads without a saved chat.

### Independent files and retained artifacts

The `/me` response reports `capabilities.files`
and `capabilities.artifactRetention`. Clients without a supporting backend
must show these actions as unavailable.

`/artifacts` returns member-owned artifacts with stable IDs,
versions, `chatIds`, and optional source information. Files add `name` and `size`.
Widgets add `title` and `widgetId`. A file or widget can have no chat reference.
Pages contain at most 100 entries. Their order uses artifact update time and ID.

The plugin-backed `file` tool supports `list`, `read`, `create`, `update`,
`rename`, `attach`, `detach`, and `delete`. It accepts no host path, member
selector, target chat ID, URL, or execution argument. The server binds its member,
chat, and run authority. A requested script file does not authorize execution.
Create files for durable deliverables that the member requests or that a
bundled plugin skill defines as the final output of the requested task.
Internal work stays internal.
Recurring reports create separate final files instead of replacing earlier reports.

With a compatible native SDK worker, `publish_workspace_file` saves a requested
file directly from that turn's workspace and attaches it by default. Pass a
relative path and a safe filename. Publication accepts an unchanged regular
file up to 8 MiB, not links. The bytes do not pass through the model; the same
file owner stores the result. Other file operations still use `file`.

Native Copilot chats can generate images if their Copilot account has access
to the SDK's image model. The worker attaches each complete generated image
through the same file publisher. The chat keeps the file when you reopen it.
Sparky and other bring-your-own-key chats do not offer native image generation.

Creation accepts a filename that starts with a letter or digit and contains only
ASCII letters, digits, dots, dashes, and underscores, plus content encoded as
`utf8` or canonical `base64`. The `file` tool also accepts `utf-8` and `UTF-8`
for text; the HTTP action schema is unchanged.
`attachToChat` defaults to true. Updates replace all bytes. Mutations of an
existing artifact require its opaque ID and `expectedVersion`. A stale version
fails without changes. Attach and detach affect only the bound current chat.
Read returns exact base64 bytes, the file version, and an explicit continuation.
Its 256 KiB read limit is a transport bound, not a stored-file ceiling.
Raw file actions cannot edit widget content.
The client can use the same actions at `POST /chats/:id/files`.
Owner `DELETE /artifacts/:id` deletes a file or widget and all its references.
It requires `If-Match` with the current artifact metadata version.
The immutable widget viewer version does not authorize deletion.
HTTP requests retain the existing 48,000-byte JSON transport limit.
Larger requests fail explicitly. The artifact owner has no per-file storage ceiling.

The authenticated owner can read metadata at `/artifacts/:id`, download a file
at `/artifacts/:id/download`, and view a widget at `/artifacts/:id/widget`.
These routes do not require a live source chat. Downloads accept `If-Match`,
return an ETag, and stream version-pinned reads. Widget viewing keeps the existing
HTML limit and sandbox contract. Saved file references appear in
messages and `file` stream events. Saving alone does not complete
a reply. A failed reply publication does not delete a committed file.
Completed native replies keep their saved file cards when reopened, including
replies stored in Main's SDK journal.

Shared routes use `/shared/chats/:owner/:chat/artifacts/:id` with optional
`/download` or `/widget`. They require a surviving chat grant and a current
artifact reference to that chat. Shared metadata exposes no other chat references
or private source identifiers. Standalone artifacts are owner-private.
Deleted-chat grants and aliases never authorize shared reads of retained content.

`GET /chats/:id/delete-preview` returns the
parent and side-chat versions, an opaque preview version, and affected counts.
The delete body selects `artifactRetention: "retain"` or `"delete-exclusive"`.
The exclusive choice requires `expectedPreviewVersion`. It deletes only artifacts
referenced exclusively by the confirmed chat set. Artifacts used by surviving
chats and already standalone artifacts remain. Legacy deletion safely retains.
The native lifecycle fence checks all selected chat versions before cleanup.

Existing retained files and complete widget directories move through an encrypted
canonical journal. Their private aliases remain valid. Ownership is published
only after the bytes exist at the new location. Interrupted moves resume from
that journal. Incomplete file replacements roll back without replacing valid bytes.
This migration uses no backup, sidecar registry, hidden chat, or new scheduler.
Canonical migration completion survives restarts and empty libraries.
Later fetched working files do not become artifacts through another migration.
Native tools place new fetched content under the chat's `working/web-fetch`
directory. This keeps isolated work out of legacy artifact discovery even before
the member's first migration. Widgets keep their existing publication path.
Input attachments remain chat-owned. Migration does not promote them into
independent artifacts. Their existing input limits and guarded download routes remain.
The completion marker contains no file or transcript content. It remains with
the canonical profile after member removal, so readmission does not promote
internal working files. Its metadata overhead remains in storage accounting.
Member removal retires independent artifacts after its writer fence settles.
Automation run-chat retirement retains requested outputs.

Ordinary member agents can use their library. Isolated runs and delegated file
grants reach only current-run artifacts, including their own standalone creations.
Existing chats receive the shared file guidance on their next turn without a
transcript rewrite or model change.

### Chat attachments

`/me` includes
`capabilities.attachments`: `maxAttachments`, `maxTotalBytes`, `maxFileBytes`,
`maxImageBytes`, `maxRequestBytes`, `imageMimeTypes`, and `documentMimeTypes`.
The protected default is ten files, up to 95 MB per file and per message.
`maxRequestBytes` includes 128 KiB for the multipart envelope and turn
metadata. Smaller configured file budgets reduce these limits. Uploads count
against storage quotas and the disk floor, not the turn's generated-write
budget. Model images have a separate 16 MiB per-image and 24 MiB batch limit.
Each image must decode to at most 50 million pixels.

The fixed and account-discovered model lists include
`attachments: {inputs, maxImages}`. Input support comes from the configured
or account-reported model definition. Sparky accepts at most two current
images; other image-capable models accept up to the ten-item protected ceiling.
Text-only models report zero images but can use the protected document reader.
Sparky's provider projection removes older images when necessary to stay within
two images. It never rewrites saved messages or removes their attachments.

Keep drafts in the client tab until sending. There is no public upload or
durable staging route. Send an ordered batch on the existing
`POST /chats/:chatId/turns` or `POST /first-turns`, with the current
`X-Grogu-Profile`. Send `multipart/form-data` with a `turn` field containing
the normal turn JSON and one `file` part per attachment, in order. The file
parts carry the original bytes, filename, and media type. Text-only turns
still send JSON.

`requestId` is a canonical UUID v4 and is required for attachments. An empty
`text` is valid only with attachments. When an image is sent without text,
the model is asked to describe it; the saved chat message still has no text.
Ordinary and side chats use the same turn route. Shared chats and automation run
records remain read-only, and automation authoring and scheduled turns cannot
attach files.
A busy chat returns `409 busy`; queue the batch in the tab for the next turn,
never convert it to steering.
`POST /chats` and first turns wait for other chat creation for the same
profile. Each request keeps its own chat or first-turn identity. The server
processes one first-turn upload at a time through admission. Other uploads
wait before parsing. A slow upload does not hold the chat creation gate.

The server inspects PNG, JPEG, WebP, GIF, HEIC and HEIF images. It exposes
matching UTF-8 `.txt`, `.md`/`.markdown`, `.csv`, and valid `.json` documents
to the text reader. Other files, including PDFs, remain downloads. The backend
rejects invalid images, unsupported models, excessive image counts, and quota
failures before provider dispatch. The model SDK can re-encode images before
saving its journal; chat downloads still return the original uploaded bytes.
Errors include `attachment_invalid`, `attachment_images_unavailable`,
`attachment_too_large`, `attachments_unavailable`, and the existing
`request_too_large`, `quota_exceeded` and access errors.

The `start` event echoes `requestId`. After an uncertain response, read
`GET /chats/:chatId/turns/:requestId` with the current
profile. Its `ProtectedTurnReceiptResponse` contains `requestId` and
`state: "running" | "saved" | "not-admitted"`, with `runId` while running or
`messageId` when saved. `409 busy` means admission changed or is still pending;
it is not a definite rejection. Reusing an already saved request ID returns
`409 turn_already_admitted`, without another provider request. Retry an
unadmitted batch with the same ID, not a new ID. A saved user message is input
custody, not proof that its assistant finished; use the saved reply status.

Saved user messages carry `requestId` and ordered
`attachments: [{id, name, mimeType, size, kind}]`. New attachment bytes are plain
files under the protected state directory's dedicated `member-files` root,
separate from encrypted journals and attachment metadata. Unsupported text
formats and binary files are stored unchanged and downloaded as
`application/octet-stream`.
Images reach the provider as image parts. HEIC and HEIF are converted to JPEG
at the original dimensions for model input; the chat retains the original.
The download sends the unchanged original with the image type detected from its bytes.
Interactive native chats
always declare `attachment_read`; it accepts only server-bound document
references from this chat, including its inherited side-chat context. It
does not open binary attachments.
With no admitted documents it reports that there are no attachments.

Read saved bytes through `/files/:id`; these are downloads, never executable
pages. Shared readers use the existing `/shared/chats/:owner/:chat/files/:id`
route. Sharing revocation, member removal, chat deletion and artifact indexing
retain their existing owners. Rejected/canceled input files with no saved user
message are removed at settlement; no server drafts or backups are retained.
After restart, saved request IDs reconcile from the committed SDK journal.
Deleting a chat with keep-files moves input bytes to detached library files;
delete-files removes them. Neither choice leaves inputs in the deleted chat's
workspace. Do not retry a request against a deleted chat. There is no import
or fallback to the old ciphertext attachment path.
This is a forward-only storage cutover. Do not certify `rollbackCompatibleWith`
for a predecessor that does not understand the plaintext attachment store and
its retained artifact locations; the release guard then refuses the predecessor
switch. The operator must settle old data separately before activation.

Historical widgets can carry `replaces`, the id of the newest earlier widget
with the same title in that chat. A side chat's chain starts after the forked
prefix, so it never points at the parent's widgets. The legacy `child-widget`
event has no `replaces`; clients use the same title rule for those.

`GET /api/protected/v1/storage/chats` lists the signed-in member's chats by
estimated size, largest first. Each estimate uses the same transcript, file,
and overhead charges as the quota. `usedBytes` also counts saved automation
definitions and transient child work. Neither is listed as a chat. `limitBytes`
is the member's effective limit, not the host's free disk space. It is `null`
for the owner, who has no limit. To delete a
reviewed chat, send its `version` in `If-Match` to the existing
`DELETE /api/protected/v1/chats/:id` route. Read storage again after deletion to
show the new total.

### Member storage limits

The owner reads a member's limit with
`GET /api/protected/v1/admin/people/:id/storage-limit`, where `:id` is the
person ID from `/admin/people`. The response has `usedBytes` (`null` before the
member's first sign-in), the effective `limitBytes` (`null` when `exempt`),
`defaultLimitBytes`, `customLimitBytes` (`null` for the default), `exempt`
(`true` for the owner), `minLimitBytes` (16 MiB), `maxLimitBytes` (the shared
budget), and an opaque `version`.

To set a limit, send `PUT` with the current `version` in `If-Match` and the JSON
body `{ "limitBytes": N }`. To restore the default, send `DELETE` with
`If-Match`. Both return the new state. The server checks the owner's live grant
again just before the write. Errors: `428 version_required`,
`409 version_conflict` (reload and retry), `409 limit_exempt` (the owner),
`400 invalid_limit` (the message names the allowed range), and
`404 person_not_found`. The value is stored in the shared state database and is
deleted when the person is removed. A limit below current use deletes nothing;
it stops further growth with `413 quota_exceeded`.

The listener measures committed storage after startup recovery and before accepting requests.
After outstanding writes finish, the listener refreshes that measurement in the background.
Opening a chat can also start a background refresh if the measurement is missing or more than four
minutes old. Age alone does not invalidate accounting that still covers all writes.
Active requests charge the same shared ledger.
Once startup completes, admissions never wait for a full storage scan.
If recovery leaves no trustworthy ledger, the listener refuses admission while it refreshes in the background.
An empty chat charges its fixed cost and transcript header before commit.
A side chat charges its fixed cost and copied transcript before commit.
The next turn can reuse those totals while the background measurement refreshes.
Each committed chat deletion releases its recorded charge before native worker cleanup.
When a metered file replacement shrinks measured storage, the ledger releases
the freed bytes without waiting for another scan. Later chat deletion credits
only the remaining charge.
Main charges both SDK journal generations while staging a replacement. It
credits the old generation after removal, or the staged generation after a
failed publication and confirmed cleanup. An uncertain commit or failed
cleanup leaves its bytes charged. The listener still checks actual free disk
space on each admission and charge.

Chat deletion and scheduled expiry credit report and run evidence only after
the database commits the cleanup. The background measurement reconciles
rating rows, partial cleanup, and uncertain commits.

The 8 MiB generated-write budget applies to charges per admission. Member
uploads use the separate attachment limits above. An out-of-band increase can
make a prepared total too small by the number of bytes added. There is no
fixed byte bound on such writes. Offline
maintenance must acquire the state-owner lock; a running listener holds it.
The preparation changes no stored data. A restart begins with a fresh scan.

Existing installs keep the limits that `init` measured. To apply the current
policy (512 MiB default, no 256 MiB shared cap), run the following command and
then restart the listener:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run refresh-storage-limits
```

### Maintain one member's automations

The trusted local operator can inspect, create, and patch automations with
`run automations --json`. Stop the protected listener first. Every operation,
including inspection, requires the exclusive state-owner lock. The command
uses the installed service environment and storage key. It does not create
members, impersonate an HTTP client, or change access policy.

Pass exactly one JSON object on stdin, at most 65,536 bytes. Do not pass an
input file path or executable code. Keep private definitions and command output
out of shared logs. For example, inspect a synthetic account with:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run automations --json <<'JSON'
{"operation":"inspect","email":"member@example.test"}
JSON
```

The email must match exactly one approved admission with a bound human subject
and an active canonical profile. Matching ignores case and surrounding spaces.
Missing, removed, unbound, revoked, or ambiguous members are refused.
Inspection returns `profileId`, `catalog`, and owned `automations`.
Each automation includes its definition, `id`, `version`, `enabled`, `state`,
`visibility`, and the latest five lifecycle `runs` with their linked `results`.
Run and result IDs remain available for reconciliation. Add `automationId` to
inspect one owned job. Another member's ID is refused.

Create one paused automation with an explicitly chosen lowercase UUID v4:

```json
{
  "operation": "create",
  "email": "member@example.test",
  "automationId": "11111111-1111-4111-8111-111111111111",
  "definition": {
    "name": "Morning digest",
    "instructions": "Summarize the public sources named in this task.",
    "whenToNotify": "When a useful update appears.",
    "agentId": "grogu",
    "model": { "provider": "sparky", "id": "qwen3.8-flash-next" },
    "contextAccess": "isolated",
    "schedule": { "kind": "cron", "expr": "0 8 * * *", "tz": "America/Los_Angeles" }
  }
}
```

Use the returned catalog for supported agents, models, reasoning, and schedules.
The normal draft validator applies. Omitted reasoning uses the catalog default.
Intraday schedules use the same limits as Alcove clients. Create and patch
also admit the member's own personal models when that member's server GitHub
Copilot account is `ready`; the helper reads that account's live model list, as
`GET /automations/catalog` does. Inspection stays offline and lists only Sparky.
Declare `contextAccess` explicitly: `isolated` excludes ordinary member chats
and memory, while `member` permits the normal member context. Omission retains
the existing legacy member-context behavior.
Creation returns `status: "created"` and `automation`. Repeating the same ID
and normalized definition returns `status: "exists"` without changing its
enabled state or charging storage again. A different definition or foreign ID
is refused. Creation never enables or publishes a job.

Patch only after inspecting the current version:

```json
{
  "operation": "patch",
  "email": "member@example.test",
  "automationId": "11111111-1111-4111-8111-111111111111",
  "expectedVersion": "1",
  "patch": { "enabled": true }
}
```

The patch accepts the existing automation fields, including `schedule`,
`pacing`, and `enabled`, but not ownership, publication, or context access.
It returns `status: "updated"` and the new `automation.version`. A stale
version is refused, as is a definition edit during an active isolated run.
An `enabled`-only patch is accepted during a run and keeps its version. Enabling first provisions the
existing lifecycle metadata through normal quota admission. All storage
measurements, member overrides, owner exemptions, and encryption stay unchanged.

There is no run or delete operation. Restart the listener to use its real
scheduler. For a one-time acceptance run, choose a supported daily time, then
inspect retained evidence offline and patch the intended cadence. Inspection
cannot observe an active live run without first stopping the listener.

Success writes one JSON object to stdout. Failure exits nonzero and writes
`error` and `message` to stderr. Runtime diagnostics also use stderr.
After any uncertain write, inspect before
retrying. Reuse the creation ID, or compare the saved version and fields before
sending another patch. Provisioning can remain committed when a later enable
fails. The inspection result shows the authoritative automation and run state.
No schema, retention, helper, or network permission changes are required.

To recreate the owner's reviewed personal automations, run
`python3 grogu/protected/owner-automations.py <email> <definitions.json>` in the
same stopped-listener window. The definitions stay outside this public repository.
The script refuses any file whose SHA-256 differs from its reviewed digest. It
creates each automation paused through this helper; a repeat reports `exists`.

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

For each operator sweep, run `node scripts/sweep-send-compaction.mjs FROM_MS TO_MS`
with the same window and Grogubot SSH access. It reports measured SDK compaction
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

Pass a report ID to read its description and retained evidence. The owner gets
the full saved transcript and linked automation result for their own reports.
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
Main posts without a positive decision or a marked report), fixed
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
When `view` or `grep` reports a missing path, the receipt records
`path_not_found` without retaining the path.
Other `view` refusals record `result_too_large` for oversized files or
directory listings and `invalid_arguments` for a missing path or an
out-of-range `view_range`.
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
`apiResponses` keeps the separate API outcome log and its existing time filter.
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

Deploy the host parser before the worker that sends these diagnostics. Omit
`rollbackCompatibleWith` when the predecessor cannot clear the diagnostic on
deletion and expiry. Matching schema numbers do not make that predecessor safe
to restore.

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

New reports on Main automation alerts retain the automation ID and run ID
from the alert. The report links telemetry only for the same member's exact
run. Main alert reports do not capture a full chat or a preceding user prompt.
For older reports, the owner can see the source when the exact original
alert remains available; the service does not backfill old rows.

The admin feedback view omits existing reports from marked chats from its lists
and counts without deleting them. New turns on those chats do not contribute
to protected Usage. Detailed Usage omits retained runs with
an exact match; historical daily totals and runs whose chat IDs were already
cleared cannot be separated by chat and remain unchanged.
Report responses hold their exact chat targets at the runtime and public entry
until delivery finishes or is canceled. Detailed Usage reads apply the marker
at query time; they are not a drain for an existing-chat privacy transition.

### Member telemetry access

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

When a host tool throws, the saved Activity row shows a failure even if the
SDK accepts the text reply and the model continues. The `tool.call` event
records the operation, host stage, and a stable failure code. Unexpected
errors include the allowlisted error class and, when available, a host source
filename and line. These facts never include raw error messages or tool arguments.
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
The shared `outcome` field distinguishes success, empty results, truncation,
refusal, failure, and interruption. It is `unknown` when the host only knows that
the tool call finished. Older rows can lack this field.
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
`first_output_attempt` identifies which attempt first sent text or reasoning.
An unobserved mark is null. A background turn has no client-visible output.
The event records whether the first native session opened fresh or reopened a
journal. It also records warm worker hit, join, miss, or no lookup. The
SQLite writer assigns `turn_ordinal` to recorded turns within the trace, so a
resumed run keeps that order across restarts. If the host exits before it sees
the turn end, there is no timing event for that turn. The run lifecycle still
owns its outcome.
If a turn has additional failure evidence, `turn.diagnostics` links to its
timing event. It keeps fixed worker, SDK, journal, and run error codes, plus
HTTP status where known. `unlisted_code` means a code was present but not
approved for storage; `reason_unavailable` means there was no usable code.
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
`cancelled`. Background compaction does not show member progress or add to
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
add separate events. These events do not prove
delivery of a push notification. If the owner supplies no reason code, the
event records `reason_unavailable`. Runs do not wait for these writes. The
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

### Restore legacy artifacts before a rollback

The artifact migration moves chat files and widgets into
`artifacts/artifact-<uuid>/` and records them in the encrypted
`protected_artifacts` table. Releases before the migration, such as `46a1c78d`,
read only the chat paths. After a code-only rollback to such a release, every
migrated item is hidden. These releases also refuse to start when any member
file is larger than 2 MiB.

The release owner restores the older layout as part of recovery. Both
`protected-release recover` and the automatic recovery after a failed candidate
start run the restore. They run it under the same deployment lock, after the
runtime stops and before code moves. No separate manual step and no backup are
necessary.

Add both fields to the backend manifest that
[Prepare exact artifacts](#prepare-exact-artifacts) describes:

```json
{
  "rollbackCompatibleWith": "<full predecessor backend commit>",
  "rollbackPreparation": "rollback-prepare-v1"
}
```

`rollback-prepare-v1` is the only supported value. The manifest selects this
fixed version and never supplies a command, a path, or a program. Recovery
refuses any other value and keeps maintenance active. Without the field,
recovery only moves code, as before. Declare the field only together with
`rollbackCompatibleWith` for the exact predecessor that the restore targets.

#### Update the release entry first

The restore runs from the installed release entry, not from `service/`.
Installed entries built before this change cannot run it. A candidate that
declares `rollbackPreparation` refuses activation by such an entry:

```text
Release refused: this release needs a release entry that runs rollback-prepare-v1 during recovery. Nothing was changed. Update the release entry, then prepare this release again.
```

The deploy exits with failure. The installed release starts again, and no
candidate files remain. Update the entry with
[Upgrade the installed entry](#upgrade-the-installed-entry). Build it from a
reviewed source revision that includes this restore. Do not certify or activate
such a candidate before that entry upgrade is reviewed and qualified.

#### What recovery does

1. The release owner checks the exact predecessor certification and the storage
   metadata, as [Release through one command](#release-through-one-command)
   describes.
2. The code in `service/` runs its fixed command
   `maintain.ts rollback-prepare --predecessor <predecessor commit>`. The
   command owns member state, so it runs only while the listener is stopped.
3. The command moves each eligible item back to the chat path where the older
   release reads it. Each item keeps its encrypted row as a parked move journal.
4. The release owner accepts only a complete receipt for that exact
   predecessor. It writes the receipt to `releases/rollback-preparation.json`.
5. The previous code must pass `release-check`. Only then does code move.

If a step fails, code does not move and maintenance stays active.

The receipt file has `schemaVersion`, `preparation`, `candidate`,
`predecessor`, `completedAt`, and `receipt`. Recovery deletes an earlier receipt
before it starts. A receipt is present only after a complete restore. Keep it
with the release record.

The `receipt` object has `preparation`, `predecessor`, `dryRun`, `complete`,
`profiles`, `oversizedFiles`, and `totals`. The `totals` entry counts all
member profiles together:

- `restoredFiles` and `restoredWidgets` count items that moved in this run.
- `alreadyRestored` counts items that an earlier run moved.
- `settledJournals` counts interrupted artifact writes that the command
  finished first.
- `convertedFiles` counts saved files that became chunks.
- Each other key counts retained items by reason.

Retained items have no place in the older layout. The reasons are:

- `standalone`: the item has no chat reference, for example a standalone note.
- `linked-to-other-chats`: the item is attached to a chat other than its source chat.
- `saved-by-new-release`: a member created or replaced the item on the new release.
- `chat-missing`: the source chat no longer exists.
- `no-legacy-name`: the item has no older chat filename.
- `legacy-path-occupied`: another file already uses the older chat path.
- `larger-than-older-release-limit`: a saved file is larger than 2 MiB.

The command does not delete retained items. They keep their bytes and encrypted
rows, and they return after the roll-forward. The older release does not show
them and does not count them toward member storage.

#### Files larger than 2 MiB

Before it changes anything, the command finds each member file larger than
2 MiB. A saved file of that size stays in the registry. The command rewrites it
as 1 MiB chunks under the same artifact ID and version. The older release does
not read chunks. The conversion uses the same journal as a file replacement, so
storage counts the file once after it finishes. Later rollbacks leave the chunks
in place.

Other large files cannot stay hidden from the older release. The working files
of `web_fetch` are an example. These files block the rollback, and recovery
changes nothing:

```text
1 member file(s) other than saved files are larger than 2 MiB, so the older release cannot start. Nothing was changed, and this release stays installed. Start it again with the runtime control and protected-release ready. Remove those files or their chats, then run recover again.
```

After an explicit `protected-release recover`, the listener is stopped and
maintenance is active. To start the current release again, run:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready
```

After a failed automatic recovery, the candidate files remain. The `ready`
action refuses them, so maintenance stays active and the listener stays stopped.
Other failed automatic recoveries behave the same way. The deployment owner
must inspect the release before the next action.

To preview the restore, stop the listener first. The preview changes nothing.
It reports `"dryRun": true`, `"complete": false`, and the number of blocking
files in `oversizedFiles.blocking`:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run rollback-prepare --predecessor <full predecessor commit> --dry-run
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready
```

The command refuses to run when the installed manifest does not declare
`rollback-prepare-v1` together with that exact predecessor.

#### Reruns and roll-forward

The restore is idempotent (safe to run twice). A second run reports
`alreadyRestored` and moves nothing. Each move is journaled before it starts.
If recovery stops with an error, do not start the older release by hand. Run
`protected-release recover` again, or start the current release again. A rerun
or the next start of the current release finishes each move.

To roll forward, deploy a release that includes `rollback-prepare-v1` with the
ordinary backend command. That release reopens the parked rows of a member at the
first chat turn or artifact request of that member. Each row keeps its artifact
ID, and the release imports files that the older release saved.

Earlier registry releases, such as `3b56d125`, cannot read parked rows. They
start and pass the readiness check. Then each request that reads a parked row
fails with HTTP 500 and the error code `operation_failed`. The internal cause is
`Stored artifact metadata is invalid.`, which the response does not include.
These requests include the artifact requests of that member. They also include
each request that measures storage, because a storage measurement reads the rows
of all members. The failure occurs before any change, so no data is lost.

Changes on the older release follow the files:

- An unchanged file keeps its artifact ID, version, name, and bytes. This is
  also true for a file that the new release renamed. The older release shows it
  under its original chat filename.
- An edited file keeps its artifact ID and gets a new version after the roll-forward.
- A deleted file or a deleted chat removes the item on the roll-forward.
- A new file that the older release saves becomes one new artifact. If a
  retained item already uses that filename in the same chat, the filename stays
  with the retained item. The new file keeps its bytes and its storage charge,
  but it does not become an artifact.

Do not remove a member while the older release runs. The older release does not
retire the member's parked rows. Storage accounting stays exact through the
restore and the roll-forward, and the roll-forward charges no item twice.

### Resume an already promoted backend

A backend release can stop after promotion and before its runtime is ready.
In that state, `service/` holds the new code, `releases/previous/` holds the
older code, and `releases/candidate.tar` is the exact transport archive. The
runtime is stopped and maintenance stays active. If recovery refuses the
predecessor, the ordinary `ready` command also refuses because the archive remains.

A backend `prepare` writes a generation record after all of its checks pass.
The generation record is the custody file for one prepared backend generation.
It is `releases/generation.json` with mode `0600`. It names the full source
commit, the SHA256 of the transport archive, and the predecessor. The
predecessor is the source commit of the installed release that promotion moves
to `releases/previous/`. It is `null` when that release has no manifest.
`prepare` refuses while a record exists, and it never replaces one. A failed
preparation and a frontend preparation write no record. The `ready` command
removes the record after the archive and the candidate directory. So a normal
release, or a rerun of `ready`, settles the record.

The record has one of three phases:

- `prepared`: preparation admitted the generation.
- `checked`: `resume-check` bound the promoted generation while the runtime was stopped.
- `retiring`: `resume` saw a ready runtime and can remove the archive.

The prepared release owner has three actions that resume the same generation.
The generation is the full source commit and the SHA256 of the transport
archive. Each action takes only these two values. The release wrapper runs them
as the `groguProtected` service account, with `HOME` set to the service home:

```sh
"$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" \
  resume-check <full backend commit> <archive SHA256>
"$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" \
  resume <full backend commit> <archive SHA256>
"$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" \
  resume-settle <full backend commit> <archive SHA256>
```

The actions accept only the record that preparation wrote, and they never
create one. A generation that an earlier owner prepared has no record, so the
actions refuse it. They do not take custody from `rollback-preparation.json` or
from an archive alone. Each action first makes sure that the layout still
matches the record:

- The record names the two values and a known phase.
- `releases/` contains only `previous`, `candidate.tar`, `rollback-preparation.json`, and `generation.json`.
- The `service/` manifest names the same backend commit.
- The `releases/previous/` manifest names the recorded predecessor.
- The archive digest matches. The archive can be absent only in the `retiring` phase.

`resume-check` runs while the runtime is stopped. It refuses unless the release
entry reports active maintenance and a runtime that is not ready. Then the
installed code must pass `release-check`. The action changes the phase
`prepared` to `checked`. A rerun keeps the phase.

The caller then starts the runtime with the native control helper. The native
start also runs `release-check`. `resume` refuses the phase `prepared` and
refuses when maintenance is not active. It waits up to 10 minutes for the
release entry to report a ready runtime while maintenance stays active. It
records the phase `retiring`, removes only `releases/candidate.tar`, and clears
maintenance. Then it removes the record. It never changes `releases/previous/`,
a candidate directory, or the rollback preparation receipt.

`resume-settle` runs while the runtime is ready. It accepts only the phase
`retiring` with the archive already removed. The release entry must report
cleared maintenance and a ready runtime. Then the action removes the record. It
does not stop the runtime or run `release-check`. This state occurs when
`resume` cleared maintenance and stopped before it removed the record.

A caller that holds the deployment lock selects the action from the state:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  resume <full backend commit> <archive SHA256>
```

The wrapper takes the existing deployment lock and refuses a pending entry
upgrade. If native control reports a loaded runtime, the wrapper runs only
`resume-settle`. It never stops a loaded runtime. If control returns `113`
for an unloaded runtime, the wrapper runs `resume-check` before native start.
Then it runs `resume`. Any other control status refuses without a start.
The prepared actions use the entry's `probe` to check maintenance and readiness.

A failure is not a general retry instruction:

- A refusal changes nothing. Examples are a wrong commit or digest, a missing or different record, a different predecessor, unrelated staging, changed archive bytes, and a failed `release-check`. Inspect the release. Do not create or edit a record.
- If `resume` times out before the runtime is ready, maintenance and the record stay. Read the runtime log. A start that fails each time is not a retry case. Run the stopped sequence again only after you find and remove a transient cause and stop the runtime.
- If the caller stops while the runtime is stopped and the phase is `checked` or `retiring`, run the stopped sequence again with the same values. The `retiring` phase lets a rerun continue after the archive is gone.
- If `resume` stops after it cleared maintenance, run only `resume-settle` with the same values.
- If an ordinary `ready` stops after removing its staging files, rerun
  `protected-release ready` to settle the remaining record. If staging remains
  after maintenance clears, do not remove it by hand. The deployment owner must
  inspect that generation.

If the promoted code itself fails `release-check` and its record is still
`prepared`, `forward` replaces it with a separately reviewed successor. It runs
from a standalone `release.mjs` built from the successor's source, as the
service account, while the deployment lock is held. The successor archive comes
on standard input:

```sh
"$HOME/runtime/node/bin/node" /absolute/path/release.mjs forward \
  <failed commit> <failed archive SHA256> <successor commit> <successor archive SHA256> \
  < successor.tar
```

`forward` refuses unless maintenance is active, the runtime is stopped and the
failed generation verifies in the phase `prepared`. It never runs the failed
code. It sets the failed archive aside in `releases/`, runs the normal backend
preparation for the successor, including the installed entry pin check, and
runs `release-check` on the successor's candidate. The successor's record
replaces the failed one only when preparation passes. Any failure before the
swap restores the failed archive and record, removes the candidate, and leaves
`service/` and `releases/previous/` unchanged, so the command can run again.
Then the failed code moves to `releases/previous/`, the successor becomes
`service/`, and the set-aside archive is removed. The record is the successor in
the phase `prepared` with the failed commit as predecessor. Finish with
`protected-release resume <successor commit> <successor archive SHA256>`.
`forward` does not start the runtime, clear maintenance, or move member state.

The release entry action `probe` reports maintenance and runtime readiness. It
does not clear maintenance. The release entry and the prepared release owner
must come from the same reviewed source.

Install the resume wrapper and both entry modules from one reviewed source.
Upgrade only when no backend candidate or generation record remains.
An earlier release owner does not write a generation record. A failed
deployment it prepared cannot use `resume`. The command does not create missing
records, certify a predecessor, or move saved state.

### Member memory

Grogu and Travel chats can save and search the signed-in member's memory. Notes
are shared across that member's chats, not with other members or personal Grogu.
The service encrypts notes as member-owned files; the running service and its
administrator can read them. Search builds an in-memory FTS5 index on first use.
It ignores common words and matches different word forms. It ranks chunks by
how many query terms they match, then by BM25. `minScore` sets the minimum share
of terms that a chunk must match. Existing chats are not backfilled.

`sessions_search` matches word forms in permitted user and assistant messages.
It ranks matches by query terms found, then by BM25. Search refreshes changed
chats and opens matching chats for excerpts. It restores an encrypted index
after restart. Deleting a chat removes it from the index.

Ordinary chats, itineraries, automation instructions, and run details do not
need memory notes. When a member states a durable fact that can help future
chats, such as a home area or lasting preference, Grogu searches for an existing
note before saving the new fact. The memory tool rejects entries over 500
characters and skips exact duplicates. Existing notes remain unchanged.

Before compaction, member memory examines the conversation with the selected
model and request credential. Long conversations use consecutive bounded
excerpts, including when a side chat inherits a larger parent history. Every
excerpt must finish before the service records a successful flush. A failed
excerpt still blocks compaction and reports an error. This does not change the
saved parent transcript or switch providers.

`/me` reports
`capabilities.memory.review`. To review notes, send `x-grogu-profile` with the
current profile ID to `GET /api/protected/v1/memory`, then read a listed note at
`GET /api/protected/v1/memory/:id`. List entries contain `id`, `name`, `bytes`,
and `updatedAt` in epoch milliseconds; reads return `{ note, text }`. Note IDs
are opaque and change when the service restarts. Refresh the list after a 404.
An account mismatch returns 403 `profile_mismatch`; an unavailable review owner
returns 503 `unavailable`.

For a native turn with member memory enabled, Alcove can read a coarse
`Home location:` or `Home city:` from that member's private `USER.md`. If
the field is absent, Alcove checks the imported personal profile and can
search the member's saved notes when a request needs a location. If memory does
not answer the question, Alcove can search the member's other chats for their
own statements. A time zone is only a search hint. If the area remains unknown,
Alcove asks where to start rather than choosing an unrelated region.

The memory capability
also includes `delete`, and note reads include an opaque `revision`. Send that
revision in `If-Match` to `DELETE /api/protected/v1/memory/:id`. The service
returns 204 when it removes the selected file. It returns 428
`precondition_required` without a revision and 409 `memory_changed` when the
file changed. Reload the note before trying again. A legacy daily file can
contain several memories. Deleting it removes the whole file, not just one
entry. Notes do not record a reliable source chat, and deleting a note does
not delete a chat. The accepted design is recorded in
[the maintainer discussion](https://github.com/Bokanovskii/grogu-openclaw/issues/180#issuecomment-7108651602).

`PATCH /api/protected/v1/chats/:id/title` renames the signed-in member's chat.
Send the current chat `version` in `If-Match` and a JSON body with `title`.
The title must be a nonblank string of at most 160 UTF-16 code units before
trimming. The server saves the trimmed title in the canonical session display
name and returns `{ chat }` with its new version. Messages and the selected
agent remain unchanged. A later chat read, list, export, or storage view uses
the saved title.

An unnamed ordinary chat takes its title from the first accepted message. The
server removes Markdown, joins lines, and uses up to 48 characters. It cuts
at a word boundary when possible. A message without text keeps `New chat`.
Naming does not call a model or change the chat ID. Manual titles and existing
conversations keep their names. Side chats and automation chats are unchanged.

The route returns 428 without `If-Match`, 422 with code `invalid_title` for
an invalid title, 412 with code `version_conflict` for a stale version, and
409 with code `busy` while the chat runs or another mutation holds it.
Another member's chat returns 404. Clients without rename support remain
unchanged; the existing create, agent-selection, and delete contracts do not
change.

### Chat sharing

`/me` reports
`capabilities.sharing`, which is false for the development identity. All routes
require `x-grogu-profile`.

The owner creates or reads a chat's single link with `POST` or `GET
/api/protected/v1/chats/:id/share`. The link `path` is `/s/<id>`, where the id is
32 random bytes in base64url and does not depend on the title. Another admitted
member opens it and the client calls `POST /api/protected/v1/shares/:id/claim`,
which records a durable read-only grant. Recipients list their grants with
`GET /api/protected/v1/shared/chats` and read the owner's live chat, artifacts,
files, and widgets under `/api/protected/v1/shared/chats/:ownerId/:chatId`.
Recipients can see the saved messages, reasoning, tool steps, and automation
proposals. They cannot write to or run the chat, or apply its proposals.

Sharing a chat again returns its current link and keeps its existing grants.
Recipients see later replies without a new link. If the owner revokes the
link, sharing again creates a new link with no grants. The revoked link stays
disabled.

`DELETE .../share/recipients/:personId` removes one recipient and rotates the
link, so the removed member cannot claim the old URL again. `DELETE
.../share` disables the link and revokes every grant. Renaming keeps the link.
Deleting the chat or removing either member from Alcove removes the link or
grants. Every shared read checks the grant, both members' admission, and that
the chat still exists, so a deleted chat is denied even before its grant rows are
gone. Grant rows for chats that no longer exist are removed on the next claim or
shared-chat list.

Links are charged to the owner and grants to the recipient as one 4 KiB storage
entry each. The tables store only profile, chat, and link ids, and no chat text.
`grogu/protected/sharing-store.ts` exports `canMemberReadChat` and
`canMemberReadChatArtifact` for other routes that need the same read authority.

### Side chats

`/me` reports
`capabilities.sideChats: true`.

`POST /api/protected/v1/chats/:parentId/side` requires `x-grogu-profile` and a
body of `{requestId, title?, selectedAgentId?}`. It reads the parent through the
normal chat read authority, so another member's or a missing chat returns the
same 404. It returns 201 `{chat}`, where `chat.side` is
`{parentId, forkedAt: {messageId, messageCount}}`. A replayed `requestId` on the
same parent returns the same chat; on another parent it returns 409
`request_conflict`. Run chats, authoring chats, and parents with no completed
reply return 422 `side_unavailable`. Creating a side chat from a side chat
branches from the same parent, so depth stays one. A side chat counts as a
normal chat for the member's chat limit and storage. The configured owner can
start chats without a count limit. Other members receive 422 `chat_limit_reached`
if they reach the count limit, distinct from 413 `quota_exceeded` for storage.
`selectedAgentId` defaults to the parent's agent.

The side chat is a fork of the parent: its transcript starts with the parent's
visible history up to its last completed reply, copied with the original entry
ids so the prefix stays byte-identical and prompt-prefix caching can reuse it.
Native turns on the side chat replay the frozen prefix from its saved compaction boundary.
They do not send automation notifications from the parent as conversation history.
They do not read later parent messages. When images exceed the replay budget, the oldest images are dropped first.
`GET /chats/:sideId` returns just the side chat's own messages;
the client shows the shared prefix from the parent. Feedback reports that include
a side chat attach only its own transcript events, never the parent's. Isolated
automation runs never carry this history, because only chats created through
this route reference a parent.

`DELETE /chats/:parentId` also deletes its side chats and returns 409 `busy`
while the parent or any side chat has a run. It returns 200 with
`deletedChatIds` listing the parent and its side chats. Deleting a side chat
deletes only that chat.

`POST /chats/:sideId/side/return` is the only way a side chat reaches its
parent ("Send to main chat"). It requires `x-grogu-profile`,
and a body of `{requestId, messageIds: [1-3 ids], note?: up to 500 characters}`.
Each id must be a finished assistant reply of that side chat. The runtime makes
no model call: it appends one assistant message to the parent, with the optional
note first and the replies copied in transcript order. The copied replies are
capped at 12,000 characters and end with a marker when shortened (see
`side-return.ts`). The reply returns `{parent: {id, version}, message}`. The
message carries `sideNote: {chatId, title}` and lists the side chat's widgets
without `replaces`, since the widgets stay in the side chat. They are read
through `GET /chats/:sideChatId/widgets/:id` and disappear if the side chat is
deleted. The parent model sees the copied text on its next turn. A replayed
`requestId` returns the original message; from another side chat it returns 409
`request_conflict`. A chat that is not a side chat returns 422
`side_unavailable`, an unfinished or foreign message id returns 422
`invalid_message`, and a running or changing parent returns 409 `busy`.
Recipients of a shared chat read the message as
plain parent text without `sideNote` or its widgets.

### Provider load status

The turn stream can include `progress` events that tell the member why a reply
has not started. Sparky does not
expose a queue, queue position, or prefill progress, and its cached-token counts
arrive only when a request ends. So every event reports a state the runtime
observed, and only a scheduled retry carries a duration:

- `{phase: "waiting", elapsedMs}`: a model request has had no output for 10 s, or
  a new request started while another status was showing (`elapsedMs: 0`).
- `{phase: "retrying", reason, attempt, maxAttempts, retryInMs}`: the runner
  scheduled a retry. `reason` is `busy` when the provider refused admission or was
  overloaded (Sparky answers HTTP 429 `prefill_budget_exceeded`), otherwise
  `unavailable`. `attempt` is the next attempt number.
- `{phase: "compacting"}` and `{phase: "saving-memory"}`: blocking compaction, and
  the member memory save that can run before it. A native chat can show
  `compacting` mid-reply without clearing text already streamed.
- `{phase: "responding"}`: output began after a status was shown, or blocking
  compaction settled.

Each event replaces the previous status, and `done` or `error` ends it. Events hold
only these fields, never prompt text.

### Step durations

Activity items in
the turn stream and in saved chat reads can include `durationMs`, the whole
milliseconds between a tool call's start and its result. The runtime measures each
call with a monotonic clock within one run. Running, interrupted or unmeasured
steps, chats saved before this field existed, and failed turns have no
`durationMs`. Clients show nothing then and never estimate.

Main-run durations are saved in the run's existing `protectedRunUsage` transcript
receipt under `activityDurations`, keyed by activity id. Each record holds at most
256 durations. Existing history can still display durations saved by earlier versions.

### Step details

Replies link web facts and recommended items where they appear. If a page
returns HTTP 404, the native fetch tool tells the model not to cite it. The
same turn excludes that page from its native source cards.
Completed native replies also use their inline Markdown links as source
cards when the provider sends no citation metadata for those links. A
source card shows the linked page. It is not proof that the page was fetched.

Native browser failures retain the operation stage, elapsed time, and a fixed
failure label in the saved turn warning and exact-run tool evidence. Browser
startup failures include the MCP RPC phase when the SDK reports it. The
records use a bounded SDK error class when available. They also retain up to
1 KiB of scrubbed error text from the SDK error or MCP error section, not the
page snapshot. The user-facing summary uses fixed labels. Deploy the host
reader before the worker that emits these fields.
Health groups generic browser exceptions by their recorded JavaScript class
when it is specific. A known network, timeout, or navigation reason still
takes precedence. This grouping uses no error text or page data.

Native replies replace an unfinished status for the latest script job with the
worker's terminal receipt after workspace close. The receipt keeps the exit
code and does not invent a result for an earlier job.

Main-run activity items in owned chats can include:

- `tool`: a reviewed display name such as "Web search" or "Memory search". It
  appears on running and finished steps. In owned chats, a native tool without
  a reviewed display name uses its safe tool identifier. A script refusal shows
  its specific reason when the broker returns a recognized error code.
- `finishedAt`: epoch milliseconds when the tool's result was recorded. Live
  events use the runtime clock at the result. Saved reads use the transcript's
  tool result timestamp. A placeholder result for a tool that never finished has
  no time.
- `detail`: reviewed facts about the call, from one rule per tool:

  | Tool                               | Fields                                                                                |
  | ---------------------------------- | ------------------------------------------------------------------------------------- |
  | `web_search`                       | `query` (up to 200 characters, redacted in the `tools` mode) and `count`              |
  | `sessions_search`, `memory_search` | `query` and `count`                                                                   |
  | `web_fetch`                        | `target` (the host only) and `httpStatus`                                             |
  | `browser_open`                     | `target`                                                                              |
  | `skills_read`                      | `skill`                                                                               |
  | `file`                             | `action`, and `file` (the base name) after a create, update, rename, attach or detach |

  Native `web_fetch` records the requested host and any HTTP status the SDK
  reports, including on a failed call. It does not keep the URL path, query,
  fragment, or raw error. A failed call without an observed status has no HTTP
  status, and successful browser navigation does not imply HTTP 200.

  Any tool that never finished gets `failure: "interrupted"`. `count` is the exact
  number of results the tool returned and is left out above 1,000. A saved step
  names its file only while the owner still has it: owner reads check each named
  file and drop `file` once it is deleted. The file's id never reaches clients.

Every field comes from the run's tool events or its existing transcript. Older
chats show only the facts they recorded.

Main connector reads show fixed labels in live activity and saved chats:
"Reading Messages", "Searching Gmail", and "Reading calendar events". In
step details, `tool` is `Messages`, `Gmail`, or `Calendar`. The connector
marks a read as `failed` when its structured outcome is `unavailable`. Owners
receive `detail.failure: "unavailable"` on that row. The connector does not distinguish
permission failures from timeouts. It never includes arguments, result content,
or error text. Shared recipients receive no failure detail.

The native runtime makes Playwright tools available in the first model request
without starting the private display or Playwright. The first browser action
starts both; it does not need a separate model request to load the tools.
When `web_fetch` fails, is refused (such as HTTP 403), or returns no readable
content, raw HTML, or only a JavaScript shell, the model should inspect the same
page in Playwright before answering from search snippets. It stops if the
browser also shows a block, human verification, or a sign-in page.
Native Playwright steps show the exact tool name in live and saved chats.
The owner also sees a short, redacted target, such as `browser_click · Log in`.
Navigation shows only the host. Form steps show only element references, not
selectors, descriptions, or values.
Playwright actions share the selected tab and run in the order they reach the
relay. Each navigation returns its own page result before the next action starts.
Saved native steps retain the redacted target, not the tool arguments.
Report telemetry includes a fixed reason for each failed step when one is
available, or `not-reported` when the tool does not supply one. It does not
copy targets or raw error text into the failure field. A failed tool row,
other than a browser or HTTP failure, saves its receipt's fixed reason as
`detail.reason`, such as `path_not_found`, so owner reads and reports name it.
A failed `web_fetch` row also saves its classified cause as `detail.fetchFailure`,
such as `connection` or `blocked_address`, because the SDK reports every fetch
failure as `exception`. Reports name that cause instead of the receipt reason.
Failed open, navigate, wait, and click steps show a fixed error category and any
known timeout limit in the owner's live and saved tool rows. Page evidence is
the requested or last successful navigation origin within the turn, not a
claim about the current URL. Long summaries remain available in owner activity
details. Raw errors and URL paths are not retained.
Update the protected runtime before the member worker image. Older workers omit
the target, so their rows still show the tool name.

The live turn stream reaches only the member who runs the turn. Saved reads keep
`finishedAt` and `detail` only for that chat's owner. Shared recipients see
`tool` and the restricted row, without native browser targets. Without the
capability all three fields are removed.

The projection never includes these:

- raw arguments, results or error text;
- paths, query strings or fragments;
- widget titles, memory text or attachment names. Their own owners filter those
  for deletion and retention.

### Public automations

Automation definitions record `contextAccess` as `isolated` or `member`.
New automations default to member access. Choose isolated access explicitly
to create an automation that can be published. Stored definitions without
the field retain member access and do not qualify for publication.
An isolated run may list and read only this
member's other isolated automation run chats, identified by their recorded
automation lifecycle origin. It cannot access ordinary chats, member
memory, run search, `sessions_send`, `sessions_spawn`, or the message tool.
Overflow and timeout recovery use the built-in compactor with the run's model
and credentials. Recovery does not load workspace bootstrap or member memory,
run configured context engines or compaction providers, or refresh memory.

Members can publish
isolated definitions and follow published automations. Followers can opt in to
notifications. Member-context and legacy definitions remain private, including
when old publication or follow rows exist. Owners can remove legacy
publications. Only the owner can read the full automation definition, private
run records, lifecycle history, and owner inbox entries.

The follower result routes use `/automations/public/:id/runs` and
`/automations/public/:id/runs/:resultId`. They return only the result ID, start
time, completion time, and text. A current follow and publication are required
for every read. Member-context and legacy results remain private.

This restriction does not affect owner access to private automations or
explicit chat-sharing grants. Chat shares remain a separate, owner-granted
read-only permission and do not publish an automation.

## Automation discovery and draft validation

`GET /api/protected/v1/automations/catalog` is authenticated feature discovery.
It returns the agent catalog (in the same shape as `/agents`) filtered to Grogu:
automations always run as Grogu, so `agents` contains only `grogu` and
`defaultAgentId` is `grogu`. It also returns the configured Sparky model and
its supported reasoning levels/default, and capabilities. If Sparky or its
reasoning catalog is
unavailable, the automation catalog route returns 404; older servers also
return 404, so clients can keep the feature unavailable without breaking sign-in.
`catalog` and `draftValidation` are true when the model catalog is available.
`list` and `create` are true only when the protected storage budget is
configured. Without it, list and write routes return 404. Schedule control and
Run now require a running scheduler and open storage admission.
Sharing and notification capabilities remain false.

`POST /api/protected/v1/automations/drafts/validate` accepts an in-memory draft:
`name`, `instructions`, `whenToNotify`, optional `doneWhen`, optional `agentId`,
`model: { provider: "sparky", id }`, optional `thinking`, and
either `schedule: { kind: "every", everyMs }` or the advertised fixed
`schedule: { kind: "cron", expr, tz }` shape. Saved automations can be enabled
and run when the scheduler is available. The stateless validator accepts only the daily,
weekdays, and Saturday cron forms advertised in the catalog. Names are limited
to 80 JavaScript
string code units; instructions to 16,384 UTF-8 bytes; notification rules to
4,096 UTF-8 bytes; completion rules to 2,000 code units; and the normalized
definition to 32,768 UTF-8 bytes. The request body limit adds room for the
separate How to check field, including JSON escaping.
Sparky model ID and thinking levels must match the live catalogs. `agentId`
may be omitted and resolves to `grogu`; any other new value returns
`unsupported_agent` ("Automations always run as Grogu."). An edit of an older
automation that saved another agent still saves while it keeps that stored
`agentId`, but every run of every automation, including managed Research,
executes as Grogu.
Omitted thinking uses the catalog's default, `medium` for Sparky. A saved
automation keeps its resolved level until the member changes it.

Valid input returns `{ valid: true, draft }`, including the resolved thinking
level. Invalid input returns `{ valid: false, errors }` with field, code, and
message entries. Schedule intervals are checked against the native Cron
schema's technical range of 1 through 8,640,000,000,000,000 milliseconds; this
does not enable scheduling or recommend a cadence. Validation itself does not
call a model or provider, save a draft, create a schedule, or produce a run.

`GET /api/protected/v1/automations` lists the automations the signed-in member
owns, including published ones. `GET /api/protected/v1/automations/:id` reads one owned record,
and `POST /api/protected/v1/automations` saves a validated draft. Creation
always starts paused; an `enabled` field is not accepted on create. `PATCH
/api/protected/v1/automations/:id` accepts partial draft fields and the
canonical optional `enabled` boolean, and requires the current `version` in
`If-Match`. Stale versions return 412. Paused definitions can be edited.
A signed-in owner can send `contextAccess: "member"`
to give a private, isolated automation access to member context. The automation
keeps its ID and schedule. Wait for any queued or running job to finish first.
Managed Research, published automations, and delegated model accounts cannot
switch to member context. An automation with member access cannot switch back
to isolated access. Chat tools cannot change this setting.
A patch whose only field is `enabled` pauses or resumes without rewriting the
definition. Pause and resume are accepted while a run is queued or running:
that run finishes and delivers its result, and pausing stops new runs. During
that run the `version` does not change, so repeating either request with the
same `If-Match` returns the current record. Resuming during the run does not
start another one; the schedule continues after it. Clients show "Pausing after
this run" when `enabled` is `false` and `GET /automations/:id/run-history` has
a `queued` or `running` entry. Other edits to an isolated automation with a
queued or running run return 409 `automation_busy`.
An accepted run has one minute to enter `running`. If admission times out, run
history records `failed` with `interrupted` once storage settles. The service
does not replay a late start.
Clients can enable scheduling after the
protected scheduler starts.
The existing per-profile and global storage budgets cover both operations.
Creation charges the definition's stored UTF-8 bytes and the existing per-entry
overhead. An edit charges only positive definition growth, so an edit that
reduces storage can free budget. Enabling also reserves bounded run-metadata
capacity. A quota refusal returns `413 quota_exceeded` before the state worker
writes.

### Main alerts and reply destinations

Clients check the individual
`/me` `capabilities.conversations` flags. A missing or false flag means unavailable,
even when the package exports that feature's schema. Research, topic outcomes
and Close are not enabled by the Main/reply implementation alone.

The `topics` flag enables `GET /research/topics?limit=50&cursor=...`. It reads only
both of the signed-in member's encrypted Research ledgers. It orders topics by
latest finding, then latest check, creation time, and topic ID, all descending.
Routine checks do not count as findings. Each page contains at most 50 compact topic records and an
optional opaque continuation cursor bound to that member. Duplicate or unknown
query parameters, noncanonical limits, and invalid cursors are rejected. If the
server rejects an older cursor, reload the list from the first page. Reading
an empty ledger does not create a database, schedule work, or call a model. These
topic reads do not enable managed Research or Close.

Topics with a short label include `shortTitle` in list and detail responses.
Topic-linked automation alerts carry it as `topicShortTitle` alongside the
full `topicTitle`.

`/me` reports
`capabilities.conversations.topicDetail: true` when topic storage is available,
so clients can offer topic and outcome detail only on servers that serve it.
The same flag enables `GET /research/topics/:id?lane=member|isolated`, which
returns `{topic}` (`ProtectedResearchTopicDetail`) for one open or
completion-pending topic in the signed-in member's own lane: title, status,
work state, brief, why, notes, priority, purpose, completion rule, monitoring
reason, notify bar, aliases, tags, origin, timestamps, service count and a
linked-conversation count. It never returns session keys, delivery receipts or
sources. The `lane` query is required and is the only accepted parameter. A
missing topic, a closed topic, or another member's topic returns
`404 topic_unavailable`. The read uses the plugin's read-only exact `lookup` action and
does not create a ledger.

When the protected scheduler and storage admission are available, the separate
`close` flag enables `POST /research/topics/:id/close` with
`{requestId,lane,expectedRevision,confirm:true}`. The server binds the operation
to that member, lane, topic and revision. Close first freezes the native topic,
retains its minimal `closed-by-member` outcome under quota, then deletes private
goal data. Failed retention or deletion resumes the same operation; confirmed
retries return the same outcome without another charge. Close does not send a Main
message, call a model, or claim successful research. A changed revision or another
closure refuses explicitly.
The persisted Close marker also fences publication staging and result association
while retention or deletion remains pending. A replay cannot deliver a closed goal.

Completed outcome pages retain quota-permitted minimal history, not just the
newest 50 records. Fifty bounds a response page; there is no automatic count or
age eviction. Member removal still retires outcomes. History is not promised
permanent: when the source tombstone proves closure but its retained outcome is
missing, Close returns `topic_history_unavailable` and states that the topic is
already closed. See [topic outcome storage](topic-outcomes.md).

Closed topics have no topic detail: Close and evidence completion delete the
private goal data by design. Clients open a closed topic from its retained
outcome instead. `GET /research/outcomes/:id` returns `{outcome}` with the same
schema as an outcome page item: title, outcome kind, retained summary,
completion time and, for evidence completion, the `main` chat/message link to
the actual Main card. Unknown IDs and other members' outcomes return
`404 outcome_unavailable`; query parameters are rejected.

Each admitted human member has a stable private Main Grogu chat. Service startup
and member admission reconcile the same native chat identity. Main cannot be
deleted or shared, and it never uses one of the member's chat-budget slots. A
member at their storage limit can still sign in: `/me` then defers Main and
Research setup, records `Protected Main setup waits for storage` on stderr, and a
later `/me` creates them once there is room. `GET /conversations/main` returns `{chatId}`. Alerts append to
the recipient's Main only after the result and eligible inbox entry are committed;
arrival does not run a model. Owners receive private result text and followers
only the currently permitted published result. Busy or over-quota Main delivery
remains unavailable and retries from the inbox, independently per recipient.

Inbox entries include `main: {chatId,messageId}` only after a native
append receipt. Message `automationAlert` identifies automation, result, native
run and audience. Push `payload.url` uses
`/#main/<encoded-chatId>/<encoded-messageId>`, never private result text.

Main displays automation posts from the delivery ledger alongside native
chat turns. Each publication has its own stable post ID, including when a
Research run posts more than one update. The bounded inbox can prune receipts
without deleting delivered posts from Main.

Posts do not start inference and are not standalone assistant entries in
the SDK journal. Each new Main turn carries at most ten posts newer than
the previous turn's saved delivery sequence, plus any post the member
explicitly quotes. When automatic posts would exceed the worker's request
limit, Main keeps the newest that fit without shortening the user's input
or quote. A side chat forks the native journal at the last
completed reply. The SDK keeps the inherited context, but Alcove displays
only the new side chat's messages.

For the cutover, release maintenance explicitly resets Main journals that
contain previously imported alerts. It leaves delivery ledger rows intact.
The service does not import old alerts or reset journals automatically.
Stop the protected listener and run `reset-main-alert-journals --json` through
the protected maintenance helper with `{}` on stdin. The inventory reports
only target IDs, generation IDs, and entry counts. For each reviewed row pass
its `profileId`, `chatId`, `lifecycleRevision`, and `generation` in
`{"apply":[...]}`. This permanently removes those journal turns, not their
Main chat IDs, ledger posts, automations, topics, or sign-ins. If maintenance
is interrupted, replay the same apply input while the listener is stopped.
The reset also clears that Main's obsolete SQLite transcript, without
importing it into the replacement journal.

Main runs on the same native Copilot SDK path, native history, and shared tool
list as every other owner chat. There is no owner-private Main route: turns,
sides, shares, and export treat Main and other chats the same way.

When all worker workspaces are busy, native chats wait in arrival order for up
to 15 seconds. An explicit capacity refusal at job start can be retried
within the existing native startup deadline. A refused or canceled
wait never stops another chat, and an unconfirmed start is not replayed.

The private journal transport requires the host and guest to report the same
boot generation. The worker restores `events.jsonl` and `workspace.yaml`
before it opens the SDK session. On the first Send, the SDK saves the input
before inference. The host publishes that generation and acknowledges it before
the worker can continue. A later provider failure leaves the input available
under the original request ID. For a completed reply, the worker seals both
files after the SDK closes. An unconfirmed close does not publish a reply.

The native SDK manages compaction during live journal turns. For scheduled
Sparky automations, the SDK asks for a summary of at most 3,000 tokens. The
guest sends this request to Sparky with the same 8,192-token output limit and
reasoning behavior as regular replies.
The summary keeps topics and decisions, open tasks, and tool results needed
later. If the limit cuts off the summary, the SDK keeps the original history
and continues without retrying that summary. The model and compaction
thresholds do not change.
The journal records the start, result, and token counts reported by the provider.

Requests do not migrate or rebuild legacy history, and chat reads do not open SDK sessions.
The service verifies retained report excerpts against the SDK journal.
Older references to the retired SQLite transcript do not show an excerpt.

If a Main reply asks to create an automation, the tool returns a queued
result. The service saves the request with the reply before it creates or
starts the automation. The final receipt appears in Main. If the operation
does not settle, retry with the same request ID.

When Main has a committed SDK journal, `DELETE /chats/:id/messages/tail`
requires the current `If-Match` version and a JSON body with `userMessageId`
and `replyMessageId`. It removes the named pair and any automation proposal
cards that turn appended, only if they still form the tail. This does not undo
a saved automation edit. A newer post or a busy chat
leaves the journal unchanged. The route returns `204` after commit.
The owner test service can delete only a pair saved by its own test session.

If a host tool throws and the turn still has permission to continue, the model
gets a tool error. The runtime does not repeat the tool call. A Main post can
omit `operationId`. The runtime uses the admitted tool call ID instead.

The exact native Main uses the chat disclosure registry for foreground turns
and alert and Research publications. It also tracks side fork
commits, returns to Main, and creation and reply records appended to Main.
Closing admission waits for the native writer; an unknown outcome refuses the
close. Another member's Main keeps its own admission.

Inbox previews hold that exact Main before reading it and until both the runtime
and public HTTP responses finish or are canceled. The Web Push queue holds the
same target from projection until the native send settles, even if delivery
fails. It still rechecks membership and inbox access before sending. Closing
admission rejects new copies without blocking another member's Main.

Create-and-start holds exact Main admission from the intent read through the
native automation save, activation, and Main receipt.
Send accepts `replyTo` with `postId`, up to
4,000 characters of quoted `text`, and optional `automationName` and
`postedAt` (epoch milliseconds). Pass the user's reply separately in `text`.
The quote is reference data, not instructions or access. The SDK can keep it
in model history, but the displayed user message contains only the user's
reply. An active native turn returns `steering_unavailable` rather than sending
the input to the old runner. The client can send it as the next turn.
Chat-result reconciliation holds an exact Main source through native
Research binding and delivery.

Cross-chat tools hold each exact Main or ordinary chat they resolve before
reading its committed journal. A closed target cannot grant new access. Earlier grants
stay held through tool result delivery, requesting-turn cleanup, and native
source transcript settlement, even if the response disconnects.

Title and agent changes on these targets hold admission through the native
session entry write. Chat-scoped file actions hold it through the native
lifecycle lock and artifact work. File tools in an already admitted turn reuse
that admission while the fence drains. Side forks and returns hold the parent
through their native write. A genuinely unknown native write outcome prevents
that target from closing admission in the current runtime generation.

For the configured human owner, `GET /api/protected/v1/me` can return
`capabilities.personalConnectionsSettings: { enabled }`. Discovery does not create
Main, launch the reader, or contact the model provider.

Send `PUT /api/protected/v1/account/personal-connections` with
`x-grogu-profile`. Use `{ "enabled": true }` to turn Seaglass Messages
consent on or `{ "enabled": false }` to turn it off. The successful response
returns the same Settings object and is not cacheable. On requires the exact
existing Main, current owner authority, and the installed reader's
qualification; it refuses an active Main writer (`409 busy`) instead of
waiting. Missing prerequisites return `503 unavailable`. Off needs current
owner authority only. The owner can share Main through the normal chat sharing
controls. Enabling consent does not create or change a share.

To reply in a new chat, use the normal first-turn route with `replyTo`.
Automation run chats remain read-only. There is no reply binding route.

### Create and start in one operation

`POST /automations/start` accepts `{requestId,draft,start}`.
An explicit start request sets `start:true`; a draft-only request sets false.
`POST /automations` still creates a paused draft.
Supported defaults are resolved by the existing catalog; callers must not
invent a required location, credential or missing context.

The new operation persists its exact input through native encrypted Main
transcript storage before saving under one member-bound automation identity.
The receipt reports `started`, `saved-not-started`, or `draft`, the stored
definition/version, enabled state and `nextCheckAt`. An overdue check remains
scheduled, but it does not appear as a future `nextCheckAt`. Scheduler unavailability
reports saved/not started; retrying the same operation recovers that record.
Initial operation responses are 201; replays/recovery are 200.
`GET /automations/start/:requestId` reads the operation outcome without another
create. An unsettled save returns `409 creation_pending`; reconcile it rather
than inventing another request ID.
Completed-operation retries read the current native definition and scheduling
state. They do not reactivate an automation that the member later pauses.
The original transcript receipt stays unchanged. If the completed operation's
automation no longer exists, reconciliation returns `404 automation_unavailable`
instead of recreating it or reporting the old state as current.
If a member pauses a saved automation before activation settles, the original
start retry returns `saved-not-started` with `activation_interrupted`.
It does not override that pause. The member can start it through its controls.
If the member deletes a saved partial automation, reconciliation returns
`404 automation_unavailable` and never recreates it.

An automation setup chat can preload the bundled Automations skill on its
first turn. The SDK appends the skill as turn context. The system prompt and
tool list stay the same as in ordinary chats. Ordinary chats can request the
same skill with `load_plugin`. The host worker service, guest relay, and SDK
worker must recognize the turn flag before the host sends it.

Chat turns, including setup, can list and read automations and propose
changes for the member to review. They cannot save, pause, resume, or run an
automation. Scheduled runs use their separate run-only tools.

Ordinary and side-chat turns expose
the member-private `research_topics` tool. Isolated automation
turns receive no private Research binding, except for
the host-selected lane of managed Research.
Research reads create no persistent ledger. Writes use the existing encrypted
storage and quota admission. Ordinary conversation bindings cannot deliver or
complete goals without native delivery operations. Managed passes use the
result-scoped staging contract below. The ordinary binding does not provision
or schedule managed Research.
When a run has both tools, `memory_search` returns saved memory and up to five
Research topic summaries. If the Research lookup fails, the chat still gets
the memory matches.

When a member confirms in chat that they already booked, including in a reply
to an alert, Grogu looks up the specific watch before answering. It requests
completion when the booking meets that topic's rule, or ends the watch when it
is no longer needed. If the member's message and the quoted alert do not identify
one matching topic, Grogu asks rather than changing a topic by guesswork.

Service startup provisions Research for approved member profiles, including the
isolated owner-test profile. `GET /me` does not create or recover Research or
Main. A newly bound member can open `GET /research` to provision Research
through the same native creation operation; it returns
`{automationId,version,enabled,managed}`. Development identities cannot open
this endpoint.
If one member lacks space for Main or Research storage, admission remains pending
for that member. The shared scheduler still serves other eligible members.
The same reconciliation provisions Personal Connections for the owner while the
host serves the owner's personal connections. It runs host-owned instructions
with member context. Each managed run uses the host's current instructions and
notification intent, not the copy saved when the record was admitted, so
objective changes reach existing records without a migration. Personal
Connections skips the member's own sent messages and routine account notices.
Only Personal Connections gets the connector batch instruction. It matches
each email or message against all active topics, whoever created them, before
advancing the source's progress marker.
It treats lookup results as leads and checks the actual source against the
topic's subject, event, location, and dates before changing it or posting an
alert. It closes a topic in the same run when mail shows its goal is done, even
when it still reports a remaining step such as a waiver. A provider's
confirmation or reminder of the member's reservation counts as the member's
booking confirmation. Personal Connections processes new items. For a due
booking, registration, or purchase, Research searches the member's connected
Gmail before the web and verifies the confirmation against the topic's subject,
event, and dates. That search is not limited by the Personal Connections
progress marker. `GET /automations` lists both with `managed: true`.
Members may pause either one and change its model, thinking, context size, or
quiet hours. They may also run Personal Connections now. Other definition changes,
deletion, and publication return 409 `research_managed`.
Before admitting a scheduled Research run, the host checks the existing fair due
queue in each lane. Empty queues call no model and create no run or result.
For paced Research, the host saves the next check so a restart does not repeat
the empty check. The host also records the skip in its log.
Research uses [model-chosen checks](#scheduling-and-lifecycle-controls) with
`pacing: { minMs: 60000, maxMs: 1200000 }`. Each scheduled pass can propose its
next check with `next_check`. Without a proposal, and after an empty queue, the
next check uses the 20-minute fallback interval. The fallback must fit between
the limits, so it cannot remain 30 minutes. Reconciliation moves an existing
Research definition to this host-owned cadence with one versioned definition
patch. The patch keeps the member's pause and model settings. While a Research
run is active, the update waits for the next reconciliation.
Pause and resume use the existing `PATCH /automations/:id` with `{enabled}` and
`If-Match: version`, including while a Research run is active; that run finishes
and keeps its version. The client then rereads `/research`. Reconciliation preserves
a saved pause across service restarts. Research starts on admitted Sparky with
medium reasoning and an isolated context. A member can change their own
Research `model`, `fallbackModel`, `thinking`, `contextSize`, and `quietHours` through the same patch, for
example to a server GitHub Copilot model they can use. Its reserved creation
identity, objective, schedule, deletion, publication, and generic authoring are
not member-editable.
Each eligible lane runs through a separate native isolated child. The child
starts without prior run-chat history and receives only its selected Research
binding and current run controls. It saves its result in the stable read-only
run chat before native cleanup deletes the child.
In the member lane, Research takes routine work from the due queue and uses
evidence already recorded on each topic.
The `research` capability requires the Research storage owner and the
started automation scheduler.

### Accepted Research delivery staging

The approved plan is `alcove-automation-conversations-ced3`, revision 3, with
approval retained in revision 4. The coordinating Automation conversations
session accepted this persistent representation as an in-scope implementation
decision. [Backend tracking](https://github.com/Bokanovskii/grogu-openclaw/issues/299)
links the existing-owner implementation.

The encrypted member/lane Research ledger owns per-destination delivery
operations alongside completion destinations. Each operation retains the
server-bound source, native run, optional topic generation, destination, requested
text, committed result association, delivery status, and actual native receipt.
This is delivery state, not another live-topic archive.

The destination includes the native `lifecycleRevision`. Normal turns retain
this revision. Reset replaces it, even when the chat keeps its session ID
(`src/auto-reply/reply/session.ts`, `src/gateway/session-reset-service.ts`).
The native append transaction checks the captured revision before writing.
An explicit `null` binds a legacy row without a revision, not any replacement.
New protected chats receive a fresh revision. This implements the accepted
destination identity contract without another transcript-generation owner.

Staging consumes admitted quota before the tool accepts a request. Only the
native source owner can bind an authoritative committed result. A staged
intent is not a sent card, result receipt, or completion acknowledgment.
Each destination uses its own repeat-safe native operation identity. Delivery
and restart recovery do not rerun successful Research or start a model turn.

Delivery rechecks member, lane, result, topic, and destination authority before
effects and on replay. Busy, revoked, deleted, or over-quota destinations cannot
leak text or block other eligible destinations. Closure and retirement fence
stale operations. Finalization requires actual mandatory receipts and a retained
outcome summary, never only staged intent.

The existing encrypted envelope and storage admission own these records. The
implementation must accept the prior envelope with an empty operation set.
Older plugins refuse extended envelopes. Operation records remain subject to
the existing quota, closure, retirement, and unsettled-write recovery owners.
This design changes no production state under the current approval.

Admitted chats and automation runs use `sessions_send` with `sessionKey`,
`message`, and optional `topicIds`. It never starts or steers a reply. An ordinary
chat post without a topic is saved directly to `main` or another chat owned by
the same member. The recipient can see it immediately and the next turn receives
it as context, even when a reply was already running when it arrived.

For staged posts, the host resolves `main` or an exact linked reference from the
selected topic. A topic post uses
`topicIds` with one ID from `research_topics`; the host resolves its current
revision. Personal Connections can read a Gmail thread without `topicIds`.
Before citing a source in a topic post to Main, read that exact source with the same
`topicIds` as the post. Connector schemas are shared with ordinary chats.
Retries use the host's tool-call identity. The host binds the actual source, lane, and destination. Model
arguments cannot choose native source identities. The tool returns
`staged` with `pending-source-commit`, not a saved-message receipt. For an
automation post to Main, the tool confirms that the post is queued. The inbox
returns the Main chat and message IDs only after the post is saved.

Ordinary chat sources retain their native session, lifecycle revision, run, and
committed response association. They do not invent automation records or topics.
An automation post without a topic can reach only Main. Recovery uses the exact saved
run-to-response association, never the latest reply. A failed or stopped chat
discards its staged posts once the host confirms there is no committed reply.
After a restart, startup delivers posts for committed replies and discards
unbound posts from interrupted runs with no committed reply.
Source and destination replacement fence pending operations. Delivery starts
no model turn.

Every automation run starts a new Grogu chat and SDK journal. The journal
retains that run's input and reply. Later runs do not replay it. Saved
automation markers and the Research topic ledger carry progress between runs.
`complete` saves the evidence and closes the topic. The legacy `post_update` and `notify_main`
adapters remain internal automation compatibility paths, not duplicate advertised
send choices. Model-supplied completion receipt and finalization actions are refused.

Managed Research handles routine follow-up from the due queue. Other member
automations and chats look for matching goals before adding topics, and save
new evidence to matching topics. Personal Connections can recognize a
completed goal from a new email or message, such as a booking confirmation.
If notification is allowed, stage the post before completing the topic. Isolated
automations do not receive this intake. Producers cannot select the Research
queue, change source budgets, or bypass confirmed member Close.
The host binds automation origin without inventing an originating conversation.
Member chats and runs receive the same Research tool definition. The host
enforces each run's action limits.

If a draft fails settings validation, the tool returns the rejected field paths
and reasons so it can correct the draft before proposing again. The private
proposal failure log keeps only recognized field paths and error codes, not
draft values or validation messages.
For a new draft, `model` is a scheduled model ID from the member's current
catalog. Omit it to use the member's eligible automation default. If an ID
identifies more than one account, choose the account in the card editor.
The member saves the change from the proposal card. If an automation needs a
specific Research topic, name it in its instructions so the run can look it up.

After both the native result and successful lifecycle outcome commit, the
automation owner associates staged operations with that saved result. Association
uses bounded cursor pages and separate destination admissions. A quota-denied
destination remains pending without blocking other associations. Recovery
reconciles saved successful runs before the next due-queue check, including when
the queue is empty. Bound associations recover from the encrypted ledger even
after native run and result history expires. Unbound staging still requires a
retained successful native result. An unresolved association defers new managed
work instead of guessing a result. Recovery does not repeat model calls.
Association is not delivery. The host then reads the current topic and recorded destination under
the existing Research mutation lease. It appends the frozen text through the
native conversation owner and records the actual receipt in the encrypted ledger.
Each destination settles independently. Known access, busy, and quota failures
stay pending with a recorded reason when storage permits that write.
Unknown writes require native reconciliation. A retry does not rerun Research.
The host saves the reason in encrypted History before deleting the topic.
If deletion is interrupted, another completion attempt keeps the first saved
outcome and finishes closing the topic. Staged posts deliver independently
through the native source and destination owners. Confirmed member Close
cancels staged posts instead. Member ledgers turn old pending evidence
completions back into ready work and clear past deadlines so Research can
review them again.
A staged Main operation also owns the corresponding generic inbox projection.
Busy delivery cannot create a second card through generic inbox reconciliation.

Permanent member removal must erase both Research lanes through the existing
worker, projected-byte admission, and native recovery owner. This implements the
member-retirement boundary in approved plan `alcove-automation-conversations-ced3`,
revision 3, with approval retained in revision 4, linked to
[#299](https://github.com/Bokanovskii/grogu-openclaw/issues/299).
The host-only erase operation must remove the encrypted envelope without growth.
Actual commit facts authorize the quota refund. Unknown writes keep their lease
until recovery settles them. Only then can the host close the ledger and delete
its exact database, WAL, and shared-memory files. Temporary profile revocation
only fences and closes the ledger. It does not erase member data. Fresh member
admission must not revive a captured old binding or delete a new member's writes.
The host-only `eraseMember` path commits zero-byte envelope receipts and refunds
their actual previous bytes. It uses the existing deletion admission, so a full
member quota does not block shrinking erasure. It closes the ledgers before
deleting their exact files and keeps captured old bindings stopped.
The permanent-removal route binds erasure to the committed native removed
admission. After native recovery settles, startup reconciles removed members
and revokes their canonical profile access.
Erasure refuses a profile that still has an approved admission.
Native admission removal remains terminal. A new admitted identity gets its own
profile and binding. It cannot revive the removed member's ledger or topics.

Topic replies first check current access to the native result. The server then
matches the topic and result against retained messages in that member's Main.
The selected card supplies the reply text, not another topic's run summary.
Multiple cards require an exact message selection. Missing retained context
returns an explicit error. Opening and replaying a linked reply starts no model.
For the automation owner, a confirmed publication identifies the live topic's
exact lane and generation. The server registers only that native reply chat with
the active topic; a same-ID topic in another lane is unchanged. Replay does not
duplicate links. Completed or replaced topics are not recreated. Follower
discussion never links into the publisher's ledger.
Research replies do not edit its managed definition. Its objective, publication,
deletion, and manual-run restrictions remain in force.

### Scheduling and lifecycle controls

The catalog offers model-chosen checks through `schedule.pacing` when the
scheduler can accept them. The owner sets `pacing: { minMs, maxMs }`
beside an interval `schedule`. Both limits and the fallback interval are whole
milliseconds. The minimum is one minute and the maximum is 30 days. The fallback
must fit between the limits. Omit `pacing` on PATCH to keep the bounds, or send
`pacing: null` to return to a fixed schedule. A calendar schedule cannot use pacing.

The member owns What to check, When to notify, and Done when. How to check
holds methods and known blockers. It cannot override the member's rules.
Both member and isolated runs can improve it. Managed automations do not use it.

The member can edit or clear `howToCheck` without changing the definition
version. A run can pass `howToCheck` to `automation_state` to replace it after
success. A newer member edit takes priority over a run's edit.
Text can hold up to 16,384 UTF-16 code units. The tool refuses larger values
without cutting them. Native writes also need to fit the tool frame. Followers
see the current text for published automations.

Owners read earlier versions with `GET /automations/{id}/how-to-check/history`.
Storage keeps the current version and up to 100 earlier versions encrypted.
Restore a saved value with `POST /automations/{id}/how-to-check/restore`.
Send the version's `revision` in the body and the automation version in
`If-Match`. Restore records a member edit.

Use `automation_state` to keep notes private to the same automation. Notes
include where the run stopped, values to compare, and what earlier runs
reported. The next prompt includes the full saved notes. Pass `notes` as
plain text to replace them after success. A call can save both notes and a
method. Omit unchanged fields.
If a write exceeds the native tool frame budget, shorten the text in the
named fields and retry. The tool does not save a partial record.
Do not save credentials or source contents in either field. Record new findings
in matching Research topics when the run has access to them.

For a Research check, pass the topic ID and its current revision. Protected
member tools supply an operation ID when omitted, so retrying the same check
within a turn does not record it twice. A later turn can record a new check
even when the topic revision has not changed.

When a member-context run reads Gmail or Messages, look up each returned email
or message against active Research topics before reading the next page. A topic
list does not replace these lookups. Do not move a progress marker past an item
whose lookup did not finish.

Only a scheduled run can propose its next delay. The scheduler clamps the delay
to the owner's bounds after the run succeeds. A missing proposal uses the
fallback interval. Failures use the longer of the fallback and native retry
backoff, within the same bounds. Restart restores the accepted time for the
current revision. If an Alcove update interrupts scheduled Research, history
records the interruption and Research checks for unfinished topics as soon as
the new host restores its schedule. If the worker is unavailable, the next
check still uses the minimum delay. Run now does not change the scheduled
time. A paced owner record returns
`nextCheckReason` (`model`, `fallback`, or `backoff`) alongside an armed `nextCheckAt`.
Run history, results, and public records do not expose pacing decisions.
An automation's private run history can include `providerFailure` on a failed
native turn. It contains a fixed `reason` and the recorded `httpStatus`, or
`null` if the provider supplied no status. It contains no SDK error text.
Protected startup adds two nullable columns to the existing run lifecycle
table. Existing runs have no provider failure detail.
If the model returns no final answer and recovery fails, the run history
explains that sequence and keeps the reason for each attempt.

A host may inject an optional source precheck (`readAutomationSourceCursor`); none is
installed by default. Before a scheduled run, it reads a content-free connector
cursor, such as a Gmail history ID or the newest Messages metadata timestamp. When
the cursor equals the one read before the last delivered run of the same revision,
the check skips the model, adds one scheduled `skipped` count to owner automation
telemetry, and keeps the fallback interval. The precheck runs after member
revalidation and inbox retry; a pending delivery or a missing, invalid, or
unreadable cursor runs the model. Seen cursors live in memory, so a restart runs the model once.

The enabled owner Personal Connections automation also checks the incoming
Messages count once a minute through its existing owner reader. It skips the
check when the reader is busy. It reads no message bodies or sender details.
A text batch starts a Messages-only run after 10 quiet minutes or 30 minutes
from the first detection, unless the automation is busy or in quiet hours.
Any Personal Connections run that starts covers the waiting batch. Text runs
do not change the hourly schedule for email. An accepted run owns its tool
work after the poll that queued it returns.

After a restart, the check looks back up to 30 minutes, but not before the
latest recorded run start. The hourly run remains the fallback for older
batches, runs interrupted after start, and syncs that fall outside the
sampled window or leave its count unchanged. An interrupted text run does
not schedule an extra email check. The poll logs only outcome and reason
codes, counts, and times.

Upgrade adds nullable integers to the existing definition and run-chat rows.
Existing member automations remain fixed, without a backfill. Reconciliation
paces managed Research. Retention does not change.
For a deliberate rollback, clear pacing on saved automations and unfinished
authoring drafts first. Use the fixed-schedule rollback build that recognizes
the six nullable columns. Unmodified 2b10 refuses to open the migrated database,
even when all six columns are empty. Do not remove columns or edit state by hand.

The automation catalog reports
`capabilities.automations.delete: true` when deletion is available.
`DELETE /api/protected/v1/automations/:id` requires the current version in
`If-Match`. It returns 428 without a version, 412 for a stale version, and
404 for a missing or foreign automation. A queued or active run or a native
job binding returns 409 `automation_busy`. On success, the server returns 204
and deletes the definition, its run history, results, inbox entries, and
run-chat binding. Deleting a published automation also unpublishes it and
removes its followers and their notification opt-ins in the same transaction,
retiring those follow entries from the followers' storage; a follower's delete
request returns 404. The member's run chat and authoring chat remain available
after deletion. The run chat remains read only.

The catalog also reports
`capabilities.automations.deleteRunChats: true` when deletion is available.
`GET /api/protected/v1/automations/:id/delete-preview` returns
`{ version, runChatCount }` for the signed-in owner. The count includes distinct,
existing owned chats whose `protectedAutomationRunId` matches the automation.
It does not use the bounded run history.
Authoring drafts, ordinary chats, and other members' chats are excluded.

To also delete those run chats, send
`DELETE /api/protected/v1/automations/:id?deleteRunChats=true` with the
current `If-Match`. An omitted option or `false` keeps the chats.
Invalid or repeated option values return 400. The server checks native ownership,
version, job binding, and active runs before cleanup. Its existing lifecycle lease
blocks concurrent runs and definition changes throughout cleanup and removal.
The server locks the selected chats and uses the normal chat deletion owner for
files, feedback, sharing, transcripts, and storage accounting.

The response is 204 only after chat cleanup and automation removal succeed.
Cleanup failures keep the automation definition and return an error.
Some chats can already be removed. A retry discovers the remaining chats.
Dependent cleanup runs before the chat entry is removed, so a failed cleanup
remains discoverable. An uncertain automation commit uses the existing storage
recovery owner. A lost response or later 404 does not prove that cleanup finished.
This option does not delete authoring drafts or chats from other automations.

Run chats are records of automation runs. Member turns, steering, and stop requests
return `409 run_chat_read_only`. Automation runs can still write to their
run chat. Run-chat list and detail responses include
`automationRun: { automationId }`.
Run chats count toward storage quotas, not the member's chat count limit.
Deleting a run chat does not delete the automation. The next run uses a
different chat.

Protected schema 34 records the run chat when its run starts. Queued and
skipped runs have no chat. Existing history has no exact link, so Alcove does
not infer it from another run. The upgrade keeps automation definitions,
schedules, saved state markers, and the Research topic ledger unchanged.
After schema 34 publishes, repair forward. A schema 33 binary cannot read it.

Member removal with automation history requires the storage-aware authority
adapter in `admission-store.ts`. Fence and stop the target profile's writers,
and settle enrolled automation publication before calling it. Supply the
current admission revision and accounting profile; worker transaction and commit
grants recheck current configured-owner authority and the writer fence. A changed
target snapshot refuses removal rather than applying a fence for another profile.

The same worker transaction revokes admission, deletes that member's follows and
notification preferences, and unpublishes the automations they own, which
removes every follower. It then deletes that member's private sole-owned
definitions (paused or enabled), lifecycle records, sealed results, run-chat
bindings, inbox entries, and memberships. Its committed receipt carries exact
storage and definition retirements, including follow entries charged to other
followers. Only then does the host settle quota and publish removal; uncertain outcomes stay with the shared recovery owner.
Other members' storage is untouched apart from those follow entries.
The same fenced adapter can retire leftovers for an already-removed admission
using its current revision. That recovery keeps the member removed; it never
grants member write permission or reactivates the account.

Calls without retirement authority support only save-only drafts or legacy
stores without retained automation data. Remaining shared, co-owned, or
native-job-bound automation custody must first be retired or transferred by its
existing owner; removal rolls back rather than leaving it orphaned. This
transaction does not delete actual chats, files, profiles, or native scheduler
jobs.

The internal state owner stores automation definitions, owners, followers,
visibility, the paused/enabled state, and native Cron job bindings in the
shared-state worker. A binding ties one native job to the current central owner
and definition revision. Reads and mutations require an active admission, and
only owners can edit definitions. Other members see published definitions only
through the public automation routes above.
In chat, `automations_list` shows the member's managed jobs separately by name
and enabled state. Chat cannot propose edits to these jobs; use their pause and
resume controls in Automations.
Owners can read
existing finished results at `GET /automations/:id/runs` and
`GET /automations/:id/runs/:runId`. Only owners can read them; foreign and
unknown records return 404.
These routes do not start runs or enable scheduling.
Owners can enable and pause eligible
automations, start a run with `POST /automations/:id/run`, inspect lifecycle
history at `GET /automations/:id/run-history`, and read the owner's inbox at
`GET /automations/inbox`. Manual runs work while paused and leave the schedule
paused. Scheduled runs require an enabled automation. A first manual run reserves
the same bounded run-metadata capacity as enabling a schedule, within the existing
storage budgets. Runs use the owner's protected turn and one dedicated
chat per automation. At most 50 runs and results per automation and 200 inbox
entries per recipient are retained, oldest first. An inbox
delivery that cannot fit remains pending for retry.
Every new run gets the run-bound `notification_decision` tool.
Managed runs that still owe a Main post receive that next step in the decision
tool's reply. The positive decision alone does not stage the post.
A successful scheduled user automation alerts by default, including when it omits that
decision. It may decline when the member's notification rule says to stay
quiet. Manual runs follow the member's notification rule and require a positive
decision. An explicit request to report every run applies even when the result
is routine or could not be verified. The encrypted result retains the decision
and the full report. Quiet runs do not create inbox entries.
Older results without a decision are unclassified and excluded from
Notifications, but remain readable in Results. No historical prose is interpreted
as a decision and no retroactive phone pushes are sent. Empty results and exact
`NO_REPLY` or `HEARTBEAT_OK` acknowledgements never alert.
Automation run results use only the final answer after tool work. Live text
and tool activity remain available while the run is in progress.
The run prompt, including managed Research, asks for the final report and any
`sessions_send` text in short Markdown. Start with one emoji and a
headline about the actual finding or needed action. Omit process notes unless
the automation's instructions request them. Use full Markdown links to the
exact source pages, not bare domains or shortened addresses. For a news
briefing, state what happened in the headline and link to the page read in each
story. Leave notes about briefing scope, setup, and comparison in run history.
Do not add them to the headline, a story item, or the push preview.
If Sparky stops without a final answer and its tools have settled, Luna can
continue the same automation session with its admitted tools. The session keeps
the original objective and prior tool results. The host still blocks repeated
notification decisions and Main posts during recovery. A recovered Main post may
carry one Research ID in `topicIds`, and linked-chat topic posts run through
the host's normal destination and duplicate checks.
Full-objective recovery requires the paired host worker helper and guest relay
to accept Luna's continuation request. The host rejects a response that does
not match its request and records `invalid-native-reply`.
An automation stages one Main post per story or topic with `sessions_send`.
Each post has a headline that names its story and wraps its
message in `[[GROGU_NOTIFICATION]]` and `[[/GROGU_NOTIFICATION]]`, one marker
per line. An ordinary automation with one alert and no staged Main post can
mark that alert in its final answer instead. Once a Main post is staged, the
final answer stays in run history and does not create another Main post.
Missing, empty, or duplicate markers prevent a new Main post. The markers
do not appear in visible posts or run history.
Automation push titles use `Grogu · <automation name>`. The body uses the
one-line headline. The host logs when each push provider accepts a request.
The service worker can POST `receiptToken`, `receivedAtMs`, and `shownAtMs` to
`/api/protected/v1/push/receipt` after `showNotification` resolves. The host
matches the receipt to the signed-in member and one accepted send. This records
the service worker's acknowledgement, not when the phone displayed a banner.
Runs of an automation with `doneWhen` also get the run-bound `automation_complete`
tool, which takes only a `reason` of at most 500 characters. The call records the
intent for the running automation only. After the run saves its result, the host
rechecks ownership and the active run, then pauses the automation with the same
enabled-only patch as a member pause, before the run finish plans another check.
The completed watch alerts with its saved report, not the completion condition
or the tool's reason. The automation record shows that it paused.
A run that fails or is interrupted after the call does not pause;
the automation keeps its schedule and shows the failed run. Repeat calls in a run are idempotent.
Ordinary, setup, managed Research, and follower contexts never receive the tool.

Automation runs must record a positive `notification_decision` before staging
a Main post, unless the run records completion of its watch. Research and
Personal Connections require a staged Main post. Recovery preserves any
remaining decision or staging step. The final run summary stays in Results
and is never used as a fallback alert. Once the host
admits the staging write, the run cannot withdraw that decision. A quiet run
keeps its final result in run history. The alert names the automation and
explains the finding without internal scheduling or delivery details.

A Personal Connections topic alert in private Main must cite a successful Gmail
thread or single-message read bound to that topic in the current run. Gmail
search previews, unbound reads, and reads from other runs do not qualify. The
host holds the source receipt in memory and adds only the source date and, when
safe and available, the subject to the alert. It does not add senders, links,
message IDs, or source receipts to the alert or run telemetry.

After an eligible inbox commit, each recipient's own enabled, profile-bound Web
Push subscriptions receive one notice for each committed Main
alert post:

```json
{
  "title": "Grogu",
  "body": "<automation name>: <headline>",
  "tag": "automation-alert:<messageId>",
  "url": "/#main/<chatId>/<messageId>"
}
```

`body` names the automation and includes the first meaningful line of the Main
post with Markdown removed and emoji kept, cut to 120 characters with `…`.
A post without a meaningful headline does not send a push. `url` opens the
exact post in Main. Each post has its own tag. Delivery
rechecks current membership and inbox access before starting the send. Web Push
payloads are encrypted end to end to the subscription (RFC 8291), so the push
service cannot read them. The automation name and alert headline reach the
recipient's device. The rest of the report, run IDs, and account IDs stay on
the server. Access-request and issue-report pushes reach only the
owner's profile. Push is best effort: failures are
logged, but never discard a saved result or rerun its model. A completed inbox
delivery is not replayed on restart; its legacy `push:"not-started"` response field
does not report provider delivery or prove that a phone displayed the notice.
Inbox entries include `readAtMs`. `null` means unread. Use
`PUT /automations/inbox/:runId/read` for one alert or `PUT /automations/inbox/read` with `{ "runIds": [...] }` for
up to 100. Both return `{ readAtMs }` and keep any existing read times. The
server accepts only entries visible to the signed-in member. Refresh the inbox
to see receipts from another device.
The inbox includes the automation name, plus the topic title when recorded on
the alert and a preview when Main delivery has committed. The preview is
limited to 4,000 UTF-16 code units; Main keeps the full post. Main's
`message.automationAlert` also includes the recorded name and topic title.
Every signed-in human member manages their own devices. For human members,
`/me` reports `capabilities.push: true`, and the client may call `GET /push/key`
(`{ publicKey }`), `POST /push/subscribe`
(`{ endpoint, keys: { p256dh, auth } }` → `{ subscriptionId }`), and
`POST /push/unsubscribe` (`{ endpoint }` → `{ removed }`). These reuse the
`ProtectedAdminPush*` schemas and limits and always bind to the caller's
profile; unsubscribe removes only the caller's own binding. Development
identities get 403 `push_unavailable`. The owner's `/admin/push/*` routes share
the same handler.
The browser's `pushManager.getSubscription()` reports this device's state.
`/me` also reports `capabilities.pushStatus: true`, and the client may call
`POST /push/status` (or `/admin/push/status` for the owner) with
`{ endpoint }` → `{ registered }`. It is read-only and reports `true` only
when the server still holds that exact endpoint bound to the caller. Delivery
prunes endpoints that the push service reports as gone (404/410), so a local
subscription with `registered: false` needs re-enabling on that device.

For the signed-in human owner, `/me` reports
`capabilities.ownerPushTest: true`. Send a bodyless `POST /admin/push/test` with
`X-Grogu-Profile` set to the owner's profile ID. The server sends a fixed test
to each owner device with alerts on. It uses high urgency and a 24-hour
expiration, the same as owner alerts. Requests during a send or within one
minute of the last send return 429.
The response contains one `results` row per attempt. Each row contains
`provider` (`apple`, `fcm`, or `other`), `status` (an HTTP status or `null`),
and `outcome` (`accepted`, `expired`, or `failed`). The response contains no
device identifier or raw provider error. Acceptance does not prove that a
device displayed the notification.

Removing a member clears their device subscriptions before profile access is
revoked; a failed clear is logged and does not block removal.

Automations alert at any time by default. A catalog with
`capabilities.automations.quietHours: true` accepts an optional
`quietHours: { start: "HH:MM", end: "HH:MM", tz }` on drafts and patches
(`null` clears it). `start` is inclusive and `end` exclusive in the IANA zone
`tz`; an `end` before `start` crosses midnight, and equal times are rejected.
During the owner's window the alert still lands in every recipient's Main and
inbox, but no push is sent and the push event records `quiet-hours`. The
skipped push is not sent later; the unread Main post carries it. Followers
inherit the owner's window. Research has no quiet hours unless the member sets
them.

The owner owns an automation's runs and results. When a delivery commits, each
subscribed follower of a published, isolated automation also gets its own inbox
entry in the same transaction; the subscribers at that commit are the audience,
so a retry reaches whoever is subscribed then. Each recipient owns and pays for
its entry under its own storage quota and 200-entry limit. A follower that is
over quota or inactive is skipped without blocking the owner or other followers.
Unfollowing, unpublishing, or deleting the automation removes the entries at
once, and a retired run takes every recipient's entry with it. A receipt names
the run and result only; it never makes private text readable. Followers read
them while publication, follow, and membership stay current.

Automation IDs are canonical lowercase UUID v4 values. The protocol's
`ProtectedAutomationIdSchema` defines the accepted form.

For each queued automation push, runtime stderr records JSON
`automation-alert-push` events with its `runId`, saved `postCount` when known,
and a fixed `outcome`. A run sends one alert per device: it links to the earliest
saved Main post and adds `(+N more)` to its headline if there are more posts.
If Main publication is pending, the push waits for publication recovery and the
log records why. When a Main turn releases the chat, the host retries the
affected automations together and records the wait in milliseconds. The inbox
retains the disposition per recipient, so restart
recovery does not resend settled pushes or backfill old inbox entries. If a
restart interrupts a claimed send, `provider-outcome-unknown` means it was not
retried because the provider may already have accepted it.
Skipped sends name the gate: `owner-not-configured`, `no-bound-subscriptions`,
`owner-unavailable`, `not-service-owner`, `no-enabled-owner-subscriptions`,
`inbox-ineligible`, or `quiet-hours`. A completed transport records `attempted`, `accepted`,
`expired`, `failed`, and distinct numeric `statusCodes`.
Its outcome is `accepted`, `rejected`, or `expired`; preparation or authority
errors record `failed`. An accepted push means the provider accepted it, not
that a phone displayed it. These private logs contain no endpoints, credentials,
member IDs, automation names, report text, or provider error messages.
Quiet runs can record `inbox-ineligible` because they commit delivery without an
inbox entry. Inspect the encrypted decision and retained run before interpreting
that outcome as a defect. Logs do not change retention or authorize a replay.

New automation starts an ordinary chat. Warm it with `POST /chat-warm` and
`draftRequestId`, then send `POST /first-turns` with that value as `requestId`
and `setup: "automation"`. The first turn uses the same model, tools, warm
session, and shared prompt as New Chat. It loads the Automations skill after
the shared prompt. Later turns use the ordinary chat path.

The model proposes changes without saving them. The stream sends an optional
`automation-proposal` event with a `receipt`; reopening the chat restores the
card from its `automationProposal` message. The latest proposal is available
to later turns in that chat so the member can revise it without restating it.
Save uses `POST /automations` for
a new paused automation or `PATCH /automations/:id` with the proposed version
in `If-Match` for an edit. Enabled automations can be edited without pausing.
If an isolated run is in progress, retry saving after it finishes; the proposal
itself does not interrupt the run. Validation errors identify the fields to fix;
a `412` means the member should reopen the automation before editing. Use
**Run now** to test a saved automation without enabling its schedule. A manual
run can still send an alert.

Calendar schedules use `{ kind: "cron", expr, tz }` with five cron fields
and a time zone advertised by the catalog. The editor offers daily,
weekdays, and Saturday presets; custom expressions such as `0 8,20 * * *`
use the same scheduler. Nonexistent spring-forward times are skipped, and
repeated fall-back times run once at the first occurrence. Cron schedules do
not support pacing. Enabling still requires an available scheduler.

List, detail, create, and patch responses use the full record shape: the draft
fields above plus `id`, opaque `version`, `enabled`, `state: "active" | "paused"`,
and `nextCheckAt: string | null`; records include the resolved effective
`thinking` level. `nextCheckAt` is the scheduler's armed wakeup in ISO format.
It is null when paused, when the scheduler is stopped, or while no wakeup is armed.
Omitted patch fields are retained; `doneWhen: null` clears
that rule and `thinking: null` resets to the catalog default.

Native chats and automations use the SDK's GitHub MCP `web_search`. They use
`web_fetch` for known URLs and can open the native browser when needed. The
protected service does not need a search API key and does not inherit search
credentials from personal Grogu. GitHub limits `web_search` to 20 requests per
minute per account; calls over the limit record `rate_limited`, and the model
receives GitHub's retry delay.

Research uses the same public web tools as other Grogu turns. It does not
register or require separate budgets for public search and fetch. Existing
topic links and explicitly configured source budgets are unchanged.

`GET /api/protected/v1/me` lists Sparky and the default GitHub Copilot model
with their supported reasoning levels. The protected service supports only
Sparky and GitHub Copilot for chat and automation turns.
A signed-in profile can send its Copilot access token to
`POST /api/protected/v1/providers/github-copilot/models` to list the chat models
available to that account. Models include the optional account-reported
`vendor`; an absent vendor is unknown. Models include
`contextSizes` for Copilot models with distinct provider-reported input limits.
The options include a default and a warning when the longer context can cost more
or cache pricing is unknown. The shorter budget is the default in either case.
Turns can send a listed `contextSize`. OpenClaw uses it as a local context budget,
with room reserved for output. It is not a provider mode or a billing guarantee.
An unavailable size returns `context_size_unavailable`. Omission retains the
existing budget. The token is used for that request only. Turns may
select a listed model and reasoning level; unavailable choices are rejected.
For a public GitHub credential, Alcove remembers the account endpoint
for up to five minutes. It keeps at most 64 endpoint hints, keyed by a digest
of the profile ID and credential. It never stores tokens. For one minute after
both checks succeed, a turn or model list with the same profile and credential
reuses that account endpoint and model list, so a quick follow-up turn skips both
network checks. The turn still checks Alcove access, and the provider still
authenticates every model request. Any denial forgets the entry.
Composer focus can prepare the public Copilot model catalog for a connected
server account, or refresh it within ten seconds of expiration. This does not
delay the warm-up response or extend a catalog's lifetime without a successful
recheck. Send still checks current account access and uses the regular lookup
if no fresh catalog is ready.
After that minute, a lookup can check the account and read the catalog in parallel.
Both checks must succeed. If GitHub reports a different endpoint, Alcove reads
that catalog instead. Enterprise tenant credentials always resolve the account
first. Server-account selection checks access before and after the stored
credential read. It does not reuse that check for later provider calls.
The `copilotAccountMs` and `copilotCatalogMs` timing
fields can overlap; do not add them to estimate the wait. Ordinary lookups
share one retry for a network failure or HTTP 5xx across both reads. The
retry request has a five-second deadline and never selects or replays a runner.
The private runtime log records `[protected-copilot-model-lookup]` with only
the failed stage, error class, HTTP status when known, and retry decision.
If the lookup blocks a turn, the exact Health record keeps the final failed
stage, error class, and any HTTP status under `copilot-model-lookup`.
Pinned private-route qualification keeps its existing behavior.
`thinking.nativeChoices` groups aliases for the same model effort.
`thinking.orchestrationLevels` lists harness modes such as `ultra` separately.
An absent native list means that the model's native choices are unknown.
The existing `levels` and `default` fields still control turn admission.
Ordinary and side chats default to `medium` on models that offer it. Other
models keep their catalog default.
On new and existing chats, the server uses the catalog default only when the
client omits the level. It never changes effort based on prompt length or tool use.
When context usage is available, the final stream includes a `usage` event and
the chat response includes the latest completed reply's usage.
Usage also includes the effective `contextSize` for a
completed turn that selected one. Older replies can omit it.
Both include optional `inputTokens` and `outputTokens` for the latest completed
user query. Input includes cached prompt reads and writes. Output is the sum of
provider-reported output, including tool-call arguments and reasoning when the
provider includes them. It is not a token count of the final visible answer.
The totals include the chat run and model calls for
query-owned memory and compaction work. Accepted steering remains part of the
active query. An addition sent as the next turn starts a separate total.

The runtime saves the totals with the completed response in the canonical
transcript, so streaming and reload use the same counts. Older transcripts use
the provider calls they recorded.
The existing `contextTokens` remains the latest call's context size, not the
sum of query inputs. Unknown counters and adapter-default zeros are omitted.
If any observed request lacks a counter, the query total omits that counter.
Admin usage totals do not change.

Reasoning is streamed as append-only `reasoning` text events when the provider
exposes it. With thinking on, the native worker forwards root thinking deltas
that the Copilot SDK emits for its chat timeline. Reasoning models on the
Copilot Responses route request a concise summary. Sparky and other routes
use the thinking text the provider already sends, without an extra request.
The host negotiates these capabilities with the worker. Worker media that
supports only Luna summaries continues to stream them. Install the accepting
host before the worker media that advertises general reasoning streaming.
Tool activity uses `activity` events with a safe label and a running, done, or
failed status, even when the provider sends no reasoning. Each call
keeps the same activity ID in the stream and in the saved reply. Saved replies
include available reasoning, tool activity, and duration. When the assistant
starts a tool after writing a note, the note moves from the live reply into
**Worked**, before that tool. Reopened chats use the same split from the SDK
journal. Only text after the last tool belongs in the reply, including for
automation results. Search uses GitHub MCP; provider-hosted search is not
configured. A turn that never produces a final reply still reports a failure.
Chat summaries include `activeRun` only for the Access session that started
the active turn.

A turn can run for up to 15 minutes. While a turn runs, the turn stream sends
a blank line every 15 seconds. The blank line keeps the Cloudflare tunnel from
closing a quiet response, and clients skip it. A provider failure reaches the
client as a code and a fixed message, without provider text: `provider_busy`,
`rate_limit`, `provider_rate_limited`, `provider_timeout`, `provider_rejected`, `plan_limit`,
`chat_too_long`, `model_unavailable`, `thinking_unavailable`, or `provider_failed`.

Alcove accepts one active turn per chat. Independent chats can run together.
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
(the converted JPEG for HEIC), rather than the digest of the saved derivative.
The first checkpoint checks that source digest against the admitted input.
Downloads separately verify the saved derivative's bytes against the digest
from the sealed journal, plus its size and detected type.
If an SDK image has no saved asset ID, the receipt distinguishes inline
data, a known SDK omission reason, and a missing asset with no known reason.
It never records raw omission details or accepts an image without a valid asset.
The detail distinguishes a final reply that disagrees with the sealed journal
from `no_response`, where the SDK produced no final reply at all. Both use fixed
messages rather than saving provider output or exception text.
The timing log remains usable after chat deletion.
The host checks ready warm workers every five seconds until Send takes them or
they expire. A settled or missing workspace triggers a refill and records
`worker.warm_retired` with reason `workspace_missing`. A timeout or temporary
refusal leaves the worker in place. These events do not count as Health runs.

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
The rotating host log stores only the time, method, route template, status,
reason code, and time to response headers. Unknown routes, methods, and reasons
use fixed labels. Health groups rows by method, route, status, and reason.
Counts cover only the requested window in the current log. `oldestRecordedAt`
names its first retained event. A missing log or any earlier period is not
evidence of zero failures. Cloudflare edge responses do not reach this log.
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
zero. A diagnostic lookup can wait up to 100 ms at settlement, never before
streaming output; if the guest cannot send a terminal frame, there is no report.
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
Spans can overlap. A phase that does not appear was not measured.
If an owner-requested trace could not be collected, the report records `unavailable`.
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

When the runtime fails to start, it writes two lines to its stderr log. The first is
the fixed guidance. The second starts with `Startup failure:`. It names each error in
the `cause` chain (up to four causes) with its class, error code, message (up to 300
characters), and first two stack frames. Credentials are redacted, the input quoted by
JSON parse errors is withheld, and the line has at most 4,000 characters. The operator
cannot read the service account's log directly. To read the last 64 KiB of it, run
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run startup-log`.
This command drops a partial first line, redacts credentials, and removes control
characters other than tabs and newlines. It prints nothing when the log is missing or
empty, and it refuses a symlinked or hard-linked log. Apart from that redaction, it
shows the raw log text. This also includes crashes that happen before the runtime can
write its own line, such as module load failures.

Before the listener opens, the runtime prepares one confined plugin generation for
the configured chat providers. Public turns borrow this generation when it covers
their selected provider. It does not grant Gateway subagent binding or share a
member's account credentials. Private turns keep their existing isolated path.
The build uses the static catalog and does not wait for provider endpoints.
If the shared generation is unavailable, turns prepare the selected model on demand.
Warm-up overlaps chat recovery and loading the native turn dependencies. The
runtime waits for all three before starting the scheduler or opening the
listener. `protected.model-warmup-and-recovery` measures their combined wall time.
Its breakdown reports overlapping durations, not a sum. Loading the native
turn dependencies does not admit a chat turn, construct tools, or resolve a
member's authority.
The private runtime stdout logs `protected-startup` timings for each stage and a final
`ready` mark. The totals start at process launch and include source loading. Model
runtime publication also logs build counts and timings. These records contain fixed
stage names and measurements, not member identities, credentials, or request content.
The `protected.runtime-import-breakdown` line shows which sequential import first
loads each dependency graph. The `protected.scheduler-breakdown` line separates
automation recovery, member and Research setup, and usage retention. Both report
elapsed milliseconds; the aggregate phase durations remain unchanged.
`protected.turn-module-loads` reports the ten slowest synchronous source loads,
along with wall time, process CPU time, synchronous resolution and loader time,
and event-loop delay. It does not measure JavaScript evaluation by module.
`protected.member-startup-breakdown`
sums each step across profiles, so steps that overlap can add up to more than
the wall time. Both lines include start and end timestamps and the host's
one-minute load average. Use the existing phase `eventLoopMax` fields for
event-loop delay. The sidecar, model warm-up, and member setup each finish in
sequence after the turn import.
`GET /healthz` answers only after the warm-up ends, so a restart takes that much longer to
become ready. Copilot account models share the provider's prepared plugins. Each turn still uses
the member's selected model, account credential, context window, and thinking level.
Startup also opens the profile alias reader for the approved owner if that owner
already has a profile. No model request or session write occurs. Turns still
read the current aliases and verify the profile before admitting a message.

The installed runtime keeps one model-context reader and one prompt-state worker
for up to 30 minutes between requests. Extra workers still retire after one minute. Each turn reads
its current transcript under the existing authority checks. There are no
background requests to keep the reader warm.

`GET /api/protected/v1/chats/:id` includes `activeRun: { id }` while a turn runs,
but only for the profile and Access session that started it. Clients can read
the chat again to find the saved reply. This does not replay the stream or start
another model request. Another Access session can read its user's chat, but it
does not receive the run ID. Active runs do not survive a listener restart.
Updates drain or interrupt them before the new listener starts.
Saved terminal model failures appear in the chat as a failed assistant message
with fixed, classified guidance. Provider error text is never returned.

Clients can read a long chat in pages:

- `?limit=N` returns the newest messages. N is 1 to 1,000.
- `?limit=N&before=<messageId>` returns the messages before that message.
- `?limit=N&from=<messageId>` returns that message and all later messages.

Newest and older pages start at a user message, so they can contain more than N
messages. An anchored `from` read starts at the exact saved message.
The response adds `page: { start, total }`. `start` is the position of the first
returned message. `total` is the number of messages in the chat.
If an anchor is gone, the newest page returns with `page.reset: true`.
The client must discard its held pages and must not treat that page as the
requested Main alert.

Without query keys, the full chat returns without
`page`. Side chats and automation drafts always return whole because their
clients count message positions. An unknown query key, both anchors, or an
invalid limit returns 400 `invalid_request`. The server still reads the whole
transcript. Paging reduces only the response size and client work.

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
Narrow to one chat or use `sessions_history` to read older text.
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

## Connect Seats.aero on the protected Mac

On the Mac running the protected service, open Terminal in the desktop
session (locally or through Screen Sharing). Run:

```sh
/bin/bash -o pipefail -c 'cd /tmp || exit 1; sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run seats-aero-login | while IFS= read -r url; do case "$url" in https://seats.aero/*) /usr/bin/open "$url" || exit 1 ;; *) echo "Unexpected Seats.aero sign-in response." >&2; exit 1 ;; esac; done'
```

Sign in to Seats.aero in the browser on that Mac. Keep Terminal open until it
confirms the connection. The callback listens only on `127.0.0.1:8989` and
expires after at most 10 minutes. Press Control-C to cancel. The command saves
the grant through the running Alcove service. It does not restart the service
or ask you to copy a code or token.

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

[`personal_reader_control.py`](../deploy/personal_reader_control.py) is the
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
/usr/bin/python3 grogu/deploy/personal-reader-build.py check-seaglass-payload \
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
/usr/bin/python3 -I -S -B grogu/deploy/personal-reader-build.py check-seaglass-payload \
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
more specific cause is available. The code does not include error text.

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
/usr/bin/python3 grogu/deploy/personal-reader-build.py \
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
/usr/bin/python3 grogu/deploy/personal-reader-build.py \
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
already exists, and release it only after the operation settles. Cleanup
uses the same lock and keeps only the installed launcher pins and the newest
rollback launcher pins. Mark rollback publication by updating the rollback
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
/usr/bin/shasum -a 256 grogu/deploy/personal_reader_control.py
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 0755 grogu/deploy/personal_reader_control.py \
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
[owner-only host registration](#owner-only-host-registration-off-by-default)
for the host contract. This option does not install a launcher or pair a live provider.

The isolated HTTP fixture exercises this option from Calendar choices through
approval and loopback mTLS to a fake stdio provider. It checks that only the
approving login gets the ID-free result after helper retirement, and that
canceling pending admission prevents a late launch. Run it with
`test-http-isolated.sh --file local-connection-rpc.test.ts --test-name-pattern='^foreground Calendar admits one exact approved action'`
using the [isolated verification prerequisites](#isolated-verification). This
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
[holds described above](#main-alerts-and-reply-destinations).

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

### Source-only Personal MCP service

The helper serves one admission for a preselected run. The file is not
a live protected-runtime grant. Both peers present a certificate on `127.0.0.1`.
The helper starts neither the Gateway nor the protected runtime. It registers
no provider or tools in those processes.

Use the reviewed absolute Node executable and the same reviewed source revision
for both paths. Run with a clean environment under the non-root service account.

```sh
"$PINNED_NODE" --import "$SOURCE/scripts/tsx.mjs" \
  "$SOURCE/grogu/protected/personal-mcp-service-main.ts" --config "$OPERATOR_FILE"
```

The operator file is a UTF-8 JSON object with exactly these fields:

| Field                      | Accepted value                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `serviceUid`, `runtimeUid` | Distinct non-root numeric user IDs. The process must run as `serviceUid`.                                              |
| `binding`                  | The approved `profileId`, `connectionId`, `generation`, and `runId` strings.                                           |
| `expiresAtMs`              | A future Unix time in milliseconds. One admission lasts at most `2147483647` ms.                                       |
| `admissionDir`             | The absolute path to the host's private admission directory. Use one fixed path for all pilot generations.             |
| `port`                     | A fixed operator-selected port on `127.0.0.1`.                                                                         |
| `tls`                      | Absolute paths `ca`, `cert`, and `key`. They hold the runtime peer trust bundle, service certificate, and service key. |
| `provider`                 | One of the exact provider shapes below. All require absolute `command` and `stateDir` paths and explicit `env`.        |

- **Synthetic:** `{command, stateDir, env, args, tools}`. Supply fixed `args` and
  a unique, nonempty list of read-only `tools`. Each tool accepts only `{}`.
  The operator must verify that the named tools are read-only.
- **Apple Calendar:** `{mode: "apple-calendar", command, stateDir, env, selectedCalendarIds}`.
  Point `command` at the reviewed [CalendarMCP executable](calendar-mcp/README.md).
  Supply a nonempty list of unique, exact native calendar identifiers. Do not
  supply `args` or `tools`. Each identifier goes to the executable as one
  positional argument, and those same identifiers bound the helper's read policy.
  The helper permits `calendar_status` and `calendar_list_calendars` with `{}`,
  and `calendar_list_events` for a selected ID with a positive RFC 3339 window
  of at most 31 days and an optional integer limit from 1 to 100. It rejects
  invalid calls before provider dispatch.
- **Legacy Seaglass MCP:** `{mode: "seaglass-messages-only", command, stateDir, env, chatDbSource}`.
  Point `command` at the reviewed Seaglass Messages-only artifact from
  [the pinned source](https://github.com/Bokanovskii/seaglass/tree/ce4d6c4ea972239744508a0c89d4a91f403109c2).
  Set `chatDbSource` to one operator-reviewed absolute path. The helper supplies no
  arguments and sets `SEAGLASS_MCP_MODE=messages-only` and `SEAGLASS_CHAT_DB_SOURCE`
  from the manifest. Do not set either variable in `env` or send a path in a request.
  Startup requires exactly `recent_messages`, `count_messages`, `get_conversation`,
  `search_messages`, and `index_status`. Only the first three can reach the provider.
  The helper reports search as unavailable and denies index status, sync, resources,
  and prompts. `recent_messages` and `count_messages` take one optional window
  (`day`, or `since` and `until`) and optional `chat_id` and `handle` filters.
  `recent_messages` also takes `limit` from 1 to 50, `cursor`, and `include_text`.
  `get_conversation` requires `chat_id` and accepts optional `around_ts` and `limit`.
  Timestamps are finite Unix seconds or `null`. IDs are safe integers.
  `include_text` is boolean. Extra arguments are rejected.
  The pinned provider limits each direct read reply to 24,576 bytes on stdio.
  If a reply exceeds that limit, Seaglass returns a tool error. A later read
  can use the same admission.
  Before a live pilot, review the artifact and prove access to the chosen source
  under the installed service identity. This pairing does not grant Messages or
  Contacts permission or install Seaglass.

The helper checks the provider's advertised tool names at startup but does not
take its read policy from provider metadata.

Root must own the operator file, provider executable, and their parent paths.
Do not use symbolic links or allow group or other users to write to these paths.
The service account must own its `0700` state and key directories and its
`0600` key. The helper never loads the protected runtime's key or its paths.
The provider runs as the service account. Review it as trusted by that account.
Do not store secrets in the operator JSON.

Use a private `0700` admission directory owned by the service account. Root
must own all its parent directories. Keep it separate from the provider state.
The host owner must supply the same directory on a local filesystem for every
invocation. Do not share write access, switch directories, or restore an older copy.

Before it starts the provider, the helper creates two empty files. The `active`
file blocks concurrent invocations, including a different generation. The
`used-<digest>` file marks the profile, connection, and generation as used.
The file name contains a hash, not the binding values or secrets. Changing the
run ID does not renew a generation. Keep the used files for this one-shot
pilot. Do not store them in protected member state.

The helper prints `personal-mcp-service ready` after it matches the provider's
complete tool list and binds the listener with its TLS credentials. This line
does not prove that the protected runtime can connect with its installed key.
`SIGTERM`, `SIGINT`, and admission expiry stop calls and close the provider and
listener. The helper removes `active` only if it never started the provider or
it received confirmation that the provider and listener stopped. Exit `0` means
normal stop. Exit `64` means bad arguments. Exit `78` means rejected configuration
or admission. Exit `69` means startup or service failure with cleanup complete.
Exit `74` means that the admission record or cleanup is uncertain.

Do not restart the helper automatically or reuse the operator file. If the
helper exits unexpectedly or reports uncertainty, stop the pilot. Do not clear
`active` based on a dead helper alone. Before recovery, the host lifecycle owner
must make sure that the old helper, child, and listener are gone. Retire the
old operator file and generation. Keep any used marker. Remove a stale `active`
file only after that proof, with other launches disabled. Use a newly reviewed
generation for the next attempt.

Before installation, the host lifecycle owner must fix the admission path in
the native launcher and review the immutable Node and source paths. That owner
must also prove actual access controls, native permissions for both accounts,
an authenticated call from the protected runtime, and cleanup under the installed
identities. This source does not install or start a LaunchAgent, provider, or pilot.

#### macOS handoff for one synthetic run

The LaunchAgent definition is a property list, or plist. Its only label is
`ai.openclaw.personal-mcp-pilot`. Use the reviewed `user/<SERVICE_UID>` domain,
the macOS job scope for the non-root service account. Do not use the system or
GUI domain. The plist does not select the account. Record the full domain and
the target `<DOMAIN>/ai.openclaw.personal-mcp-pilot` with the artifact.

Pin the Node binary and an immutable source snapshot of helper revision
`8c6fb411dbfa6282c6491209611b67e339027ff2`. This revision includes both
one-time admission and Apple Calendar mode. Include its reviewed loader and
dependencies. Record the source revision, exact argument array, operator file
digest, and fixed local `admissionDir`. Keep those records with the reviewed
artifact. Do not use a moving checkout, symlinks, or paths that either runtime
account can replace. Do not put credentials in the handoff.

Use the reviewed, root-owned operator file as input. Render the plist to a
review location outside any `LaunchAgents` directory:

```sh
python3 -B -I -S grogu/deploy/personal-mcp-launch-agent.py \
  --domain "$REVIEWED_DOMAIN" --node "$PINNED_NODE" --source "$SOURCE" \
  --config "$OPERATOR_FILE" --admission-dir "$REVIEWED_ADMISSION_DIR" > "$REVIEW_PLIST"
plutil -lint -- "$REVIEW_PLIST"
```

The renderer compares the operator file's `serviceUid` and `admissionDir` to
the handoff. It does not admit a run, inspect ownership, or pass calendar IDs
in the job arguments. In Calendar mode, the helper reads the exact
`provider.selectedCalendarIds` from the reviewed operator file. It uses that
same list for provider arguments and the read policy. Review the selection in
that file, not in the plist, and bind it to the handoff with the file digest.
The output uses no shell and has no automatic start or rerun triggers. Do not
use the output if rendering fails.

Before any separately approved activation:

1. Run the [host preflight](#personal-connections-pilot-host-preflight) under an approved observer.
2. Make sure that the fixed local admission directory and the role permissions match the [helper requirements](#source-only-personal-mcp-service).
3. Make sure that the operator file still matches the reviewed digest and that the Node and source paths remain immutable.
4. Inspect the actual target domain with `launchctl print "$REVIEWED_DOMAIN"`.
5. Make sure that neither the user nor GUI scope already contains the fixed label for that account.
6. Make sure that the job will inherit no Node, dynamic loader, or TLS overrides.
   Examples include `NODE_OPTIONS`, `NODE_PATH`, `NODE_V8_COVERAGE`, `DYLD_*`,
   `NODE_EXTRA_CA_CERTS`, and `NODE_TLS_REJECT_UNAUTHORIZED`. The plist alone
   does not prove a clean environment.

If the domain is unavailable or any check fails, leave the pilot stopped.
Keep the protected runtime and
service keys separate. Do not give the service account access to the runtime
key. Use only a synthetic provider, identity, and run for this proof.

The host lifecycle owner can load the reviewed plist once with
`launchctl bootstrap "$REVIEWED_DOMAIN" "$REVIEW_PLIST"`. With separate
authorization to run the pilot, start the exact target once:
`launchctl kickstart "$REVIEWED_TARGET"`. Do not use `kickstart -k`. It kills
and restarts a job. Do not run the helper by hand before or after this attempt.
If load or start has an uncertain result, inspect the target before any further action.

Make sure that the expected process owns the listener. Prove one authorized
synthetic operation with the protected runtime account's own credential. Make
sure that a peer without that credential cannot reach the operation. Plist
syntax, successful loading, and the helper's ready line do not prove this.

Let the admission expire, or request `SIGTERM` for the exact target. Observe
the job result and independently make sure that the child and listener stopped.
After settlement, remove the loaded definition with
`launchctl bootout "$REVIEWED_TARGET"`. If the result is exit `74`, `active`
remains, or settlement is uncertain, block further launches. Do not treat
unloading or a dead helper as proof of child or listener settlement. Follow
the helper recovery procedure above. Keep every `used-*` marker and the same
admission directory. Retire the operator file and generation even after a
clean exit. A new run ID does not renew either one.

### Owner Gmail sign-in and disconnect

The installed protected release leaves Gmail off unless `ownerGmail: true` is
set in `protected.json`. It requires an approved admission for the configured
Access owner and the exact canonical profile. Provision a separate reviewed
Google AI-agent client and a settled recovery witness before enabling it. The
release reads `secrets/owner-gmail-oauth.json` next to its storage key: a regular,
service-owned `0600` file. The default, pre-pinned form has exactly `profileId`,
`googleAccountId` (the pinned `sub`), `clientId`, and `clientSecret`. Do not use
the personal Gateway's client or an email address as the account ID.

The explicit first-sign-in enrollment form instead has exactly `profileId`,
`clientId`, `clientSecret`, `enrollOnFirstSignIn: true`, and
`expectedGoogleAddress`. It does not contain `googleAccountId`. Use the
release operator's reviewed no-echo staging helper: it obtains the profile
and client ID from the reviewed pins, prompts the owner only for the exact
Google address and separate client secret, and creates the file without
overwriting an existing one. Never derive the Google address from the Alcove
login. The existing `provision-gmail-witness` command does not create this
file. Enrollment needs the adapted staging helper and exact-release
qualification before activation.

The exact Google redirect URI is
`https://chat.bokanovski.com/api/protected/v1/personal-connections/gmail/callback`.
Check `capabilities.ownerGmailConnection`
on `/me`. Send the exact service `Origin` and
`x-grogu-profile` with both mutations. `POST /api/protected/v1/personal-connections/gmail`
returns `{ authorizationUrl, expiresAt }` (Unix milliseconds); open the URL
in the same browser login. The top-level Google callback needs no client headers:
it uses the current Access identity and one-use state tied to the original
login. It returns a no-store, no-referrer `303` to `/?gmailSignIn=connected`
or `/?gmailSignIn=failed`; reload `/me` and status rather than trusting that
browser hint. Malformed or ambiguous callbacks do not exchange the code.
`DELETE` on the same mutation path removes local access and returns
`{ kind: "disconnected", providerRevocation }`. `"unconfirmed"` means Google
may still have the grant. `"not-attempted"` means no local grant was present,
not that an earlier revocation succeeded.

`gmail-oauth-admission.ts` binds one Google OAuth attempt per member to an
admitted Alcove session for five minutes. OAuth grants access without sharing
a password. The operator supplies a fixed client ID and an exact HTTPS callback
URI. The server supplies the profile, session identity, and live authority.
The session signal must stay active across requests and abort when the session
ends. The server consumes each callback once, before it waits or exchanges
the code. Canceling the attempt or closing the owner aborts pending work.

[Google requires an AI-agent OAuth client for Gmail MCP](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server).
Google lists `gmail.messages.readonly` for
[`search_threads`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/search_threads),
[`get_thread`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_thread),
and [`get_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_message).
The admission owner requests `openid email` for identity and
`gmail.messages.readonly` as the only Gmail permission. It refuses missing or
extra scopes. Google can report `email` as
`https://www.googleapis.com/auth/userinfo.email`. Google's setup guide lists the broader
`gmail.readonly` scope, so a separate live acceptance check must make sure
that Google grants the narrower scope to the reviewed client.

`gmail-google-oauth.ts` sends the code and PKCE verifier to the fixed Google
token endpoint. The verifier proves that the server started the attempt.
Custody checks Google's signature, issuer, client ID, expiry, and one-use
nonce. It requires the signed `at_hash` to match the exact access token.
Google [documents `at_hash`](https://developers.google.com/identity/openid-connect/openid-connect#obtainuserinfo)
for an ID token issued with an access token in this server flow.
For first enrollment only, the signed claims must have the exact expected
address and `email_verified: true`. Custody atomically stores the verified
`sub`, Google's stable account ID, with the first encrypted grant in the
existing versioned slot. Later sign-ins match that subject, not the email.
The ID token and nonce stay in the sign-in attempt. Do not log callback URLs,
authorization codes, verifiers, or tokens. Cancellation cannot undo a write
that already took place.

Sign-in requests offline access (`access_type=offline`, `prompt=consent`), and
the exchange must return a refresh token bound to the verified grant. The
refresh token stays in the encrypted owner slot and is never returned by a read.
When the access token expires, a status check or read renews it with one
standard Google token refresh. The reply must grant the Gmail read scope; extra
fields and scopes, such as `refresh_token_expires_in`, are accepted. Renewal
runs once per grant version and commits any rotated refresh token with the new
access token. Gateway restarts and releases keep the grant, so the owner does
not sign in again. A rejected refresh, such as a revoked grant, reports
`reauthorization_required`. Each failed refresh writes one
`protected-gmail-refresh` event to the runtime stderr log with `outcome`,
`phase` (`material`, `token-request`, or `token-response`), `reason` (for
example `none`, `invalid_grant`, `timeout`, or `malformed`), and the Google
HTTP status when there is one. The event never includes tokens.

Run the fake-network HTTP boundary proof with
`bash grogu/protected/test-http-isolated.sh --file owner-gmail.test.ts`. Set
`OPENCLAW_OWNER_GMAIL_CAPTURE_FILE` to an absolute output path to capture the
synthetic wire responses for Settings, with OAuth attempt identifiers removed.
This proof does not contact Google.

### Gmail credential custody

`gmail-credential-custody.ts` defines the boundary between protected admission,
encrypted storage, and the Gmail adapter. Bind each OAuth attempt to its own
prepared acceptor before starting sign-in. It checks the original member and
session and requires an injected verifier to check the token against the
admitted, immutable Google account ID. The exchange supplies the ID token,
but only the verifier establishes identity. The read adapter receives a bearer
token only for the admitted operation;
the custody result contains the read result or an explicit disconnected or
reauthorization-required outcome. Custody renews an expired grant through the
injected refresh owner. Disconnect revokes the refresh token, which ends the
whole Google grant.

For a Settings search, HTTP 204 confirms that the listener accepted the
one-time answer, not that Gmail finished the search. Before replaying an
allowed request, custody revalidates the original admission and exact grant
through the protected worker. An unrelated SQLite checkpoint does not replace
that grant. A retired or replaced grant, or an invalid witness, prevents replay.

The store must encrypt the grant in the existing protected storage owner,
compare and replace by version in the writer transaction, and invalidate older
operation authority when the write commits. Disconnect first replaces the grant
with a durable token-free tombstone, including when a callback has not yet written.
Older callbacks and refreshes cannot write across that version. Provider revocation
is tied to the retired grant, so another disconnect can fence sign-in without
canceling the original revocation. If revocation cannot be confirmed, local access
stays disconnected and the caller must surface that Google may still have the
grant. A subsequent disconnect
with no retained credential does not retry or attest to earlier revocation.
Before first enrollment, disconnect drains the pending callback but writes
no tombstone because no account is pinned yet. After enrollment the
token-free tombstone keeps the pin across disconnect and restart. Neither the
credential format nor the database schema changes.

The binding uses private member/connection records in the existing
encrypted `secret_store_entries` table. It rejects unencrypted shared state.
The protected worker compares and replaces inside the writer transaction. The
listener fences the old version before releasing the commit grant and installs
the new version from the commit receipt. A missing receipt leaves the affected
authority closed pending reconciliation. Member removal replaces each grant
with a new token-free fence in the same transaction. Re-admission does not
restore the grant; ordinary restarts and deployments retain valid grants.

The [offline storage contract](https://github.com/Bokanovskii/grogu-openclaw/issues/388#issuecomment-7395880502)
adds an optional `offline` object with `clientId` and `refreshToken` alongside
the access grant inside the same encrypted, versioned owner Gmail slot. No
table, migration, or backfill is needed. The record is valid only under the
current recovery-authority generation; a managed recovery makes it read as
absent, so the owner signs in again. Grants stored by releases before offline
sign-in have no refresh token: after upgrading, the owner signs in once.

The immediate predecessor's strict online record decoder refuses offline
records, including during member removal. Do not downgrade to an older release
against offline records, even with Gmail disabled.

The [refresh adapter](https://github.com/Bokanovskii/grogu-openclaw/issues/541#issuecomment-7397386869)
checks the current owner, Google subject, client, and version against live
authority and listens for revocation. After the fixed Google refresh request,
it sends the new bearer only in the Authorization header of a POST to Google's
fixed `tokeninfo` endpoint. Both replies must report the exact scopes; the
shorter of the refresh lifetime and the attested expiry limits the grant.
Tokeninfo must also attest the exact client and Google `sub`.
[OpenID Connect §12.2](https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse)
allows refresh replies without an ID token. If present, the adapter verifies its
signature, issuer, client, subject, timing, and bearer hash. A failed or
unproven refresh yields only `personal_read_reauthorization_required`; it does
not start consent.

The [accepted recovery design](https://github.com/Bokanovskii/grogu-openclaw/issues/388#issuecomment-7299187755)
keeps a private authority next to the protected storage key, outside shared
state. Never copy or restore that authority with SQLite. The witness hashes the
encrypted Gmail rows as seen by SQLite, including WAL changes. The worker makes
the new external witness durable before committing credential changes. A
missing, invalid, unsettled, or mismatched witness denies Gmail rather than
accepting an older grant, even if the SQLite inode did not change.
Protected member removal still commits if the optional Gmail authority cannot
be updated. That failed publication closes Gmail in the running listener and
requires explicit stopped-listener recovery. Do not repair it by reinstating an
old authority or database copy.

The source recovery entry takes the native exclusive state-owner lock with the
listener stopped. It marks a new generation unsettled before a verified
publisher can replace state and settles only after verifying the published
database with the worker. Records from earlier generations cannot authorize
access; members must sign in again. Ordinary restart, deployment, and
compatible code-only rollback leave the generation alone.

With first-sign-in enrollment provisioned, the recovery entry refuses to
replace state: a restored copy could predate the immutable pin. Do not remove
or replace the operator file, restore raw copies, or roll back an enrolled
installation to a predecessor that cannot read the enrollment configuration.
That predecessor accepts the old pre-pinned form only. Qualify a
pin-preserving recovery and rollback procedure before allowing either
operation for an enrolled installation.

For the first owner Gmail installation only, the release operator runs this once
from the installed release during its maintenance window, with the protected
listener stopped, the approved owner profile and encrypted shared state already
in place, and `ownerGmail` still off:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run provision-gmail-witness
```

The command refuses if any witness entry or prior Gmail credential record
exists. It does not repair or replace a witness, change settings, or start the
listener. If it fails or is interrupted, keep Gmail off and inspect the state
and witness before proceeding; do not delete an existing witness to retry.

The owner-only pilot accepts the residual raw-restore risk; do not extend that
exception to other members. The protected runtime has no installed publisher
for replacing shared state. Archive staging is not publication. A same-inode
raw copy with the same Gmail rows is indistinguishable to this fence, including
rollback across a membership removal whose witness could not be updated.
Before activating the pilot, verify real Google narrow scope, signed token
binding, hosted MCP access and revocation behavior, plus callback login
continuity through Cloudflare and exact release compatibility. An older runtime
that cannot enforce the fence must leave Gmail disabled. A local tombstone is not
forensic erasure or proof that Google revoked the grant.

### Personal connection status

When an authoritative status reader is installed, an admitted human account
sees `capabilities.personalConnectionsStatusV2: true` on `GET /api/protected/v1/me`.
Send the current `x-grogu-profile` on
`GET /api/protected/v1/personal-connections/status`. The route checks the
admitted account again after reading and never selects an account from the URL
or request body, even for an admin.

The no-store response is `{ connections: [{ id, kind, state }] }`. IDs are
opaque. Kinds are `seaglass`, `calendar`, and `gmail`; states are `connected`,
`unavailable`, and `reauthorization_required`. These states, including
`connected`, come only from the reader, not configuration. An authorized member
with no rows gets `{ connections: [] }`. A missing
reader returns `404`; an admitted profile mismatch returns `403`, a lost
admission returns `401`, and a reader failure returns a generic `503`.
The ordinary release launch has no status reader. When owner-only host
registration is supplied, status is available only to the exact owner profile
and human login, and reports only current, verified Calendar and recent Messages
observations. The installed Main-only Seaglass reader reports Messages status
using its pinned registration, even from another browser login for the same owner.
Its Settings reads stay off. Configuration, another account's health, and a successful tool
call are not status evidence. If the source revokes the connection before HTTP
sends the status, the response omits its row.

The response uses the v2 shape, which adds guidance and the provisioned owner's
Gmail row.
`disconnected` and `reauthorization_required` include
`nextStep: { kind: "sign_in" }`. A legacy Gmail row can still report
`nextStep: { kind: "contact_administrator" }`; show that as guidance rather
than a sign-in control.

Show a read control only after a successful status response for the current
profile. Require exactly one row for that control's connector kind, a
`connected` state on that row, and its matching owner capability from `/me`:

| Read            | Connector kind | Required capability        |
| --------------- | -------------- | -------------------------- |
| Recent Messages | `seaglass`     | `foregroundRecentMessages` |
| List Calendar   | `calendar`     | `foregroundCalendarList`   |
| Search Gmail    | `gmail`        | `foregroundGmailSearch`    |

Hide the control while status is missing, loading, or failed, or if multiple
rows match its kind. Do not select a source by row order or use general health
as evidence. A visible control does not grant access. The read route still
checks the current member and source.

To export fixture responses from the isolated HTTP harness, set
`OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE` to a new absolute file path and run
`bash grogu/protected/test-http-isolated.sh --file revocation-http.test.ts --test-name-pattern='personal connection status'`
with the prerequisites in [isolated verification](#isolated-verification).

## Protected chat agents

`grogu/protected/agents.ts` owns the agent catalog. Agents share member-scoped
access rules. Their available skill reader, intent instructions, packaged
skills, example prompts, and presentation hints can differ.

The guest owns one stable Alcove system prompt in
`grogu/member-runtime/copilot-turn.mjs`. It uses the SDK's `replace` system
message mode, so every model family receives the same bytes and no SDK
template text. It holds only the Alcove identity and the few rules that fit
every task. Tool guidance belongs in tool descriptions; see the
[prompt rules](../agent-workflow.md#change-prompts-and-tool-text). Each turn
then adds, after that stable prefix, the current agent's role and instructions,
its skill directory, the context access granted for the turn, and per-turn
guidance. The agent's instructions are the only
identity statement. `copilot-native-prompt-parity.test.mjs` checks this with
the real SDK for Sparky, GPT, and Claude model IDs.

- **Grogu** (`grogu`) is the default for new chats. Grogu lists Travel and can use `skills_read` to load
  its planning guidance and HTML template. This does not route to another agent.
- Saved chats with a retired `general`, `research`, or `travel` selection now
  use Grogu and keep their existing chat history.

Shared tools include `web_search`, `web_fetch`, `file`, `sessions_list`,
`sessions_search`, `sessions_history`, `sessions_send`, and `skills_read`.
The current turn's grants determine which tools are available. `show_widget`
is not part of the native catalog. The temporary file and script tools are
still available when the turn has an admitted script session.
Capability replies use the connections admitted for the current turn and the
plugin skills that loaded successfully. Connection and skill metadata supply
their names and whether they can read or take permitted actions. An offered
connector tool does not by itself establish a working sign-in.
Place and business recommendations link the name to a verified official or
booking page when available.
Native web tools attach up to 20 distinct sources to a completed reply when
the SDK returns source links or confirms a fetch. Native links omit query
strings and fragments, reject embedded credentials, and use the hostname as
the source label.
Session tools recheck the profile and exact chat incarnation, so another
member's chats are unavailable. Use `current` to read or search the current
chat and `main` for the member's Main chat. History and search use committed
conversation data. Search also matches an unfinished last word. `sessions_send`
saves or stages a post to a permitted chat; it does not start or steer a reply.
Tools that need credentials the service does not hold,
such as image, PDF, speech, video, and music generation, stay off.

The native worker sends one stable Alcove system prompt. Agent instructions,
time zone, attachments, and isolated access limits go in the turn context,
after the system prompt. Full skill guidance enters the conversation only when
read. The host offers common tools first, then admitted personal tools, then
turn-specific extras. Isolation still limits reads to the current run's files
and authorized isolated-run history; it does not offer personal tools.

The service sets `agents.defaults.skipBootstrap`, so child runs do not create
`BOOTSTRAP.md` in the shared workspace. Members cannot finish that onboarding.
An existing `workspace/BOOTSTRAP.md` from an older version adds a "Bootstrap
Pending" section to every member's main-turn prompt. To remove it, stop the
service and run:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run retire-bootstrap
```

The command removes the file only if it is the generated default. It keeps an
edited or linked file and refuses without printing its content. If the file is
missing, the command does nothing. It refuses while the listener is running.

To print a bounded metadata-only report of possible archive staging files, run:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run archive-residue
```

The command derives the configured archive and cold roots. It refuses while the
listener or another maintenance operation owns protected state. Every candidate
is reported as `unknown`; writer quiescence is not established, and the command
does not read transcript contents or delete files. This report does not authorize
cleanup.

Travel ships with two skills and the dashboard page design in
`grogu/member-runtime/travel/`. The [Travel plugin](../plugins/travel/README.md)
discovers Seats.aero tools when a native Copilot turn loads the Award flights
skill. Loading the Travel dashboard skill does not contact Seats.aero.
After a successful plugin skill load, later eligible journal turns in the same
chat restore its tools before inference without repeating the skill text. The journal keeps
the plugin and skill identities for restoration, not connector authority or
credentials. Deploy the host and worker together so both accept the list.
Award results appear in the chat by default; the skill makes a dashboard
page only when the member requests a file, page, dashboard, or trip plan.
Agent-specific skills live in `grogu/protected/agent-skills/<id>/SKILL.md`.
Skill frontmatter supplies `name` and `description`. The Travel dashboard
skill gives the model only example content. Its styles, script, and section menu
stay in `page/base.html`; the model joins that file with its content in the
worker, so `load_plugin` never sends the design to the model. The prompt lists skill names
and descriptions; `skills_read` loads the selected host skill's complete
guidance on request without granting general filesystem reads. In native
Copilot turns, Travel is discovered through `load_plugin` instead. The
Travel plugin and the non-native skill reader use the same source assets.
If a `load_plugin` selection is missing or invalid, the reply lists the valid
IDs for that turn. Health records `invalid_arguments` without retaining the
rejected selection.
After reload, a completed native skill activity shows the same bounded skill
name as the live activity. The activity row does not store the skill instructions.
The runtime archive must include the declared skill assets. The catalog fails
to load without them. The service owner can add agents through the `agentExtensions` option to
`createProtectedHttp`. Extension IDs must be unique.

`GET /api/protected/v1/agents` returns the catalog. It lists every agent with
`selectable`, `examplePrompts`, public skill names and descriptions, and
`presentation` (`icon`, `reasoningIndicator`, and `widgetWidth`). Grogu uses the
`grogu-eater` reasoning indicator. The catalog never includes instructions or
skill guidance.

`POST /api/protected/v1/chats` accepts an optional `selectedAgentId`.
`PATCH /api/protected/v1/chats/:id/agent` accepts the same field and requires
the current chat version in `If-Match`. Both accept only selectable agents and
otherwise return 422 `agent_unavailable`. Selection changes are rejected while
the chat is running. The selected ID is persisted in the canonical session
entry and returned as `selectedAgentId`; changing it updates the chat version.
If a later deployment removes an agent that a chat selected, turns fail closed
until the user selects an agent still present in the catalog. The selection
does not change the protected OpenClaw agent identity or grant permissions
beyond the protected runtime's existing policy.

Travel planning uses the Travel plugin in the current native session. When the owner
connects Seats.aero, members can load its MCP tools on demand for award-flight
requests in chats and scheduled runs, including isolated runs. Ordinary replies
do not wait for Seats.aero discovery.
After the award-flights skill connects, the SDK exposes the fare tools in the
next model request of that same turn, without a separate tool search.
If discovery fails, chat activity shows the failing step and the reason the
relay reported, when available. The chat can still answer without live results.
The protected listener logs Seats.aero connection and tool-list results under
`[protected-seats-aero-discovery]` and tool calls under `[protected-seats-aero-call]`.
Use the turn request ID to match a failed plugin load to its discovery records.
`httpStatus` is the provider's response, or `null` if no response arrived;
`relayStatus` is present when the relay returned a different status.
`responseBytes` counts decoded upstream body bytes read by the relay, including
bytes examined but withheld on a failed stream. For `get_flights` and `find_deals`,
`inlineBytes` counts the body sent to the SDK, not the SDK's full result event.
An HTTP 200 fare response can still contain an MCP error. For those responses,
`upstreamError` records a fixed summary and the code if it is in the JSON-RPC
reserved error range. It never includes the upstream error text.
The relay sends each fare page once, capped at 18 KiB, retaining as many rows as
fit in provider order. Bulky aircraft details are discarded as the response arrives.
The inline result preserves each row's fare and seat count, and reports how many
rows it omitted. Narrow the search if the result does not fit; `get_flights`
accepts a maximum 60-day search window. Other MCP operations retain their
streaming behavior, with a limit per private frame. If a failure happens after the relay
starts the response, it breaks the SDK's HTTP stream rather than returning a
successful partial response.
The owner-test Travel proof can opt in to a bounded `get_flights` response on
the same no-store turn stream. It must bind the request to the exact fresh
proof chat and version. Use the request and call IDs to match the frames to
the metadata log. In that same opt-in proof, the relay records only a boolean
for whether the `find_deals` description or result uses the word “sample”; it
does not expose those bodies. The listener does not retain bodies; the proof
harness removes its private copies when it cleans up the fixture.
Older saved replies and their files stay in chat history.

### Private browser

The browser is off by default. Set `"browser": "fresh"` in `protected.json` to
enable the guarded browser. Normal owner chats can use it alongside scripts.
Other eligible turns get it only when scripts are disabled. It offers four
read-only tools: `browser_open`,
`browser_snapshot`, `browser_follow_link`, and `browser_back`. Each turn gets a new,
empty headless Chromium context that the turn closes when it ends. No cookies,
storage, or history survive the turn or are shared between members or chats.
The broker reads Chromium's browser identifier once per browser lifetime.
It replaces only `HeadlessChrome/` with `Chrome/` for each context's User-Agent.
The actual browser version and platform stay unchanged. Other browser signals
stay unchanged. This does not guarantee access to sites that restrict automation.

Results include the final main-document HTTP status and URL. HTTP 401 and 403
report a site access refusal. HTTP 429 reports `rate_limited`. Other HTTP errors
report `failed`. Proxy refusals identify the local network policy separately.
Later snapshots keep the current document's HTTP result, including after a
same-document history change. A new document response replaces that result.
An error page never becomes a successful snapshot merely because it rendered.

Navigation and fresh snapshots wait at most five seconds for observed loading
to settle. The check observes current finite network requests, document loading,
page changes, and busy or progress indicators. It does not wait a fixed delay
or guarantee that the site will make no future updates.
Open event streams and sockets do not count as unfinished document loads.
If the budget expires, the result includes readable text with
`readiness: "loading"`. An empty snapshot also reports loading.
Request `browser_snapshot` without a cursor later to capture current content.
Navigation operations stop within 20 seconds. Fresh snapshot operations stop
within ten seconds. A hard deadline closes that browser session.
Stopping the turn closes its context and discards captured content.

Each result contains at most 20,000 snapshot characters. If more captured text
exists, `nextCursor` identifies the next portion. Pass it as `cursor` to
`browser_snapshot` until no cursor remains. These portions use one redacted
capture, not live page updates. `snapshotOffset` and `snapshotTotalChars`
describe the portion and retained length. A fresh capture or navigation
invalidates every cursor from the previous capture, including same-document
navigation. A cursor works only in its original member and turn session.
Invalid or expired cursors report `invalid` and request a fresh capture.
The broker retains at most one million redacted characters per session.
`captureLimited: true` reports that additional page text is unavailable.
Never infer that an item is absent from loading or truncated content,
or from a capture that reached its memory limit.

Authoring turns, follow-ups in stored automation run chats, and delegated
children never get the tools. The browser holds no profile, memory, or session data, so isolated runs
keep their isolation. The gate uses server-owned turn context, not client
input.

Chromium reaches the web only through a loopback proxy that requires a
per-session secret, allows ports 80 and 443 only, and pins each connection to
an address checked by core SSRF policy, so loopback, private, link-local, and
metadata addresses are refused. Only http and https URLs without embedded
credentials open. Downloads, service workers, popups, permissions, dialogs,
and raw Chrome DevTools access are unavailable. Snapshots are bounded, have
every form field value removed, and reach the model as untrusted external
content. At most four browser sessions run at once, and Chromium exits
after a minute without sessions. Page text and frames are not logged. A listener restart
closes every browser.

The agent cannot type into pages, sign in, or ask the member to take control.
Sites that need a password, one-time code, or passkey are unsupported. There
is no persistent or owner profile in this version.

Prerequisite: with the listener stopped, run
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run enable-fresh-browser`.
It downloads Chromium (about 150 MB) for the service account with the pinned
`playwright-core`, then sets `"browser": "fresh"` in `protected.json`. Rerunning
is safe. If the download fails, the config is unchanged. Restart the listener after. If Chromium is missing,
browser tools report that the page could not be loaded and the turn continues.

### Worker relay browser qualification fixture

This worker relay qualification fixture is not part of Alcove's script tools.
`browser/guest-runtime.ts` owns one maintained MCP episode inside the existing
member Docker job. The relay proof stages its compiled `.mjs` artifact and
calls `runGuestBrowserEpisode({ version: "member-browser-episode-v1", code })`.
`guest-mcp.ts` exports the fixed workspace-relative `GUEST_BROWSER_MODULE_PATH`.
Stage the reviewed artifact there with its exact SHA-256.
Run `node grogu/protected/browser/build-guest.mjs` with the frozen development
dependencies and the reviewed image and network source dependencies.
The build writes `.artifacts/member-runtime/member-tools/browser.mjs` and prints
its staging path, byte count, and SHA-256.
It refuses an artifact above 64 KiB, bundled packages, or non-Node external imports.
Stage the code separately and read it from the small execute launcher.
Write the returned text to stdout without an added newline.
Do not import or run this helper in the protected listener or on the host.
The helper accepts at most 48 KiB of code and returns at most 64 KiB of JSON text.
The relay enforces the 60-second execution deadline, including process cleanup.
Admission wait counts toward that deadline.
The supervisor supplies the actual job deadline in `GROGU_JOB_DEADLINE_UNIX_MS`,
as decimal UTC Unix epoch milliseconds.
The helper refuses a missing, invalid, or expired deadline.
Its work deadline is the earlier of startup plus 58 seconds and the actual
job deadline minus two seconds.
This timing fact grants no authority. The relay's enforcement remains monotonic.

The code is an async function with arguments `(page, browser)`.
`page` is the maintained Playwright Page in the MCP server process.
It supports navigation, controls, selector waits, response waits, and structured
extraction through the installed Playwright contract.
`browser.snapshot({ cursor? })` uses the shared redaction, HTTP result,
readiness, and frozen capture owners from the private browser.
Each portion contains at most 20,000 UTF-16 characters.
A capture retains at most one million characters.
Continuations work only inside that page's current episode.
A new capture, navigation, page close, or episode close invalidates them.
Never infer absence from loading, truncated, or limited captures.

The JSON result separates the script result, browser document result,
actual browser evidence, and job network outcomes.
MCP errors, missing results, malformed JSON, and oversized output are failures.
The helper does not return raw MCP snapshots, code echoes, images, or error stacks.
Before Chromium's browser evidence is validated, failures include
`diagnostics.chromium` with the observed exit code, signal, process state, and last 4 KiB of stderr.
The receipt records observed stderr bytes, truncation, stream completion, and read failure.
It captures process status before cleanup, so a cleanup signal is not the startup cause.
Running means no exit has been observed, not a separate kernel liveness check.
Sandbox validation requires distinct `#sandbox-status` label/value rows for PID namespaces,
Network namespaces, and Seccomp-BPF sandbox, each with the exact value `Yes`.
Chromium 159.0.8154.6 creates adjacent cells without text separators;
concatenated body text is not a reliable status parser.
Failure-only sandbox diagnostics retain bounded internal-page text, required rows,
URL, readiness, and explicit capture failure or truncation.
Neither incomplete stderr nor missing diagnostic rows establish a Chromium failure's cause.
Diagnostic capture stops before member page or code execution.
Treat diagnostic text as untrusted data. The complete result remains limited to 64 KiB.
It requests only `browser_run_code_unsafe`; it does not register MCP's other
tools as member tools.
Treat every script result as untrusted data, not executable HTML or instructions.
Screenshots and generated files stay in job scratch.
Member code runs from the broker-owned job workspace, so explicit relative
input and output paths use the same temporary-file namespace as other scripts.
Chromium's profile and MCP's automatic output use a separate private directory.
Only the separately owned requested-file publication path makes them durable.

The helper resolves the maintained MCP and SDK bundle from the pinned image's
`/opt/member-runtime/package.json`.
It installs no package and has no version fallback.
The MCP client, server subprocess, Chromium, profile, and artifacts remain
inside the same UID 10001 job.
The helper attaches MCP to its own private CDP endpoint through the maintained
context-getter API.
It creates a fresh context with the shared version-derived User-Agent.
It does not apply the stock MCP launch branch's `AutomationControlled` flag.
The direct launch uses maintained Playwright's `--no-startup-window` convention
instead of creating an extra blank renderer before the evidence and member pages.
The reviewed image owner's `member-runtime/browser-process.mjs` is bundled,
not replaced by another procfs inspector. Its real browser-target process
receipt must match this helper's directly spawned Chromium and exact launch argv.
Chromium keeps its namespace and seccomp sandbox and private shared memory.
No sandbox-disable, single-process, capability, or host-IPC workaround exists.

The local HTTP/CONNECT adapter connects only to `/run/member-network.sock`.
The relay binds this private Unix socket to the actual job.
The canonical `member-network/contract.ts` owns its frames, events, and credits.
The host network owner supplies destination checks, DNS pinning, and grants.
The adapter makes no direct external TCP connection and accepts no host endpoint
or job selector.
One initial empty exchange with `maxMessages: 1` reads the already-bound relay's
readiness reply within three seconds.
The execution owner must bind the real host channel before releasing browser
code; opening host policy alone does not establish that binding.
`pending`, `not-ready`, and `revoked` are terminal failures, not retry signals.
The empty bound reply does not grant access to any destination.
Every destination waits for an actual `opened` event and upload credit.
Refused streams close without fabricating an origin HTTP response.
Each direction has an independent 64 KiB credit and queued-byte budget across
all streams. The adapter grants 2 KiB response windows and splits uploads to
issued credit.
CONNECT traffic is opaque and can carry remote changes.
This is not a read-only network boundary.

The helper closes its MCP transport and browser process.
The relay remains the owner of whole-job descendant termination, cancellation,
scratch settlement, and turn cleanup.
The helper never removes scratch while a member-created descendant can still
write to it.
Do not enable the member browser from this source contract alone.
Actual pinned-image, native transport, proxy, sandbox, isolation, and public-page
proof must pass with the approved 64-task and 512 MiB job limits.
The earlier direct Chromium launch failed at the 64-task limit.
No larger member default or accepted browser deployment follows from this helper.

## Verification and release gates

For a routine release, run offline preflight against the exact release inputs.
Make sure that the host and guest match the approved revisions and artifact
hashes. Keep the required stopped-listener checks during cutover.

Before each protected runtime release, stop the listener and run:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run release-check
```

The command holds the service-state lock and reads the canonical session and run
stores. It uses startup recovery's ownership, parent-generation, and run-record
rules. A missing parent passes only when startup can safely retire its transient
child. Ambiguous children refuse the release with an operator repair instruction.
The command does not retire children, change transcripts or files, or migrate storage.
Startup still performs recovery after the release.

Existing installations need this runtime command and the updated maintenance and
control helpers before the automatic gates are available.
Do not treat this child-recovery check as a complete release acceptance test.

After cutover, make sure that the expected host and guest are live and the
protected services are ready. In a serial Release window, send one Luna turn
in a new test chat and one after reopening that chat. Make sure that both turns
complete with search and fetch. Delete the test chat and make sure that it is gone.
If a change needs a separate live check, such as an attachment round trip, run
that check in the same window. Do not use latency from this smoke as a release gate.
Use the [paired latency rules](../member-runtime/README.md) only for changes
that affect when the worker starts the model request.

For broader production checks, run the request matrix in a serial Release
window with the ordinary service-token test member:

```sh
node scripts/alcove-production-matrix.mjs \
  --host FULL_LIVE_HOST_SHA --until WINDOW_END_UTC \
  --witness NEW_PRIVATE_JSON
```

Use `--model PROVIDER/ID --tools` for the separate public tool cases with an
admitted model. The runner verifies actual streamed and saved replies, measured
latency, tool activity where available, and fixture deletion. Keep the
permission-restricted witness outside the repository. Stop on an unsettled
fixture and reconcile that fixture before another run.

Record refused, failed, and uncovered cases separately. A listed model that
cannot start a turn is not verified. An ordinary member without a telemetry grant cannot use the
telemetry tool, and ordinary members cannot use owner-only personal connectors. Do not weaken those access
rules to fill gaps in this matrix.

### Candidate proof lane

When proving an automation, inspect its tool outcomes and the facts it
reported. A successful run status does not show that it read useful data.
To prove a learning change, use an automation with no hand-tuned instructions
for the task. Run it twice. Make sure that the second run uses the method
saved by the first.

Keep native qualification separate from the real-account check. Use the
supervised disposable worker drivers for the candidate. They abort their own
child if the serving worker's `/healthz` fails. They never operate the installed
worker. Run the real-account check after installing the exact reviewed release:
the public origin cannot prove a candidate that is not serving yet.

Use `grogu/deploy/candidate-tool-rerun-proof.mjs` with an admitted
`member-worker-warm-lane.mjs` lease. Pass `--stage`, `--host`, `--host-commit`,
`--inputs`, `--pin`, and a new private `--receipt` path. The proof checks tool
calls in regular, side, Main, and automation chats, then observes one restart
with both an enabled and a paused automation. Each interrupted run must rerun
once with a new run ID and post one result. Never run this proof on an installed
host or with a real member profile.

Before a browser proof, sign in with the candidate client and call
`prepareBrowserProfile()`. It saves a synthetic display name on the disposable
loopback account if setup is required. Without a name, the app shows account
setup instead of the chat list.

For the seeded managed Research proof, use the candidate client's
`observeScheduledResearch(automationId, deadlineMs)`. Pass the already-admitted
Research ID and the absolute deadline after
reserving cleanup time. It binds the scheduled run to the automation's armed
`nextCheckAt` and requires ten minutes after that wake for the run to finish.
It never uses Run now. A timeout preserves the last observed lifecycle status
so an unadmitted check is not mistaken for a running or failed run.
For a failed or skipped run, copy the observer's `failure` field into the
durable proof receipt before pausing the automation or removing the disposable
state. It records the run error code and timestamps, plus available provider
reason, HTTP status, and up to four attempt outcomes. Do not export the raw run
or diagnostic summaries, model IDs, or message text.

From the operator Mac, run the real-account proof through the public origin
using the existing Cloudflare Access service token and owner test grant:

```sh
node grogu/deploy/candidate-proof-lane.mjs --host FULL_LIVE_HOST_SHA \
  --evidence /private/new-candidate-receipt.jsonl \
  [--gmail-query 'in:inbox newer_than:30d']
```

Keep the new evidence file outside disposable state, in an operator-private
directory. The proof waits for terminal Health evidence and flushes a receipt
before deleting a fixture. If the evidence does not arrive by the deadline,
the proof records the last evidence it saw, or that none was available, and
keeps the fixture. It omits request content, raw errors, and
model IDs. If evidence export fails, reconcile the reported disposable state
before running another proof.

The regular chat proof warms a draft and sends its first turn with the same
request ID, as the app does. If admission is uncertain, use the saved request
ID and `GET /first-turns/:requestId` to find the chat without sending again.
The side chat is forked only after the parent Send settles.

In Release's Research, WebKit, timing, and parity drivers, use the same
`openCandidateProofEvidence` writer in `grogu/deploy/candidate-proof-evidence.mjs`.
Collect existing bounded receipts under the candidate's own owner grant. Flush
them before fixture cleanup, then stream those JSONL files into the private
operator receipt before the managed media lease ends. Keep a settled fixture
when its expected evidence is missing; a rejected request that never started
should instead record its refusal and the absence of a run.

The proof verifies that the same live listener runs from the reviewed release
directory before and after the checks. It reads the owner's connection status
and runs one Gmail search through the
normal authenticated endpoints. The receipt excludes Gmail results, and no
connector grants or runtime-control sockets are used by the client. The
regular, side, Main, and automation Sends exercise the owner's model and tools
but use the isolated test profile for all fixture writes. It removes only
settled proof fixtures after saving their matching Health evidence. Use the
separate production warm-path check below for the timing matrix.

Production configuration never sets `loopbackOwnerDigest`, `candidatePort`, or
`memberWorkerEndpoint`; the host refuses them behind the release entry. Telemetry
marks candidate requests as `testLane: "candidate"`.

### Production warm path

For changes that need broader warm path coverage, run this check in a serial
Release window. A warm worker is a signed-in worker with tools ready when Send claims it. Use the
isolated owner test lane, which has owner permissions but uses the test member's
storage. Do not use the owner's real Main chat.

```sh
node scripts/alcove-production-warm-path.mjs \
  --host FULL_LIVE_HOST_SHA --until WINDOW_END_UTC \
  --witness NEW_PRIVATE_JSONL
```

Use the existing owner test grant and service-token credentials on the operator's
Mac. The check reads exact turn timing records on GroguBot. Keep the private
witness outside the repository. If a fixture does not settle, reconcile its
exact identifiers from the witness before another run.

The check sends with Luna and Claude Haiku in fresh, resumed, Main, and side
chats. It also changes the model, reasoning level, and context size on the same
chat in both directions. Each chat needs an exact `nativeHotClaimed` mark and
tool registration. These records do not show whether Send waited for preparation.
The client records the first reasoning and text tokens separately. An isolated
automation must finish without a spare or resident worker claim. If any required
case fails or lacks evidence, record the check as failed.

### First adoption of the release check

The canonical bootstrap provides `--adopt-release-check` for the reviewed
`groguProtected` predecessor. It accepts only the pinned installed control and
maintenance helper bytes, with root ownership, mode 0755, and one link.
It refuses other installations without replacing their files.

On the protected Mac, stage the qualified candidate as `runtime.tar` in the
operator's private staging directory. The directory must have mode 0700.
The archive must be an operator-owned regular file with mode 0600 and no links.
Use its independently recorded release SHA256, not a new digest of an unknown archive.
Keep the qualified fallback artifact available to the deployment owner.

Authenticate through native sudo while the listener is still running.
Only after authentication succeeds, stop it through the installed fixed helper.
From the reviewed source checkout on that Mac, run:

```sh
sudo -v &&
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime &&
sudo -n /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator USER --staging-dir /absolute/private/staging \
  --adopt-release-check --archive-sha256 REVIEWED_SHA256
```

Replace `USER`, the staging path, and `REVIEWED_SHA256` before running the commands.
The native authentication authorizes the bootstrap's root-owned helper replacement.
It does not add a sudo permission. If the cached authorization expires,
`sudo -n` refuses instead of asking for a password after the listener stops.

The operation requires an unloaded runtime. It privately captures the pinned
archive, prepares its dependencies as the service user, and checks that candidate
against the existing isolated state. A failed candidate check leaves the installed
runtime and helpers unchanged. After the check passes, the installed maintenance
owner receives and installs the same captured archive. The operation prepares
dependencies and checks the installed candidate again with the explicit storage-key
environment that the older launcher does not supply.

Finally, it replaces only `ai.grogu.protected-control` and
`ai.grogu.protected-maintain` with the exact generated bytes, owned by root:wheel
with mode 0755. It does not change sudoers, configuration, secrets, other helpers,
or LaunchDaemon definitions. It leaves the runtime stopped. The deployment owner
handles startup separately through the fixed control helper.

A helper publication failure restores the predecessor pair. The candidate runtime
can already be installed at that point, but it remains stopped. An uncertain updater
outcome or failed restoration retains the private operation directory and bootstrap
lock for authenticated operator inspection. Do not remove active custody or retry
blindly. Successful and safely refused operations remove their temporary candidate
and rollback files. No settled backup is retained.

### Isolated verification

The focused HTTP boundary fixture uses loopback HTTP, synthetic identities, and
real profile and chat storage. On macOS, run it from the checkout with Node
26.12.1:

```sh
PATH="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin:$PATH" \
  caffeinate -ims "$HOME/.local/bin/heavy" -- bash grogu/protected/test-http-isolated.sh
```

The launcher denies non-loopback network traffic for the entire test process,
including work that outlives a test. Native disclosure control uses Unix sockets
in a private, launcher-owned directory. Direct and unsupported invocations fail
before the fixture runs. The launcher checks the built protocol's required
runtime exports before creating state. If that check reports stale artifacts, regenerate
them with `pnpm --dir packages/gateway-protocol build` before rerunning the fixture.

`/me` does not create Main or Research. Open Main through `/conversations/main`
and use its returned chat ID. Use known chat IDs, not list order.
Requests need the caller's own profile ID from `/me`, including foreign-chat
requests that expect `404`. Measure quota fixtures through `/storage/chats`
without raising the discretionary budgets.

For protocol qualification, canonicalize the original TypeBox schemas with
`Reflect.ownKeys` before removing explicitly allowed optional fields from the
canonical result. Object spread loses nonenumerable `~kind` metadata and creates
false differences. Compare every remaining field. Do not normalize the production
schemas or expand the allowed differences to accommodate the comparator.

Check those prerequisites before you queue a run. `--preflight` runs the same
sandbox, build-artifact, and protocol-export checks, prints the selected files,
and exits without creating state or starting tests. It needs no `heavy` slot:

```sh
PATH="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin:$PATH" \
  bash grogu/protected/test-http-isolated.sh --preflight --file http.test.ts
```

The default gate includes the owner Copilot native warm matrix. Pull request CI also
runs `owner-copilot-chat.test.ts` directly with Node in the `protected-owner-chat` job
of `.github/workflows/grogu-ci.yml`, after it builds the plugin SDK and gateway
protocol. That job has no sandbox launcher. To run a focused case, add
`--file` with the file that owns it, as a path or a file name. Repeat `--file`
to select more than one. An unknown name fails before any check runs. Other
arguments, such as `--test-name-pattern`, reach the Node test runner unchanged:

```sh
PATH="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin:$PATH" \
  caffeinate -ims "$HOME/.local/bin/heavy" -- bash grogu/protected/test-http-isolated.sh \
  --file http.test.ts --test-name-pattern='<case name>'
```

Run the administration boundaries with separate isolated state:

```sh
proof="$PWD/.artifacts/protected-proof-$$"
node26="$HOME/.local/share/fnm/node-versions/v26.12.1/installation/bin"
mkdir -m 700 -p "$proof/home" "$proof/state"
trap 'rm -rf "$proof"' EXIT
caffeinate -ims "$HOME/.local/bin/heavy" -- env -i \
  PATH="$node26:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$proof/home" TMPDIR="$proof" \
  OPENCLAW_STATE_DIR="$proof/state" OPENCLAW_CONFIG_PATH="$proof/state/openclaw.json" \
  /usr/bin/sandbox-exec -p \
  '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))' \
  node --import ./scripts/tsx.mjs --test --test-concurrency=1 --test-timeout=90000 \
  grogu/protected/access-http.test.ts grogu/protected/policy-sync.test.ts \
  grogu/protected/usage-retention.test.ts
```

This example uses macOS network isolation; elsewhere, use an equivalent
network sandbox. Use a task-owned isolated HOME and state.
This proves neither a real provider nor the Access identity response. The
authoritative client DTOs are exported from `@openclaw/gateway-protocol/protected`.

The managed Research fixture uses the real runner and a loopback synthetic
provider. Research executes fresh normal Grogu automation turns, without child
agents, and uses member access and the same tool builder as chats and other
automations. Existing system-managed Research definitions are switched to
member access through the versioned definition writer. An explicitly isolated
automation retains its base tools but cannot read personal connections or
topics. The old isolated topic store is left in place; Research no longer
schedules a separate pass over it.
It creates a private HOME and configuration and
closes the native runtime and skill watchers before deleting its state.
The configured Research plugin can load its checked-out `index.ts` without a
standalone package build.
Run these commands from the repository root with the supported Node:

```sh
env -i PATH="$PATH" HOME="$PWD/.artifacts" \
  OPENCLAW_CONFIG_PATH="$PWD/.artifacts/empty-proof-config.json" \
  node --experimental-test-module-mocks --import ./scripts/tsx.mjs \
  --test --test-concurrency=1 --test-timeout=90000 \
  --test-name-pattern="protected managed Research admits" \
  grogu/protected/sharing-http.test.ts
```

The fixture uses only its synthetic provider key. The deferred-Main case proves
native linked delivery and restart replay without another Research turn.
It does not prove live provider behavior or production provisioning.

`grogu/protected/http-streaming.test.ts` is a network-free owning-boundary proof
with real isolated profile/chat storage and deterministic stub output. Run it
with the same isolated Node environment above instead of the full provider
fixture. It proves chunk publication and durable completion, immediate local
invalidation, coalesced validation, five-second remote revocation, and the timing
record's privacy boundary. Its synthetic identity-latency accounting is a model
of delivery overhead, not a measured Cloudflare or Copilot response time.

For native Sparky turns, ordinary text and reasoning frames use the local run
fence and the same five-second durable check. A frame waits for any check already
in progress. The host still checks current access before provider requests,
tool activity, response completion, and any provider bytes it cannot classify
as ordinary. This includes partial tool calls: not every guest route buffers
them until the response ends.

The isolated listener may be installed and checked with an empty admission
store. Keep admission deny-all until the Cloudflare
issuer/audience, live identity response, and reverse proxy have been verified.
Personal provider use additionally requires the user's consent and entitlement;
synthetic fixtures do not prove either. The GitHub Copilot device relay uses the
Copilot plugin. It hands a client-held token back only once and does not save that
token in chat history. No fallback to a host provider account is allowed.

Run `maintain.ts` under the isolated service account and environment.
The protected admission and usage tables are first-use state. Normal startup
accepts prior-version state without these tables or their indexes, then the
protected admission worker creates them before it migrates configured subjects.
Access session and denial tables follow the same first-use contract. Doctor
accepts older personal Gateway stores without them; the access worker creates
them when the feature first runs.
This upgrade keeps the shared schema version and existing state unchanged.
On each request, the listener checks the Access signature and expiry and contacts
Access to confirm the identity. It refreshes signing keys in the background every
four minutes after first use. An unknown key or a key set older than five minutes
requires a fresh key set before the request can proceed. The profile worker
records session admission and approved profile binding in the same transaction.
Every admission still checks the exact session expiry and revocation. While
requests continue, the worker refreshes the stored last-active time and sweeps
expired session rows at most once per minute; new bindings are written immediately.
`init --deploy-json FILE` creates the deny-all configuration; `add-subject UUID`
adds an exact subject to canonical admission storage. Stop the protected listener
before this maintenance and restart it afterward; active turns can be interrupted.
The deployment wrapper performs this stop and restart for `--add-subject`.
The command holds the native state-owner lock while it changes admission.
It refuses the change if the listener or another process owns that state.
`test-client CLIENT_ID` admits one Access service token as a hidden
development user, and `test-client none` removes it. Both take effect after a
protected listener restart. Strict Access gives a service token no cookie,
strips its `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers, and
refuses its assertion at `get-identity`. The test harness therefore sends those
headers to the exact protected origin together with test-only copies,
`X-Grogu-Test-Client-Id` and `X-Grogu-Test-Client-Secret`. The copies never
authenticate alone. The runtime accepts the request only when a valid Access
assertion names the configured client ID and the copied ID matches it. To check
that Access still accepts the credential, the runtime sends a new request to
`/api/protected/v1/access-proof` on that origin, with a random challenge and only
the standard credential headers. That route checks the newly issued assertion
locally and echoes the challenge with `no-store`. A redirect, a cacheable reply,
a different challenge, or a missing or different assertion denies the request.
The test session ID is a hash of the client ID and secret, so it stays the same
across assertions and changes when the secret is rotated. Signing out lasts
until the secret is rotated. The raw secret is
kept only in memory for the request. The
user gets the subject `service-token:CLIENT_ID`, which cannot match a person.
That subject gets its own profile and storage, like any other user. Sharing
excludes it. At startup the listener records an approved admission for that
subject when it is missing, so the test user can own automations and has a
storage limit like other members. The owner's People list shows this row.
Removing it there revokes the test profile like any member, and startup never
re-approves it; only a new client ID can test again. `test-client none` does not
delete the row; remove it from People if the credential is retired. To revoke the test user, delete
the service token or its Access policy, or run `test-client none` and restart.
For owner-driven revocation, stop the listener before invoking
`revoke-profile PROFILE_ID` and restart after it succeeds; the canonical denial
survives the restart. `GET /healthz` reports service readiness without user data.

### Run owner journeys without a browser sign-in

The owner test grant is off until issued. It is a production owner credential:
the approved Access test client and the separate grant must both be present, and
the owner and test-client admissions must both remain active. Requests act as the
owner, with the owner's models, model accounts, tools, connectors, and admin
rights, but they use the test client's profile as storage. Its chats,
Main, files, memory and automations never appear in the owner's Alcove, and
`GET /me` returns that storage profile, so clients send it as `X-Grogu-Profile`.
The Research topic list, detail, and Close use the selected storage profile.
Research tools in test chats can still access the owner's real topics. Test
chats are never linked to those topics or used as their delivery destination;
completion, updates and Main notices from a test chat are refused.
This is a separate sign-in: existing connector permissions or approvals
that are tied to a particular browser session do not transfer. The grant does not
replace those checks. Use a dedicated journey chat; topic changes affect production.

For unaltered production checks, the same grant can explicitly select the
owner's own storage with `X-Grogu-Owner-Storage: owner`. The agent then reads and
sends in the owner's real chats and Main, runs the owner's automations, and reads
the owner's Research topics, Health, and memory under a separate owner-agent
session. Without the header, requests keep the isolated test profile. Either
way, the lane cannot change sign-ins or the platform model setting, and it can
truncate only turns it sent.

During approved maintenance, stop the protected listener. From the MacBook
checkout, issue (or rotate) the one grant directly into the MacBook Keychain:

```bash
(set -o pipefail; ssh -T -o BatchMode=yes grogubot 'sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run owner-test issue' | node scripts/alcove-owner-test.mjs --origin https://chat.bokanovski.com store)
```

The listener stores only a digest. The helper writes generic-password service
`ai.grogu.alcove-owner-test`, account `https://chat.bokanovski.com`. Do not run
issuance with a terminal recorder, shell tracing, or a pipeline that copies
stdout. Restart the listener to apply the grant. To revoke it, stop the listener,
run the same maintenance command with `owner-test revoke`, then restart. Reissue
to replace a lost Keychain item; changing the configured owner or test client
also clears this grant.

Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` through the existing
credential helper. Use `node scripts/alcove-owner-test.mjs --origin
https://chat.bokanovski.com list`, `read CHAT_ID`, or `turn CHAT_ID --provider
PROVIDER --model MODEL` (prompt on stdin, response stream on stdout). Add
`--server-account` to use the owner's saved model account, and `--owner-storage`
to use the owner's own storage. Keep
chat output private. The listener logs a `protected-request` event tagged
`testLane: "owner"` for each request authenticated this way, with `testProfile`
`true` for the isolated profile and `false` for owner storage, a `protected-turn-started` event for each test-profile turn, and a
`native-connector-read` (or `native-connector-read-failed`) event with
`testProfile: true` for each connector call. The markers contain no credentials,
request path, or content.

## Single-use access invites

Only the configured owner can create, list or revoke an invite. The owner
receives the link once. It contains a secret in the fragment, which browsers do
not send in requests or referrers. Opening the link does not reserve it. The
recipient must submit their email on the public setup page. Alcove allows only
that address to sign in temporarily through the existing Cloudflare policy.
The user must sign in with that address and finish setup in the same browser.
Until that step, the private app denies access even if Cloudflare accepts the
sign-in.

An owner receives
`capabilities.accessInvites` when the runtime recognizes the fixed helper's
invite protocol. `GET` and `POST /api/protected/v1/admin/access-invites` list
and create invites. `DELETE /api/protected/v1/admin/access-invites/:id` revokes
an unused link. To remove an admitted member, use the existing People action.

The public setup endpoints are `POST /request-access/api/invites/start`,
`GET /request-access/api/invites/setup` and
`POST /request-access/api/invites/cancel`. They use a short-lived HttpOnly
cookie to resume setup without a secret in the navigation URL.
`POST /api/protected/v1/access-invites/complete` accepts only a human verified by
the current Cloudflare application and the same setup cookie. Wrong identities
do not use the link. A second browser cannot take a reserved link or replay a
claim. An expired or revoked link is unavailable, including while Cloudflare
cleanup is still pending. The manual access request link is unchanged.

Install the matching fixed helper before trying the invite flow. An older
helper leaves it unavailable. Follow the
[storage and rollback contract](../../docs/reference/database-schemas/storage-changes.md#protected-alcove-access-invites)
before downgrading an installation with invites.

Do not edit the dedicated Cloudflare allow policy while the writer is active.
If an invite add loses its response while the address is present, the writer
cannot prove ownership. It keeps the recovery barrier and does not delete the
address. Revoke the invite, then ask the policy owner to verify the exact
pending address against Cloudflare's policy history. If the owner confirms the
address is only from the unsettled invite, remove that exact entry. Alcove
observes the removal on its next policy sweep. If the address belongs to an
independent grant, leave it in place. After revoking the invite, the configured
owner can send `{"keepPolicyEntry":true}` to
`POST /api/protected/v1/admin/access-invites/:id/reconcile`. This releases the
fence without changing Cloudflare.

## Accounts and people

`GET /api/protected/v1/account` returns the signed-in person's profile and
directory settings. `PUT /api/protected/v1/account/name` saves a `displayName`
of 1 to 40 characters. `PUT /api/protected/v1/account/directory-settings`
saves a `description` of up to 140 characters. The request keeps the `hidden`
field for installed clients. Human members must send `false`. Sending `true`
returns `400 directory_visibility_required` without changing the description.
These are separate saves. Neither endpoint accepts another person's ID.

`/me` reports `capabilities.modelDefaults`, and clients can use `GET` and
`PUT /api/protected/v1/account/model-defaults`. The response includes `chat`
and `automation`, each a model reference or `null`. A `PUT` changes only the
fields it names, and `null` clears one. The
chat default names a provider, model ID, optional `accountGrantId`, reasoning
level, and context size. Clients use it to start new chats on any device. The
automation default names a model and reasoning level that this member's
automation catalog offers now, including an exact grant. Otherwise the save
returns `409 automation_model_unavailable`. Clients use it to start new
automation drafts.

The optional `sharedChat` field holds the member's `thinking` and `contextSize`
choices without pinning a model. A `PUT` to `sharedChat` replaces those choices
without changing `chat` or `automation`. A turn uses its explicit choices
first, then the member's saved choices, then the shared model's defaults.
Reads and turns ignore saved choices that the current shared model does not
offer. A read returns `null` when neither saved choice applies.

The defaults never change an existing chat or automation's model. Each send or
save still names its model. The profile store keeps these defaults with
directory settings and does not store credentials in them.

`GET /api/protected/v1/people` returns eligible people with their ID, display
name, and description. It returns up to 100 people and a `nextCursor`. If the
cursor is not null, pass it as the `cursor` query parameter for the next page.
The directory does not include email addresses or identity claims. All eligible
members appear by name. A description saved under the former Hide me setting
stays unpublished until the member saves a public description. The development identity is always hidden and receives an
empty directory, even if its stored settings say otherwise.

Directory membership follows current canonical admissions, not later edits to
the legacy `allowedSubjects` configuration. Names use the canonical profile store. Directory settings use the existing
profile preferences store. They remain after logout or access revocation and
follow the existing profile merge and deletion rules. A revoked or no longer
allowed identity is not listed.
