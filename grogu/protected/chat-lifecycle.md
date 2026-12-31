---
summary: "Find the first-turn API contract and how to recover uncertain admission."
doc-schema-version: 1
read_when:
  - "Find the first-turn API contract and how to recover uncertain admission."
title: "First chat message"
---

# First chat message

[Protected runtime index](README.md)

### First message in a new chat

If `/me` returns
`capabilities.firstTurn: true`, send the first message to `POST /first-turns`
with the current `X-Grogu-Profile`. Use the usual turn fields, a required
UUID v4 `requestId`, and optional `title` and `selectedAgentId`.

Browser clients can include `timeZone` from
`Intl.DateTimeFormat().resolvedOptions().timeZone` on first turns and on
`POST /chats/:id/turns`, including side chats and authoring turns. The server
rejects invalid zone names. It gives the model that zone and its current
calendar date in the turn context. If the request omits the zone, the server
does not infer it. The zone does not set the member's home location or change
the guest shell clock.

Do not call `POST /chats` first. The server saves the chat and its first
message in one transaction. A rejection before that transaction leaves no
saved chat. The `start` event includes `chatId`, `runId`, and `requestId`.
Use the existing chat routes for later messages. `POST /chats` still creates
an explicitly requested empty chat.

Keep the draft, its attachments, and its request ID until the server confirms
the first message. If the connection drops, read `GET /first-turns/:requestId`
with the same profile and capability. HTTP 200 returns the normal chat
response even while another chat is being created. If the request is still
being admitted, HTTP 409 returns `delivery_pending`. HTTP 409 `busy` means
another creation can still block admission. Read again for either result.
After HTTP 404, retry the same draft with the same request ID. If a repeat
send returns `turn_already_admitted`, read the chat instead of sending again.
A later model error does not remove the chat or the accepted message.

The server marks each first upload until the transaction settles. If the
server stops, it checks those marks before it accepts requests again.
It removes files only for marked uploads without a saved chat.
