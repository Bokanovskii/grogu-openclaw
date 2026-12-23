import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  createWarmLaneFailureCapture,
  openCandidateProofEvidence,
} from "./candidate-proof-evidence.mjs";
import { createCandidateLaneClient } from "./candidate-proof-lane-client.mjs";

test("the warm lane upload must be read by Bash on the first Send before cleanup", async () => {
  const requestId = "10000000-0000-4000-8000-000000000001";
  const chatId = "10000000-0000-4000-8000-000000000002";
  const base = "http://127.0.0.1:19889/api/protected/v1";
  for (const bashRan of [true, false]) {
    let warmed = false;
    let deleted = false;
    const client = createCandidateLaneClient({
      base,
      origin: "https://candidate.example",
      clock: { now: () => 0, sleep: async () => {} },
      fetch: async (target, init) => {
        switch (`${init?.method ?? "GET"} ${target.slice(base.length)}`) {
          case "GET /me":
            return Response.json({ user: { id: requestId } });
          case "PUT /model-accounts/github-copilot/token":
            return Response.json({});
          case "POST /chat-warm":
            assert.equal(JSON.parse(init.body).draftRequestId, requestId);
            warmed = true;
            return new Response(null, { status: 204 });
          case "POST /first-turns": {
            assert(warmed && init.body instanceof FormData);
            assert.equal(init.headers.has("content-type"), false);
            assert.equal(JSON.parse(init.body.get("turn")).requestId, requestId);
            const file = init.body.get("file");
            const digest = createHash("sha256")
              .update(await file.text())
              .digest("hex");
            const frames = [
              { type: "start", chatId },
              "",
              ...(bashRan ? [{ type: "activity", tool: "bash", status: "done" }] : []),
              { type: "delta", text: digest },
              { type: "done" },
            ];
            return new Response(
              frames.map((frame) => frame && JSON.stringify(frame)).join("\n") + "\n",
            );
          }
          case `GET /chats/${chatId}`:
            return Response.json({ chat: { version: "chat-version" } });
          case `GET /chats/${chatId}/delete-preview`:
            return Response.json({ version: "preview", chats: [{ id: chatId }] });
          case `DELETE /chats/${chatId}`:
            assert.equal(init.headers.get("If-Match"), "chat-version");
            assert.equal(JSON.parse(init.body).artifactRetention, "delete-exclusive");
            deleted = true;
            return new Response(null, { status: 204 });
          default:
            assert.fail(`Unexpected canary request: ${target}`);
        }
      },
    });
    await client.signIn();
    const check = client.checkWarmUpload({ requestId, credential: "synthetic" });
    if (bashRan) {
      await check;
    } else {
      await assert.rejects(check, /did not hash its mounted upload with Bash/);
    }
    assert(deleted);
  }
});

test("a failed warm upload leaves the failing route and safe host evidence in the operator receipt", async () => {
  const capture = createWarmLaneFailureCapture();
  const requestId = "10000000-0000-4000-8000-000000000001";
  const privateValue = "synthetic-private-value";
  const client = createCandidateLaneClient({
    base: "http://127.0.0.1:19889/api/protected/v1",
    origin: "https://candidate.example",
    token: privateValue,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: capture.wrapFetch(async (input) => {
      switch (new URL(input).pathname) {
        case "/api/protected/v1/me":
          return Response.json({ user: { id: requestId } });
        case "/api/protected/v1/model-accounts/github-copilot/token":
          return Response.json({});
        case "/api/protected/v1/chat-warm":
          return new Response(null, { status: 204 });
        case "/api/protected/v1/first-turns":
          return new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(new DOMException(privateValue, "TimeoutError"));
              },
            }),
          );
        default:
          assert.fail("Unexpected canary route");
      }
    }),
  });
  capture.stderr(`raw stderr ${privateValue}`);
  capture.stderr(
    `[protected-worker-refusal] ${JSON.stringify({
      op: "workspace.open",
      reason: "capacity",
      detail: privateValue,
    })}`,
  );
  capture.timing(10, {
    requestId,
    outcome: "failed",
    marks: { nativeWorkspaceCapacityRefused: 8 },
    nativeSdkModel: { model: privateValue },
  });
  await client.signIn();
  let receipt;
  await assert.rejects(
    client.checkWarmUpload({
      requestId,
      credential: privateValue,
      observeFirstSend: capture.observeFirstSend,
    }),
    (error) => {
      receipt = capture.snapshot("warm-upload", error);
      return error.name === "TimeoutError";
    },
  );
  assert.equal(receipt.phase, "warm-upload");
  assert.deepEqual(
    receipt.upload.map(({ method, route, status, failure }) => ({
      method,
      route,
      status,
      failure,
    })),
    [
      {
        method: "PUT",
        route: "/model-accounts/github-copilot/token",
        status: 200,
        failure: undefined,
      },
      { method: "POST", route: "/chat-warm", status: 204, failure: undefined },
      { method: "POST", route: "/first-turns", status: 200, failure: "timeout" },
    ],
  );
  assert.ok(
    receipt.upload.every(({ durationMs }) => Number.isSafeInteger(durationMs) && durationMs >= 0),
  );
  assert.ok(receipt.upload.at(-1).durationMs >= receipt.upload.at(-1).headersMs);
  assert.deepEqual(receipt.hostStderr, [{ op: "workspace.open", reason: "capacity" }]);
  assert.equal(receipt.hostTiming[0].marks.nativeWorkspaceCapacityRefused, 8);
  assert.doesNotMatch(JSON.stringify(receipt), /synthetic-private-value/u);
});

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
