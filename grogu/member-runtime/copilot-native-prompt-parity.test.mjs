import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runNativeCopilotSocket } from "./copilot-native-session.mjs";

// The pinned SDK selects prompt templates from the model ID, so each ID names a family.
const families = ["qwen3.8-flash-next", "gpt-6-luna", "claude-haiku-5.5"];
const sdkTemplateMarkers =
  /<(?:tips_and_tricks|environment_limitations|git_commit_trailer|task_completion|session_context|system_notifications|tool_use_guidelines|autonomy_and_persistence|exploration_and_reading_files|user_progress_updates)>|coding agent|GitHub Copilot|Co-authored-by/iu;

async function captureFirstRequest(t, model) {
  const directory = await mkdtemp(join(tmpdir(), "native-prompt-parity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const connected = once(server, "connection");
  const worker = runNativeCopilotSocket(createConnection(server.address()), {
    retainedState: { directory, resume: false, journal: true },
  });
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
  const turnId = randomUUID();
  send({
    type: "open",
    sessionId: randomUUID(),
    model: `sparky/${model}`,
    github: null,
    sparky: { model },
  });
  const opened = await receive();
  // A missing optional @microsoft/copilot-sdk-<platform> runtime package surfaces here as journalOpenFailed.
  assert.equal(opened.type, "ready", JSON.stringify(opened));
  send({
    type: "turn",
    turnId,
    clientTurnId: randomUUID(),
    model: `sparky/${model}`,
    prompt: "Synthetic parity question.",
    promptContext: "## Current agent: Synthetic (synthetic)\n\nSynthetic per-turn context.",
    tools: [],
  });
  const chunks = [];
  let requestId;
  for (;;) {
    const frame = await receive();
    if (frame.type === "activity" || frame.type === "usage") {
      continue;
    }
    assert.equal(frame.type, "sparkyRequest", JSON.stringify(frame.diagnostic));
    requestId ??= frame.requestId;
    chunks.push(Buffer.from(frame.data, "base64"));
    if (frame.last) {
      break;
    }
  }
  const response = { type: "sparkyResponse", turnId, requestId };
  send({ ...response, phase: "status", status: 200, contentType: "text/event-stream" });
  const stream = [
    [{ role: "assistant", content: "Synthetic answer." }, null],
    [{}, "stop"],
  ]
    .map(
      ([delta, finish_reason]) =>
        `data: ${JSON.stringify({ id: "parity", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    )
    .join("");
  send({
    ...response,
    phase: "data",
    data: Buffer.from(`${stream}data: [DONE]\n\n`).toString("base64"),
  });
  send({ ...response, phase: "end" });
  for (let frame = await receive(); frame.type !== "complete"; frame = await receive()) {
    assert.notEqual(frame.type, "error", JSON.stringify(frame));
  }
  send({ type: "close" });
  await worker;
  return JSON.parse(Buffer.concat(chunks));
}

test("every model family receives one identical Alcove system prompt", async (t) => {
  const prompts = [];
  for (const model of families) {
    const body = await captureFirstRequest(t, model);
    const system = body.messages.filter(({ role }) => role === "system");
    assert.equal(system.length, 1, `${model} received ${system.length} system messages.`);
    const [{ content }] = system;
    assert.equal(typeof content, "string");
    assert.match(content, /^Alcove is a private chat app/u);
    assert.match(content, /only when a tool result in this turn shows it happened/u);
    assert.match(content, /If no available tool can do what the member asked, say so plainly/u);
    assert.doesNotMatch(content, sdkTemplateMarkers, `${model} received SDK template text.`);
    assert.doesNotMatch(content, /Synthetic per-turn context/u);
    assert.equal(content.match(/\bYou are\b/gu), null, "Agent identity belongs to the agent role.");
    const trailing = JSON.stringify(body.messages.slice(1));
    assert.equal(trailing.split("Synthetic per-turn context.").length, 2);
    prompts.push(content);
  }
  for (const [index, content] of prompts.entries()) {
    assert.equal(content, prompts[0], `${families[index]} differs from ${families[0]}.`);
  }
});
