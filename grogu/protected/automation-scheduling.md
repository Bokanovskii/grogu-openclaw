---
summary: "Find model-chosen pacing, saved methods, and connector arrival checks."
doc-schema-version: 1
read_when:
  - "Find model-chosen pacing, saved methods, and connector arrival checks."
title: "Automation scheduling and run ownership"
---

# Automation scheduling and run ownership

[Protected runtime index](README.md)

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
the new host restores its schedule. If the worker is unavailable, Research
keeps checking at its minimum interval without adding to the backoff count.
Otherwise, a scheduled run that fails before any model request or tool call
can start fresh once after cleanup settles. This
retry shares the release retry budget and survives a restart. If it fails,
the normal schedule or backoff applies.
Grogu does not retry access denials, invalid definitions, or fenced storage.
Run now and the separate Messages arrival check do not use this retry.
Run now does not change the scheduled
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
