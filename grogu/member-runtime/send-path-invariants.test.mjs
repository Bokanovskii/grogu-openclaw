// Send-path invariants for the native member worker. A fake SDK transport drives the real worker
// socket; injected clock costs model the SDK work that must finish before a warm Send.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";

test("server Copilot enrollment prewarms the fresh worker without another app open", async (t) => {
  const { createSharingFixture } = await import("../protected/sharing-fixture.test-support.ts");
  const { useTestStorageKey } = await import("../protected/storage-key.test-support.ts");
  const stateDir = await mkdtemp(join(tmpdir(), "send-path-enrollment-"));
  const scope = new AsyncDisposableStack();
  t.after(() => scope.disposeAsync());
  const cleanup = { after: (callback) => scope.defer(callback) };
  await useTestStorageKey(cleanup, stateDir);
  const fixture = await createSharingFixture(cleanup, undefined, undefined, { stateDir });
  const admitted = [];
  fixture.useCanonicalTurns({
    models: [
      {
        provider: "github-copilot",
        id: "gpt-6-luna",
        label: "Luna",
        thinking: { levels: ["medium"], default: "medium" },
      },
    ],
    run: async () => assert.fail("Account enrollment must not send an inference request."),
    requestNativeChatWarm(invocation, _binding, model, credential, _trace, provider, journal) {
      invocation.assertCurrent();
      admitted.push({
        member: invocation.memberId,
        model,
        kind: credential?.kind,
        provider,
        journal,
      });
    },
  });
  t.mock.method(globalThis, "fetch", async (input) => {
    switch (new URL(String(input)).pathname) {
      case "/copilot_internal/user":
        return Response.json({
          endpoints: { api: "https://api.individual.githubcopilot.com" },
          login: "synthetic-owner",
        });
      case "/models":
        return Response.json({ data: [] });
      default:
        assert.fail("Unexpected network request during account enrollment.");
    }
  });
  await fixture.ok(
    await fixture.call("owner", "/model-accounts/github-copilot/token", {
      method: "PUT",
      body: { token: `github_pat_${"a".repeat(30)}` },
    }),
  );
  assert.deepEqual(admitted, [
    {
      member: fixture.id("owner"),
      model: "gpt-6-luna",
      kind: "delegated-copilot",
      provider: "github-copilot",
      journal: undefined,
    },
  ]);
});

// Simulated costs, in milliseconds, of SDK work that belongs to warm-up rather than Send.
const costs = {
  "session.model.list": 300,
  "session.mcp.list": 800,
  "session.tools.initializeAndValidate": 400,
  // SDK 2.0.4 authenticates its built-in GitHub MCP host on the first inference unless
  // session.mcp.list already did, so skipping warm-up MCP preparation moves this onto Send.
  implicitGithubMcpAuth: 1500,
};
const warmPreparation = new Set([
  "session.model.list",
  "session.mcp.list",
  "session.tools.initializeAndValidate",
]);
const sendMethods = new Set([
  "session.model.switchTo",
  "session.tools.set",
  "session.sendMessages",
  "session.sendAndWait",
  "session.tools.getCurrentMetadata",
  "session.metadata.getContextAttribution",
  "sessions.save",
]);
const sendToDispatchBudgetMs = 50;

async function workerSocket(t, retainedState) {
  const { runNativeCopilotSocket } = await import("./copilot-native-session.mjs");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const connected = once(server, "connection");
  const worker = runNativeCopilotSocket(createConnection(server.address()), { retainedState });
  const [host] = await connected;
  t.after(() => host.destroy());
  const incoming = host.iterator();
  let buffered = Buffer.alloc(0);
  return {
    worker,
    send(frame) {
      const payload = Buffer.from(JSON.stringify(frame));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(payload.length);
      host.write(Buffer.concat([header, payload]));
    },
    async receive() {
      while (buffered.length < 4 || buffered.length < 4 + buffered.readUInt32BE()) {
        const next = await incoming.next();
        assert.equal(next.done, false, "The worker closed before replying.");
        buffered = Buffer.concat([buffered, next.value]);
      }
      const end = 4 + buffered.readUInt32BE();
      const frame = JSON.parse(buffered.subarray(4, end).toString());
      buffered = buffered.subarray(end);
      return frame;
    },
  };
}

for (const reopened of [false, true]) {
  test(`a warm-claimed ${reopened ? "reopened" : "new"} chat Send does no SDK preparation`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "send-path-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const model = "gpt-6-luna";
    const [sessionId, turnId, clientTurnId, messageId] = Array.from({ length: 4 }, randomUUID);
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    const work = [];
    let phase = "warm";
    let mcpReady = false;
    let committed = false;
    let dispatchedAt;
    const record = (name) => {
      work.push({ phase, name });
      clock += costs[name] ?? 0;
    };
    const infer = () => {
      if (!mcpReady) {
        record("implicitGithubMcpAuth");
        mcpReady = true;
      }
      dispatchedAt ??= clock;
      const reply = { type: "assistant.message", data: { messageId, content: "PONG" } };
      // oxlint-disable-next-line eslint/no-underscore-dangle -- Emit through the SDK's event transport boundary.
      session._dispatchEvent({
        type: "assistant.message_delta",
        data: { messageId, deltaContent: "PONG" },
      });
      // oxlint-disable-next-line eslint/no-underscore-dangle -- Emit through the SDK's event transport boundary.
      session._dispatchEvent(reply);
      return reply;
    };
    const session = new CopilotSession(sessionId, {
      async sendRequest(method, params) {
        record(method);
        if (method === "session.mcp.list") {
          mcpReady = true;
        }
        switch (method) {
          case "session.model.list":
            return { list: [{ id: model }] };
          case "session.mcp.list":
            return { servers: [] };
          case "session.model.switchTo":
            return { modelId: params.modelId };
          case "session.sendMessages":
            if (params.messages.length) {
              return { messageIds: [messageId] };
            }
            assert.ok(committed, "Inference must wait for the host's journal commit.");
            infer();
            return { messageIds: [messageId] };
          case "session.sendAndWait":
            return { response: infer(), aborted: false };
          default:
            return {};
        }
      },
    });
    t.mock.method(session, "disconnect", async () => {});
    t.mock.method(CopilotClient.prototype, "start", async () => {});
    t.mock.method(CopilotClient.prototype, "stop", async () => {});
    t.mock.method(CopilotClient.prototype, "listModels", async () => {
      record("client.listModels");
      return [{ id: model }];
    });
    t.mock.getter(CopilotClient.prototype, "rpc", () => ({
      sessions: { save: async () => record("sessions.save") },
    }));
    t.mock.method(CopilotClient.prototype, "createSession", async () => {
      record("client.createSession");
      return session;
    });
    t.mock.method(CopilotClient.prototype, "resumeSession", async () => {
      record("client.resumeSession");
      return session;
    });

    const { send, receive, worker } = await workerSocket(t, {
      directory,
      resume: reopened,
      journal: true,
    });
    try {
      send({
        type: "open",
        sessionId,
        model,
        github: { kind: "member-oauth", token: "gho_syntheticfixture" },
        sparky: null,
        prepareSdk: true,
      });
      const ready = await receive();
      assert.equal(ready.type, "ready");
      assert.equal(ready.prepareSdk, true);

      phase = "send";
      const sentAt = clock;
      send({
        type: "turn",
        turnId,
        clientTurnId,
        ...(!reopened && { commitFirstMessage: true }),
        model: reopened ? "claude-haiku-5.5" : model,
        prompt: "Reply PONG.",
        tools: [],
      });
      let frame = await receive();
      if (!reopened) {
        assert.equal(frame.type, "firstMessageSaved");
        committed = true;
        send({ type: "firstMessageCommitted", turnId, messageId: frame.messageId });
        frame = await receive();
      }
      while (frame.type !== "complete") {
        assert.notEqual(frame.type, "requestFailed", JSON.stringify(frame));
        frame = await receive();
      }
      assert.equal(frame.text, "PONG");

      const onSend = work.filter((item) => item.phase === "send").map(({ name }) => name);
      assert.deepEqual(
        onSend.filter((name) => !sendMethods.has(name)),
        [],
        "Warm Send did GitHub MCP auth, catalog loading or SDK session creation.",
      );
      assert.ok(
        work.some(({ phase: at, name }) => at === "warm" && name === "session.mcp.list"),
        "Warm-up must prepare the GitHub MCP host before Send.",
      );
      for (const name of warmPreparation) {
        assert.ok(!onSend.includes(name), `${name} ran on Send`);
      }
      assert.ok(dispatchedAt !== undefined, "Send never dispatched inference.");
      assert.ok(
        dispatchedAt - sentAt <= sendToDispatchBudgetMs,
        `Send→dispatch took ${dispatchedAt - sentAt} simulated ms (budget ${sendToDispatchBudgetMs}).`,
      );
    } finally {
      send({ type: "close" });
      await worker;
    }
  });
}

test("base tools stay present and undeferred in chats, Main, side chats and automations", async (t) => {
  const [{ buildProtectedTurnToolNames }, { createProtectedAgentCatalog }, automations] =
    await Promise.all([
      import("../protected/turn-runner-context.ts"),
      import("../protected/agents.ts"),
      import("../protected/automations-chat/contract.ts"),
    ]);
  const agent = createProtectedAgentCatalog().resolveStoredAgent().native;
  const connectors = ["gmail_search_threads", "recent_messages"];
  const automationTools = [
    automations.AUTOMATION_COMPLETE_TOOL_NAME,
    automations.NEXT_CHECK_TOOL_NAME,
    "automation_state",
  ];
  // Names the worker serves itself: SDK builtins and the GitHub MCP web_search.
  const workerOwned = new Set(["exec", "bash", "web_search", "web_fetch"]);
  const workerBuiltins = ["web_search", "builtin:web_fetch", "builtin:bash", "builtin:view"];
  const baseHostTools = ["file", "script_execute", "temporary_file_write", "research_topics"];
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  for (const [kind, id, automation] of [
    ["chat", "chat", undefined],
    ["Main", "main", undefined],
    ["side chat", "side", undefined],
    ["automation", "member-automation", automationTools],
  ]) {
    await t.test(kind, async (subtest) => {
      const names = buildProtectedTurnToolNames(
        {
          id,
          automationContextAccess: automation ? "member" : undefined,
          researchTopics: { assertCurrent() {} },
          nativeConnectors: { names: connectors },
        },
        agent,
        { automation, memory: true, scripts: true },
      );
      for (const name of ["web_search", "web_fetch", ...baseHostTools, ...(automation ?? [])]) {
        assert.ok(names.includes(name), `${kind} lacks host tool ${name}`);
      }
      let registered;
      const createSession = subtest.mock.method(
        CopilotClient.prototype,
        "createSession",
        async () => ({
          setTools: async (definitions) => {
            registered = definitions;
          },
          on: () => () => {},
          sendAndWait: async () => ({ data: { content: "Done." } }),
        }),
      );
      const { send, receive, worker } = await workerSocket(subtest);
      send({
        type: "open",
        sessionId: randomUUID(),
        model: "claude-haiku-5.5",
        github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
        sparky: null,
      });
      assert.equal((await receive()).type, "ready");
      const { tools, github } = createSession.mock.calls[0].arguments[0];
      assert.deepEqual(github.mcp, { additionalToolsets: ["web_search"] });
      for (const name of workerBuiltins) {
        assert.ok(tools.availableTools.includes(name), `${kind} lacks ${name}`);
      }
      send({
        type: "turn",
        model: "claude-haiku-5.5",
        turnId: "kind-turn",
        prompt: "Answer briefly.",
        tools: names
          .filter((name) => !workerOwned.has(name))
          .map((name) => ({
            name,
            description: `Synthetic ${name}.`,
            parameters: { type: "object", additionalProperties: false },
          })),
      });
      let frame = await receive();
      while (frame.type !== "complete") {
        assert.notEqual(frame.type, "requestFailed", JSON.stringify(frame));
        frame = await receive();
      }
      const deferred = new Set(
        registered.filter(({ defer }) => defer !== "never").map(({ name }) => name),
      );
      for (const name of [...baseHostTools, ...(automation ?? [])]) {
        assert.ok(!deferred.has(name), `${kind}: base tool ${name} is deferred`);
      }
      for (const name of connectors) {
        assert.ok(deferred.has(name), `${kind}: connector ${name} should wait for tool search`);
      }
      send({ type: "close" });
      await worker;
    });
  }
});
