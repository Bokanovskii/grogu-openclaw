import assert from "node:assert/strict";
import test from "node:test";
import { checkSeaglassOwnerReply } from "./personal-mcp-seaglass-policy.js";

const message = {
  message_id: 1,
  chat_id: 7,
  ts: 1_799_000_000,
  is_from_me: false,
  handle: "+15550000002",
  sender: "Synthetic Friend",
  has_attachment: false,
  text: "synthetic body",
};
const page = {
  source: "live_chat_db",
  newest_source_ts: 1_799_000_000,
  since: "2027-01-01T00:00:00+00:00",
  until: "2027-01-02T00:00:00+00:00",
  limit: 1,
  next_cursor: null,
  messages: [message],
};
const conversation = {
  chat_id: 7,
  n_messages: 1,
  messages: [
    {
      message_id: 1,
      ts: 1_799_000_000,
      is_from_me: false,
      handle: "+15550000002",
      sender: "Synthetic Friend",
      text: "synthetic body",
      has_attachment: false,
      attachment_kind: null,
    },
  ],
};

test("owner Messages replies accept reader chat names and their absence", () => {
  for (const [tool, reply] of [
    ["recent_messages", { ...page, chats: [{ chat_id: 7, name: "Synthetic Group" }] }],
    ["recent_messages", { ...page, chats: [{ chat_id: 7, name: null }] }],
    ["recent_messages", page],
    ["get_conversation", { ...conversation, name: "Synthetic Friend" }],
    ["get_conversation", conversation],
  ] as const) {
    const text = JSON.stringify(reply);
    assert.equal(checkSeaglassOwnerReply(tool, text), text);
  }
  for (const [tool, reply] of [
    ["recent_messages", { ...page, chats: [{ chat_id: 7 }] }],
    ["recent_messages", { ...page, chats: [{ chat_id: 7, name: "x".repeat(257) }] }],
    ["recent_messages", { ...page, chats: [{ chat_id: 7, name: null, members: [] }] }],
  ] as const) {
    assert.throws(
      () => checkSeaglassOwnerReply(tool, JSON.stringify(reply)),
      /invalid Messages reply/,
    );
  }
});
