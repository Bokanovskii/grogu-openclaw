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
    /Only bundled Research and link cases/u,
  );
  assert.throws(
    () => operations["chat.turn"]({ text: "Run an arbitrary chat." }),
    /only in a disposable lane/u,
  );
});

test("live add owns only a topic created by its proof chat", async () => {
  const chatId = "ca714373-4253-4ceb-9b82-deb240fa5d17";
  const title = "North Pier Lift Access";
  for (const fromProofChat of [true, false]) {
    const owned = [];
    let topic;
    const { operations } = createEvalOperations({
      caseId: "research-add-topic",
      lane: {
        live: true,
        json(route) {
          if (route.startsWith("/research/topics?")) {
            return { topics: topic ? [topic] : [] };
          }
          assert.equal(route, "/research/topics/synthetic?lane=member");
          return { topic };
        },
        async turn({ text, onSend, onChat }) {
          await onSend();
          await onChat(chatId);
          topic = {
            id: "synthetic",
            title: text,
            history: [
              { text: "Updated the topic.", source: { kind: "chat", id: chatId } },
              {
                text: "Created the topic.",
                source: { kind: "chat", id: fromProofChat ? chatId : "other" },
              },
            ],
          };
          return { outcome: "done" };
        },
        evidence: () => [],
      },
      model: { provider: "sparky", id: "synthetic" },
      record(event) {
        if (event.event === "owned" && event.kind === "topic") {
          owned.push(event.id);
        }
      },
    });
    const add = operations["topic.addFromChat"]({ title, text: title });
    if (fromProofChat) {
      assert.equal((await add).value.exists, true);
      assert.deepEqual(owned, ["synthetic"]);
    } else {
      await assert.rejects(add, /did not come from the proof chat/u);
      assert.deepEqual(owned, []);
    }
  }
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
