import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { jsonResult } from "../../src/agents/tools/tool-results.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import {
  compactResearchReadReply,
  observeResearchRevisions,
  searchMemoryAndResearch,
} from "./research-lookup-reply.js";

test("memory results survive a failed Research lookup and report the failure", async () => {
  const failure = new Error("Synthetic ledger timeout");
  const memoryDetails = { results: [{ snippet: "Reserved lighthouse deck" }] };
  const tool = { name: "fixture", label: "Fixture", description: "", parameters: Type.Object({}) };
  const seen: unknown[] = [];
  const result = await searchMemoryAndResearch(
    { ...tool, execute: async () => jsonResult(memoryDetails) },
    {
      ...tool,
      execute: async () => {
        throw failure;
      },
    },
    "recall",
    { query: "lighthouse" },
    new AbortController().signal,
    (error) => seen.push(error),
  );
  assert.deepEqual(seen, [failure]);
  assert.deepEqual(result.details, {
    ...memoryDetails,
    researchTopics: [],
    researchNote: "Research lookup failed.",
  });
});

test("a memory query with only common words does not recall Research topics", async () => {
  const tool = { name: "fixture", label: "Fixture", description: "", parameters: Type.Object({}) };
  const result = await searchMemoryAndResearch(
    { ...tool, execute: async () => jsonResult({ results: [] }) },
    { ...tool, execute: async () => assert.fail("Unexpected Research lookup") },
    "recall",
    { query: "and" },
    new AbortController().signal,
    assert.ifError,
  );
  assert.deepEqual(result.details, { results: [], researchTopics: [], researchNote: undefined });
});

test("an oversized browse result keeps full summaries and a cursor to resume paging", () => {
  const topics = Array.from({ length: 20 }, (_, index) => ({
    id: `topic-${index}`,
    revision: 2,
    notes: "x".repeat(2_000),
  }));
  const fitted = compactResearchReadReply({ topics, nextCursor: null });
  assert.ok(fitted);
  assert.ok(fitted.count < topics.length);
  assert.ok(Buffer.byteLength(fitted.text) <= MEMBER_WORKER_TOOL_RESULT_BYTES);
  assert.deepEqual(JSON.parse(fitted.text), {
    topics: topics.slice(0, fitted.count),
    nextCursor: topics[fitted.count - 1]?.id,
  });
  const revisions = new Map([["topic-19", 1]]);
  observeResearchRevisions(revisions, fitted.visible);
  assert.equal(revisions.get("topic-0"), 2);
  assert.equal(revisions.get("topic-19"), 1);
});
