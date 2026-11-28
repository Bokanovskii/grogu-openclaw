import assert from "node:assert/strict";
import { test } from "node:test";
import { pageChatMessages, parseChatPageQuery } from "./chat-pages.js";
import { ProtectedError } from "./errors.js";

// Turns: u0 a1 | u2 a3 a4 a5 | u6 a7 | u8 a9
const chat = ["u", "a", "u", "a", "a", "a", "u", "a", "u", "a"].map((kind, index) => ({
  id: `${kind}${index}`,
  role: kind === "u" ? "user" : "assistant",
}));
const ids = (messages: readonly { id: string }[]) => messages.map(({ id }) => id);

void test("the newest page starts at the user message that begins its turn", () => {
  const newest = pageChatMessages(chat, { limit: 3 });
  assert.deepEqual(ids(newest.messages), ["u6", "a7", "u8", "a9"]);
  assert.deepEqual(newest.page, { start: 6, total: 10 });
  assert.deepEqual(pageChatMessages(chat, { limit: 50 }).page, { start: 0, total: 10 });
  assert.deepEqual(pageChatMessages([], { limit: 3 }), {
    messages: [],
    page: { start: 0, total: 0 },
  });
});

void test("older pages end before the anchor and keep long turns whole", () => {
  const older = pageChatMessages(chat, { limit: 1, before: "u6" });
  assert.deepEqual(ids(older.messages), ["u2", "a3", "a4", "a5"]);
  assert.deepEqual(older.page, { start: 2, total: 10 });
  const oldest = pageChatMessages(chat, { limit: 3, before: "u2" });
  assert.deepEqual(ids(oldest.messages), ["u0", "a1"]);
  assert.deepEqual(oldest.page, { start: 0, total: 10 });
  assert.deepEqual(pageChatMessages(chat, { limit: 3, before: "u0" }).messages, []);
});

void test("a window read keeps its first message as the chat grows", () => {
  const grown = [...chat, { id: "u10", role: "user" }, { id: "a11", role: "assistant" }];
  const window = pageChatMessages(grown, { limit: 3, from: "u6" });
  assert.deepEqual(ids(window.messages), ["u6", "a7", "u8", "a9", "u10", "a11"]);
  assert.deepEqual(window.page, { start: 6, total: 12 });
});

void test("a missing anchor returns the newest page and asks the client to reset", () => {
  for (const anchor of [{ from: "gone" }, { before: "gone" }]) {
    const reset = pageChatMessages(chat, { limit: 3, ...anchor });
    assert.deepEqual(ids(reset.messages), ["u6", "a7", "u8", "a9"]);
    assert.deepEqual(reset.page, { start: 6, total: 10, reset: true });
  }
});

void test("the page query accepts one limit and at most one anchor", () => {
  const query = (search: string) => parseChatPageQuery(new URLSearchParams(search));
  assert.equal(query(""), undefined);
  assert.deepEqual(query("limit=40"), { limit: 40 });
  assert.deepEqual(query("limit=1000&from=u6"), { limit: 1000, from: "u6" });
  assert.deepEqual(query("before=u6&limit=1"), { limit: 1, before: "u6" });
  for (const search of [
    "from=u6",
    "limit=0",
    "limit=01",
    "limit=1001",
    "limit=2.5",
    "limit=40&limit=40",
    "limit=40&from=u6&before=u2",
    "limit=40&from=",
    `limit=40&before=${"x".repeat(257)}`,
    "limit=40&cursor=1",
  ]) {
    assert.throws(
      () => query(search),
      (error) => error instanceof ProtectedError && error.status === 400,
      search,
    );
  }
});
