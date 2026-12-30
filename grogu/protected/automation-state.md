---
summary: "Find the state owner, run reads, and push delivery."
doc-schema-version: 1
read_when:
  - "Find the state owner, run reads, and push delivery."
title: "Automation state and notification delivery"
---

# Automation state and notification delivery

[Protected runtime index](README.md)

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
Run notes keep only what the next run needs and cannot look up again, such as
progress markers, prior values for comparison, or what it already reported.
Research topics remain the source for their own current state.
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
An automation fails if every host tool call fails inside Alcove. Run history
shows the reason. If any call succeeds, tool failures appear only in Activity.
Correctable refusals and empty results do not count as Alcove failures.
Every new run gets the run-bound `notification_decision` tool.
An eligible Main post records a positive decision if the run has not decided.
A positive decision alone does not stage a post.
A successful scheduled user automation alerts by default, including when it omits that
decision. It may decline when the member's notification rule says to stay
quiet. Manual runs also follow the member's notification rule. An eligible Main
post or a positive decision can notify. An explicit request to report every run
applies even when the result is routine or could not be verified. The encrypted
result retains the decision and the full report. Quiet runs do not create inbox
entries.
Older results without a decision are unclassified and excluded from
Notifications, but remain readable in Results. No historical prose is interpreted
as a decision and no retroactive phone pushes are sent. Empty results and exact
`NO_REPLY` or `HEARTBEAT_OK` acknowledgements never alert.
Automation run results use only the last answer, even when no tool runs between
model turns. If the model splits or explicitly continues that answer, the result
includes all its parts. Live text and tool activity remain available while the
run is in progress.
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
Each post starts with a headline that names its story. If a post has one valid
`[[GROGU_NOTIFICATION]]` block, Alcove uses that block. Otherwise Alcove uses
the post text and strips any marker tokens. Markers do not affect whether
Alcove accepts a post. An ordinary automation can still mark a single alert
in its final answer after a refused Main post. Once the run stages a Main post,
the final answer stays in run history and does not create another post.
Automation push titles use `Grogu · <automation name>`. The body uses the
one-line headline. The host logs when each push provider accepts a request.
The service worker can POST `receiptToken`, `receivedAtMs`, and `shownAtMs` to
`/api/protected/v1/push/receipt` after `showNotification` resolves. The host
matches the receipt to the signed-in member and one push attempt. This records
the service worker's acknowledgement, not when the phone displayed a banner.
The receipt survives a host restart for the push's 24-hour delivery window.
System telemetry shows the provider and the delay from acceptance to worker
receipt. Compare those times before changing the scheduler or push code.
In December 2026, Apple accepted one push at once, but the device
acknowledged it 2 hours 42 minutes later. That delay followed acceptance.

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

Alcove refuses Main posts if the run chose to stay quiet or the automation
disables notifications. An unset decision does not block an eligible post.
If a Main post is refused, the attempt still records intent to notify unless
the post had no useful finding.
Research and Personal Connections still require a staged Main post.
If a run chose to notify and ends without an accepted alert, Alcove gives it
one follow-up in the same chat with the same tools. It names the missing post
and its last known refusal. The run can post or decide to stay quiet.
If it does neither, the run fails and Activity shows the reason.
If the host cannot confirm a staging write, it does not ask the model to repeat it.
Quiet runs keep their results in run history. Quiet hours still apply to push
delivery and to the run checks that already enforce them.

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

`body` names the automation and includes the first meaningful line of the
Main post, with Markdown removed and emoji kept, cut to 120 characters with `…`.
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
