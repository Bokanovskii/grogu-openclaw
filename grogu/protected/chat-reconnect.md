---
summary: "Find active run recovery and paging after a disconnect."
doc-schema-version: 1
read_when:
  - "Find active run recovery and paging after a disconnect."
title: "Chat reconnect and pagination"
---

# Chat reconnect and pagination

[Protected runtime index](README.md)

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
