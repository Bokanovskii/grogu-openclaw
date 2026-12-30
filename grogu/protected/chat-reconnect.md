---
summary: "Find active run recovery and paging after a disconnect."
doc-schema-version: 1
read_when:
  - "Find active run recovery and paging after a disconnect."
title: "Chat reconnect and pagination"
---

# Chat reconnect and pagination

[Protected runtime index](README.md)

`GET /api/protected/v1/chats/:id` includes `activeRun: { id }` while a turn runs.
Each signed-in device on the same profile can see, stop, or steer the run.
Shared readers cannot see or control the run. Private connection approvals
stay with the Access session that started the turn.

If `/me` reports `capabilities.chatActivity: true`, visible windows can poll
`GET /api/protected/v1/chat-activity` every three seconds. Send the admitted
profile ID in `X-Grogu-Profile`. The route checks current Access and returns
the profile's active chat turns from memory. It does not record app activity
or read chats or transcripts. It includes side chats but excludes automation
runs.

Use the returned `running` list to show replies in progress. A run can also
include its pending user message. Use `revision` only for equality checks.
It changes when the profile's chats change or the listener restarts. Saving an
automation's private run chat does not change it. A post to Main or an
ordinary chat does. A successful run leaves `running` after the server saves
its reply. The change in `revision` tells clients to read the chat again
without starting another model request. Active runs do not survive a listener
restart. Updates drain or interrupt them before the new listener starts.
Saved terminal model failures appear in the chat as a failed assistant message
with fixed, classified guidance. Provider error text is never returned.

`answer-ready` means that the model finished writing an answer, but the run can
still have work to finish. The client keeps the answer visible and shows
“Finishing work…” until the next output or `done`. Text from a later model turn
adds to the answer. Only that turn's tool narration moves into the work section.
The journal applies the same rule when the client loads an old chat.
If background work fails after a finished answer, Alcove can save that answer
and report the failure in Activity. The worker identifies the exact answer
before the host verifies and saves it. Member Stop and account access failures
do not use that path. A partial reply or a response cut off inside a tool call
does not qualify as finished. Automation results keep all parts of the final
answer and omit separate answers from earlier model turns.

`done.replyMessageId` is the saved assistant message ID, even when several SDK
messages make up the reply. On `done`, the client uses this ID for the displayed
reply and marks that row saved. Rating and Reply use that ID. Copy uses the
combined answer text. When `done.takenSteeringIds` is nonempty, the stream can
contain several reply segments. The ID names only the final saved assistant row.
The client reads the chat to replace the combined live text with the saved rows
before enabling saved actions. The client also reads the chat if the host
omits the ID. An older host always omits it. A current host omits it when the
saved text is not the text that it streamed.

## Rejoin a running reply

If `/me` reports `capabilities.runStream: true`, send
`GET /api/protected/v1/chats/:id/runs/:runId/stream?after=<seq>` with
the admitted `X-Grogu-Profile` header. The chat owner can join from another Access session.
Shared readers cannot join. Owner test sessions can join only their own lane.
Sign-out, member removal, or loss of Access closes that reader and clears unread bytes.
Private connection approvals stay on their original session and route.

The original chat Send and the join return newline-delimited JSON.
Each event carries a rising `seq` for that run. Save the last applied sequence
with the reply state. On reconnect, send that sequence. Omit `after` or use `0`
if there is no reply state. The server sends only newer events, then continues
with live events. Catch-up combines adjacent text or reasoning and retains only
the newest of adjacent updates to the same replaceable state. A combined event
uses the last sequence it covers. Separate source updates stay in order.
Sequence numbers can skip. Ignore blank lines.

Catch-up includes `answer-ready` if the cursor is earlier than that event.
Joined readers receive all the same fields on `done`, including the saved reply ID
and any steering fields.

Both streams deliver the same `done` or `error` event. If the connection ends
without either, try to join again with the last applied sequence. The server drops
joined readers that fall behind instead of slowing the reply. This limit does not
apply to the original Send stream. The active run keeps its replay in memory only.
If a reader or replay limit prevents a join,
`409 run_stream_unavailable` tells the client to use chat activity and saved chat reads.
If the run has settled, `409 run_stream_ended` tells the owner to read the chat.
An inaccessible chat returns `404`.

## Read saved pages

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
invalid limit returns 400 `invalid_request`. Alcove uses a saved index to find
the journal ranges for a page. The index holds message IDs and byte ranges,
not message text. It belongs to one saved journal version. Alcove rebuilds
a missing or outdated index from the journal. If the history does not support
indexed reads, Alcove reads the full journal and records a fallback reason.
If Alcove cannot save a rebuilt index, it still uses that index for the page.
If a reply changes the journal during paging, Alcove retries once with the
current journal. The page does not wait for a model worker.

When reply verification confirms a new exchange, Alcove can extend the
current index. It keeps the old byte ranges and writes the new index row.
An edit or another rewrite cannot reuse the old byte ranges.
The chat list reads saved summaries, not journal records.
The reply also extends the in-memory history that Send uses. Opening the newest
page of an active chat from the member's own account can load that history in the
background. The page does not wait for this work, and the load does not start a
model worker. If Send arrives during the load, it can wait for the same read.
Signing out stops the load for that login. Send checks its own access.
Changing the model does not stop the host load. If opening a page rebuilds
its index, Alcove reuses the full history from that rebuild.
If the history does not fit in memory, Alcove skips warmup for that journal
version without evicting other chats.
If no load is in progress and the history is not in memory, Send reads the full
journal.

The index skips the middle of photo records. Alcove still reads and checks
each encrypted chunk that overlaps a range. Large tool records in a selected
exchange also count toward the page read. A page is not a fixed byte budget.
Image downloads use a separate endpoint. With a current index, that endpoint
reads and verifies only the chunks that hold the selected image record.
