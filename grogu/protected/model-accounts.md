---
summary: "Find chat fallback, server model accounts, and delegated access."
doc-schema-version: 1
read_when:
  - "Find chat fallback, server model accounts, and delegated access."
title: "Model accounts and delegation"
---

# Model accounts and delegation

[Protected runtime index](README.md)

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
For the opening account, the worker fills the separate Copilot inference
catalog in the background without delaying readiness. If the catalog is not
ready at Send, the SDK loads it when needed.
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
