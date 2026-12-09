import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createCandidateLaneClient } from "../deploy/candidate-proof-lane-client.mjs";
import { createSharingFixture, subjects } from "./sharing-fixture.test-support.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("the candidate lane client follows the real protected HTTP contract", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-candidate-lane-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const cleanup = await useTestStorageKey(t, stateDir);
  const { app, call } = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    { stateDir },
  );
  await app.startAutomations(() => {});
  const origin = "https://alcove.example";
  const client = createCandidateLaneClient({
    base: `${origin}/api/protected/v1`,
    origin,
    token: "synthetic",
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
    { method: "POST", body: { text: "Synthetic parent", provider: "sparky", model: "synthetic" } },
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
});
