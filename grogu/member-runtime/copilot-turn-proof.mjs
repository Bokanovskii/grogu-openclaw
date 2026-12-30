import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { runCopilotTurn } from "./copilot-turn.mjs";

const model = "worker-proof";
const completion = "Complete the synthetic turn.";
const cancellation = "Hold the synthetic turn.";
const customTool = "Use the synthetic lookup.";
const toolName = "alcove_proof_lookup";
const callId = "call_worker_proof";
const toolResult = "synthetic result fragment";

async function respond(request, response, server, scratch, prefixes) {
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, undefined);
  let bytes = 0;
  const parts = [];
  for await (const part of request) {
    bytes += part.length;
    assert.ok(bytes <= 96 * 1024, "SDK proof request exceeded its fixture limit.");
    parts.push(part);
  }
  const body = JSON.parse(Buffer.concat(parts));
  assert.equal(body.model, model);
  const system = body.messages[0];
  assert.equal(system?.role, "system");
  assert.equal(typeof system.content, "string");
  const prefix = system.content.split("\n\n", 1)[0];
  assert.match(prefix, /\bAlcove\b/, "The shared prefix must identify Alcove.");
  assert.ok(Buffer.byteLength(prefix) < 400, "The shared Alcove prefix grew too long.");
  assert.ok(!prefix.includes(scratch), "Scratch paths are not part of the prefix.");
  prefixes.push(prefix);
  const prompt = JSON.stringify(
    body.messages.findLast((message) => message.role === "user").content,
  );
  const toolTurn = prompt.includes(customTool);
  assert.deepEqual(
    (body.tools ?? []).map(({ function: definition }) => definition.name),
    toolTurn ? [toolName] : [],
  );
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (prompt.includes(cancellation)) {
    response.flushHeaders();
    server.emit("held-request", response);
    return;
  }
  const resultMessage = body.messages.findLast((message) => message.role === "tool");
  if (toolTurn && resultMessage) {
    assert.equal(resultMessage.tool_call_id, callId);
    assert.ok(
      JSON.stringify(resultMessage.content).includes(toolResult),
      JSON.stringify(resultMessage),
    );
  } else {
    assert.ok(toolTurn || prompt.includes(completion), "Unexpected SDK proof prompt.");
  }
  const deltas =
    toolTurn && !resultMessage
      ? [
          [
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: callId,
                  type: "function",
                  function: { name: toolName, arguments: '{"query":"synthetic"}' },
                },
              ],
            },
            null,
          ],
          [{}, "tool_calls"],
        ]
      : [
          [{ role: "assistant", content: "Worker " }, null],
          [{ content: "complete." }, null],
          [{}, "stop"],
        ];
  for (const [delta, finish_reason] of deltas) {
    const chunk = {
      id: "worker-proof",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason }],
    };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  response.write(
    `data: ${JSON.stringify({
      id: "worker-proof",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [],
      usage: { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}

export async function proveCopilotTurn(scratch, onDelta = () => {}) {
  const prefixes = [];
  const server = createServer((request, response) => {
    void respond(request, response, server, scratch, prefixes).catch((error) => {
      response.destroy();
      server.emit("error", error);
    });
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const completeDirectory = join(scratch, "complete");
    const cancelDirectory = join(scratch, "cancel");
    const toolDirectory = join(scratch, "tool");
    await mkdir(completeDirectory, { mode: 0o700 });
    await mkdir(cancelDirectory, { mode: 0o700 });
    await mkdir(toolDirectory, { mode: 0o700 });
    let text = "";
    const usage = [];
    const result = await runCopilotTurn({
      directory: completeDirectory,
      model,
      baseUrl,
      prompt: completion,
      timeoutMs: 15_000,
      signal: AbortSignal.timeout(15_000),
      onDelta: (delta) => {
        text += delta;
        onDelta(delta);
      },
      onUsage: (record) => usage.push(record),
    });
    assert.equal(text, "Worker complete.");
    assert.equal(result, text);
    assert.deepEqual(
      usage.map(({ inputTokens, outputTokens }) => [inputTokens, outputTokens]),
      [[17, 4]],
    );
    const calls = [];
    assert.equal(
      await runCopilotTurn({
        directory: toolDirectory,
        model,
        baseUrl,
        prompt: customTool,
        timeoutMs: 15_000,
        signal: AbortSignal.timeout(15_000),
        onDelta: () => {},
        tools: [
          {
            name: toolName,
            description: "Return a fixed synthetic lookup result.",
            parameters: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
            },
            handler(args, invocation) {
              calls.push([args, invocation.toolCallId, invocation.toolName]);
              return {
                textResultForLlm: toolResult,
                resultType: "success",
                skipLargeOutputProcessing: true,
              };
            },
          },
        ],
      }),
      "Worker complete.",
    );
    assert.deepEqual(calls, [[{ query: "synthetic" }, callId, toolName]]);
    const cancel = new AbortController();
    const held = once(server, "held-request", { signal: AbortSignal.timeout(5_000) });
    const cancelled = assert.rejects(
      runCopilotTurn({
        directory: cancelDirectory,
        model,
        baseUrl,
        prompt: cancellation,
        timeoutMs: 15_000,
        signal: cancel.signal,
        onDelta: () => assert.fail("Cancelled fixture must not stream."),
      }),
      { name: "AbortError" },
    );
    const [response] = await Promise.race([
      held,
      cancelled.then(() => assert.fail("The turn settled before reaching the provider.")),
    ]);
    assert.equal(prefixes.length, 4);
    assert.equal(new Set(prefixes).size, 1);
    assert.equal(response.destroyed, false, "Provider disconnected before cancellation.");
    const closed = once(response, "close", { signal: AbortSignal.timeout(5_000) });
    cancel.abort();
    await Promise.all([closed, cancelled]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
}
