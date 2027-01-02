import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { createCandidateLaneClient } from "../deploy/proof/candidate-proof-lane-client.mjs";
import { createResearchTopicsTool } from "../plugins/research-topics/index.js";
import { managedResearchId } from "./managed-research.js";
import { createSharingFixture, subjects } from "./sharing-fixture.test-support.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("candidate proof evidence is identity-bound and omits private fields", async () => {
  const requestId = randomUUID();
  const runId = randomUUID();
  let recordedRequestId = requestId;
  const client = createCandidateLaneClient({
    base: "https://alcove.example/api/protected/v1",
    origin: "https://alcove.example",
    token: "fixture",
    fetch: async (input) => {
      assert.equal(new URL(String(input)).searchParams.get("requestId"), requestId);
      return Response.json({
        historyStartsAtMs: 10,
        run: {
          requestId: recordedRequestId,
          runId,
          area: "research",
          outcome: "failed",
          startedAtMs: 10,
          endedAtMs: 25,
          durationMs: 15,
          model: { key: "sparky/private-model", provider: "sparky", model: "private-model" },
        },
        spans: [
          {
            id: "attempt",
            parentId: null,
            kind: "model",
            outcome: "failed",
            startedAtMs: 11,
            endedAtMs: 20,
            provider: "sparky",
            model: "private model",
          },
        ],
        events: [
          {
            id: "failure",
            spanId: "attempt",
            atMs: 20,
            type: "model.failed",
            phase: "provider_request",
            reason: "server_error",
            httpStatus: 503,
            facts: { duration_ms: 9, summary: "private summary" },
          },
          {
            id: "tool",
            spanId: null,
            atMs: 25,
            type: "tool.call",
            phase: null,
            reason: null,
            httpStatus: 503,
            arguments: { url: "private url" },
            facts: { tool: "web_fetch", status: "failed", duration_ms: 6 },
          },
        ],
      });
    },
  });
  const evidence = await client.runEvidence(requestId);
  assert.ok("run" in evidence);
  assert.equal(evidence.run.runId, runId);
  assert.equal(evidence.run.requestId, requestId);
  assert.equal(evidence.run.durationMs, 15);
  assert.equal(evidence.run.provider, "sparky");
  assert.deepEqual(evidence.spans[0], {
    id: "attempt",
    parentId: null,
    kind: "model",
    outcome: "failed",
    startedAtMs: 11,
    endedAtMs: 20,
    provider: "sparky",
  });
  assert.equal(evidence.events.find(({ type }) => type === "model.failed")?.httpStatus, 503);
  assert.deepEqual(
    evidence.events.find(({ type }) => type === "tool.call"),
    {
      id: "tool",
      spanId: null,
      atMs: 25,
      type: "tool.call",
      phase: null,
      reason: null,
      httpStatus: 503,
      facts: { tool: "web_fetch", status: "failed", duration_ms: 6 },
    },
  );
  assert.doesNotMatch(JSON.stringify(evidence), /private|arguments/u);
  recordedRequestId = randomUUID();
  await assert.rejects(client.runEvidence(requestId), /does not match its request/u);
});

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
  const firstRequestId = randomUUID();
  let warmedDraft: string | undefined;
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
      const route = new URL(request.url).pathname;
      if (route.endsWith("/chat-warm")) {
        assert.equal(request.method, "POST");
        const { draftRequestId, provider, model } = await request.json();
        assert.deepEqual(
          { draftRequestId, provider, model },
          {
            draftRequestId: firstRequestId,
            provider: "sparky",
            model: "synthetic",
          },
        );
        warmedDraft = draftRequestId;
        // The synthetic provider does not run a native warm worker.
        return new Response(null, { status: 204 });
      }
      if (route.endsWith("/first-turns")) {
        assert.equal((await request.clone().json()).requestId, warmedDraft);
      }
      return await app.fetch(request);
    },
  });

  await client.signIn();
  await assert.rejects(client.prepareBrowserProfile(), /signed-in loopback profile/u);
  const browserClient = createCandidateLaneClient({
    base: "http://127.0.0.1:19889/api/protected/v1",
    origin,
    token: "synthetic",
    fetch: async (input, init) => {
      const request = new Request(new URL(new URL(String(input)).pathname, origin), init);
      request.headers.set("x-test-subject", subjects.recipient);
      return await app.fetch(request);
    },
  });
  const beforeSetup = await call("recipient", "/me");
  assert.equal((await beforeSetup.json()).user.setupRequired, true);
  await browserClient.signIn();
  await browserClient.prepareBrowserProfile();
  const afterSetup = await call("recipient", "/me");
  const { user } = await afterSetup.json();
  assert.equal(user.id, id("recipient"));
  assert.equal(user.displayName, "Candidate WebKit proof");
  assert.equal(user.setupRequired, false);
  let regular: string | undefined;
  const first = await client.firstTurn(
    {
      requestId: firstRequestId,
      title: "Candidate lane: regular",
      text: "Seed scheduled candidate Research.",
      provider: "sparky",
      model: "synthetic",
    },
    (chatId) => {
      regular = chatId;
    },
  );
  assert.equal(first.outcome, "done");
  assert.ok(regular);
  const firstTurnReceipt = await call("owner", `/first-turns/${firstRequestId}`);
  assert.equal(firstTurnReceipt.status, 200);
  assert.equal((await firstTurnReceipt.json()).chat.id, regular);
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

void test("a failed scheduled Research wake retains only bounded failure evidence", async () => {
  const id = randomUUID();
  const due = 1_800_000_000_000;
  const start = due + 30;
  const finish = start + 252;
  const issue = {
    phase: "provider_request",
    reason: "server_error",
    httpStatus: 503,
    summary: "Private failure text",
    browserFailure: { errorMessage: "Private browser text" },
  };
  const client = createCandidateLaneClient({
    base: "https://alcove.example/api/protected/v1",
    origin: "https://alcove.example",
    token: "synthetic",
    clock: { now: () => finish, sleep: async () => assert.fail("The run already settled.") },
    fetch: async (input) => {
      const route = new URL(String(input)).pathname;
      if (route.endsWith("/run-history")) {
        return Response.json({
          runs: [
            { trigger: "scheduled", scheduledAtMs: due - 1, status: "failed" },
            {
              trigger: "scheduled",
              scheduledAtMs: due,
              status: "failed",
              errorCode: "provider_failed",
              startedAtMs: start,
              finishedAtMs: finish,
              providerFailure: { reason: "server_error", httpStatus: 503 },
              diagnostics: {
                issue,
                attempts: [
                  { provider: "sparky", model: "private-model-id", durationMs: 120, issue },
                ],
              },
            },
          ],
        });
      }
      assert.ok(route.endsWith(`/automations/${id}`));
      return Response.json({
        automation: {
          id,
          name: "Research",
          managed: true,
          enabled: true,
          contextAccess: "member",
          nextCheckAt: new Date(due).toISOString(),
        },
      });
    },
  });

  const { failure } = await client.observeScheduledResearch(id, finish + 600_000);
  const evidence = { phase: "provider_request", reason: "server_error", httpStatus: 503 };
  assert.deepEqual(failure, {
    errorCode: "provider_failed",
    startedAtMs: start,
    finishedAtMs: finish,
    providerFailure: { reason: "server_error", httpStatus: 503 },
    issue: evidence,
    attempts: [{ provider: "sparky", durationMs: 120, issue: evidence }],
  });
});
