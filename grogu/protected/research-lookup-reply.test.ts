import assert from "node:assert/strict";
import { test } from "node:test";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import { compactResearchLookupReply } from "./research-lookup-reply.js";

test("an oversized research lookup returns the topics that fit instead of failing", () => {
  // Shaped like production run 15785022: many queries whose 190 matches overflowed even compacted.
  const groups = ["alpha", "beta"];
  const topics = groups.flatMap((group) =>
    Array.from({ length: 50 }, (_, index) => ({
      id: `${group}-${index}`,
      title: `${group} ${index} ${"long title ".repeat(20)}`.trim(),
      why: "Track it",
      status: "active",
    })),
  );
  const results = groups.map((group) => ({
    query: group,
    match: "text",
    ids: topics.filter(({ id }) => id.startsWith(group)).map(({ id }) => id),
  }));
  const fitted = compactResearchLookupReply({ topics, results });
  assert.ok(fitted);
  assert.ok(Buffer.byteLength(fitted.text) < MEMBER_WORKER_TOOL_RESULT_BYTES);
  const reply = JSON.parse(fitted.text);
  assert.equal(reply.truncated, true);
  assert.equal(fitted.count, reply.topics.length);
  assert.equal(reply.omittedTopics, topics.length - fitted.count);
  assert.ok(fitted.count > 50 && fitted.count < topics.length);
  const returned = new Set(reply.topics.map(({ id }: { id: string }) => id));
  for (const result of reply.results) {
    assert.ok(result.ids.every((id: string) => returned.has(id)));
    assert.equal(result.ids.length + (result.omitted ?? 0), 50);
  }
  assert.equal(reply.results[0].omitted, undefined);
});
