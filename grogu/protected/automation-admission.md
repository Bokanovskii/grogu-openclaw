---
summary: "Find create-and-start admission and accepted Research delivery."
doc-schema-version: 1
read_when:
  - "Find create-and-start admission and accepted Research delivery."
title: "Automation admission and Research delivery"
---

# Automation admission and Research delivery

[Protected runtime index](README.md)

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

Chat turns, including setup, offer automation list, read, and proposal tools
on the first model request. They cannot save, pause, resume, or run an
automation. Scheduled runs use their separate run-only tools.

Managed Research can add one scheduled check offer to a useful topic post in
Main. It offers only once per run and once per topic. It skips topics with a
linked checker when it stages the post. Only managed Research runs receive
the tool field for offers. A completed topic does not get a new offer.
If the member asks for the check in
a reply, the chat proposes an automation linked to the active topic, including
the topic that remains after a merge. The member must save the proposal.

The host reports a missing admitted tool in turn diagnostics. Release this
check with a guest image that offers the authoring tools on the first request.

If a chat proposal omits the time zone for a calendar schedule, the tool uses
`America/Los_Angeles`. The review card shows the resolved schedule.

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
The host checks the existing fair due queue every minute. An empty queue calls
no model, creates no run or result, and writes no schedule or skip log. A run
that records a check or closes a topic checks the queue again after one minute.
A successful run with no saved progress waits 20 minutes; failures retain their
existing backoff. Research does not get `next_check`; it chooses when each topic
needs another look. Other paced automations can still use
[model-chosen checks](automation-scheduling.md#scheduling-and-lifecycle-controls).
Reconciliation applies the cadence to existing Research definitions without
changing the member's pause or model settings. If a run is active, the update
waits for the next reconciliation.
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
The host leaves `due` out of producer tool schemas. The run instructions
already contain the topics to check. Chats and Managed Research keep `due`.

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
