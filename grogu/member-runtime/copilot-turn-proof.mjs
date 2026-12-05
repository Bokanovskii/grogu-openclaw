import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { withDisposableCopilotSession } from "./copilot-turn.mjs";

const model = "worker-proof";
const completion = "Complete the synthetic turn.";
const cancellation = "Hold the synthetic turn.";

async function respond(request, response, server) {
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
  assert.equal(body.tools?.length ?? 0, 0);
  const prompt = JSON.stringify(
    body.messages.findLast((message) => message.role === "user").content,
  );
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (prompt.includes(cancellation)) {
    response.flushHeaders();
    server.emit("held-request", response);
    return;
  }
  assert.ok(prompt.includes(completion), "Unexpected SDK proof prompt.");
  for (const [delta, finish_reason] of [
    [{ role: "assistant", content: "Worker " }, null],
    [{ content: "complete." }, null],
    [{}, "stop"],
  ]) {
    const chunk = {
      id: "worker-proof",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason }],
    };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

export async function proveCopilotTurn(scratch, onDelta = () => {}) {
  const server = createServer((request, response) => {
    void respond(request, response, server).catch((error) => {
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
    await mkdir(completeDirectory, { mode: 0o700 });
    await mkdir(cancelDirectory, { mode: 0o700 });
    await withDisposableCopilotSession(
      { directory: completeDirectory, model, baseUrl },
      async (session) => {
        let text = "";
        session.on((event) => {
          if (event.type === "assistant.message_delta") {
            text += event.data.deltaContent;
            onDelta(event.data.deltaContent);
          }
        });
        const result = await session.sendAndWait({ prompt: completion }, 15_000);
        assert.equal(text, "Worker complete.");
        assert.equal(result?.data.content, text);
      },
    );
    await withDisposableCopilotSession(
      { directory: cancelDirectory, model, baseUrl },
      async (session) => {
        const [[response]] = await Promise.all([
          once(server, "held-request", { signal: AbortSignal.timeout(5_000) }),
          session.send({ prompt: cancellation }),
        ]);
        assert.equal(response.destroyed, false, "Provider disconnected before cancellation.");
        await Promise.all([
          once(response, "close", { signal: AbortSignal.timeout(5_000) }),
          session.abort(),
        ]);
      },
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
