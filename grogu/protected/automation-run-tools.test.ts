import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import type { HostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import { ResearchLedger } from "../plugins/research-topics/ledger.js";
import { ownerScheduledTools } from "./automation-run-tools.js";

void test("scheduled member producers can read Research and stage a topic post", async (t) => {
  const calls: unknown[] = [];
  const assertCurrent = () => {};
  const sessionAccess: HostSessionAccess = {
    assertCurrent,
    async revalidate() {},
    creatorProfileId: "synthetic-owner",
    async resolve() {
      return undefined;
    },
    async postResult({ contextId, reference, operationId }) {
      calls.push({ contextId, reference, operationId });
      return { status: "staged", state: "pending-source-commit", operationId };
    },
  };
  const automation = { sessionAccess, assertCurrent, decideNotification() {} };
  const scratch = await mkdtemp(join(tmpdir(), "scheduled-research-"));
  const ledger = new ResearchLedger(
    join(scratch, "research.sqlite"),
    fileURLToPath(new URL("../plugins/research-topics/index.ts", import.meta.url)),
  );
  t.after(async () => {
    await ledger.close();
    await rm(scratch, { recursive: true, force: true });
  });
  await ledger.run(
    async (scope) => {
      await scope.execute({
        type: "request",
        input: {
          request: {
            action: "add",
            id: "large-goal",
            title: "Large synthetic goal",
            brief: "x".repeat(30_000),
          },
          now: Date.now(),
        },
      });
      for (let index = 0; index < 5; index++) {
        await scope.execute({
          type: "request",
          input: {
            request: {
              action: "add",
              id: `trail-${index}`,
              title: "Trail conditions",
              notes: "旅".repeat(2_000),
            },
            now: Date.now(),
          },
        });
      }
    },
    assertCurrent,
    true,
  );
  const member = await ownerScheduledTools({
    ...automation,
    researchTopics: {
      ledger,
      producer: true,
      assertCurrent,
      async withMutationAdmission() {
        assert.fail("This test does not mutate a Research ledger.");
      },
    },
  });
  const research = member?.find(({ name }) => name === "research_topics");
  assert.ok(research);
  assert.equal(
    Value.Check(research.parameters, { action: "lookup", queries: ["member topic"] }),
    true,
  );
  assert.equal(Value.Check(research.parameters, { action: "due" }), false);
  const read = await research.execute(
    "synthetic-read",
    { action: "get", id: "large-goal" },
    assertCurrent,
    new AbortController().signal,
  );
  const summary = JSON.parse(read.content[0]?.text ?? "");
  assert.equal(summary.id, "large-goal");
  assert.equal(summary.revision, 1);
  assert.equal(summary.truncated, true);
  assert.equal(summary.brief.length, 2_000);
  const lookup = await research.execute(
    "synthetic-lookup",
    { action: "lookup", queries: ["trail"] },
    assertCurrent,
    new AbortController().signal,
  );
  const lookupText = lookup.content[0]?.text ?? "";
  assert.ok(Buffer.byteLength(lookupText) <= 24 * 1024);
  assert.deepEqual(JSON.parse(lookupText), {
    topics: Array.from({ length: 5 }, (_, index) => ({
      id: `trail-${index}`,
      title: "Trail conditions",
    })),
    results: [
      {
        query: "trail",
        match: "terms",
        ids: Array.from({ length: 5 }, (_, index) => `trail-${index}`),
      },
    ],
    compact: true,
  });
  const post = member?.find(({ name }) => name === "sessions_send");
  assert.ok(post);
  const args = {
    mode: "post",
    sessionKey: "main",
    contextId: "synthetic-topic-context",
    message: "A result for this topic.",
  };
  assert.equal(Value.Check(post.parameters, args), true);
  await post.execute("synthetic-call", args, assertCurrent, new AbortController().signal);
  assert.deepEqual(calls, [
    {
      contextId: args.contextId,
      reference: "main",
      operationId: "synthetic-call",
    },
  ]);

  const isolated = await ownerScheduledTools(automation);
  assert.ok(isolated?.every(({ name }) => name !== "research_topics"));
  const isolatedPost = isolated?.find(({ name }) => name === "sessions_send");
  assert.ok(isolatedPost);
  assert.equal(Value.Check(isolatedPost.parameters, args), false);
});
