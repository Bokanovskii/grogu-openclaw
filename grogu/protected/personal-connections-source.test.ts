import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { bindPersonalConnectionsSources } from "./personal-connections-source.js";

const thread = (threadId: string, subject: string) =>
  JSON.stringify({ threadId, messages: [{ date: "2026-12-20T10:00:00Z", subject }] });

test("a run checkpoint keeps only completed exact reads and restores them", () => {
  const key = randomBytes(32);
  const runId = "synthetic-run";
  const sources = bindPersonalConnectionsSources(key, runId);
  const dinner = { id: "dinner", createdAtMs: 1 };
  const tickets = { id: "tickets", createdAtMs: 2 };
  sources.prepare(dinner, "gmail_read_thread")(thread("thread-1", "Dinner plan"));
  // A parallel read still in flight when the seal is accepted is not evidence yet.
  const pending = sources.prepare(tickets, "gmail_read_thread");
  const captured = sources.snapshot();
  pending(thread("thread-2", "Tickets"));
  assert.deepEqual(captured, [[JSON.stringify(["dinner", 1]), "Source: Dinner plan (2026-12-20)"]]);

  const resumed = bindPersonalConnectionsSources(key, runId);
  resumed.restore(captured);
  assert.equal(resumed.get(dinner), "Source: Dinner plan (2026-12-20)");
  assert.equal(resumed.get(tickets), undefined);
  // A new read of the same topic replaces the restored evidence.
  resumed.prepare(dinner, "gmail_read_thread");
  assert.equal(resumed.get(dinner), undefined);
});
