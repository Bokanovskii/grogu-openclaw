import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openCandidateProofEvidence } from "./candidate-proof-evidence.mjs";
import { createCandidateLaneClient } from "./candidate-proof-lane-client.mjs";

test("candidate evidence waits for the matching terminal trace and omits model IDs", async () => {
  const requestId = "10000000-0000-4000-8000-000000000001";
  const runId = "10000000-0000-4000-8000-000000000002";
  const provider = "github-copilot";
  const model = "private-model";
  const run = { runId, requestId, model: { key: `${provider}/${model}`, provider, model } };
  const events = [
    { type: "turn.timing", facts: { first_model_output_ms: 20 } },
    {
      type: "model.attempt",
      facts: { model, provider, report_status: "reported", outcome: "completed" },
    },
    { type: "model.request", facts: { model, provider, first_output_ms: 20 } },
  ];
  const base = "https://candidate.example/api/protected/v1";
  const response = {
    run: { ...run, outcome: "running" },
    events,
    spans: [{ kind: "model", model, provider }],
  };
  let now = 0;
  let settle = true;
  const client = createCandidateLaneClient({
    base,
    origin: "https://candidate.example",
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    fetch: async (target) => {
      assert.equal(target, `${base}/admin/health?requestId=${requestId}`);
      return Response.json(
        now >= 250 && settle
          ? { ...response, run: { ...response.run, outcome: "completed" } }
          : response,
      );
    },
  });
  const receipt = await client.runEvidence(requestId, {
    deadlineMs: 500,
    expectedOutcome: "completed",
  });
  assert.equal(now, 250);
  assert.equal(receipt.run.runId, runId);
  assert.equal(receipt.run.outcome, "completed");
  assert.equal(receipt.events[1].facts.outcome, "completed");
  assert.equal(receipt.events[2].facts.first_output_ms, 20);
  assert.equal(receipt.spans[0].provider, provider);
  assert.doesNotMatch(JSON.stringify(receipt), /private-model/u);
  settle = false;
  response.run.outcome = "interrupted";
  const lastReceipt = await client.runEvidence(requestId, {
    deadlineMs: 500,
    expectedOutcome: "completed",
  });
  assert.equal(now, 500);
  assert.equal(lastReceipt.run.outcome, "interrupted");
  assert.equal(
    (await client.runEvidence(requestId, { deadlineMs: 750 })).run.outcome,
    "interrupted",
  );
  assert.equal(now, 500);
  assert.deepEqual(await client.runEvidence(requestId, { deadlineMs: 500 }), {
    requestId,
    telemetry: "unavailable",
  });
  response.run.requestId = "unrelated";
  await assert.rejects(() => client.runEvidence(requestId), /does not match its request/u);
});

test("candidate cleanup sees retained evidence and never runs after failed collection", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "candidate-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, "receipt.jsonl");
  const state = path.join(root, "disposable.json");
  const evidence = await openCandidateProofEvidence(output);
  t.after(() => evidence.close());
  await writeFile(state, '{"outcome":"failed","httpStatus":503}');
  await evidence.beforeCleanup(
    async () => JSON.parse(await readFile(state, "utf8")),
    async () => {
      assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
        outcome: "failed",
        httpStatus: 503,
      });
      await rm(state);
    },
  );
  await writeFile(state, '{"outcome":"unsettled"}');
  await assert.rejects(
    evidence.beforeCleanup(
      async () => undefined,
      () => rm(state),
    ),
    /evidence was not collected/u,
  );
  await assert.rejects(
    evidence.beforeCleanup(
      async () => ({ outcome: "unrelated" }),
      () => rm(state),
    ),
    /evidence export failure/u,
  );
  assert.equal(await readFile(state, "utf8"), '{"outcome":"unsettled"}');
});

test("candidate cleanup is not called when evidence cannot be written", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "candidate-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "disposable.json");
  await writeFile(state, "{}");
  const evidence = await openCandidateProofEvidence(path.join(root, "receipt.jsonl"));
  await evidence.close();
  await assert.rejects(
    evidence.beforeCleanup(
      async () => ({ outcome: "failed" }),
      () => rm(state),
    ),
    { code: "EBADF" },
  );
  assert.equal(await readFile(state, "utf8"), "{}");
});
