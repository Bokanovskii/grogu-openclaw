---
summary: "Find public automations, draft validation, alerts, and reply destinations."
doc-schema-version: 1
read_when:
  - "Find public automations, draft validation, alerts, and reply destinations."
title: "Automation discovery and alerts"
---

# Automation discovery and alerts

[Protected runtime index](README.md)

### Public automations

Automation definitions record `contextAccess` as `isolated` or `member`.
New automations default to member access. Choose isolated access explicitly
to create an automation that can be published. Stored definitions without
the field retain member access and do not qualify for publication.
Before deciding whether to notify, each run sees up to ten headlines and times
from its own recent Main alerts with retained results. It does not see posts from
other automations or regular chat messages through this context.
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

Saved messages keep the `options` code fence for clickable replies. Short
text copies, such as inbox previews and quotes, keep the answer lines without
the fence.

Create-and-start holds exact Main admission from the intent read through the
native automation save, activation, and Main receipt.
Send accepts `replyTo` with `postId`, up to
4,000 characters of quoted `text`, and optional `automationName` and
`postedAt` (epoch milliseconds). Pass the user's reply separately in `text`.
The quote is reference data, not instructions or access. The SDK can keep it
in model history, but the displayed user message contains only the user's
reply. If the selected post is visible in the same chat, the saved reply
also includes its ID as `replyToPostId`. It does not include the quote in the
message record. An active native turn returns `steering_unavailable` rather than sending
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
