import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { createCandidateLaneClient } from "../deploy/candidate-proof-lane-client.mjs";
import { createResearchTopicsTool } from "../plugins/research-topics/index.js";
import { managedResearchId } from "./managed-research.js";
import { createSharingFixture, subjects } from "./sharing-fixture.test-support.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("the candidate lane client follows the real protected HTTP contract", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-candidate-lane-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const cleanup = await useTestStorageKey(t, stateDir);
  const { app, call, id } = await createSharingFixture(
    {
      after: (callback) => cleanup.defer(callback),
      diagnostic: (message) => t.diagnostic(message),
    },
    async (turn) => {
      if (turn.automationContextAccess !== undefined) {
        turn.decideNotification?.(false);
      }
      if (turn.input.text !== "Seed scheduled candidate Research.") {
        return;
      }
      const member = turn.researchTopics;
      assert.ok(member);
      await createResearchTopicsTool(
        { sessionKey: turn.target.sessionKey, assertInvocationCurrent: turn.assertCurrent },
        turn.assertCurrent,
        { member },
      ).execute("seed-candidate", {
        action: "add",
        id: "candidate-ready",
        title: "Synthetic scheduled topic",
        workState: "ready",
      });
    },
    undefined,
    { stateDir, maxFileBytes: 64_000 },
  );
  const researchId = managedResearchId(id("owner"));
  const researchJobId = `protected-automation:${researchId}`;
  const schedule = GatewayScheduler.prototype.schedule;
  let wake: Extract<Parameters<GatewayScheduler["schedule"]>[0], { atMs: number }> | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, job: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (job.id === researchJobId && "atMs" in job) {
        wake = job;
        return { cancel() {}, async stop() {} };
      }
      return schedule.call(this, job);
    },
  );
  await app.startAutomations(() => {});
  const origin = "https://alcove.example";
  let now = Date.now();
  let invoked = false;
  const client = createCandidateLaneClient({
    base: `${origin}/api/protected/v1`,
    origin,
    token: "synthetic",
    clock: {
      now: () => now,
      async sleep() {
        assert.ok(wake && !invoked);
        invoked = true;
        const due = wake.atMs;
        now = due + 90_000;
        await wake.run();
      },
    },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      request.headers.set("x-test-subject", subjects.owner);
      return await app.fetch(request);
    },
  });

  await client.signIn();
  const regular = await client.newChat("Candidate lane: regular");
  // The fixture's synthetic model gives the parent the reply a side chat forks from.
  const turn = await call(
    "owner",
    `/chats/${regular}/turns`,
    {
      method: "POST",
      body: { text: "Seed scheduled candidate Research.", provider: "sparky", model: "synthetic" },
    },
    "",
  );
  assert.match(await turn.text(), /"type":"done"/u);
  const side = await client.newSideChat(regular);
  const main = await client.mainChat();
  assert.equal((await client.chat(main)).id, main);
  await client.deleteChat(regular);
  const remaining = new Set((await client.chats()).map((chat) => chat.id));
  assert.ok(!remaining.has(regular) && !remaining.has(side));

  const automation = await client.createAutomation({
    name: "Candidate lane search",
    instructions: "Search the web and save the result.",
    whenToNotify: "Never notify.",
    model: { provider: "sparky", id: "synthetic" },
    contextAccess: "isolated",
    schedule: { kind: "every", everyMs: 7 * 24 * 60 * 60_000 },
  });
  assert.deepEqual(await client.automationRuns(automation.id), []);
  await client.deleteAutomation(automation.id);
  await assert.rejects(client.automationRuns(automation.id), /HTTP 404/u);

  assert.ok(wake);
  now = wake.atMs - 20 * 60_000;
  await assert.rejects(
    client.observeScheduledResearch(researchId, now + 21 * 60_000),
    /cannot cover Research due/u,
  );
  assert.equal(invoked, false);
  const { automationId, run } = await client.observeScheduledResearch(
    researchId,
    now + 31 * 60_000,
  );
  assert.equal(run.trigger, "scheduled");
  assert.equal(run.status, "succeeded");
  const result = (await client.automationRuns(automationId)).find(
    (entry) => entry.runId === run.id,
  );
  assert.equal(result?.id, run.resultId);
  assert.ok(result.text.trim());
});
