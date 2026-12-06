import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CopilotClient } from "@microsoft/copilot-sdk";

test("native Claude bootstraps through GitHub sign-in without a custom provider", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-copilot-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const attempts = [];
  const proxy = createServer((_req, res) => res.writeHead(503).end());
  proxy.on("connect", (req, socket) => {
    attempts.push(req.url);
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise((resolve) => {
      proxy.close(resolve);
    });
  });
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const variables = {
    HTTP_PROXY: origin,
    HTTPS_PROXY: origin,
    ALL_PROXY: origin,
    http_proxy: origin,
    https_proxy: origin,
    all_proxy: origin,
    NO_PROXY: "",
    no_proxy: "",
  };
  for (const [name, value] of Object.entries(variables)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    });
  }
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const args = {
    directory,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    signal: AbortSignal.timeout(25_000),
  };
  await assert.rejects(
    createNativeCopilotSession({
      ...args,
      github: { kind: "delegated-copilot", token: "gho_syntheticoauth" },
    }),
    /admitted GitHub account/u,
  );
  assert.deepEqual(attempts, []);
  for (const github of [
    { kind: "member-oauth", token: "gho_syntheticoauth" },
    { kind: "member-oauth", token: "ghu_syntheticoauth" },
    { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
  ]) {
    attempts.length = 0;
    await assert.rejects(
      createNativeCopilotSession({
        ...args,
        github,
        signal: AbortSignal.timeout(25_000),
      }),
      /copilot_internal\/user/u,
    );
    assert.ok(attempts.length > 0);
    assert.ok(
      attempts.every((target) => target === "api.github.com:443"),
      attempts.join(", "),
    );
  }
});

test("a timed-out native send retires the session before a second turn can install tools", async (t) => {
  const timeout = new Error("Timeout after 8000ms waiting for response completion");
  const setTools = t.mock.fn(async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools,
    on: () => () => {},
    sendAndWait: async () => {
      throw timeout;
    },
  }));
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const signal = new AbortController().signal;
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    signal,
  });

  const turn = { prompt: "Reply with hello.", timeoutMs: 8_000, signal };
  await assert.rejects(session.send(turn), { reason: "timeout", status: null, replaySafe: true });
  await assert.rejects(session.send(turn), { name: "AbortError" });
  assert.equal(setTools.mock.callCount(), 1);
  assert.equal(stop.mock.callCount(), 1);
});

test("native provider refusal emits only bounded request facts and applies model settings", async (t) => {
  const setModel = t.mock.fn(async () => {});
  let emit;
  const error = Object.assign(new Error("Private provider response"), {
    data: { errorType: "query", statusCode: 503, turnId: "fixture-turn" },
  });
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setModel,
    setTools: async () => {},
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      emit({ type: "assistant.turn_start", data: { turnId: "fixture-turn" } });
      throw error;
    },
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const signal = new AbortController().signal;
  const model = "claude-haiku-5.5";
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    signal,
  });
  await assert.rejects(
    session.send({
      model,
      reasoningEffort: "low",
      contextSize: 32_768,
      prompt: "Hello.",
      timeoutMs: 8_000,
      signal,
    }),
    {
      message: "Native Copilot provider request failed.",
      reason: "overloaded",
      status: 503,
      replaySafe: true,
    },
  );
  assert.deepEqual(setModel.mock.calls[0].arguments, [
    model,
    {
      reasoningEffort: "low",
      modelCapabilities: { limits: { max_context_window_tokens: 32_768 } },
    },
  ]);
});

test("a later native provider refusal cannot switch models without visible output", async (t) => {
  const firstRequest = { type: "assistant.turn_start", data: { turnId: "first" } };
  const nextRequest = { type: "assistant.turn_start", data: { turnId: "second" } };
  const usage = { type: "assistant.usage", data: { inputTokens: 12, outputTokens: 2 } };
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  for (const [label, progress] of [
    ["successful request reported via usage", usage],
    ["second agent-loop turn without usage", nextRequest],
  ]) {
    await t.test(label, async (caseContext) => {
      let emit;
      caseContext.mock.method(CopilotClient.prototype, "createSession", async () => ({
        setTools: async () => {},
        on: (listener) => {
          emit = listener;
          return () => {};
        },
        sendAndWait: async () => {
          emit(firstRequest);
          emit(progress);
          throw Object.assign(new Error("Provider busy"), {
            data: { errorType: "query", statusCode: 503, turnId: "second" },
          });
        },
      }));
      caseContext.mock.method(CopilotClient.prototype, "stop", async () => {});
      const signal = new AbortController().signal;
      const session = await createNativeCopilotSession({
        directory: process.cwd(),
        sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
        model: "claude-haiku-5.5",
        github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
        signal,
      });
      try {
        await assert.rejects(session.send({ prompt: "Hello.", timeoutMs: 8_000, signal }), {
          reason: "overloaded",
          status: 503,
          replaySafe: false,
        });
      } finally {
        await session.close();
      }
    });
  }
});

test("native image chunks reach the SDK as one attachment on only their bound turn", async (t) => {
  const { runNativeCopilotSocket } = await import("./copilot-native-session.mjs");
  const sendAndWait = t.mock.fn(async () => ({ data: { content: "Seen." } }));
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: () => () => {},
    sendAndWait,
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const server = createSocketServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const connected = once(server, "connection");
  const worker = runNativeCopilotSocket(createConnection(server.address()));
  const [host] = await connected;
  t.after(() => host.destroy());
  const incoming = host.iterator();
  let received = Buffer.alloc(0);
  const send = (frame) => {
    const payload = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    host.write(Buffer.concat([header, payload]));
  };
  const receive = async () => {
    while (received.length < 4 || received.length < 4 + received.readUInt32BE()) {
      const next = await incoming.next();
      assert.equal(next.done, false);
      received = Buffer.concat([received, next.value]);
    }
    const end = 4 + received.readUInt32BE();
    const frame = JSON.parse(received.subarray(4, end).toString());
    received = received.subarray(end);
    return frame;
  };
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
    "base64",
  );
  const halves = [image.subarray(0, 29), image.subarray(29)];
  const turn = { type: "turn", model, prompt: "What is in the image?", tools: [] };
  for (const [index, half] of halves.entries()) {
    send({
      type: "imageChunk",
      turnId: "first",
      mimeType: "image/png",
      data: half.toString("base64"),
      last: index === halves.length - 1,
    });
  }
  send({ ...turn, turnId: "first", imageCount: 1 });
  assert.equal((await receive()).type, "complete");
  send({ ...turn, turnId: "second" });
  assert.equal((await receive()).type, "complete");
  send({ type: "close" });
  await worker;
  assert.deepEqual(sendAndWait.mock.calls[0].arguments[0].attachments, [
    { type: "blob", mimeType: "image/png", data: image.toString("base64") },
  ]);
  assert.equal(sendAndWait.mock.calls[1].arguments[0].attachments, undefined);
});

test("a Sparky-only session reaches the registered provider without opening Copilot access", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-sparky-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const model = "sparky-fixture";
  const key = "synthetic-test-credential";
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) {
      parts.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(parts));
    calls.push([request.url, request.headers.authorization, body.model]);
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [
      [{ role: "assistant", content: "Sparky replied." }, null],
      [{}, "stop"],
    ]) {
      response.write(
        `data: ${JSON.stringify({
          id: "sparky-proof",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => {
      server.close(resolve);
    });
  });
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const signal = AbortSignal.timeout(15_000);
  const session = await createNativeCopilotSession({
    directory,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: `sparky/${model}`,
    sparky: { model, key, baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
    signal,
  });
  try {
    const turn = { prompt: "Reply in one line.", timeoutMs: 8_000, signal };
    assert.equal(await session.send(turn), "Sparky replied.");
    assert.deepEqual(calls, [["/v1/chat/completions", `Bearer ${key}`, model]]);
    await assert.rejects(session.send({ ...turn, model: "claude-haiku-5.5" }), /cannot select/u);
    assert.equal(calls.length, 1);
  } finally {
    await session.close();
  }
});
