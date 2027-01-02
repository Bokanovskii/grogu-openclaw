---
summary: "Find memory, chat sharing, side chats, and provider status."
doc-schema-version: 1
read_when:
  - "Find memory, chat sharing, side chats, and provider status."
title: "Member memory and sharing"
---

# Member memory and sharing

[Protected runtime index](README.md)

### Member memory

Grogu and Travel chats can save and search the signed-in member's memory. Notes
are shared across that member's chats, not with other members or personal Grogu.
The service encrypts notes as member-owned files; the running service and its
administrator can read them. Search builds an in-memory FTS5 index on first use.
It ignores common words and matches different word forms. It ranks chunks by
how many query terms they match, then by BM25. `minScore` sets the minimum share
of terms that a chunk must match. Existing chats are not backfilled.

`sessions_search` matches word forms in saved messages and delivered posts that
the member can read. A result can open at the matching message or post.
Search updates posts separately from the journal, which stores the chat's
messages. It reads a post's text only to index it or show an excerpt. Deleted posts
stop appearing in results. Search restores its encrypted index after restart
and rebuilds older versions on demand. A new post does not rewrite the saved
index. After restart, search loads any posts that the saved index does not have.
Search reads and updates the index in order for each member. An older search
cannot replace newer posts with an older list.

Search ranks matches by the number of query terms found, then by BM25.
Native tool telemetry records counts, durations, and fixed index-write failure
codes. It does not record query text or excerpts.

`POST /chats/search` gives the app's search field the same search over the
member's own chats and side chats. Automation run chats are left out, because
the chat list does not show them. A chat that another member shares is never
searched. The query travels only in the request body, and nothing records it.
One chat gives at most three matches, so a long chat such as Main cannot hide the
others. The last word also matches as a prefix from three letters on, because the member
may still be typing it; `sessions_search` matches finished words only. When the
app cancels a request for a newer one, the search stops before the next chat.
On a development Mac with 100 long chats, a search took 42 to 161 ms, with or
without a prefix, so there is no separate prefix index. A first search that had
to index all 100 chats took 1.5 seconds. It blocked the event loop for at most
26 ms, and another member's complete synthetic turn took about 210 ms at the
median, compared with 155 ms alone.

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
name and returns `{ chat }` with its new version. Treat the version as an opaque
string. A rename can finish during a reply and does not change chat activity,
messages, or the selected agent. Chat reads, lists, exports, and storage views
use the saved title.

An unnamed ordinary chat takes its title from the first accepted message. The
server removes Markdown, joins lines, and uses up to 48 characters. It cuts
at a word boundary when possible. A message without text keeps `New chat`.
Naming does not call a model or change the chat ID. Manual titles and existing
conversations keep their names. Side chats and automation chats are unchanged.

The route returns 428 without `If-Match` and 422 `invalid_title` for an invalid
title. The version stays numeric. A saved reply does not invalidate an older
version of the same chat for renaming. If the owner renames the chat from two
devices, the last saved title wins. A lifecycle change, such as deletion, can
block a rename with 409 `busy`. A missing chat or another member's chat returns 404.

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

The first Send in a new `/side` chat does not use a warm worker. In December
2026, it took about 5 seconds to reach Luna or Haiku. A 24-file fix across the
host, relay, and guest was reverted because side chats are rare. Reconsider
if their use grows.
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
