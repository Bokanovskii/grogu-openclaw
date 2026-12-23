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

async function captureRequests(t, model) {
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
  const sse = (chunks) =>
    Buffer.from(
      `${chunks
        .map(
          ([delta, finish_reason]) =>
            `data: ${JSON.stringify({ id: "parity", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        )
        .join("")}data: [DONE]\n\n`,
    ).toString("base64");
  const requests = [];
  for (const [index, replies] of turns.entries()) {
    const turnId = randomUUID();
    send({
      type: "turn",
      turnId,
      clientTurnId: randomUUID(),
      model: `sparky/${model}`,
      prompt: `Synthetic parity question ${index + 1}.`,
      promptContext: `Synthetic per-turn context ${index + 1}.`,
      tools: hostTools,
    });
    const chunks = [];
    for (let reply = 0; ;) {
      const frame = await receive();
      if (frame.type === "complete") {
        break;
      }
      assert.ok(!["requestFailed", "error"].includes(frame.type), JSON.stringify(frame));
      if (frame.type !== "sparkyRequest") {
        continue;
      }
      chunks.push(Buffer.from(frame.data, "base64"));
      if (!frame.last) {
        continue;
      }
      requests.push({ turn: index, body: JSON.parse(Buffer.concat(chunks.splice(0))) });
      const response = { type: "sparkyResponse", turnId, requestId: frame.requestId };
      send({ ...response, phase: "status", status: 200, contentType: "text/event-stream" });
      send({ ...response, phase: "data", data: sse(replies[reply++]) });
      send({ ...response, phase: "end" });
    }
  }
  send({ type: "close" });
  await worker;
  return requests;
}

const answer = (text) => [
  [{ role: "assistant", content: text }, null],
  [{}, "stop"],
];
// The first turn loads a plugin, so the second turn proves loading does not change the tool set.
const turns = [
  [
    [
      [
        {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_parity",
              type: "function",
              function: { name: "load_plugin", arguments: '{"name":"automations"}' },
            },
          ],
        },
        null,
      ],
      [{}, "tool_calls"],
    ],
    answer("Loaded."),
  ],
  [answer("Second answer.")],
];
const hostTools = [
  "file",
  "script_execute",
  "research_topics",
  "memory_search",
  "sessions_list",
  "attachment_read",
  "gmail_search_threads",
  "automations_propose",
].map((name) => ({
  name,
  description: `Synthetic ${name}.`,
  parameters: { type: "object", properties: { query: { type: "string" } } },
}));
const guestTools = [
  "load_plugin",
  "alcove_browser-browser_navigate",
  "alcove_browser-browser_click",
];
const toolName = (tool) => (tool.function ?? tool.custom).name;

test("every model family receives one identical Alcove system prompt and host tool set", async (t) => {
  const checkout = process.cwd();
  const workspace = await mkdtemp(join(tmpdir(), "native-prompt-workspace-"));
  process.chdir(workspace);
  t.after(async () => {
    process.chdir(checkout);
    await rm(workspace, { recursive: true, force: true });
  });
  const prompts = [];
  const hostCatalogs = [];
  for (const model of families) {
    const requests = await captureRequests(t, model);
    assert.equal(requests.length, 3);
    const [{ body }] = requests;
    const system = body.messages.filter(({ role }) => role === "system");
    assert.equal(system.length, 1, `${model} received ${system.length} system messages.`);
    const [{ content }] = system;
    assert.equal(typeof content, "string");
    assert.match(content, /^Alcove is a private chat app/u);
    assert.match(content, /only when a tool result in this turn shows it happened/u);
    assert.match(content, /If no available tool can do what the member asked, say so plainly/u);
    assert.match(
      content,
      /stock from its own labels.*not from a buy button.*not in stock now.*page's own status or note/u,
    );
    assert.doesNotMatch(content, sdkTemplateMarkers, `${model} received SDK template text.`);
    assert.doesNotMatch(content, /Synthetic per-turn context/u);
    assert.equal(content.match(/\bYou are\b/gu), null, "Agent identity belongs to the agent role.");
    const firstUser = body.messages.find(({ role }) => role === "user");
    assert.match(
      firstUser.content,
      /Synthetic parity question 1\.\n\n<system_reminder>\nSynthetic per-turn context 1\.\n<\/system_reminder>$/u,
    );
    const laterUsers = requests.at(-1).body.messages.filter(({ role }) => role === "user");
    assert.equal(laterUsers[0].content, firstUser.content, "The SDK replays prior reminder bytes.");
    assert.match(
      laterUsers.at(-1).content,
      /Synthetic parity question 2\.\n\n<system_reminder>\nSynthetic per-turn context 2\./u,
    );
    const names = new Set(body.tools.map(toolName));
    for (const request of requests.slice(1)) {
      assert.equal(request.body.messages[0].content, content, `${model} prompt drifted.`);
      assert.deepEqual(request.body.tools, body.tools, `${model} tools drifted.`);
    }
    // The SDK may choose each family's builtins, but every family needs search and edit tools.
    assert.ok(names.has("grep") || names.has("rg"), `${model} lacks a search tool.`);
    assert.ok(names.has("edit") || names.has("apply_patch"), `${model} lacks an edit tool.`);
    assert.ok(!names.has("tool_search_tool"), `${model} received tool search.`);
    assert.ok(!names.has("open_alcove_browser"), `${model} received a separate browser opener.`);
    const host = new Set([...hostTools.map(({ name }) => name), ...guestTools]);
    hostCatalogs.push(
      body.tools.filter((tool) => {
        const name = toolName(tool);
        return host.has(name) || name.startsWith("alcove_browser-");
      }),
    );
    for (const name of host) {
      assert.ok(names.has(name), `${model} lacks ${name}.`);
    }
    prompts.push(content);
  }
  for (const [index, content] of prompts.entries()) {
    assert.equal(content, prompts[0], `${families[index]} prompt differs from ${families[0]}.`);
    assert.deepEqual(
      hostCatalogs[index],
      hostCatalogs[0],
      `${families[index]} tools differ from ${families[0]}.`,
    );
  }
});
