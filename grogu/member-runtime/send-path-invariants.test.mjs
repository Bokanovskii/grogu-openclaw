// Send-path invariants for the native member worker. A fake SDK transport drives the real worker
// socket; injected clock costs model the SDK work that must finish before a warm Send.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import { nativeBaseToolNames } from "./copilot-base-tools.mjs";

// Start the real SDK before the host enrollment fixture and mocked SDK cases.
test("native turn types share the same base tool prefix for each model family", async (t) => {
  for (const model of ["qwen3.8-flash-next", "gpt-6-luna", "claude-haiku-5.5"]) {
    await t.test(model, (subtest) => verifyNativeToolCatalog(subtest, model));
  }
});

test(
  "native SDK entrypoint protects its process before opening the relay",
  { skip: process.platform !== "linux", timeout: 10_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "native-process-"));
    const path = join(directory, "relay");
    const preload = join(directory, "relay.mjs");
    await writeFile(
      preload,
      `import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
const connect = net.createConnection;
net.createConnection = (path, ...args) => {
  if (path === "/run/grogu-copilot-session.sock") {
    process.stderr.write("fixture relay attempted\\n");
    return connect(process.env.FIXTURE_RELAY, ...args);
  }
  return connect(path, ...args);
};
syncBuiltinESMExports();`,
    );
    const sockets = new Set();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.listen(path);
    await once(server, "listening");
    t.after(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
      await rm(directory, { recursive: true, force: true });
    });

    const entry = fileURLToPath(new URL("./copilot-native-session.mjs", import.meta.url));
    const env = { ...process.env, FIXTURE_RELAY: path };
    const start = (args, stdio) => {
      const child = spawn(process.execPath, args, { env, stdio });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
        }
      });
      return child;
    };
    const refused = start(
      ["--no-experimental-ffi", "--import", preload, entry],
      ["ignore", "ignore", "pipe"],
    );
    let diagnostic = "";
    refused.stderr.setEncoding("utf8").on("data", (chunk) => {
      diagnostic += chunk;
    });
    const [exitCode] = await Promise.race([
      once(refused, "close", { signal: t.signal }),
      once(server, "connection", { signal: t.signal }).then(() => {
        assert.fail("Unprotected native worker connected to the relay.");
      }),
    ]);
    assert.equal(exitCode, 1);
    assert.match(diagnostic, /relay was not opened/);
    assert.doesNotMatch(diagnostic, /fixture relay attempted/);
    assert.equal(sockets.size, 0);

    const connected = once(server, "connection", { signal: t.signal });
    const worker = start(["--import", preload, entry], "ignore");
    await Promise.race([
      connected,
      once(worker, "exit", { signal: t.signal }).then(([code, signal]) => {
        throw new Error(`Native worker exited before opening its relay (${code ?? signal}).`);
      }),
    ]);
    const control = start(["-e", "process.stdin.resume()"], ["pipe", "ignore", "ignore"]);
    const inspect = (pid) =>
      execFileSync(
        process.execPath,
        [
          "-e",
          `const { openSync, closeSync } = require("node:fs");
try {
  closeSync(openSync("/proc/" + process.argv[1] + "/environ", "r"));
  process.stdout.write("allowed");
} catch (error) {
  if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
  process.stdout.write("denied");
}`,
          String(pid),
        ],
        { encoding: "utf8" },
      );
    assert.equal(inspect(control.pid), "allowed", "same-UID dumpable control");
    assert.equal(inspect(worker.pid), "denied", "protected native SDK");
    const stat = readFileSync(`/proc/${worker.pid}/stat`, "utf8");
    assert.match(
      stat.slice(stat.lastIndexOf(")") + 2),
      /^[RSDTtIP] /,
      "native worker was still alive after the proc probe",
    );
  },
);

test("native chat opens use one shared session builder", async () => {
  const { parse } = await import("acorn");
  async function sessionCalls(file) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const calls = [];
    function visit(node, enclosing) {
      if (!node || typeof node !== "object") {
        return;
      }
      const owner = node.type === "FunctionDeclaration" ? node.id.name : enclosing;
      if (node.type === "CallExpression") {
        const callee = node.callee;
        const name =
          callee.type === "MemberExpression"
            ? (callee.property.name ?? callee.property.value)
            : callee.name;
        if (
          [
            "createNativeCopilotSession",
            "createSession",
            "resumeSession",
            "runCopilotTurn",
            "withDisposableCopilotSession",
          ].includes(name)
        ) {
          calls.push([owner, name]);
        }
      }
      for (const child of Object.values(node)) {
        visit(child, owner);
      }
    }
    for (const statement of ast.body) {
      const declaration = statement.declaration ?? statement;
      visit(declaration, declaration.id?.name);
    }
    return calls;
  }
  assert.deepEqual(await sessionCalls("./copilot-native-session.mjs"), [
    ["runNativeCopilotSocket", "createNativeCopilotSession"],
  ]);
  assert.deepEqual(await sessionCalls("./copilot-turn.mjs"), [
    ["withDisposableCopilotSession", "createSession"],
    ["runCopilotTurn", "withDisposableCopilotSession"],
    // Primes a second account's caches in a tool-free session. It never serves a chat.
    ["prepareAlternateAccount", "createSession"],
    ["createNativeCopilotSession", "resumeSession"],
    ["createNativeCopilotSession", "createSession"],
  ]);
});

test("server Copilot enrollment primes a fresh worker; only interactive turns receive warm workers", async (t) => {
  const settlementOrder = [];
  const {
    admitSyntheticReply,
    createSharingFixture,
    publishSyntheticReply,
    syntheticHistoryWorker,
  } = await import("../protected/sharing-fixture.test-support.ts");
  const { useTestStorageKey } = await import("../protected/storage-key.test-support.ts");
  const { GatewayScheduler } = await import("../../src/infra/gateway-scheduler.ts");
  const { managedResearchId } = await import("../protected/managed-research.ts");
  const { createResearchTopicsTool } = await import("../plugins/research-topics/index.ts");
  const stateDir = await mkdtemp(join(tmpdir(), "send-path-enrollment-"));
  const scope = new AsyncDisposableStack();
  t.after(() => scope.disposeAsync());
  const cleanup = { after: (callback) => scope.defer(callback) };
  await useTestStorageKey(cleanup, stateDir);
  const fixture = await createSharingFixture(cleanup, undefined, undefined, {
    stateDir,
    maxFileBytes: 64_000,
  });
  const admitted = [];
  const settledWarm = Promise.withResolvers();
  const storagePath = join(stateDir, "agents/protected/agent/openclaw-agent.sqlite");
  const storage = [];
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function (message, ...args) {
    if (message?.type === "open" && message.databasePath === storagePath) {
      storage.push({ worker: this, actor: message.actor, operation: "open" });
    } else if (message?.type === "execute" && message.input instanceof Uint8Array) {
      const { type: operation } = deserialize(message.input);
      if (operation === "protectedUsage.record") {
        settlementOrder.push("feedback");
      }
      storage.push({ worker: this, actor: message.actor, operation });
    } else if (
      message?.input?.database?.path === storagePath &&
      message.input.projection === "creation"
    ) {
      storage.push({ worker: this, operation: "creation snapshot" });
    }
    return post.call(this, message, ...args);
  });
  let firstCommit;
  const backgroundTurns = [];
  fixture.useCanonicalTurns({
    mainJournalWorker: syntheticHistoryWorker,
    models: [
      {
        provider: "github-copilot",
        id: "gpt-6-luna",
        label: "Luna",
        thinking: { levels: ["medium"], default: "medium" },
      },
      {
        provider: "sparky",
        id: "synthetic",
        label: "Synthetic",
        thinking: { levels: ["medium"], default: "medium" },
      },
    ],
    async run(turn) {
      if (turn.automationContextAccess !== undefined) {
        turn.decideNotification?.(false);
        await publishSyntheticReply(turn, "PONG");
        backgroundTurns.push({
          automationId: turn.researchTopics?.observationSource?.automationId,
          warm: turn.nativeWarmBindings !== undefined,
        });
        return;
      }
      const publish = await admitSyntheticReply(turn);
      firstCommit ??= storage.length;
      if (turn.input.requestId === requestId) {
        assert.equal(typeof turn.nativeWarmBindings, "function");
        assert.ok(turn.researchTopics);
        await createResearchTopicsTool(
          { sessionKey: turn.target.sessionKey, assertInvocationCurrent: turn.assertCurrent },
          turn.assertCurrent,
          { member: turn.researchTopics },
        ).execute("seed-scheduled-research", {
          action: "add",
          id: "warm-worker-exclusion",
          title: "Synthetic scheduled topic",
          workState: "ready",
        });
      }
      await turn.delta("PONG");
      await publish("PONG");
    },
    canPrimeNativeChatWarm(_member, _chatId, generation) {
      if (generation && !settlementOrder.includes("warm committed history")) {
        settlementOrder.push("warm committed history");
      }
      return true;
    },
    requestNativeChatWarm(invocation, _binding, model, credential, _trace, provider, journal) {
      invocation.assertCurrent();
      if (journal?.generation) {
        settledWarm.resolve(journal.generation);
      }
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
  assert.equal(firstCommit, undefined, "Enrollment must not send an inference request.");

  const requestId = randomUUID();
  await fixture.ok(
    await fixture.call("owner", "/chat-warm", {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", draftRequestId: requestId },
    }),
    204,
  );
  const warmed = storage.length;
  const send = await fixture.call("owner", "/first-turns", {
    method: "POST",
    body: {
      provider: "sparky",
      model: "synthetic",
      requestId,
      text: "Reply PONG.",
    },
  });
  const stream = await send.text();
  assert.equal(send.status, 200, stream);
  assert.match(stream, /"type":"done"/u);
  assert.ok(firstCommit > warmed, "Send must durably commit the first message.");

  const beforeSend = storage.slice(0, warmed);
  const onSend = storage.slice(warmed, firstCommit);
  const writer = beforeSend.find(({ operation }) => operation === "session.entry.creation.prewarm");
  const reader = beforeSend.find(({ operation }) => operation === "creation snapshot");
  assert.ok(writer && reader, "Warm-up must prepare both sides of the first commit.");
  assert.ok(
    onSend.some(
      (call) =>
        call.operation === "session.entries.replace" &&
        call.worker === writer.worker &&
        call.actor === writer.actor,
    ),
    "First commit must reuse the prepared writer.",
  );
  assert.deepEqual(
    onSend.filter(({ operation }) => operation === "creation snapshot"),
    [reader],
    "First commit must read a fresh snapshot on the prepared reader.",
  );
  assert.ok(
    !onSend.some(
      ({ operation, worker, actor }) =>
        operation === "open" ||
        (operation === "database.prepareWrite" &&
          worker === writer.worker &&
          actor === writer.actor),
    ),
    "First commit must not open or readmit chat storage.",
  );
  assert.ok(
    await settledWarm.promise,
    "The completed turn must warm its committed history without a chat-open or warm request.",
  );
  assert.deepEqual(settlementOrder, ["warm committed history", "feedback"]);

  const { automation } = await fixture.ok(
    await fixture.call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic warm worker exclusion",
        instructions: "Reply PONG.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        thinking: "medium",
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const researchId = managedResearchId(fixture.id("owner"));
  const scheduled = new Map();
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(GatewayScheduler.prototype, "schedule", function (input) {
    if (
      input.id === `protected-automation:${automation.id}` ||
      input.id === `protected-automation:${researchId}`
    ) {
      scheduled.set(input.id, input.run);
      return { cancel() {}, async stop() {} };
    }
    return schedule.call(this, input);
  });
  await fixture.app.startAutomations(() => {});
  const research = await fixture.ok(await fixture.call("owner", "/research"));
  assert.equal(research.automationId, researchId);
  for (const [kind, id, version, enabled] of [
    ["automation", automation.id, automation.version, automation.enabled],
    ["Research", researchId, research.version, research.enabled],
  ]) {
    if (!enabled) {
      await fixture.ok(
        await fixture.call("owner", `/automations/${id}`, {
          method: "PATCH",
          headers: { "if-match": version },
          body: { enabled: true },
        }),
      );
    }
    const run = scheduled.get(`protected-automation:${id}`);
    assert.equal(typeof run, "function", `${kind} must reach the scheduler`);
    await run();
  }
  assert.deepEqual(
    backgroundTurns,
    [
      { automationId: automation.id, warm: false },
      { automationId: researchId, warm: false },
    ],
    "Scheduled automation and Research must both run without admission to a warm worker",
  );
});

// Simulated costs, in milliseconds, of SDK work that belongs to warm-up rather than Send.
const costs = {
  "session.model.switchTo": 13,
  "session.tools.set": 7,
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

async function workerSocket(t, retainedState, timingScratch) {
  const { runNativeCopilotSocket } = await import("./copilot-native-session.mjs");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const connected = once(server, "connection");
  const worker = runNativeCopilotSocket(createConnection(server.address()), {
    retainedState,
    timingScratch,
  });
  const [host] = await connected;
  t.after(() => host.destroy());
  const incoming = host.iterator();
  let buffered = Buffer.alloc(0);
  return {
    worker,
    disconnect: () => host.end(),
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

// The warm worker opens on one fixed model; each Send may select any family.
const warmClaimSends = [
  ["Luna", "gpt-6-luna"],
  ["Haiku 5.5", "claude-haiku-5.5"],
  ["Sparky BYOK", "sparky/fixture"],
].flatMap(([label, selected]) => [false, true].map((reopened) => [reopened, label, selected]));
for (const [reopened, label, selected] of warmClaimSends) {
  test(`a warm-claimed ${reopened ? "reopened" : "new"} chat Send does no SDK preparation (${label})`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "send-path-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const model = "gpt-6-luna";
    const sparky = selected.startsWith("sparky/");
    const [sessionId, turnId, clientTurnId, messageId] = Array.from({ length: 4 }, randomUUID);
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    const work = [];
    let phase = "warm";
    let mcpReady = false;
    let committed = false;
    let dispatchedAt;
    let appliedSettings;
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
            return { list: [model, "claude-haiku-5.5", "sparky/fixture"].map((id) => ({ id })) };
          case "session.mcp.list":
            return { servers: [{ name: "github-mcp-server", status: "connected" }] };
          case "session.tools.getCurrentMetadata":
            return {
              tools: [
                {
                  name: "web_search",
                  mcpServerName: "github-mcp-server",
                  mcpToolName: "web_search",
                  deferLoading: false,
                },
              ],
            };
          case "session.model.switchTo":
            appliedSettings = params;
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
    for (const method of ["createSession", "resumeSession"]) {
      t.mock.method(CopilotClient.prototype, method, async (...args) => {
        record(`client.${method}`);
        const config = args.at(-1);
        assert.equal(config.github.capi.enabled, true);
        assert.ok(
          config.inference.models.some(
            ({ id, provider }) => id === "fixture" && provider === "sparky",
          ),
        );
        return session;
      });
    }

    const { send, receive, worker, disconnect } = await workerSocket(
      t,
      { directory, resume: reopened, journal: true },
      reopened ? directory : undefined,
    );
    let opened = false;
    try {
      send({
        type: "open",
        sessionId,
        model,
        github: { kind: "member-oauth", token: "gho_syntheticfixture" },
        sparky: { model: "fixture" },
        prepareSdk: true,
      });
      const ready = await receive();
      opened = ready.type === "ready";
      assert.equal(ready.type, "ready");
      assert.equal(ready.prepareSdk, true);
      for (const name of warmPreparation) {
        assert.ok(
          work.some(({ phase: at, name: method }) => at === "warm" && method === name),
          `${name} must finish before warm readiness.`,
        );
      }

      phase = "send";
      const sentAt = clock;
      send({
        type: "turn",
        turnId,
        clientTurnId,
        ...(!reopened && { commitFirstMessage: true }),
        model: selected,
        reasoningEffort: "high",
        ...(sparky ? { contextSize: 256_000 } : { contextTier: "long_context" }),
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
      let timing;
      while (frame.type !== "complete") {
        assert.notEqual(frame.type, "requestFailed", JSON.stringify(frame));
        if (frame.type === "sdkTiming") {
          timing = frame.report;
        }
        frame = await receive();
      }
      assert.equal(frame.text, "PONG");
      if (reopened) {
        assert.partialDeepStrictEqual(timing, {
          modelSettingsMs: 13,
          toolBindingMs: 7,
        });
      }
      assert.deepEqual(appliedSettings, {
        sessionId,
        modelId: selected,
        reasoningEffort: "high",
        ...(sparky
          ? { modelCapabilities: { limits: { max_context_window_tokens: 256_000 } } }
          : { contextTier: "long_context" }),
      });

      const onSend = work.filter((item) => item.phase === "send").map(({ name }) => name);
      assert.deepEqual(
        onSend.filter((name) => !sendMethods.has(name)),
        [],
        "Warm Send did GitHub MCP auth, catalog loading or SDK session creation.",
      );
      assert.equal(
        onSend.filter((name) => name === "session.tools.set").length,
        1,
        "Send binds the turn's host tools exactly once.",
      );
      assert.ok(dispatchedAt !== undefined, "Send never dispatched inference.");
      assert.ok(
        dispatchedAt - sentAt <= sendToDispatchBudgetMs,
        `Send→dispatch took ${dispatchedAt - sentAt} simulated ms (budget ${sendToDispatchBudgetMs}).`,
      );
    } finally {
      if (opened) {
        send({ type: "close" });
        await worker;
      } else {
        disconnect();
        // A failed open has no SDK journal to seal; keep the admission failure.
        await Promise.allSettled([worker]);
      }
    }
  });
}

async function verifyNativeToolCatalog(t, model) {
  const [
    { buildProtectedTurnToolNames },
    { createProtectedAgentCatalog },
    automations,
    { automationRunTools },
    { protectedOpenClawConfig },
    { projectNativeToolDefinitions },
    { toolOutcomeMapping },
    { finalizeAgentTools },
    { createTestPluginApi },
    { createSessionsListTool },
    { createSessionsHistoryTool },
    { createSessionsSearchTool },
    { createSessionsSendTool },
    { createInstalledSkillTools },
    { prepareInstalledSkillCatalog },
    { createMemberMemoryTool },
    { MAIN_CONNECTOR_PLUGIN_ID, MAIN_CONNECTOR_TOOL_NAMES },
    { ATTACHMENT_PLUGIN_ID, ATTACHMENT_TOOL_NAME },
    { ALCOVE_FILES_PLUGIN_ID },
    { captureEnv },
  ] = await Promise.all([
    import("../protected/turn-runner-context.ts"),
    import("../protected/agents.ts"),
    import("../protected/automations-chat/contract.ts"),
    import("../protected/automation-run-tools.ts"),
    import("../protected/settings.ts"),
    import("../protected/native-protected-turn.ts"),
    import("../protected/tool-outcomes.ts"),
    import("../../src/agents/agent-tools.finalize.ts"),
    import("../../src/plugin-sdk/plugin-test-api.ts"),
    import("../../src/agents/tools/sessions-list-tool.ts"),
    import("../../src/agents/tools/sessions-history-tool.ts"),
    import("../../src/agents/tools/sessions-search-tool.ts"),
    import("../../src/agents/tools/sessions-send-tool.ts"),
    import("../../src/agents/tools/installed-skill-tools.ts"),
    import("../../src/agents/installed-skill-runtime.ts"),
    import("../../extensions/memory-core/src/member-memory-tools.ts"),
    import("../protected/main-connector-tools/contract.ts"),
    import("../protected/attachment-tools/contract.ts"),
    import("../protected/files/contract.ts"),
    import("../../src/test-utils/env.ts"),
  ]);
  const stateDir = await mkdtemp(join(tmpdir(), "protected-tool-catalog-"));
  const checkout = process.cwd();
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(async () => {
    process.chdir(checkout);
    env.restore();
    await rm(stateDir, { recursive: true, force: true });
  });
  const config = protectedOpenClawConfig(
    stateDir,
    fileURLToPath(new URL("../..", import.meta.url)),
    true,
  );
  const factories = [];
  for (const { default: plugin } of await Promise.all([
    import("../protected/automations-chat/index.ts"),
    import("../protected/files/index.ts"),
    import("../protected/attachment-tools/index.ts"),
    import("../protected/main-connector-tools/index.ts"),
    import("../plugins/research-topics/index.ts"),
  ])) {
    plugin.register(
      createTestPluginApi({
        id: plugin.id,
        config,
        pluginConfig: config.plugins.entries[plugin.id]?.config,
        registerTool(factory) {
          assert.equal(factory.contextVersion, 2);
          factories.push(factory.create);
        },
      }),
    );
  }
  const noop = () => {};
  const unexpected = () => assert.fail("The fake provider must not call this tool.");
  const researchTopics = {
    ledger: { storageMode: "member", run: unexpected, close: noop },
    assertCurrent: noop,
    withMutationAdmission: unexpected,
  };
  const agent = createProtectedAgentCatalog().resolveStoredAgent().native;
  const workerOwned = new Set(["exec", "bash", "web_search", "web_fetch"]);
  const unmapped = (names) => [...names].filter((name) => toolOutcomeMapping(name) === undefined);
  for (const name of ["gpt-6", "claude-haiku-5.5", "sparky/qwen3.8-flash-next"]) {
    assert.deepEqual(unmapped(nativeBaseToolNames(name)), [], `${name} lacks outcome mappings`);
  }
  const workspaceDir = join(stateDir, "workspace");
  await mkdir(workspaceDir);
  // The embedded SDK stores the eager MCP catalog under its base directory.
  process.chdir(workspaceDir);
  const coreTools = [
    createSessionsListTool(),
    createSessionsHistoryTool(),
    createSessionsSearchTool(),
    createSessionsSendTool(),
    ...createInstalledSkillTools(
      prepareInstalledSkillCatalog({
        snapshot: agent.skillsSnapshot,
        workspaceDir,
        assertCurrent: noop,
      }),
    ),
  ];
  const expectedNotes = "Last processed item 17.";
  let commonOffer;
  let personalOffer;
  const answer = (delta, finish_reason) =>
    `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  for (const [kind, id, automationContextAccess] of [
    ["chat", "chat", undefined],
    ["Main", "main", undefined],
    ["side chat", "side", undefined],
    ["member automation", "member-automation", "member"],
    ["Research", "research", "member"],
    ["isolated automation", "isolated-automation", "isolated"],
  ]) {
    await t.test(kind, async (subtest) => {
      const isolated = automationContextAccess === "isolated";
      let notes;
      const controls =
        automationContextAccess &&
        automationRunTools(
          {
            automationState: {
              canEditHowToCheck: false,
              save: (value) => {
                notes = value.notes;
                return true;
              },
            },
            proposeNextCheck: unexpected,
            decideNotification: unexpected,
            completeAutomation: unexpected,
          },
          noop,
        );
      const connectors = {
        names: MAIN_CONNECTOR_TOOL_NAMES,
        read: unexpected,
        assertReleaseCurrent: noop,
        bindTopicReads: automationContextAccess === "member",
      };
      const names = buildProtectedTurnToolNames(
        {
          id,
          automationContextAccess,
          researchTopics,
          nativeConnectors: connectors,
        },
        agent,
        {
          automation: controls?.names ?? automations.AUTOMATIONS_CHAT_TOOL_NAMES,
          attachments: [ATTACHMENT_TOOL_NAME],
          memory: true,
        },
      );
      for (const required of [
        "web_search",
        "web_fetch",
        "file",
        ...(!isolated ? ["research_topics", ...connectors.names] : []),
        ...(controls ? ["automation_state", "next_check", "notification_decision"] : []),
      ]) {
        assert.ok(names.includes(required), `${kind} lacks ${required}`);
      }
      const admitted = names.filter((name) => !workerOwned.has(name));
      const context = {
        agentId: "protected",
        sessionKey: `agent:protected:${id}`,
        sessionId: randomUUID(),
        assertInvocationCurrent: noop,
        toolRuntimeBindings: {
          [automations.AUTOMATIONS_CHAT_PLUGIN_ID]: controls?.bindings ?? {
            chat: {
              list: unexpected,
              read: unexpected,
              proposeCreate: unexpected,
              proposePatch: unexpected,
            },
            proposalModelIds: [model],
          },
          [ALCOVE_FILES_PLUGIN_ID]: { execute: unexpected },
          [ATTACHMENT_PLUGIN_ID]: { read: unexpected },
          ...(!isolated && {
            "research-topics": { ...researchTopics, ...(controls && { producer: true }) },
            [MAIN_CONNECTOR_PLUGIN_ID]: connectors,
          }),
        },
      };
      const memoryTools = isolated
        ? []
        : ["memory_search", "memory_get", "memory_store"].map((name) =>
            createMemberMemoryTool({
              name,
              context,
              options: {
                config,
                agentId: context.agentId,
                memoryAudience: { kind: "member-private" },
              },
            }),
          );
      const candidates = [
        ...coreTools,
        ...memoryTools,
        ...factories.flatMap((create) => create(context) ?? []),
      ];
      // The production host finalizes bound tools before serializing them for the worker.
      const tools = finalizeAgentTools({
        tools: candidates.filter((tool) => tool && admitted.includes(tool.name)),
        hookContext: { ...context, config, cwd: workspaceDir },
      });
      const definitions = projectNativeToolDefinitions(tools);
      assert.deepEqual(definitions.map(({ name }) => name).toSorted(), admitted.toSorted());
      const directory = join(stateDir, randomUUID());
      await mkdir(directory);
      const { send, receive, worker } = await workerSocket(subtest, {
        directory,
        resume: false,
        journal: true,
      });
      send({
        type: "open",
        sessionId: randomUUID(),
        model: `sparky/${model}`,
        github: null,
        sparky: { model },
      });
      assert.equal((await receive()).type, "ready");
      const turnId = randomUUID();
      send({
        type: "turn",
        model: `sparky/${model}`,
        turnId,
        clientTurnId: randomUUID(),
        prompt: "Answer briefly.",
        tools: definitions,
      });
      const calls = controls ? [{ notes: expectedNotes }] : [];
      const results = [];
      let request = 0;
      const chunks = [];
      for (let frame; (frame = await receive()).type !== "complete";) {
        assert.ok(!["error", "requestFailed"].includes(frame.type), JSON.stringify(frame));
        if (frame.type === "tool") {
          assert.equal(frame.name, "automation_state");
          assert.deepEqual(frame.arguments, calls[results.length]);
          const output = await tools
            .find(({ name }) => name === frame.name)
            .execute(frame.callId, frame.arguments);
          results.push(output.details);
          send({
            type: "toolResult",
            turnId,
            callId: frame.callId,
            text: JSON.stringify(output.details),
          });
        } else if (frame.type === "sparkyRequest") {
          chunks.push(Buffer.from(frame.data, "base64"));
          if (!frame.last) {
            continue;
          }
          const body = JSON.parse(Buffer.concat(chunks.splice(0)));
          const providerTools = body.tools.map((tool) => tool.function ?? tool.custom);
          const offered = new Set(providerTools.map(({ name }) => name));
          assert.deepEqual(
            unmapped(new Set([...offered, ...admitted])),
            [],
            `${kind} lacks outcome mappings`,
          );
          const firstExtra = controls
            ? providerTools.findIndex(({ name }) => controls.names.includes(name))
            : providerTools.length;
          assert.ok(firstExtra > 0, `${kind} has an invalid base offer`);
          if (id === "chat") {
            const firstPersonal = providerTools.findIndex(({ name }) => name === "sessions_search");
            assert.ok(firstPersonal > 0 && firstPersonal < firstExtra);
            commonOffer = providerTools.slice(0, firstPersonal);
            personalOffer = providerTools;
          }
          if (controls) {
            const expectedPrefix = isolated
              ? commonOffer
              : personalOffer.filter(
                  ({ name }) => !automations.AUTOMATIONS_CHAT_TOOL_NAMES.includes(name),
                );
            assert.deepEqual(providerTools.slice(0, firstExtra), expectedPrefix);
            for (const name of automations.AUTOMATIONS_CHAT_TOOL_NAMES) {
              assert.ok(!offered.has(name), `${kind} exposes the chat tool ${name}`);
            }
          } else if (id !== "chat") {
            assert.deepEqual(providerTools, personalOffer);
          }
          for (const name of ["bash", "web_fetch"]) {
            assert.ok(offered.has(name), `${kind} lacks ${name}`);
          }
          assert.deepEqual(
            [...offered].filter((name) => /^(?:script_|temporary_file_)/u.test(name)),
            [],
            `${kind} exposes retired script tools`,
          );
          assert.deepEqual(
            admitted.filter((name) => !offered.has(name)),
            [],
            "Missing provider tools",
          );
          if (isolated) {
            assert.ok(!offered.has("research_topics"));
            assert.ok(connectors.names.every((name) => !offered.has(name)));
          }
          if (id === "chat") {
            const description = (name) =>
              providerTools.find((tool) => tool.name === name)?.description ?? "";
            assert.ok(offered.has("sessions_search"));
            assert.match(
              description("memory_search"),
              /If neither has the fact, try sessions_search/u,
            );
            assert.match(
              description("memory_store"),
              /when the member states a durable fact or lasting preference that will help in future chats/u,
            );
          }
          const args = calls[request++];
          const reply = args
            ? answer(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `marker_${request}`,
                      type: "function",
                      function: { name: "automation_state", arguments: JSON.stringify(args) },
                    },
                  ],
                },
                null,
              ) + answer({}, "tool_calls")
            : answer({ role: "assistant", content: "Done." }, null) + answer({}, "stop");
          const response = { type: "sparkyResponse", turnId, requestId: frame.requestId };
          send({ ...response, phase: "status", status: 200, contentType: "text/event-stream" });
          send({
            ...response,
            phase: "data",
            data: Buffer.from(`${reply}data: [DONE]\n\n`).toString("base64"),
          });
          send({ ...response, phase: "end" });
        }
      }
      assert.equal(request, calls.length + 1);
      if (controls) {
        assert.deepEqual(results, [{ status: "staged" }]);
        assert.equal(notes, expectedNotes);
      }
      send({ type: "close" });
      await worker;
    });
  }
}
