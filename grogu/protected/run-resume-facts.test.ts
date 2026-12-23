import assert from "node:assert/strict";
import test from "node:test";
import { hostResultPostOperationId } from "../plugins/research-topics/member-publication.schema.js";
import type { ResearchPublication } from "../plugins/research-topics/schema.js";
import { buildRunResumeFacts, type RunResumeFactReaders } from "./run-resume-facts.js";

const source = { automationId: "auto-1", runId: "run-1" };
const destination = { kind: "main", sessionKey: "agent:grogu:main", sessionId: "main-1" } as const;

function stagedPost(operationId: string): ResearchPublication {
  return {
    ...source,
    ...destination,
    operationId: hostResultPostOperationId(
      { kind: "automation", ...source },
      null,
      destination,
      operationId,
    ),
    topicId: null,
    topicCreatedAtMs: null,
  } as unknown as ResearchPublication;
}

function readers(
  posts: ResearchPublication[] | Error,
  revisions: Record<string, number | null>,
): RunResumeFactReaders {
  return {
    async *publications() {
      if (posts instanceof Error) {
        throw posts;
      }
      yield* posts;
    },
    async topicRevision(id) {
      return revisions[id] ?? null;
    },
  };
}

const call = (toolCallId: string, toolName: string, args: unknown) => ({
  toolCallId,
  toolName,
  arguments: args,
});

test("resume facts come from each call's data owner", async () => {
  const facts = await buildRunResumeFacts(
    [
      call("c1", "sessions_send", { mode: "post", message: "one", operationId: "post-1" }),
      call("c2", "sessions_send", { mode: "post", message: "two", operationId: "post-2" }),
      call("c3", "sessions_send", { mode: "post", message: "three" }),
      call("c4", "automation_state", { markers: { seen: 1 } }),
      call("c5", "research_topics", { action: "complete", id: "t1", expectedRevision: 3 }),
      call("c6", "research_topics", {
        action: "update",
        updates: [
          { id: "t1", expectedRevision: 3, changes: {} },
          { id: "t2", expectedRevision: 1, changes: {} },
        ],
      }),
      call("c7", "research_topics", { action: "forget", id: "gone", expectedRevision: 2 }),
      call("c8", "bash", { command: "touch x" }),
      call("c9", "research_topics", { action: "list" }),
    ],
    source,
    readers([stagedPost("post-1")], { t1: 3, t2: 2 }),
  );
  assert.deepEqual(facts.split("\n").slice(3), [
    '- sessions_send call c1 ({"mode":"post","message":"one","operationId":"post-1"}): staged; it is delivered when this run finishes; do not post it again',
    '- sessions_send call c2 ({"mode":"post","message":"two","operationId":"post-2"}): did not take effect',
    '- sessions_send call c3 ({"mode":"post","message":"three"}): result unknown; check before repeating',
    '- automation_state call c4 ({"markers":{"seen":1}}): did not take effect; this run\'s saved state is from before the call',
    '- research_topics call c5 ({"action":"complete","id":"t1","expectedRevision":3}): did not take effect; topic t1 still at revision 3',
    '- research_topics call c6 ({"action":"update","updates":[{"id":"t1","expectedRevision":3,"changes":{}},{"id":"t2","expectedRevision":1,"changes":{}}]}): topic t1 still at revision 3; topic t2 is now at revision 2; reread before repeating',
    '- research_topics call c7 ({"action":"forget","id":"gone","expectedRevision":2}): result unknown; check before repeating',
    '- bash call c8 ({"command":"touch x"}): result unknown; check before repeating',
  ]);
});

test("an unreadable owner gives an unknown result, never a missed write", async () => {
  const facts = await buildRunResumeFacts(
    [call("c1", "sessions_send", { mode: "post", message: "one", operationId: "post-1" })],
    source,
    readers(new Error("ledger closed"), {}),
  );
  assert.match(facts, /c1 .*: result unknown; check before repeating$/);
});

test("every resume states what the interruption lost, with call lines only when needed", async () => {
  const expected = [
    "This automation run resumed after an interruption.",
    "Its running shells and background processes, open browser pages, and scratch files are gone.",
  ].join("\n");
  assert.equal(await buildRunResumeFacts([], source, readers([], {})), expected);
  assert.equal(
    await buildRunResumeFacts(
      [call("c1", "research_topics", { action: "list" })],
      source,
      readers([], {}),
    ),
    expected,
  );
});
