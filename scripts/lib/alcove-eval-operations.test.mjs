import assert from "node:assert/strict";
import { test } from "node:test";
import { readEvalTurn } from "./alcove-eval-lane.mjs";
import { createEvalOperations, evidenceMetrics } from "./alcove-eval-operations.mjs";

test("counts provider calls once and distinguishes refusal from failure", () => {
  const request = (observation, input, output) => ({
    type: "model.request",
    facts: { observation, input_tokens: input, output_tokens: output },
  });
  const call = (outcome, status) => ({ type: "tool.call", facts: { outcome, status } });
  const metrics = evidenceMetrics(
    [
      request("attempt_summary", 500, 100),
      request("guest_model_call", 100, 20),
      request("guest_model_call", 130, null),
      call("refused", "failed"),
      call("failed", "failed"),
      call("ok", "done"),
    ],
    2,
  );
  assert.deepEqual(metrics, {
    refused: 1,
    failed: 1,
    modelCalls: 2,
    inputTokens: 230,
    outputTokens: null,
    seconds: 2,
  });
});

test("live Research setup is refused without contacting the host", async () => {
  const unexpected = () => assert.fail("Live Research setup contacted the host.");
  const { operations } = createEvalOperations({
    lane: { live: true, json: unexpected, turn: unexpected },
    model: { provider: "sparky", id: "synthetic" },
    record: unexpected,
  });
  await assert.rejects(
    operations["topic.seed"]({ title: "Synthetic topic", brief: "Synthetic goal" }),
    /only in a disposable lane/u,
  );
  await assert.rejects(
    operations["automation.draft"]({ text: "Draft a synthetic Research check." }),
    /Live proposal chats are disabled/u,
  );
});

test("reports the admitted run ID before a timed-out stream can finish", async () => {
  const event = { type: "start", chatId: "fixture-chat", runId: "fixture-run" };
  const timeout = new DOMException("Fixture timed out.", "TimeoutError");
  let admitted;
  let failStream;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
        failStream = () => controller.error(timeout);
      },
    }),
  );
  const interrupted = readEvalTurn(response, (chatId, runId) => {
    admitted = { chatId, runId };
    failStream();
  });
  await assert.rejects(interrupted, { name: "TimeoutError" });
  assert.deepEqual(admitted, { chatId: event.chatId, runId: event.runId });
});
