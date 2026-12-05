import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { runOwnerCopilotTurn } from "./copilot-owner-turn.mjs";

test("confined owner turn reads caller input and uses only the job inference socket", async (t) => {
  const workPath = await mkdtemp("/tmp/copilot-owner-job-");
  const inputPath = join(workPath, "input");
  const socketPath = join(workPath, "inference.sock");
  const prompt = "Use this exact owner request.";
  const cancelPrompt = "Hold this owner request until cancellation.";
  let observed;
  const broker = createServer((request, response) => {
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      observed = { method: request.method, url: request.url, headers: request.headers, body };
      response.writeHead(200, {
        "content-type": "text/event-stream",
      });
      if (body.includes(cancelPrompt)) {
        response.flushHeaders();
        broker.emit("held-request", response);
        return;
      }
      for (const [choices, usage] of [
        [[{ index: 0, delta: { role: "assistant", content: "From " }, finish_reason: null }]],
        [[{ index: 0, delta: { content: "the broker." }, finish_reason: null }]],
        [[{ index: 0, delta: {}, finish_reason: "stop" }]],
        [[], { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 }],
      ]) {
        response.write(
          `data: ${JSON.stringify({ id: "owner-proof", object: "chat.completion.chunk", created: 1, model: "owner-proof", choices, usage })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    });
  });
  try {
    broker.listen(socketPath);
    await once(broker, "listening");
    const receipts = [];
    const run = (signal = t.signal) =>
      runOwnerCopilotTurn({
        inputPath,
        socketPath,
        workPath,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        emit: (data) => receipts.push(JSON.parse(data)),
      });
    await writeFile(
      inputPath,
      JSON.stringify({ model: "owner-proof", prompt, token: "forbidden" }),
    );
    await assert.rejects(run, /Invalid Copilot turn input/);
    assert.equal(observed, undefined);
    await writeFile(inputPath, JSON.stringify({ model: "owner-proof", prompt }));
    await run();
    assert.equal(observed.method, "POST");
    assert.equal(observed.url, "/v1/chat/completions");
    assert.equal(observed.headers.authorization, undefined);
    const body = JSON.parse(observed.body);
    assert.equal(body.model, "owner-proof");
    assert.ok(
      JSON.stringify(body.messages.findLast(({ role }) => role === "user")).includes(prompt),
    );
    assert.equal(
      receipts
        .filter(({ type }) => type === "delta")
        .map(({ text }) => text)
        .join(""),
      "From the broker.",
    );
    assert.deepEqual(receipts.at(-1), { type: "complete", text: "From the broker." });
    const { inputTokens, outputTokens } = receipts.find(({ type }) => type === "usage");
    assert.deepEqual([inputTokens, outputTokens], [17, 4]);
    receipts.length = 0;
    await writeFile(inputPath, JSON.stringify({ model: "owner-proof", prompt: cancelPrompt }));
    const controller = new AbortController();
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]);
    const held = once(broker, "held-request", { signal });
    const cancelled = assert.rejects(run(controller.signal), { name: "AbortError" });
    const [response] = await Promise.race([
      held,
      cancelled.then(() => assert.fail("The turn settled before reaching the broker.")),
    ]);
    const closedResponse = once(response, "close", { signal });
    controller.abort();
    await Promise.all([closedResponse, cancelled]);
    assert.deepEqual(receipts, []);
  } finally {
    const closed = new Promise((resolve) => {
      broker.close(resolve);
    });
    broker.closeAllConnections();
    await closed;
    await rm(workPath, { recursive: true, force: true });
  }
});
