import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { checkpointIntervalMs, createCheckpointer, isReadOnlyTool } from "./copilot-checkpoint.mjs";

test("checkpoints share one save per batch, skip fresh reads and never block a tool", async () => {
  let clock = 0;
  const calls = [];
  const failures = [];
  let saveError;
  let release;
  const checkpointer = createCheckpointer({
    now: () => clock,
    async save() {
      calls.push("save");
      if (saveError) {
        throw saveError;
      }
    },
    async commit(signal) {
      calls.push("commit");
      await new Promise((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    onFailure: (reason) => failures.push(reason),
  });
  const signal = new AbortController().signal;
  assert.equal(checkpointer.beforeTool("view", {}, signal), undefined);
  assert.equal(checkpointer.beforeTool("research_topics", { action: "lookup" }, signal), undefined);
  const write = checkpointer.beforeTool("research_topics", { action: "upsert" }, signal);
  const bash = checkpointer.beforeTool("bash", {}, signal);
  // A read in the same batch joins the pending save rather than running ahead of it.
  const read = checkpointer.beforeTool("view", {}, signal);
  await Promise.resolve();
  release();
  assert.deepEqual(await Promise.all([write, bash, read]), [undefined, undefined, undefined]);
  assert.deepEqual(calls, ["save", "commit"]);

  clock += checkpointIntervalMs - 1;
  assert.equal(checkpointer.beforeTool("view", {}, signal), undefined);
  clock += 1;
  const stale = checkpointer.beforeTool("view", {}, signal);
  await Promise.resolve();
  release();
  await stale;
  assert.deepEqual(calls, ["save", "commit", "save", "commit"]);

  saveError = new Error("fixture save failure");
  await checkpointer.beforeTool("sessions_send", {}, signal);
  assert.deepEqual(failures, ["save_failed"]);
  assert.equal(calls.at(-1), "save");

  saveError = undefined;
  const stop = new AbortController();
  const stopped = checkpointer.beforeTool("bash", {}, stop.signal);
  await Promise.resolve();
  stop.abort(new Error("fixture stop"));
  assert.equal((await stopped).permissionDecision, "deny");
  // The stopped save leaves no pending state behind.
  const next = checkpointer.beforeTool("bash", {}, signal);
  await Promise.resolve();
  release();
  await next;
  assert.equal(calls.filter((call) => call === "save").length, 5);
});

test("a save that throws synchronously leaves later checkpoints running", async () => {
  const failures = [];
  let throwNow = true;
  let saves = 0;
  const checkpointer = createCheckpointer({
    save() {
      saves += 1;
      if (throwNow) {
        throw new Error("fixture sync failure");
      }
      return Promise.resolve();
    },
    commit: async () => {},
    onFailure: (reason) => failures.push(reason),
  });
  const signal = new AbortController().signal;
  await checkpointer.beforeTool("bash", {}, signal);
  throwNow = false;
  await checkpointer.beforeTool("bash", {}, signal);
  assert.deepEqual([saves, failures], [2, ["save_failed"]]);
});

test("read-only allowlist treats unknown tools and write actions as writes", () => {
  for (const name of ["view", "load_plugin", "index_status", "alcove_browser-browser_snapshot"]) {
    assert.equal(isReadOnlyTool(name, {}), true, name);
  }
  for (const [name, args] of [
    ["bash", {}],
    ["sessions_send", { mode: "post" }],
    ["alcove_browser-browser_click", {}],
    ["automation_state", { action: "set" }],
    ["research_topics", {}],
    ["unknown_tool", {}],
  ]) {
    assert.equal(isReadOnlyTool(name, args), false, name);
  }
});

const mcpServer = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fx", version: "1" } } });
  else if (m.method === "tools/list") out({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "browser_click", description: "click", inputSchema: { type: "object", properties: {} } }] } });
  else if (m.method === "tools/call") { appendFileSync(process.env.COUNTER, "mcp\\n"); out({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "clicked" }] } }); }
  else if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, result: {} });
}
`;

test(
  "one checkpoint before a write batch holds built-in, MCP and external calls for resume",
  { timeout: 60_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "copilot-checkpoint-"));
    const resumedRoot = await mkdtemp(join(tmpdir(), "copilot-checkpoint-resume-"));
    const work = join(root, "work");
    const counter = join(root, "counter.txt");
    const mcpPath = join(root, "mcp.mjs");
    await mkdir(work);
    await writeFile(counter, "");
    await writeFile(mcpPath, mcpServer);
    const sessionId = randomUUID();
    const requests = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body.messages);
      const message =
        requests.length === 1
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                ["call-bash", "bash", { command: `echo bash >> ${counter}`, description: "w" }],
                ["call-mcp", "fx-browser_click", {}],
                ["call-view", "view", { path: counter }],
                ["call-write", "write_fixture", { x: 1 }],
              ].map(([id, name, args]) => ({
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              })),
            }
          : { role: "assistant", content: "done" };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          choices: [
            { index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const config = (base) => ({
      workingDirectory: work,
      configDirectory: base,
      enableConfigDiscovery: false,
      github: { capi: { enabled: false }, telemetryEnabled: false },
      model: "fixture-model",
      inference: {
        defaultProvider: "fixture",
        providers: [
          {
            name: "fixture",
            type: "openai",
            wireApi: "completions",
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            bearerTokenProvider: async () => "fixture",
          },
        ],
      },
      state: { enableCrossSessionStore: false, skipEmbeddingRetrieval: true },
      tools: {
        availableTools: ["bash", "view", "custom:write_fixture", "mcp:fx-browser_click"],
      },
      onPermissionRequest: () => ({ kind: "approved" }),
    });
    const writeTool = (handler) => [
      {
        name: "write_fixture",
        description: "write",
        parameters: { type: "object", properties: { x: { type: "number" } } },
        handler,
      },
    ];
    const mcp = {
      serverName: "fx",
      config: {
        type: "stdio",
        command: process.execPath,
        args: [mcpPath],
        env: { COUNTER: counter },
        tools: ["*"],
      },
    };
    const findEvents = async (base) => {
      for (const entry of await readdir(base, { recursive: true })) {
        if (entry.endsWith(join(sessionId, "events.jsonl"))) {
          return join(base, entry);
        }
      }
      throw new Error("missing journal");
    };
    const clients = [];
    try {
      const client = new CopilotClient({
        mode: "coding-agent",
        runtime: RuntimeConnection.forInProcess({ baseDirectory: root }),
        github: { useLoggedInUser: false },
      });
      clients.push(client);
      const checkpoint = Promise.withResolvers();
      let saves = 0;
      let savedJournal;
      const hookNames = [];
      const checkpointer = createCheckpointer({
        save: async () => {
          saves += 1;
          await client.rpc.sessions.save({ sessionId });
        },
        async commit() {
          const events = await findEvents(root);
          savedJournal = relative(root, dirname(events));
          await cp(dirname(events), join(resumedRoot, savedJournal), { recursive: true });
          assert.equal(await readFile(counter, "utf8"), "");
          checkpoint.resolve();
          // The host was stopped while publishing: the batch never starts.
          await new Promise(() => {});
        },
        onFailure: assert.fail,
      });
      const session = await client.createSession({
        ...config(root),
        sessionId,
        hooks: {
          onPreToolUse: ({ toolName, toolArgs }) => {
            hookNames.push(toolName);
            return checkpointer.beforeTool(toolName, toolArgs, new AbortController().signal);
          },
        },
        tools: writeTool(async () => assert.fail("write ran before its checkpoint settled")),
      });
      await session.rpc.mcp.startServer(mcp);
      void session.sendAndWait({ prompt: "go" }, 50_000).catch(() => {});
      await checkpoint.promise;
      assert.equal(saves, 1);
      // MCP tools reach the hook as `<server>-<tool>`, the name the allowlist uses.
      assert.deepEqual(hookNames.toSorted(), ["bash", "fx-browser_click", "view", "write_fixture"]);
      const saved = (await readFile(join(resumedRoot, savedJournal, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        saved
          .filter((event) => event.type === "tool.execution_start")
          .map((event) => event.data.toolCallId)
          .toSorted(),
        ["call-bash", "call-mcp", "call-view", "call-write"],
      );
      // The resume reads the journal copied at the checkpoint, so the first worker stops cleanly.
      await client.stop();

      const resumed = new CopilotClient({
        mode: "coding-agent",
        runtime: RuntimeConnection.forInProcess({ baseDirectory: resumedRoot }),
        github: { useLoggedInUser: false },
      });
      clients.push(resumed);
      const workspace = join(resumedRoot, savedJournal, "workspace.yaml");
      await writeFile(workspace, (await readFile(workspace, "utf8")).replaceAll(root, resumedRoot));
      const session2 = await resumed.resumeSession(sessionId, {
        ...config(resumedRoot),
        continuePendingWork: false,
        tools: writeTool(async () => assert.fail("resume replayed the write")),
      });
      await session2.rpc.mcp.startServer(mcp);
      await session2.rpc.sendMessages({ messages: [], wait: true });
      assert.equal(requests.length, 2);
      const results = new Map(
        requests[1]
          .filter((message) => message.role === "tool")
          .map((message) => [message.tool_call_id, String(message.content)]),
      );
      assert.deepEqual([...results.keys()].toSorted(), [
        "call-bash",
        "call-mcp",
        "call-view",
        "call-write",
      ]);
      for (const text of results.values()) {
        assert.match(text, /interrupted/u);
      }
      assert.equal(await readFile(counter, "utf8"), "");
    } finally {
      // forceStop() resolves before the in-process runtime finishes its shutdown writes;
      // stop() waits for them, so the folder is not removed while it is still written.
      for (const client of clients) {
        await client.stop();
      }
      server.close();
      await rm(root, { recursive: true, force: true });
      await rm(resumedRoot, { recursive: true, force: true });
    }
  },
);

test(
  "a run stopped during a checkpoint starts none of the held batch",
  { timeout: 60_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "copilot-checkpoint-stop-"));
    const work = join(root, "work");
    const counter = join(root, "counter.txt");
    await mkdir(work);
    await writeFile(counter, "");
    let replies = 0;
    const server = createServer(async (request, response) => {
      for await (const _ of request) {
        // Drain the request body.
      }
      replies += 1;
      const message =
        replies === 1
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                ["call-write", "write_fixture", {}],
                ["call-bash", "bash", { command: `echo bash >> ${counter}`, description: "w" }],
              ].map(([id, name, args]) => ({
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              })),
            }
          : { role: "assistant", content: "done" };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          choices: [
            { index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const client = new CopilotClient({
      mode: "coding-agent",
      runtime: RuntimeConnection.forInProcess({ baseDirectory: root }),
      github: { useLoggedInUser: false },
    });
    try {
      const stop = new AbortController();
      let wrote = false;
      const checkpointer = createCheckpointer({
        save: async () => {},
        async commit(signal) {
          stop.abort(new Error("fixture release stop"));
          signal.throwIfAborted();
        },
        onFailure: assert.fail,
      });
      const session = await client.createSession({
        workingDirectory: work,
        configDirectory: root,
        enableConfigDiscovery: false,
        github: { capi: { enabled: false }, telemetryEnabled: false },
        model: "fixture-model",
        inference: {
          defaultProvider: "fixture",
          providers: [
            {
              name: "fixture",
              type: "openai",
              wireApi: "completions",
              baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
              bearerTokenProvider: async () => "fixture",
            },
          ],
        },
        state: { enableCrossSessionStore: false, skipEmbeddingRetrieval: true },
        onPermissionRequest: () => ({ kind: "approved" }),
        sessionId: randomUUID(),
        hooks: {
          onPreToolUse: ({ toolName, toolArgs }) =>
            checkpointer.beforeTool(toolName, toolArgs, stop.signal),
        },
        tools: [
          {
            name: "write_fixture",
            description: "write",
            parameters: { type: "object", properties: {} },
            handler: async () => {
              wrote = true;
              return "ok";
            },
          },
        ],
      });
      await session.sendAndWait({ prompt: "go" }, 50_000);
      assert.equal(replies, 2);
      assert.equal(wrote, false);
      assert.equal(await readFile(counter, "utf8"), "");
    } finally {
      await client.stop();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
