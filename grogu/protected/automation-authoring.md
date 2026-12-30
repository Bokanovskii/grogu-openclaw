---
summary: "Find proposal, save, schedule, and run timing contracts."
doc-schema-version: 1
read_when:
  - "Find proposal, save, schedule, and run timing contracts."
title: "Automation authoring and schedules"
---

# Automation authoring and schedules

[Protected runtime index](README.md)

New automation starts an ordinary chat. Warm it with `POST /chat-warm` and
`draftRequestId`, then send `POST /first-turns` with that value as `requestId`
and `setup: "automation"`. The first turn uses the same model, tools, warm
session, and shared prompt as New Chat. It loads the Automations skill after
the shared prompt. Later turns use the ordinary chat path.

The model proposes changes without saving them. The stream sends an optional
`automation-proposal` event with a `receipt` for each card. Alcove saves the cards
with the reply and shows them in order when the chat reopens. Later turns in
that chat can see the latest proposal, so the member can revise it without
restating it.
A new chat proposal requires How to check. For a recurring request, the model
can put assumptions in the card instead of asking about preferences. If a new
member draft omits topic IDs, the host looks for active Research topics that
match its name or instructions. If the lookup finds candidates, the model
selects the topics the run will check before the host shows the first card.
If there are no matches or the draft is isolated, there is no selection step.
Checked by lists the selected topics. If another automation checks a topic,
the card shows the move for review. If the model omits the schedule, the card
defaults to a check every 24 hours. If it omits
the alert rule, the card asks the automation to notify only for new, useful
results. The member can change the schedule or remove How to check before
saving. Edits to saved automations keep fields that the model does not change.
A new automation has two choices: **Save and start** and **Save as paused**.
Both use `POST /automations`, which always creates a paused automation. Save and
start then sends `PATCH /automations/:id` with `enabled: true`. If that fails,
the automation stays saved and paused, and the app offers Start. An edit uses
`PATCH /automations/:id` with the proposed version in `If-Match` and keeps the
on or off state. Enabled automations can be edited without pausing.
If an isolated run is in progress, retry saving after it finishes; the proposal
itself does not interrupt the run. Validation errors identify the fields to fix;
a `412` means the member should reopen the automation before editing. Use
**Run now** to test a saved automation without enabling its schedule. A manual
run can still send an alert.

Calendar schedules use `{ kind: "cron", expr, tz }` with five cron fields
and a named time zone that the host supports, including `UTC`. The catalog's
`timeZones` list keeps the legacy choice for older clients. It does not limit
which named zones the host accepts. The editor offers daily,
weekdays, and Saturday presets; custom expressions such as `0 8,20 * * *`
use the same scheduler. Nonexistent spring-forward times are skipped, and
repeated fall-back times run once at the first occurrence. Cron schedules do
not support pacing. Enabling still requires an available scheduler.

List, detail, create, and patch responses use the full record shape: the draft
fields above plus `id`, opaque `version`, `enabled`, `state: "active" | "paused"`,
and `nextCheckAt: string | null`; records include the resolved effective
`thinking` level. `nextCheckAt` is the scheduler's armed wakeup in ISO format.
It is null when paused, when the scheduler is stopped, or while no wakeup is armed.
`doneWhen` ends the automation for good, so a proposal sets it only if the member
asks for an end. Models see this rule in the field's description in
`automations_propose`; do not repeat it in the skill, which ordinary chats rarely load.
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

The `automations_propose` tool shows model choices in a fixed order. The host
prepares these choices in the background at startup and when the app opens
or warms a chat. A Send reads the current list without waiting for the provider.
The host rebuilds the in-memory list after a restart.
If the host has no valid list yet, the Send uses the built-in choices.
After one minute, the next app hint, chat open, or chat warm can start a refresh.
Send admission never starts a proposal catalog refresh.

A successful refresh can add or remove a model. A failed refresh keeps the last
valid list. The host discards a list when model account access changes or the
saved GitHub credential expires. Renewing a short-lived inference token does not
change the list. The host checks current eligibility when the model makes a proposal.
See [Claude prompt cache](../member-runtime/README.md#claude-prompt-cache)
for how a change to this list affects the provider cache.

The tool takes one action per call: `create` for a draft or `edit` for changes
to a saved automation. If a chat proposal omits the zone for a new calendar
schedule, the host uses the device zone. If the device zone is absent, the
host uses `America/Los_Angeles`. An edit keeps the saved
calendar zone unless it supplies a different one. The host refuses an explicit
zone that it does not support. For edits, the host uses the version
shown by the read or list tool in the current turn. It refuses to prepare a
card if that version changed. Saving the card also checks the version.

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
Some providers send reasoning in one block. In December 2026 on SDK 2.0.4,
Sonnet 5.6 streamed reasoning in 2 of 30 runs and Opus 5.6 in none of 30.
The tests used default, `concise`, and `detailed` summaries. Check provider
output again after an SDK or model change before changing Alcove streaming.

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
