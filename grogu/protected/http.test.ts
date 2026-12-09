import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, rm, symlink, watch, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as connectSocket } from "node:net";
import path from "node:path";
import { after, before as beforeTests, describe, mock, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import {
  ProtectedAgentCatalogSchema,
  ProtectedAgentCatalogV1Schema,
  ProtectedAutomationCatalogSchema,
  ProtectedAutomationCatalogV1Schema,
  ProtectedAutomationDeletePreviewSchema,
  ProtectedAutomationDraftValidationSchema,
  ProtectedAutomationListResponseSchema,
  ProtectedAutomationResponseSchema,
  ProtectedChatSchema,
  ProtectedCreateSideChatResponseSchema,
  ProtectedChatResponseSchema,
  ProtectedMeSchema,
  ProtectedMemberArtifactsSchema,
  type ProtectedMemberArtifact,
  type ProtectedAutomationDraft,
  ProtectedMemoryListResponseSchema,
  ProtectedMemoryReadResponseSchema,
  ProtectedOwnerAutomationInventoryResponseSchema,
  type ProtectedOwnerAutomationInventoryItem,
  PROTECTED_OWNER_AUTOMATION_INVENTORY_CAPABILITY,
  type ProtectedModel,
  type ProtectedMessage,
  type ProtectedPeople,
  type ProtectedTurnEvent,
  type ProtectedTurnRequest,
  ProtectedTurnEventSchema,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { ProtectedAutomationLifecycleListResponseSchema } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import { FailoverError } from "../../src/agents/failover/error.js";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root, walkDirectory } from "../../src/infra/fs-safe.js";
import { bindGithubCopilotToken } from "../../src/plugin-sdk/github-copilot-domain.js";
import {
  getCanonicalUserPreferences,
  setCanonicalUserPreferences,
} from "../../src/state/user-preferences.js";
import {
  ensureCanonicalUserProfileForVerifiedIdentity,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileDisplayName,
} from "../../src/state/user-profile-writes.js";
import {
  createStorageValueEncryption,
  isStorageValueEncrypted,
} from "../../src/storage/encryption.js";
import { addProtectedSubject, migrateProtectedSubjects } from "./admission-store.js";
import {
  createProtectedAgentCatalog,
  protectedResearchAgent,
  type ProtectedAgentExtension,
} from "./agents.js";
import { bindProtectedAutomationJobWithAdmission } from "./automation-binding.test-support.js";
import { listProtectedAutomationLifecycleRuns } from "./automation-lifecycle-store.js";
import { createProtectedChats } from "./chats.js";
import { ProtectedError, publicError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import type { ProtectedIdentityVerifier } from "./identity.js";
import { createProtectedMemberMemory } from "./member-memory.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import type { MemberWorkerControl, MemberWorkerRequest } from "./member-worker-contract.js";
import { createProtectedMemoryReview } from "./memory-review.js";
import { withThinking } from "./models.js";
import { createNativeProtectedTurns } from "./native-turn-runner.js";
import { createProviderRelay } from "./provider-relay.js";
import { SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";
import { closeProtectedServer } from "./server-close.js";
import { createProtectedServer } from "./server.js";
import { protectedOpenClawConfig } from "./settings.js";
import {
  admitSyntheticReply,
  connectSyntheticCopilot,
  publishSyntheticReply,
  syntheticHistoryWorker,
  syntheticSparkyJournalWorker,
} from "./sharing-fixture.test-support.js";
import { travelFixtureAgent } from "./specialist-agent.test-support.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";
import { createProtectedStaticClient } from "./static-client.js";

// The runtime caches the imported object. Keep it stable and scope the sender spy to each test.
const webPushRuntime = {
  generateVAPIDKeys: () => ({ publicKey: "synthetic-public", privateKey: "synthetic-private" }),
  setVapidDetails() {},
  async sendNotification(
    ..._args: Parameters<typeof import("web-push").sendNotification>
  ): Promise<{ statusCode: number }> {
    throw new Error("Web Push is not configured for this test.");
  },
};
const webPushModule = mock.module("web-push", { exports: { default: webPushRuntime } });
after(() => webPushModule.restore());

function mergeRequestHeaders(defaults: HeadersInit, overrides?: HeadersInit): Headers {
  const headers = new Headers(defaults);
  new Headers(overrides).forEach((value, name) => headers.set(name, value));
  return headers;
}

async function storedFilePaths(directory: string): Promise<string[]> {
  const { entries, failedDirs, truncated } = await walkDirectory(directory, {
    symlinks: "skip",
    include: (entry) => entry.kind === "file",
  });
  assert.deepEqual(failedDirs, [], "could not read all fixture directories");
  assert.equal(truncated, false, "incomplete fixture scan");
  return entries.map((entry) => entry.path);
}

void test("the plaintext scan reads nested fixture files but not linked directories", async (t) => {
  const fixture = path.join(sqliteEncryptionStateDir, `scan-${randomUUID()}`);
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const state = path.join(fixture, "state");
  const nested = path.join(state, "nested", ".note");
  const external = path.join(fixture, "external");
  await mkdir(path.dirname(nested), { recursive: true });
  await mkdir(external);
  await writeFile(nested, "stored");
  await writeFile(path.join(external, "outside"), "not stored");
  await symlink(external, path.join(state, "capture"), "dir");
  assert.deepEqual(await storedFilePaths(state), [nested]);
});

const scriptHttpCleanup: Array<() => Promise<void>> = [];
let scriptHttpFixture: ReturnType<typeof createScriptHttpFixture> | undefined;

function getScriptHttpFixture() {
  return (scriptHttpFixture ??= createScriptHttpFixture((cleanup) => {
    scriptHttpCleanup.push(cleanup);
  }));
}

async function createScriptHttpFixture(registerCleanup: (cleanup: () => Promise<void>) => void) {
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  assert.ok(stateDir);
  const stateOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(stateOwner);
  registerCleanup(async () => stateOwner.release());
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "script-users");
  const workspaceDir = path.join(stateDir, "script-workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await Promise.all(
    [usersDir, workspaceDir, agentDir].map((directory) =>
      mkdir(directory, { recursive: true, mode: 0o700 }),
    ),
  );
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    tools?: Array<{ function: { name: string } }>;
  }> = [];
  const scriptOutput = '<script>alert("inert")</script>\n';
  const scriptFileBytes = Buffer.from([0, 255, 0x89, 0x50, 0x4e, 0x47, 13, 10]);
  let busyRefusals = 0;
  const provider = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      const messages = body.messages as Array<{ role: string; content?: unknown }>;
      const userIndex = messages.findLastIndex((message) => message.role === "user");
      const currentMessages = messages.slice(userIndex);
      if (busyRefusals > 0) {
        busyRefusals--;
        response.writeHead(429, { "content-type": "application/json", "retry-after-ms": "1" });
        response.end(JSON.stringify({ error: { message: "Concurrency limit reached" } }));
        return;
      }
      const script = JSON.stringify(currentMessages[0]?.content).includes(
        "Prove temporary script delivery",
      );
      const toolResults = currentMessages.filter((message) => message.role === "tool");
      if (
        toolResults.length > 0 &&
        JSON.stringify(currentMessages[0]?.content).includes("Fail after completing")
      ) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Synthetic provider failure." } }));
        return;
      }
      const completable = body.tools?.some(
        (tool: { function: { name: string } }) => tool.function.name === "automation_complete",
      );
      const steps = [
        { name: "temporary_file_write", input: { path: "proof.py", text: "print(6 * 7)" } },
        { name: "script_execute", input: { language: "python", path: "proof.py" } },
        { name: "script_status", input: {} },
        { name: "script_output", input: {} },
        {
          name: "script_publish",
          input: {
            path: "requested.bin",
            filename: "requested-script.bin",
            attachToChat: true,
          },
        },
      ];
      const step = script ? steps[toolResults.length] : undefined;
      // The schema rejects a model-chosen target; the host binds the running automation.
      const complete = (id: string, input: object) => ({ id, name: "automation_complete", input });
      const completionCalls = [
        complete("completeforeign", { reason: "Foreign.", automationId: "other" }),
        complete("completefirst", {
          reason: "Synthetic booking confirmation and notify:true decision.",
        }),
        complete("completerepeat", { reason: "Repeated evidence." }),
        { id: "completenotify", name: "notification_decision", input: { notify: false } },
      ];
      const toolCalls = script
        ? step
          ? [{ id: `script-${step.name}`, name: step.name, input: step.input }]
          : []
        : toolResults.length > 0
          ? []
          : completable
            ? completionCalls
            : [
                {
                  id: "script-exposure-write",
                  name: "temporary_file_write",
                  input: { path: "proof.py", text: "print(42)" },
                },
                {
                  id: "script-exposure-notification",
                  name: "notification_decision",
                  input: { notify: false },
                },
              ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({
          id: "synthetic-script-exposure",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [
            {
              index: 0,
              delta: toolCalls.length
                ? {
                    role: "assistant",
                    tool_calls: toolCalls.map((tool, index) => ({
                      index,
                      id: tool.id,
                      type: "function",
                      function: {
                        name: tool.name,
                        arguments: JSON.stringify(tool.input),
                      },
                    })),
                  }
                : {
                    role: "assistant",
                    content: script
                      ? "Synthetic answer."
                      : completable
                        ? "Private run note.\n[[GROGU_NOTIFICATION]]\n🌤️ A spot opened for the Seattle class.\n\n[Seattle class availability](https://example.test/classes/seattle)\n[[/GROGU_NOTIFICATION]]"
                        : "Temporary file staged.",
                  },
              finish_reason: null,
            },
          ],
        })}\n\ndata: ${JSON.stringify({
          id: "synthetic-script-exposure",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [
            { index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" },
          ],
        })}\n\ndata: [DONE]\n\n`,
      );
    })().catch(() => response.destroy());
  });
  const providerOrigin = await listen(provider);
  registerCleanup(() => close(provider));
  const serviceConfig = protectedOpenClawConfig(
    stateDir,
    fileURLToPath(new URL("../..", import.meta.url)),
  );
  const config: OpenClawConfig = {
    ...serviceConfig,
    agents: {
      ...serviceConfig.agents,
      entries: { protected: { workspace: workspaceDir, agentDir } },
    },
    models: {
      mode: "replace",
      providers: {
        sparky: {
          baseUrl: `${providerOrigin}/v1`,
          api: "openai-completions",
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "synthetic",
              name: "Synthetic",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_000,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
  };
  await prepareProtectedSharedState(stateDir, stateOwner.assertCurrent);
  const issuer = "https://script-automation.example";
  await addProtectedSubject(stateDir, { issuer, subject: "script-member" });
  const workerCalls: MemberWorkerRequest[] = [];
  const scripts = createProtectedScriptBroker({
    enabled: true,
    onCleanupError: (error) => assert.fail(String(error)),
    control: {
      async exchange(request, assertCurrent) {
        assertCurrent();
        workerCalls.push(request);
        let fields: object;
        switch (request.op) {
          case "readiness":
            fields = { ready: true };
            break;
          case "workspace.open":
            fields = { opened: true };
            break;
          case "workspace.write":
            fields = { nextOffset: request.totalBytes, complete: true };
            break;
          case "workspace.execute":
            fields = { accepted: true };
            break;
          case "workspace.status":
            fields = {
              state: "exited",
              settled: true,
              executionSettled: true,
              workspaceClosed: false,
              exitCode: 0,
              textBytes: Buffer.byteLength(scriptOutput),
              textTruncated: false,
            };
            break;
          case "workspace.output":
            fields = {
              data: Buffer.from(scriptOutput).toString("base64"),
              eof: true,
              totalBytes: Buffer.byteLength(scriptOutput),
            };
            break;
          case "workspace.read": {
            assert.equal(request.path, "requested.bin");
            const end = Math.min(scriptFileBytes.length, request.offset + request.limit);
            fields = {
              data: scriptFileBytes.subarray(request.offset, end).toString("base64"),
              eof: end === scriptFileBytes.length,
              totalBytes: scriptFileBytes.length,
            };
            break;
          }
          case "network.exchange":
            fields = { messages: [] };
            break;
          case "workspace.close":
            fields = { closing: true, settled: true };
            break;
          default:
            assert.fail("Unexpected script fixture control operation.");
        }
        assertCurrent();
        return {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
          ...("jobId" in request ? { jobId: request.jobId } : {}),
          ...(request.op === "network.exchange"
            ? { channelId: request.channelId, networkVersion: request.networkVersion }
            : {}),
          ...fields,
        };
      },
    },
  });
  await scripts.start();
  registerCleanup(() => scripts.shutdown());
  const { publishConfiguredModelRuntimeSnapshots } =
    await import("../../src/gateway/server-startup-model-runtime.js");
  await publishConfiguredModelRuntimeSnapshots({ cfg: config, workspaceDir });
  const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");
  const sharedTurnRuntime = createProtectedSharedTurnRuntime({ config, workspaceDir, agentDir }, [
    { provider: "sparky" },
  ]);
  await sharedTurnRuntime.warm("protected");
  const turns = createNativeProtectedTurns({
    config,
    workspaceDir,
    agentDir,
    models: [withThinking({ provider: "sparky", id: "synthetic", label: "Synthetic" })],
    resolveSparkyKey: async () => "synthetic-script-key",
    sharedTurnRuntime,
    scripts: {
      ...scripts,
      ...syntheticSparkyJournalWorker(`${providerOrigin}/v1`, "synthetic-script-key"),
    },
  });
  const completed = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const origin = "https://client.example";
  const expiresAt = Date.now() + 3_600_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: issuer,
    ownerSubject: "script-member",
    agentExtensions: [travelFixtureAgent],
    stateDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    assertStorageHostCurrent: stateOwner.assertCurrent,
    directory: { issuer, allowedSubjects: ["script-member"] },
    verifyIdentity: async () => ({
      issuer,
      subject: "script-member",
      kind: "human",
      sessionId: "synthetic-script-member",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    turns: {
      ...turns,
      async run(turn) {
        if (turn.automationContextAccess === undefined) {
          return turns.run(turn);
        }
        const completion = completed.get(turn.automationContextAccess ?? "");
        assert.ok(completion, "Only server-admitted automation runs enter this fixture.");
        try {
          await turns.run(turn);
          completion.resolve();
        } catch (error) {
          completion.reject(error);
          throw error;
        }
      },
    },
  });
  const recovered = await app.recoverTransient(stateOwner.assertCurrent);
  assert.deepEqual(recovered, { deleted: 0, skipped: 0 });
  const server = createProtectedServer(origin, app.fetch);
  const url = await listen(server);
  registerCleanup(async () => {
    await closeProtectedServer(server, app, stateDir);
  });
  const capabilities = "automation-runs-v1,automation-results-v1,automations-context-v1";
  const call = (route: string, init?: RequestInit) =>
    fetch(`${url}/api/protected/v1${route}`, {
      ...init,
      headers: {
        origin,
        "content-type": "application/json",
        "x-alcove-capabilities": capabilities,
        ...init?.headers,
      },
    });
  const me = await call("/me");
  assert.equal(me.status, 200);
  const { user } = await me.json();
  await connectSyntheticCopilot(stateDir, user.id);
  await app.initializeStorageMeasurement();
  return {
    app,
    call,
    completed,
    requests,
    refuseSparkyRequests(count: number) {
      busyRefusals = count;
    },
    workerCalls,
    user,
    scriptOutput,
    scriptFileBytes,
  };
}

void describe("script-backed SDK journal HTTP", () => {
  let ordinaryScriptProof: ReturnType<typeof proveOrdinaryScriptOutput> | undefined;
  beforeTests(getScriptHttpFixture);
  after(async () => {
    for (const cleanup of scriptHttpCleanup.toReversed()) {
      await cleanup();
    }
  });

  void test("Main reports an unavailable Sparky after the native worker rejects its request", async (t) => {
    const { call, requests, refuseSparkyRequests, user } = await getScriptHttpFixture();
    const headers = {
      "x-grogu-profile": user.id,
      "x-alcove-capabilities": "automation-conversations-v1",
    };
    const main = await call("/conversations/main", { headers, signal: t.signal });
    assert.equal(main.status, 200, await main.clone().text());
    const { chatId } = await main.json();
    const requestStart = requests.length;
    refuseSparkyRequests(1);
    const turn = await call(`/chats/${chatId}/turns`, {
      method: "POST",
      headers,
      signal: t.signal,
      body: '{"provider":"sparky","text":"Check the protected Sparky busy limit"}',
    });
    assert.equal(turn.status, 200);
    const stream = await turn.text();
    assert.equal(requests.length - requestStart, 1, stream);
    assert.match(
      stream,
      /"code":"provider_unavailable","message":"Sparky is unavailable\. Try again or choose another model\."/,
    );
    assert.doesNotMatch(stream, /"type":"(?:done|delta|reasoning|activity)"/);
  });

  function getOrdinaryScriptProof() {
    return (ordinaryScriptProof ??= proveOrdinaryScriptOutput());
  }

  async function proveOrdinaryScriptOutput() {
    const { call, requests, workerCalls, user, scriptOutput, scriptFileBytes } =
      await getScriptHttpFixture();
    const created = await call("/chats", { method: "POST", body: "{}" });
    assert.equal(created.status, 200, await created.clone().text());
    const { chat } = await created.json();
    const selectedTravel = await call(`/chats/${chat.id}/agent`, {
      method: "PATCH",
      headers: { "if-match": chat.version },
      body: '{"selectedAgentId":"travel"}',
    });
    assert.equal(selectedTravel.status, 200, await selectedTravel.clone().text());
    const scriptRequestStart = requests.length;
    let scriptLog: string | undefined;
    const info = console.info;
    console.info = (...args) => {
      if (args[0] === "[protected-turn-timing]" && typeof args[1] === "string") {
        scriptLog = args[1];
      }
      info(...args);
    };
    let scriptStream: string;
    try {
      const scriptRun = await call(`/chats/${chat.id}/turns`, {
        method: "POST",
        headers: {
          "x-grogu-profile": user.id,
          "x-alcove-capabilities": "member-scripts-v1,files-v1",
        },
        body: '{"provider":"sparky","text":"Prove temporary script delivery and save the requested binary output"}',
      });
      assert.equal(scriptRun.status, 200, scriptRun.status === 200 ? "" : await scriptRun.text());
      scriptStream = await scriptRun.text();
    } finally {
      console.info = info;
    }
    assert.ok(scriptLog);
    const { sparkyRequestTools } = JSON.parse(scriptLog);
    assert.ok(sparkyRequestTools?.requests[0]?.includes("script_execute"));
    assert.doesNotMatch(scriptLog, /calc\.py|print\(6 \* 7\)|<script>|requested binary output/u);
    const scriptEvents = scriptStream
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    await captureScriptFixture("ordinary-script-attempt", {
      stream: scriptEvents.filter((event) => event.type !== "reasoning"),
    });
    assert.ok(scriptEvents.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
    const outputEvent = scriptEvents.find(
      (event) => event.type === "activity" && event.script?.kind === "output",
    );
    assert.ok(outputEvent?.type === "activity", JSON.stringify(scriptEvents));
    assert.deepEqual(outputEvent.script, {
      kind: "output",
      text: scriptOutput,
      offset: 0,
      totalBytes: Buffer.byteLength(scriptOutput),
    });
    assert.equal(scriptEvents.at(-1)?.type, "done");
    const published = scriptEvents.find((event) => event.type === "file");
    assert.ok(published?.type === "file", "The script file must use canonical file presentation.");
    const download = await call(`/artifacts/${published.file.id}/download`, {
      headers: {
        "x-grogu-profile": user.id,
        "x-alcove-capabilities": "files-v1",
        "if-match": published.file.version,
      },
    });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), scriptFileBytes);
    const scriptRequest = requests[scriptRequestStart];
    const toolNames = scriptRequest?.tools?.map((tool) => tool.function.name);
    assert.ok(toolNames?.includes("script_execute"));
    assert.ok(toolNames);
    assert.ok(!toolNames.includes("web_search"));
    assert.match(
      JSON.stringify(scriptRequest?.messages),
      /VM with no network interface or host shares/u,
    );
    const stagedScript = workerCalls.find((request) => request.op === "workspace.write");
    assert.ok(stagedScript?.op === "workspace.write");
    assert.equal(Buffer.from(stagedScript.data, "base64").toString(), "print(6 * 7)");
    const savedScript = await call(`/chats/${chat.id}`, {
      headers: { "x-alcove-capabilities": "member-scripts-v1,files-v1" },
    });
    const savedScriptChat = (await savedScript.json()).chat;
    assert.equal(Value.Check(ProtectedChatSchema, savedScriptChat), true);
    assert.ok(
      savedScriptChat.messages.some((message: ProtectedMessage) =>
        message.files?.some((file) => file.id === published.file.id),
      ),
    );
    assert.ok(
      savedScriptChat.messages.some((message: ProtectedMessage) =>
        message.activity?.some(
          (item) => item.script?.kind === "output" && item.script.text === scriptOutput,
        ),
      ),
    );
    const legacyScriptChat = (
      await (
        await call(`/chats/${chat.id}`, {
          headers: { "x-alcove-capabilities": "chat-attachments-v1" },
        })
      ).json()
    ).chat;
    assert.ok(
      legacyScriptChat.messages.every(
        (message: ProtectedMessage) =>
          message.activity?.every((item) => item.script === undefined) ?? true,
      ),
    );
    await captureScriptFixture("stream-history", {
      stream: scriptEvents.filter((event) => event.type !== "reasoning"),
      history: savedScriptChat,
      legacyHistory: legacyScriptChat,
    });
    return { chat, savedScriptChat, outputEvent };
  }

  void test("protected script files preserve ordinary output", async () => {
    await getOrdinaryScriptProof();
  });

  function deliveredScriptRun(
    t: TestContext,
    stateDir: string,
    profileId: string,
    automationId: string,
    trigger: "manual" | "scheduled",
  ) {
    const watchAbort = new AbortController();
    t.after(() => watchAbort.abort());
    return (async () => {
      for await (const event of watch(path.join(stateDir, "state"), {
        signal: watchAbort.signal,
      })) {
        void event;
        const runs = await listProtectedAutomationLifecycleRuns(stateDir, automationId, {
          profileId,
          assertCurrent() {},
          async revalidate() {},
        });
        assert.ok(runs);
        const run = runs.find((entry) => entry.trigger === trigger);
        assert.notEqual(run?.status, "failed", run?.errorCode ?? "Automation failed.");
        if (run?.delivery === "delivered") {
          assert.equal(run.status, "succeeded");
          return run;
        }
      }
      return assert.fail("Automation watcher stopped before delivery.");
    })();
  }

  // Known flake: hangs when run after other shared script-fixture tests and leaves an armed
  // automation behind; see https://github.com/Bokanovskii/grogu-openclaw/issues/487.
  void test(
    "protected manual and isolated scheduled runs materialize script tools",
    { skip: "flaky shared script fixture (#487)" },
    async (t) => {
      const { app, call, completed, requests, workerCalls, user } = await getScriptHttpFixture();
      t.after(() => t.mock.timers.reset());
      const writtenStart = workerCalls.filter((request) => request.op === "workspace.write").length;
      const stateDir = process.env.OPENCLAW_STATE_DIR;
      assert.ok(stateDir);
      await app.startAutomations(() => {});
      for (const [trigger, contextAccess] of [
        ["manual", "member"],
        ["scheduled", "isolated"],
      ] as const) {
        if (trigger === "scheduled") {
          t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
        }
        const completion = Promise.withResolvers<void>();
        completed.set(contextAccess, completion);
        const created = await call("/automations", {
          method: "POST",
          body: JSON.stringify({
            name: `${trigger} script tools`,
            instructions: `Stage a temporary script for this ${trigger} tool-exposure check.`,
            whenToNotify: "After the check.",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            contextAccess,
            schedule: { kind: "every", everyMs: 60_000 },
          }),
        });
        assert.equal(created.status, 201, await created.clone().text());
        const automation = (await created.json()).automation;
        const requestStart = requests.length;
        const delivered = deliveredScriptRun(t, stateDir, user.id, automation.id, trigger);
        if (trigger === "manual") {
          const run = await call(`/automations/${automation.id}/run`, { method: "POST" });
          assert.equal(run.status, 202, await run.clone().text());
        } else {
          const enabled = await call(`/automations/${automation.id}`, {
            method: "PATCH",
            headers: { "if-match": automation.version },
            body: '{"enabled":true}',
          });
          assert.equal(enabled.status, 200, await enabled.clone().text());
          t.mock.timers.tick(60_000);
        }
        const [, deliveredRun] = await Promise.all([completion.promise, delivered]);
        const runRequests = requests.slice(requestStart);
        const names = runRequests[0]?.tools?.map((tool) => tool.function.name);
        assert.ok(names && SCRIPT_TOOL_NAMES.every((name) => names.includes(name)));
        assert.equal(names.includes("browser_open"), false);
        assert.equal(names.includes("automation_complete"), false, "only done-when runs complete");
        const written = workerCalls
          .filter((request) => request.op === "workspace.write")
          .slice(writtenStart);
        assert.equal(written.length, completed.size);
        const last = written.at(-1);
        assert.ok(last?.op === "workspace.write");
        assert.equal(Buffer.from(last.data, "base64").toString("utf8"), "print(42)");
        assert.ok(
          workerCalls.some(
            (request) =>
              request.op === "workspace.close" && request.workspaceId === last.workspaceId,
          ),
          "The actual materialized tool's scratch closes before the run returns.",
        );
        assert.equal(deliveredRun.trigger, trigger);
        await captureScriptFixture(`${trigger}-script-exposure`, {
          contextAccess,
          run: deliveredRun,
          tools: names,
          requests: runRequests.map(({ messages }) => ({ messages })),
        });
      }
    },
  );

  void test("an accepted manual automation fails if its run-chat lookup does not return in time", async (t) => {
    const { app, call, requests, user } = await getScriptHttpFixture();
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    assert.ok(stateDir);
    await app.startAutomations(() => {});
    const created = await call("/automations", {
      method: "POST",
      body: JSON.stringify({
        name: "Delayed manual automation",
        instructions: "Return a synthetic answer.",
        whenToNotify: "Never notify.",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const { automation } = (await created.json()) as { automation: { id: string } };
    const target = `/automations/${automation.id}`;
    const posted = t.mock.method(Worker.prototype, "postMessage");
    const heldReply = Promise.withResolvers<() => void>();
    t.mock.method(
      Worker.prototype,
      "emit",
      function (this: Worker, event: string | symbol, ...args: unknown[]) {
        const reply = args[0];
        if (event === "message" && isRecord(reply) && reply.ok === true) {
          const sent = posted.mock.calls.findLast(
            ({ this: worker, arguments: [request] }) =>
              worker === this && isRecord(request) && request.id === reply.id,
          );
          const request: unknown = sent?.arguments[0];
          if (
            isRecord(request) &&
            request.type === "execute" &&
            request.input instanceof Uint8Array
          ) {
            const operation: unknown = deserialize(request.input);
            if (
              isRecord(operation) &&
              operation.type === "protectedAutomationLifecycle.runChat" &&
              isRecord(operation.input) &&
              operation.input.automationId === automation.id
            ) {
              heldReply.resolve(() => EventEmitter.prototype.emit.call(this, event, ...args));
              return true;
            }
          }
        }
        return EventEmitter.prototype.emit.call(this, event, ...args);
      },
    );
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const requestCount = requests.length;
    const queued = await call(`${target}/run`, { method: "POST" });
    assert.equal(queued.status, 202, await queued.clone().text());
    const { runId } = (await queued.json()) as { runId: string };
    const release = await heldReply.promise;
    const changes = watch(path.join(stateDir, "state"), { signal: t.signal });
    try {
      t.mock.timers.tick(60_000);
      // A reply that arrives after the deadline must not resurrect the run.
      release();
      for await (const _ of changes) {
        const runs = await listProtectedAutomationLifecycleRuns(stateDir, automation.id, {
          profileId: user.id,
          assertCurrent: () => t.signal.throwIfAborted(),
          async revalidate() {},
        });
        const run = runs?.find(({ id }) => id === runId);
        if (run && run.status !== "queued") {
          const history = await call(`${target}/run-history`);
          assert.equal(history.status, 200);
          const payload: unknown = await history.json();
          assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, payload));
          assert.partialDeepStrictEqual(
            payload.runs.find(({ id }) => id === runId),
            {
              status: "failed",
              errorCode: "interrupted",
            },
          );
          assert.equal(requests.length, requestCount);
          return;
        }
      }
      assert.fail("Automation history did not reach a terminal state.");
    } finally {
      await changes.return?.();
    }
  });

  void test("a done-when watch pauses itself once and still delivers its result", async (t) => {
    const { app, call, completed, requests, user } = await getScriptHttpFixture();
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    assert.ok(stateDir);
    await app.startAutomations(() => {});
    const create = async (name: string, doneWhen?: string) => {
      const created = await call("/automations", {
        method: "POST",
        body: JSON.stringify({
          name,
          instructions: "Watch for a synthetic booking.",
          whenToNotify: "Only when a spot opens.",
          ...(doneWhen ? { doneWhen } : {}),
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: "member",
          // Real timers: an hourly schedule stays armed but never fires during the test.
          schedule: { kind: "every", everyMs: 3_600_000 },
        }),
      });
      assert.equal(created.status, 201, await created.clone().text());
      return (await created.json()).automation;
    };
    const read = async (id: string) => (await (await call(`/automations/${id}`)).json()).automation;
    const doneWhen = "A synthetic spot is booked.";
    const draft = await create("Synthetic watch", doneWhen);
    const neighbor = await create("Synthetic neighbor");
    const completion = Promise.withResolvers<void>();
    completed.set("member", completion);
    const requestStart = requests.length;
    const delivered = deliveredScriptRun(t, stateDir, user.id, draft.id, "manual");
    const enabled = await call(`/automations/${draft.id}`, {
      method: "PATCH",
      headers: { "if-match": draft.version },
      body: '{"enabled":true}',
    });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const watched = (await enabled.json()).automation;
    assert.ok(watched.nextCheckAt);
    const started = await call(`/automations/${watched.id}/run`, { method: "POST" });
    assert.equal(started.status, 202, await started.clone().text());
    const [, run] = await Promise.all([completion.promise, delivered]);

    const runRequests = requests
      .slice(requestStart)
      .filter(({ messages }) =>
        messages.some(
          ({ role, content }) =>
            role === "user" && String(content).includes("Watch for a synthetic booking"),
        ),
      );
    assert.ok(
      runRequests[0]?.tools?.some((tool) => tool.function.name === "automation_complete"),
      "a run with doneWhen exposes its completion tool",
    );
    assert.match(JSON.stringify(runRequests[0]?.messages), /Call automation_complete only when/u);
    assert.match(JSON.stringify(runRequests[0]?.messages), /\[\[GROGU_NOTIFICATION\]\]/u);
    assert.match(
      JSON.stringify(runRequests[0]?.messages),
      /headline stating the top story, finding, or needed action/u,
    );
    assert.match(
      JSON.stringify(runRequests[0]?.messages),
      /Link to exact pages read with \[source title\]\(https:\/\/full-page-url\)/u,
    );
    assert.match(
      JSON.stringify(runRequests[0]?.messages),
      /A news report is only that headline and story items\. Each item says what happened and carries its own source link/u,
    );
    assert.match(
      JSON.stringify(runRequests[0]?.messages),
      /Keep notes about scope, selected interests, baseline, first run, comparison, and source collection outside the markers\. Do not put those notes in parentheses, subtitles, story items, a preamble, or a footer/u,
    );
    const receipts = new Map(
      (runRequests.at(-1)?.messages ?? []).flatMap((message) => {
        const tool = message as { role: string; tool_call_id?: string; content?: unknown };
        return tool.role === "tool" && tool.tool_call_id?.startsWith("complete")
          ? [[tool.tool_call_id, String(tool.content)] as const]
          : [];
      }),
    );
    const completedReceipt = /"status": "recorded"/u;
    assert.equal(receipts.get("completeforeign"), "Invalid arguments for this tool.");
    assert.match(receipts.get("completefirst") ?? "", completedReceipt);
    assert.match(receipts.get("completerepeat") ?? "", completedReceipt, "repeats are idempotent");

    const paused = await read(watched.id);
    assert.equal(paused.enabled, false);
    assert.equal(paused.version, watched.version, "pausing keeps the admitted revision");
    assert.equal(paused.nextCheckAt, null);
    assert.deepEqual(
      await read(neighbor.id),
      neighbor,
      "the model cannot target another automation",
    );
    const result = (await (await call(`/automations/${watched.id}/runs`)).json()).runs.find(
      (row: { runId: string }) => row.runId === run.id,
    );
    const alertHeaders = {
      "x-alcove-capabilities": "automation-runs-v1,automation-conversations-v1",
    };
    const inbox = await call("/automations/inbox", { headers: alertHeaders });
    assert.equal(inbox.status, 200, await inbox.clone().text());
    const { entries } = await inbox.json();
    const alert = entries.find((row: { runId: string }) => row.runId === run.id);
    assert.ok(alert?.main, "completion still delivers its report even after a quiet decision");
    const { chat: main } = await (await call(`/chats/${alert.main.chatId}`)).json();
    const mainPost = main.messages.find(
      (message: { id: string }) => message.id === alert.main.messageId,
    );
    assert.equal(
      mainPost?.text,
      "**From Synthetic watch**\n\n🌤️ A spot opened for the Seattle class.\n\n[Seattle class availability](https://example.test/classes/seattle)",
    );
    assert.equal(
      result?.text,
      "Private run note.\n\n🌤️ A spot opened for the Seattle class.\n\n[Seattle class availability](https://example.test/classes/seattle)",
    );
    assert.ok(
      (await (await call("/automations/inbox")).json()).entries.some(
        (row: { runId: string }) => row.runId === run.id,
      ),
      "completion alerts even after a quiet notification decision",
    );
    const history = (await (await call(`/automations/${watched.id}/run-history`)).json())
      .runs as Array<{ trigger: string }>;
    assert.deepEqual(
      history.map((entry) => entry.trigger),
      ["manual"],
      "no scheduled run is admitted after completion",
    );
  });

  void test("a done-when run that fails after completing keeps its schedule", async (t) => {
    const { app, call, completed, requests, user } = await getScriptHttpFixture();
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    assert.ok(stateDir);
    await app.startAutomations(() => {});
    const created = await call("/automations", {
      method: "POST",
      body: JSON.stringify({
        name: "Synthetic failing watch",
        instructions: "Fail after completing the synthetic booking watch.",
        whenToNotify: "Only when a spot opens.",
        doneWhen: "A synthetic spot is booked.",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const draft = (await created.json()).automation;
    const enabled = await call(`/automations/${draft.id}`, {
      method: "PATCH",
      headers: { "if-match": draft.version },
      body: '{"enabled":true}',
    });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const watched = (await enabled.json()).automation;
    const completion = Promise.withResolvers<void>();
    completion.promise.catch(() => {});
    completed.set("member", completion);
    const requestStart = requests.length;
    const watchAbort = new AbortController();
    t.after(() => watchAbort.abort());
    const failed = (async () => {
      for await (const event of watch(path.join(stateDir, "state"), {
        signal: watchAbort.signal,
      })) {
        void event;
        const runs = await listProtectedAutomationLifecycleRuns(stateDir, watched.id, {
          profileId: user.id,
          assertCurrent() {},
          async revalidate() {},
        });
        const run = runs?.find((entry) => entry.trigger === "manual");
        // A run is visible as queued before it starts; only a terminal status has settled.
        if (run && run.status !== "queued" && run.status !== "running") {
          return run;
        }
      }
      return assert.fail("Automation watcher stopped before the run settled.");
    })();
    const started = await call(`/automations/${watched.id}/run`, { method: "POST" });
    assert.equal(started.status, 202, await started.clone().text());
    const run = await failed;

    assert.equal(run.status, "failed");
    assert.match(
      String(
        requests
          .slice(requestStart)
          .findLast(({ messages }) =>
            messages.some(
              ({ role, content }) =>
                role === "user" && String(content).includes("Fail after completing"),
            ),
          )
          ?.messages.find(({ tool_call_id }) => tool_call_id === "completefirst")?.content,
      ),
      /"status":\s*"recorded"/u,
      "The provider must reject a request after the completion tool records its decision.",
    );
    const current = (await (await call(`/automations/${watched.id}`)).json()).automation;
    assert.equal(current.enabled, true, "a failed run does not pause the automation");
    assert.ok(current.nextCheckAt, "the automation keeps its schedule");
    const results = (await (await call(`/automations/${watched.id}/runs`)).json()).runs as Array<{
      text?: string;
    }>;
    assert.ok(!results.some((row) => row.text?.startsWith("✅ Done:")));
  });
});

beforeTests(async () => {
  const command = "~/.local/bin/heavy -- bash grogu/protected/test-http-isolated.sh";
  assert.equal(
    process.env.OPENCLAW_PROTECTED_ISOLATED_TEST,
    "1",
    `Run this fixture with: ${command}`,
  );
  const denied = await new Promise<boolean>((resolve) => {
    const socket = connectSocket({ host: "198.51.100.1", port: 443 });
    socket.setTimeout(2_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code === "EPERM" || error.code === "EACCES");
    });
  });
  assert.ok(denied, `Native network isolation was not verified. Run: ${command}`);
});

const protectedTestStateDirs = new Set<string>();
const originalOpenClawStateDir = process.env.OPENCLAW_STATE_DIR;
const originalProtectedKeyFile = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
const sqliteEncryptionStateDir =
  originalOpenClawStateDir ?? path.resolve(".artifacts", `protected-http-${randomUUID()}`);
const sqliteEncryptionKeyFile = `${sqliteEncryptionStateDir}.protected-storage-key`;
beforeTests(async () => {
  await mkdir(sqliteEncryptionStateDir, { recursive: true, mode: 0o700 });
  await writeFile(sqliteEncryptionKeyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  process.env.OPENCLAW_STATE_DIR = sqliteEncryptionStateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = sqliteEncryptionKeyFile;
});
after(async () => {
  await Promise.all(
    [...protectedTestStateDirs].map(async (stateDir) => {
      await rm(stateDir, { recursive: true, force: true });
    }),
  );
  await rm(sqliteEncryptionKeyFile, { force: true });
  if (originalOpenClawStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
    await rm(sqliteEncryptionStateDir, { recursive: true, force: true });
  } else {
    process.env.OPENCLAW_STATE_DIR = originalOpenClawStateDir;
  }
  if (originalProtectedKeyFile === undefined) {
    delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  } else {
    process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalProtectedKeyFile;
  }
});

async function captureScriptFixture(name: string, value: unknown) {
  const directory = process.env.OPENCLAW_MEMBER_SCRIPTS_CAPTURE_DIR;
  if (!directory) {
    return;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(directory, `${name}.json`),
    JSON.stringify(value, (key, entry) => (key === "reasoning" ? undefined : entry), 2),
    { flag: "wx", mode: 0o600 },
  );
}

async function listen(server: Server) {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

void test("protected script Stop confirms owned native cleanup before acknowledgment", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-script-stop-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const cleanupEntered = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const executionStarted = Promise.withResolvers<void>();
  let turnSignal: AbortSignal | undefined;
  let closes = 0;
  const control: MemberWorkerControl = {
    async exchange(request, assertCurrent) {
      assertCurrent();
      let fields: object;
      switch (request.op) {
        case "readiness":
          fields = { ready: true };
          break;
        case "workspace.open":
          fields = { opened: true };
          break;
        case "workspace.write":
          fields = { nextOffset: request.totalBytes, complete: true };
          break;
        case "workspace.execute":
          fields = { accepted: true };
          break;
        case "workspace.status":
          fields = {
            state: "running",
            settled: false,
            executionSettled: false,
            workspaceClosed: false,
            exitCode: null,
            textBytes: 0,
            textTruncated: false,
          };
          break;
        case "workspace.close":
          closes++;
          cleanupEntered.resolve();
          await releaseCleanup.promise;
          fields = { closing: true, settled: true };
          break;
        case "network.exchange":
          fields = { messages: [] };
          break;
        default:
          assert.fail("Unexpected script control.");
      }
      assertCurrent();
      return {
        version: request.version,
        requestId: request.requestId,
        op: request.op,
        ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
        ...("jobId" in request ? { jobId: request.jobId } : {}),
        ...(request.op === "network.exchange"
          ? { channelId: request.channelId, networkVersion: request.networkVersion }
          : {}),
        ...fields,
      };
    },
  };
  const broker = createProtectedScriptBroker({
    enabled: true,
    control,
    onCleanupError: (error) => assert.fail(String(error)),
  });
  await broker.start();
  t.after(() => broker.shutdown());
  t.after(() => releaseCleanup.resolve());
  const origin = "https://client.example";
  const issuer = "https://script-stop.example";
  const expiresAt = Date.now() + 120000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["script-a", "script-b"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request) => ({
      issuer,
      subject: request.headers.get("x-synthetic-subject") ?? "script-a",
      kind: "human",
      sessionId: request.headers.get("x-synthetic-subject") ?? "script-a",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 2,
    maxFileBytes: 64000,
    turns: {
      models: [{ provider: "sparky", id: "synthetic-script", label: "Synthetic" }],
      scriptAvailability: broker.availability,
      stopScripts: broker.closeTurn,
      async run(turn) {
        turnSignal = turn.signal;
        const session = broker.openSession({
          memberId: turn.profileId,
          sessionId: turn.target.nativeSessionId,
          runId: turn.runId,
          signal: turn.signal,
          assertCurrent: turn.assertCurrent,
          revalidate: turn.revalidate,
          inputs: [],
        });
        try {
          await session.bindings.write({ path: "main.py", text: "print(1)" });
          await session.bindings.execute({ language: "python", path: "main.py" });
          executionStarted.resolve();
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        } finally {
          await session.close();
          broker.releaseTurn({ memberId: turn.profileId, runId: turn.runId });
        }
      },
      async steer() {
        assert.fail("No steering in script Stop fixture.");
      },
    },
  });
  const server = createProtectedServer(origin, app.fetch);
  const url = await listen(server);
  t.after(async () => {
    await closeProtectedServer(server, app, stateDir);
    await rm(stateDir, { recursive: true, force: true });
  });
  const call = (subject: string, route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    headers.set("content-type", "application/json");
    headers.set("x-synthetic-subject", subject);
    return fetch(`${url}/api/protected/v1${route}`, { ...init, headers });
  };
  const responseA = await call("script-a", "/me");
  assert.equal(responseA.status, 200, await responseA.clone().text());
  const a = (await responseA.json()).user;
  const responseB = await call("script-b", "/me");
  assert.equal(responseB.status, 200, await responseB.clone().text());
  const b = (await responseB.json()).user;
  const negotiated = await call("script-a", "/me", {
    headers: { "x-alcove-capabilities": "profile-v1,member-scripts-v1" },
  });
  assert.equal(negotiated.status, 200, await negotiated.clone().text());
  const me = await negotiated.json();
  assert.equal(
    Value.Check(ProtectedMeSchema, me),
    true,
    JSON.stringify(
      [...Value.Errors(ProtectedMeSchema, me)].map(({ instancePath, keyword }) => ({
        instancePath,
        keyword,
      })),
    ),
  );
  assert.deepEqual(me.capabilities.scripts, { available: true, reason: "ready" });
  assert.equal((await (await call("script-a", "/me")).json()).capabilities.scripts, undefined);
  const created = await call("script-a", "/chats", {
    method: "POST",
    headers: { "x-grogu-profile": a.id },
    body: "{}",
  });
  assert.equal(created.status, 200, await created.clone().text());
  const chat = (await created.json()).chat;
  const running = await call("script-a", `/chats/${chat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": a.id },
    body: '{"provider":"sparky","text":"Run a calculation"}',
  });
  assert.equal(running.status, 200, running.status === 200 ? "" : await running.text());
  const reader = running.body!.getReader();
  const start = await reader.read();
  const { runId } = JSON.parse(new TextDecoder().decode(start.value));
  await executionStarted.promise;
  const route = `/chats/${chat.id}/runs/${runId}/stop`;
  const forged = await call("script-b", route, {
    method: "POST",
    headers: { "x-grogu-profile": b.id },
  });
  assert.equal(forged.status, 404);
  assert.equal(closes, 0);
  const stopping = call("script-a", route, {
    method: "POST",
    headers: { "x-grogu-profile": a.id },
  });
  await cleanupEntered.promise;
  assert.equal(turnSignal?.aborted, false, "Abort alone must not supply a cleanup receipt.");
  releaseCleanup.resolve();
  const stopped = await stopping;
  assert.equal(stopped.status, 200, await stopped.clone().text());
  const stopResult = await stopped.json();
  assert.deepEqual(stopResult, { stopped: true });
  assert.equal(turnSignal?.aborted, true);
  await captureScriptFixture("me-stop", {
    me,
    start: JSON.parse(new TextDecoder().decode(start.value)),
    stop: { method: "POST", route, status: stopped.status, body: stopResult },
    deniedStop: { status: forged.status, body: await forged.json() },
  });
  await reader.cancel();
});

void test("protected responses use neutral service wording", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-copy-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const origin = "https://client.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: "https://identity.example",
    directory: { issuer: "https://identity.example", allowedSubjects: ["synthetic-copy-user"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async () => ({
      issuer: "https://identity.example",
      subject: "synthetic-copy-user",
      kind: "human",
      sessionId: "synthetic-copy-session",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 1,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const response = await app.fetch(
    new Request(`${origin}/api/protected/v1/me`, {
      headers: { "x-alcove-capabilities": "profile-v1" },
    }),
  );
  assert.equal(response.status, 200);
  const { user, disclosure } = await response.json();
  assert.equal(user.displayName, "");
  assert.equal(user.setupRequired, true);
  assert.equal(
    disclosure,
    "Encrypted on Grogu's server. The server admin can read your chats. Your chats and generated files are stored on the server until you delete them, with no backups, so a disk failure can lose your history. The server records your last app activity, including automatic refreshes. Daily message counts, token totals, model names, and error counts do not expire. Device and visit provider credentials are used only for the current request. With your explicit Model accounts consent, the server stores your provider credential encrypted for new requests across signed-in clients and your automations. Host administrators can access server-held credentials. Agents can fetch public URLs. GitHub Copilot or a public search site receives the words used for web searches.",
  );
  const memoryCapability = await app.fetch(
    new Request(`${origin}/api/protected/v1/me`, {
      headers: { "x-alcove-capabilities": "profile-v1,memory-v1" },
    }),
  );
  assert.deepEqual((await memoryCapability.json()).capabilities.memory, { review: false });
  const unavailableMemory = await app.fetch(
    new Request(`${origin}/api/protected/v1/memory`, {
      headers: { "x-grogu-profile": user.id },
    }),
  );
  assert.equal(unavailableMemory.status, 503);
  const connection = await app.fetch(
    new Request(`${origin}/api/protected/v1/providers/github-copilot/connect`, {
      method: "POST",
      headers: { origin, "x-grogu-profile": user.id },
    }),
  );
  assert.equal(connection.status, 503);
  assert.equal((await connection.json()).error.message, "This provider connection is not enabled.");
  const failures = [
    new FailoverError("synthetic", { reason: "auth", provider: "sparky" }),
    Object.assign(new Error("synthetic"), { code: "ENOSPC" }),
    Object.assign(new Error("synthetic"), { code: "too-large" }),
  ];
  assert.deepEqual(
    failures.map((failure) => publicError(failure).message),
    [
      "Sparky did not accept the service key. Choose another model, or ask the server operator to check Sparky.",
      "The service could not save because storage is full.",
      "A file exceeds the file size limit.",
    ],
  );
});

void test("member memory review reads only the current member's encrypted notes", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-memory-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject });
  }
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const memberMemory = createProtectedMemberMemory();
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    encryption,
    memoryReview: createProtectedMemoryReview(),
    memberMemory,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { userBytes: 1_000_000, globalBytes: 2_000_000, freeFloorBytes: 1 },
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("This fixture does not steer turns.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (
    user: string,
    route: string,
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        method,
        headers: { origin, cookie: user, ...headers },
      }),
    );
  const legacyMe = await (await call("alice", "/me")).json();
  assert.equal(legacyMe.capabilities.memory, undefined);
  const meResponse = await call("alice", "/me", {
    "x-alcove-capabilities": "profile-v1,memory-v1",
  });
  assert.equal(meResponse.status, 200, await meResponse.clone().text());
  const me = await meResponse.json();
  assert.deepEqual(me.capabilities.memory, { review: true });
  const bob = (await (await call("bob", "/me")).json()).user;
  const owned = await createAuthorizedUserFiles({
    usersRoot,
    profileId: me.user.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  t.after(() => owned.dispose());
  const bobOwned = await createAuthorizedUserFiles({
    usersRoot,
    profileId: bob.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  t.after(() => bobOwned.dispose());
  await bobOwned.write("member-memory/memory/bob.md", "Bob's synthetic memory.");
  const content = `Synthetic private memory: ${"x".repeat(13_000)}`;
  await owned.write("member-memory/memory/2026-01-01.md", content);
  const aliceHeaders = { "x-grogu-profile": me.user.id };
  const list = await (await call("alice", "/memory", aliceHeaders)).json();
  assert.ok(Value.Check(ProtectedMemoryListResponseSchema, list));
  assert.equal(list.notes.length, 1);
  const note = list.notes[0];
  assert.ok(note);
  const read = await (await call("alice", `/memory/${note.id}`, aliceHeaders)).json();
  assert.ok(Value.Check(ProtectedMemoryReadResponseSchema, read));
  assert.equal(read.text, content);
  const bobHeaders = { "x-grogu-profile": bob.id };
  assert.equal((await (await call("bob", "/memory", bobHeaders)).json()).notes.length, 1);
  assert.equal((await call("bob", `/memory/${note.id}`, bobHeaders)).status, 404);
  assert.equal((await call("bob", "/memory", aliceHeaders)).status, 403);

  await owned.write("member-memory/memory/other.md", "A different synthetic memory.");
  await owned.write("chats/synthetic/keep.txt", "Keep this chat file.");
  const v2Headers = { ...aliceHeaders, "x-alcove-capabilities": "memory-v2" };
  const v2Me = await (await call("alice", "/me", v2Headers)).json();
  assert.deepEqual(v2Me.capabilities.memory, { review: true, delete: true });
  const v2Read = await (await call("alice", `/memory/${note.id}`, v2Headers)).json();
  assert.match(v2Read.revision, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal((await call("alice", `/memory/${note.id}`, v2Headers, "DELETE")).status, 428);
  assert.equal(
    (
      await call(
        "alice",
        `/memory/${note.id}`,
        { ...v2Headers, origin: "https://untrusted.example", "if-match": v2Read.revision },
        "DELETE",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        "bob",
        `/memory/${note.id}`,
        {
          ...bobHeaders,
          "x-alcove-capabilities": "memory-v2",
          "if-match": v2Read.revision,
        },
        "DELETE",
      )
    ).status,
    404,
  );
  await owned.write("member-memory/memory/2026-01-01.md", `${content}\nNewer memory.`);
  const stale = await call(
    "alice",
    `/memory/${note.id}`,
    { ...v2Headers, "if-match": v2Read.revision },
    "DELETE",
  );
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "memory_changed");
  const fresh = await (await call("alice", `/memory/${note.id}`, v2Headers)).json();
  assert.equal(
    (
      await call(
        "alice",
        `/memory/${note.id}`,
        { ...v2Headers, "if-match": fresh.revision },
        "DELETE",
      )
    ).status,
    204,
  );
  assert.equal(
    await owned.readText("member-memory/memory/other.md"),
    "A different synthetic memory.",
  );
  assert.equal(await owned.readText("chats/synthetic/keep.txt"), "Keep this chat file.");
  assert.equal(await bobOwned.readText("member-memory/memory/bob.md"), "Bob's synthetic memory.");
  assert.equal((await call("alice", `/memory/${note.id}`, v2Headers)).status, 404);
  await owned.write("member-memory/memory/legacy.md", Buffer.from([0xff]));
  const updatedList = await (await call("alice", "/memory", v2Headers)).json();
  const legacy = updatedList.notes.find(
    (entry: { name: string }) => entry.name === "memory/legacy.md",
  );
  assert.ok(legacy);
  const legacyRead = await (await call("alice", `/memory/${legacy.id}`, v2Headers)).json();
  await owned.write("member-memory/memory/legacy.md", Buffer.from([0xfe]));
  const changedBytes = await call(
    "alice",
    `/memory/${legacy.id}`,
    { ...v2Headers, "if-match": legacyRead.revision },
    "DELETE",
  );
  assert.equal(changedBytes.status, 409);
});

const memberMemorySetupBudget = { timeout: 240_000 };

void test(
  "member memory follows the authenticated member across protected chats",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "cross-chat");
  },
);

void test(
  "isolated automation requests exclude member context",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "automation-isolation");
  },
);

async function exerciseMemberMemoryBoundary(
  setup: TestContext,
  scenario: "cross-chat" | "automation-isolation",
) {
  const stateRoot = process.env.OPENCLAW_STATE_DIR;
  assert.ok(
    stateRoot &&
      path.relative(path.resolve(".artifacts"), stateRoot).startsWith("protected-proof-"),
  );
  const stateDir = path.join(stateRoot, scenario);
  process.env.OPENCLAW_STATE_DIR = stateDir;
  setup.after(() => {
    process.env.OPENCLAW_STATE_DIR = stateRoot;
  });
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "users");
  const workspaceDir = path.join(stateDir, "workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await Promise.all(
    [usersDir, workspaceDir, agentDir].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
  );
  await prepareProtectedSharedState(stateDir, () => {});
  await writeFile(path.join(workspaceDir, "MEMORY.md"), "Synthetic forbidden workspace memory.");
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    tools?: Array<{ function: { name: string } }>;
    authorization?: string;
  }> = [];
  let isolationTargets:
    | { isolated: string; member: string; unclassified: string; foreign: string }
    | undefined;
  const provider = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ ...body, authorization: request.headers.authorization });
      const messages = body.messages as Array<{ role: string; content?: unknown }>;
      const last = messages.at(-1);
      const prompt = messages.toReversed().find((message) => message.role === "user")?.content;
      const command = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
      const tool = command.includes("Remember")
        ? {
            name: "memory_store",
            arguments: JSON.stringify({ content: "Synthetic blue lighthouse preference" }),
          }
        : command.includes("Read")
          ? {
              name: "memory_get",
              arguments: JSON.stringify({
                path: command.slice(command.indexOf("Read ") + 5).split(/\s/u)[0],
              }),
            }
          : {
              name: "memory_search",
              arguments: JSON.stringify({
                query: command.includes("forbidden") ? "forbidden workspace" : "lighthouse",
              }),
            };
      const isolatedProbe = command.includes("Synthetic isolation probe");
      const forbiddenCalls = [
        { name: "memory_search", arguments: { query: "lighthouse" } },
        { name: "memory_get", arguments: { path: "MEMORY.md" } },
        { name: "memory_store", arguments: { content: "Synthetic forbidden write" } },
        { name: "sessions_search", arguments: { query: "sentinel" } },
        {
          name: "sessions_send",
          arguments: {
            mode: "post",
            sessionKey: isolationTargets?.member,
            message: "Synthetic send",
          },
        },
        { name: "sessions_spawn", arguments: { task: "Synthetic spawn" } },
        {
          name: "message",
          arguments: { action: "send", target: "synthetic", message: "Synthetic send" },
        },
        { name: "session_status", arguments: { sessionKey: isolationTargets?.member } },
        { name: "intent", arguments: {} },
      ];
      const delta =
        isolatedProbe && last?.role !== "tool"
          ? {
              role: "assistant",
              tool_calls: [
                ...forbiddenCalls.map((call, index) => ({
                  index,
                  id: `isolationcall${index}batch${requests.length}`,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
                ...[
                  { id: "listsessions", name: "sessions_list", arguments: { limit: 25 } },
                  ...Object.entries(isolationTargets ?? {}).map(([kind, sessionKey]) => ({
                    id: `read${kind}`,
                    name: "sessions_history",
                    arguments: { sessionKey },
                  })),
                  ...(body.tools?.some(
                    (candidate: { function: { name: string } }) =>
                      candidate.function.name === "next_check",
                  )
                    ? [{ id: "nextcheck", name: "next_check", arguments: { in: "2m" } }]
                    : []),
                ].map((call, index) => ({
                  index: forbiddenCalls.length + index,
                  id: `${call.id}batch${requests.length}`,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              ],
            }
          : last?.role === "tool"
            ? { role: "assistant", content: JSON.stringify(last.content) }
            : {
                role: "assistant",
                tool_calls: [
                  { index: 0, id: "memory-call", type: "function", function: tool },
                  ...(command.includes("Remember and inspect my automations")
                    ? [
                        {
                          index: 1,
                          id: "automation-call",
                          type: "function",
                          function: { name: "automations_list", arguments: "{}" },
                        },
                      ]
                    : []),
                ],
              };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          id: "synthetic",
          object: "chat.completion.chunk",
          created: 1,
          model: "synthetic",
          choices: [{ index: 0, delta, finish_reason: null }],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({
          id: "synthetic",
          object: "chat.completion.chunk",
          created: 1,
          model: "synthetic",
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: last?.role === "tool" ? "stop" : "tool_calls",
            },
          ],
        })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  const providerOrigin = await listen(provider);
  setup.after(() => close(provider));
  const serviceRoot = fileURLToPath(new URL("../..", import.meta.url));
  const base = protectedOpenClawConfig(stateDir, serviceRoot);
  const config: OpenClawConfig = {
    ...base,
    agents: {
      ...base.agents,
      defaults: {
        ...base.agents?.defaults,
      },
      entries: {
        protected: { workspace: workspaceDir, agentDir, memory: { search: { enabled: false } } },
      },
    },
    models: {
      mode: "replace",
      providers: {
        sparky: {
          baseUrl: `${providerOrigin}/v1`,
          api: "openai-completions",
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "synthetic",
              name: "Synthetic",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_000,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
  };
  const encryption = createStorageValueEncryption(randomBytes(32));
  setup.after(() => encryption.dispose());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 300_000;
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://synthetic.example", subject });
  }
  const memory = createProtectedMemberMemory();
  const { publishConfiguredModelRuntimeSnapshots } =
    await import("../../src/gateway/server-startup-model-runtime.js");
  await publishConfiguredModelRuntimeSnapshots({ cfg: config, workspaceDir });
  const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");
  await createProtectedSharedTurnRuntime({ config, agentDir, workspaceDir }, [
    { provider: "sparky" },
  ]).warm("protected");
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://synthetic.example",
    stateDir,
    usersRoot: await root(usersDir),
    encryption,
    memberMemory: memory,
    agentExtensions: [travelFixtureAgent],
    memoryReview: createProtectedMemoryReview(),
    maxChatsPerUser: scenario === "automation-isolation" ? 5 : 4,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    directory: { issuer: "https://synthetic.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => {
      const subject = request.headers.get("cookie")!;
      return {
        issuer: "https://synthetic.example",
        subject,
        kind: "human",
        expiresAt,
        sessionId: createHash("sha256").update(subject).digest("hex"),
        assertCurrent() {},
        async revalidate() {},
      };
    },
    turns: createNativeProtectedTurns({
      config,
      workspaceDir,
      agentDir,
      memberMemory: memory,
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          thinking: { levels: ["low", "medium", "ultra"], default: "ultra" },
        },
      ],
      resolveSparkyKey: async () => "synthetic-request-only-key",
      scripts: {
        ...createProtectedScriptBroker({
          enabled: false,
          onCleanupError: (error) => assert.fail(String(error)),
        }),
        ...syntheticSparkyJournalWorker(`${providerOrigin}/v1`, "synthetic-request-only-key"),
      },
    }),
  });
  const server = createProtectedServer(origin, app.fetch);
  const url = await listen(server);
  setup.after(() => closeProtectedServer(server, app, stateDir));
  const call = (user: string, route: string, init?: RequestInit) =>
    fetch(`${url}/api/protected/v1${route}`, {
      ...init,
      headers: mergeRequestHeaders(
        { origin, cookie: user, "content-type": "application/json" },
        init?.headers,
      ),
    });
  await setup.test("exercises the member memory boundary", { timeout: 90_000 }, async (t) => {
    const alice = (await (await call("alice", "/me")).json()).user;
    await connectSyntheticCopilot(stateDir, alice.id);
    const chat = async (user: string, selectedAgentId: string) => {
      const response = await call(user, "/chats", {
        method: "POST",
        body: JSON.stringify({ selectedAgentId }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).chat.id as string;
    };
    const turn = async (
      user: string,
      profileId: string,
      id: string,
      text: string,
      automationsChat = false,
    ) => {
      const response = await call(user, `/chats/${id}/turns`, {
        method: "POST",
        headers: {
          "x-grogu-profile": profileId,
          ...(automationsChat ? { "x-alcove-capabilities": "automations-chat-v1" } : {}),
        },
        body: JSON.stringify({ provider: "sparky", text }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const events = await response.text();
      assert.match(events, /"type":"done"/u);
      return events;
    };
    const aliceGrogu = await chat("alice", "grogu");
    if (scenario === "automation-isolation") {
      await turn(
        "alice",
        alice.id,
        aliceGrogu,
        "Remember my lighthouse preference. Synthetic other chat history sentinel.",
      );
      const files = await createAuthorizedUserFiles({
        usersRoot: await root(usersDir),
        profileId: alice.id,
        assertCurrent() {},
        maxBytes: 64_000,
        encryption,
      });
      t.after(() => files.dispose());
      await files.create(`chats/${aliceGrogu}/sentinel.txt`, "Synthetic other chat file sentinel.");
      const now = Math.floor(Date.now() / 60_000) * 60_000;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      await app.startAutomations(() => {});
      const headers = {
        "x-grogu-profile": alice.id,
        "x-alcove-capabilities":
          "automations-context-v1, automation-runs-v1, automation-results-v1",
      };
      const automationCall = (route: string, init?: RequestInit) =>
        call("alice", route, { ...init, headers: mergeRequestHeaders(headers, init?.headers) });
      const createAutomation = async (
        instructions: string,
        contextAccess: "isolated" | "member" = "isolated",
        subject = "alice",
        profileId = alice.id,
      ) => {
        const response = await call(subject, "/automations", {
          method: "POST",
          headers: { ...headers, "x-grogu-profile": profileId },
          body: JSON.stringify({
            name: "Synthetic isolated automation",
            instructions,
            whenToNotify: "After each run.",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            contextAccess,
            schedule: { kind: "every", everyMs: 60_000 },
            ...(instructions === "Synthetic isolation probe"
              ? { pacing: { minMs: 60_000, maxMs: 180_000 } }
              : {}),
          }),
        });
        assert.equal(response.status, 201, await response.clone().text());
        return (await response.json()).automation;
      };
      const watchAbort = new AbortController();
      t.after(() => watchAbort.abort());
      const waitForDelivery = async (
        id: string,
        trigger: "manual" | "scheduled",
        profileId = alice.id,
        excludedRunId?: string,
      ) => {
        for await (const event of watch(path.join(stateDir, "state"), {
          signal: watchAbort.signal,
        })) {
          void event;
          const runs = await listProtectedAutomationLifecycleRuns(stateDir, id, {
            profileId,
            assertCurrent() {},
            async revalidate() {},
          });
          assert.ok(runs);
          const failed = runs.find(
            (entry) =>
              entry.trigger === trigger &&
              entry.id !== excludedRunId &&
              ["failed", "skipped"].includes(entry.status),
          );
          assert.equal(failed, undefined, JSON.stringify(failed));
          const run = runs.find(
            (entry) =>
              entry.trigger === trigger &&
              entry.id !== excludedRunId &&
              entry.delivery === "delivered",
          );
          if (run) {
            return run;
          }
        }
        throw new Error("Automation storage watcher stopped before delivery.");
      };
      const runNow = async (
        id: string,
        subject = "alice",
        profileId = alice.id,
        excludedRunId?: string,
      ) => {
        const delivery = waitForDelivery(id, "manual", profileId, excludedRunId);
        void delivery.catch(() => {});
        const response = await call(subject, `/automations/${id}/run`, {
          method: "POST",
          headers: { ...headers, "x-grogu-profile": profileId },
        });
        assert.equal(response.status, 202, await response.clone().text());
        return await delivery;
      };
      const checkRequest = (request: (typeof requests)[number]) => {
        const names = request.tools?.map((tool) => tool.function.name) ?? [];
        assert.ok(
          names.every(
            (name) =>
              !name.startsWith("memory_") &&
              (!name.startsWith("sessions_") ||
                name === "sessions_list" ||
                name === "sessions_history" ||
                name === "sessions_send") &&
              name !== "message" &&
              name !== "session_status" &&
              name !== "intent",
          ),
        );
        const serialized = JSON.stringify(request);
        assert.doesNotMatch(serialized, /Synthetic blue lighthouse preference/u);
        assert.doesNotMatch(serialized, /Synthetic other chat (history|file) sentinel/u);
        assert.doesNotMatch(serialized, /Synthetic forbidden workspace memory/u);
      };
      const checkToolResults = (request: (typeof requests)[number]) => {
        assert.ok(isolationTargets);
        const currentTurn = request.messages.slice(
          request.messages.findLastIndex((message) => message.role === "user") + 1,
        );
        const results = currentTurn.filter((message) => message.role === "tool");
        const forbidden = results.filter((message) =>
          message.tool_call_id?.startsWith("isolation"),
        );
        assert.equal(forbidden.length, 9);
        for (const result of forbidden) {
          assert.match(
            JSON.stringify(result.content),
            result.tool_call_id?.startsWith("isolationcall4")
              ? /The tool could not confirm success\./u
              : /Invalid arguments for this tool\./u,
            `Forbidden tool result ${result.tool_call_id}`,
          );
        }
        const list = results.find((message) => message.tool_call_id?.startsWith("listsessions"));
        assert.ok(
          list,
          `Missing list result: ${results.map((result) => result.tool_call_id).join(", ")}`,
        );
        const listContent = JSON.stringify(list.content);
        const sessionId = (key: string) => key.slice(key.lastIndexOf(":") + 1);
        assert.ok(listContent.includes(sessionId(isolationTargets.isolated)));
        for (const kind of ["member", "unclassified", "foreign"] as const) {
          assert.ok(!listContent.includes(sessionId(isolationTargets[kind])));
        }
        const allowed = results.find((message) => message.tool_call_id?.startsWith("readisolated"));
        assert.ok(allowed);
        assert.match(JSON.stringify(allowed.content), /Synthetic allowed isolated run/u);
        for (const kind of ["member", "unclassified", "foreign"]) {
          const denied = results.find((message) => message.tool_call_id?.startsWith(`read${kind}`));
          assert.ok(denied, `${kind} history must return a tool result`);
          assert.match(JSON.stringify(denied.content), /unavailable|not available/iu);
        }
      };
      const checkIsolatedRequests = (start: number) => {
        const captured = requests.slice(start);
        assert.ok(captured.length >= 2, "the provider must receive tool results");
        for (const name of ["sessions_list", "sessions_history", "sessions_send"]) {
          assert.ok(
            captured.some((request) => request.tools?.some((tool) => tool.function.name === name)),
            `the provider must receive ${name}`,
          );
        }
        for (const request of captured) {
          checkRequest(request);
        }
        const last = captured.at(-1);
        assert.ok(last);
        checkToolResults(last);
      };
      const member = await createAutomation("Synthetic member baseline", "member");
      const memberStart = requests.length;
      const memberRun = await runNow(member.id);
      const memberRequests = requests.slice(memberStart);
      assert.ok(memberRequests[0]?.tools?.some((tool) => tool.function.name === "memory_search"));
      assert.ok(memberRequests[0]?.tools?.some((tool) => tool.function.name === "sessions_list"));
      assert.match(JSON.stringify(memberRequests), /Synthetic blue lighthouse preference/u);

      const seed = await createAutomation("Synthetic allowed isolated run");
      const seedRun = await runNow(seed.id);
      const bob = (await (await call("bob", "/me")).json()).user;
      await connectSyntheticCopilot(stateDir, bob.id);
      assert.ok(seedRun.resultId);
      const publicHeaders = (profileId: string) => ({
        "x-grogu-profile": profileId,
        "x-alcove-capabilities": "automations-public-v1, automation-results-v1",
      });
      const publicCall = (subject: string, profileId: string, route: string, init?: RequestInit) =>
        call(subject, route, {
          ...init,
          headers: mergeRequestHeaders(publicHeaders(profileId), init?.headers),
        });
      const publish = (id: string, method: "PUT" | "DELETE") =>
        publicCall("alice", alice.id, `/automations/${id}/publication`, { method });
      const follow = (method: "PUT" | "DELETE") =>
        publicCall("bob", bob.id, `/automations/${seed.id}/follow`, { method });
      const publicRuns = `/automations/public/${seed.id}/runs`;
      assert.equal((await publish(member.id, "PUT")).status, 404);
      assert.equal((await publish(seed.id, "PUT")).status, 200);
      assert.equal((await publicCall("bob", bob.id, publicRuns)).status, 404);
      assert.equal((await follow("PUT")).status, 200);
      const ownerResultResponse = await publicCall(
        "alice",
        alice.id,
        `/automations/${seed.id}/runs/${seedRun.resultId}`,
      );
      assert.equal(ownerResultResponse.status, 200);
      const ownerResult = (await ownerResultResponse.json()).run;
      const followerResultResponse = await publicCall(
        "bob",
        bob.id,
        `${publicRuns}/${seedRun.resultId}`,
      );
      assert.equal(followerResultResponse.status, 200);
      const followerResult = (await followerResultResponse.json()).run;
      assert.deepEqual(followerResult, {
        id: seedRun.resultId,
        runAtMs: ownerResult.runAtMs,
        completedAtMs: ownerResult.completedAtMs,
        text: ownerResult.text,
      });
      assert.deepEqual((await (await publicCall("bob", bob.id, publicRuns)).json()).runs, [
        followerResult,
      ]);
      assert.equal(
        (await publicCall("bob", bob.id, `/automations/${seed.id}/runs/${seedRun.resultId}`))
          .status,
        404,
      );
      assert.equal((await follow("DELETE")).status, 204);
      assert.equal((await publicCall("bob", bob.id, publicRuns)).status, 404);
      assert.equal((await follow("PUT")).status, 200);
      assert.equal((await publish(seed.id, "DELETE")).status, 200);
      assert.equal(
        (await publicCall("bob", bob.id, `${publicRuns}/${seedRun.resultId}`)).status,
        404,
      );
      const foreign = await createAutomation(
        "Synthetic foreign isolated run",
        "isolated",
        "bob",
        bob.id,
      );
      const foreignRun = await runNow(foreign.id, "bob", bob.id);
      assert.ok(seedRun.runChatId);
      assert.ok(memberRun.runChatId);
      assert.ok(foreignRun.runChatId);
      isolationTargets = {
        isolated: `agent:protected:family:${alice.id}:${seedRun.runChatId}`,
        member: `agent:protected:family:${alice.id}:${memberRun.runChatId}`,
        unclassified: `agent:protected:family:${alice.id}:${aliceGrogu}`,
        foreign: `agent:protected:family:${bob.id}:${foreignRun.runChatId}`,
      };
      const isolated = await createAutomation("Synthetic isolation probe");
      const manualStart = requests.length;
      await runNow(isolated.id);
      checkIsolatedRequests(manualStart);
      const enabled = await automationCall(`/automations/${isolated.id}`, {
        method: "PATCH",
        headers: { "if-match": isolated.version },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(enabled.status, 200, await enabled.clone().text());
      const delivery = waitForDelivery(isolated.id, "scheduled");
      const scheduledStart = requests.length;
      t.mock.timers.tick(60_000);
      await delivery;
      checkIsolatedRequests(scheduledStart);
      const paced = await automationCall(`/automations/${isolated.id}`);
      assert.equal(paced.status, 200, await paced.clone().text());
      const pacedAutomation = (await paced.json()).automation;
      assert.equal(pacedAutomation.nextCheckReason, "model");
      assert.equal(pacedAutomation.nextCheckAt, new Date(now + 180_000).toISOString());

      t.mock.timers.reset();
      return;
    }
    const bob = (await (await call("bob", "/me")).json()).user;
    await connectSyntheticCopilot(stateDir, bob.id);
    const aliceTravel = await chat("alice", "travel");
    const bobGrogu = await chat("bob", "grogu");
    const bobTravel = await chat("bob", "travel");
    const automationCatalogResponse = await call("alice", "/automations/catalog", {
      headers: {
        "x-grogu-profile": alice.id,
        "x-alcove-capabilities": "automations-chat-v1",
      },
    });
    assert.equal(
      automationCatalogResponse.status,
      200,
      await automationCatalogResponse.clone().text(),
    );
    const automationCatalog = await automationCatalogResponse.json();
    assert.equal(automationCatalog.capabilities.automations.chat?.list, true);
    const beforeCombined = requests.length;
    await turn("alice", alice.id, aliceGrogu, "Remember and inspect my automations", true);
    const combinedRequests = requests.slice(beforeCombined);
    const toolSets = combinedRequests.map((request) =>
      (request.tools ?? []).map((tool) => tool.function.name),
    );
    assert.ok(
      toolSets.some(
        (names) => names.includes("memory_store") && names.includes("automations_list"),
      ),
      JSON.stringify(toolSets),
    );
    const toolOutputs = combinedRequests.flatMap((request) =>
      request.messages.flatMap((message) =>
        message.role === "tool" && typeof message.content === "string"
          ? [JSON.parse(message.content)]
          : [],
      ),
    );
    assert.ok(toolOutputs.some((output) => output.writeApplied === false));
    await turn("alice", alice.id, aliceGrogu, "Recall lighthouse");
    const list = await (
      await call("alice", "/memory", { headers: { "x-grogu-profile": alice.id } })
    ).json();
    assert.equal(list.notes.length, 1);
    assert.match(
      await turn("alice", alice.id, aliceTravel, "Recall lighthouse"),
      /Synthetic blue lighthouse preference/u,
    );
    const bobSearch = await turn("bob", bob.id, bobGrogu, "Recall lighthouse");
    assert.match(bobSearch, /results/u);
    assert.doesNotMatch(bobSearch, /Synthetic blue lighthouse preference/u);
    const bobRead = await turn("bob", bob.id, bobTravel, `Read ${list.notes[0].name}`);
    assert.match(bobRead, /not_found/u);
    assert.doesNotMatch(bobRead, /Synthetic blue lighthouse preference/u);
    const note = await (
      await call("alice", `/memory/${list.notes[0].id}`, {
        headers: { "x-grogu-profile": alice.id },
      })
    ).json();
    assert.match(note.text, /Synthetic blue lighthouse preference/u);
    const ciphertext = await readFile(
      path.join(
        usersDir,
        authorizedUserFilesDirectory(alice.id),
        "member-memory",
        list.notes[0].name,
      ),
    );
    assert.equal(isStorageValueEncrypted(ciphertext), true);
    assert.equal(ciphertext.includes("Synthetic blue lighthouse preference"), false);
    assert.deepEqual(
      (await (await call("bob", "/memory", { headers: { "x-grogu-profile": bob.id } })).json())
        .notes,
      [],
    );
    assert.equal(
      (await call("bob", `/memory/${list.notes[0].id}`, { headers: { "x-grogu-profile": bob.id } }))
        .status,
      404,
    );
    assert.doesNotMatch(
      await turn("bob", bob.id, bobTravel, "Recall forbidden workspace"),
      /Synthetic forbidden workspace memory/u,
    );
    assert.equal(
      (
        await call("bob", `/chats/${aliceGrogu}/turns`, {
          method: "POST",
          headers: { "x-grogu-profile": alice.id },
          body: JSON.stringify({ provider: "sparky", text: "Recall lighthouse" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (await call("bob", "/memory", { headers: { "x-grogu-profile": alice.id } })).status,
      403,
    );
    const notePath = path.join(
      usersDir,
      authorizedUserFilesDirectory(alice.id),
      "member-memory",
      list.notes[0].name,
    );
    const beforeRevocation = await readFile(notePath);
    assert.equal(await app.revokeProfile(alice.id), true);
    assert.notEqual(
      (await call("alice", "/memory", { headers: { "x-grogu-profile": alice.id } })).status,
      200,
    );
    assert.deepEqual(await readFile(notePath), beforeRevocation);
    assert.doesNotMatch(JSON.stringify(requests), /Synthetic forbidden workspace memory/u);
  });
}

void test("deleting another member's chat frees quota for a running turn", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-quota-http-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject });
  }
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  t.after(() => proceed.resolve());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot: await root(stateDir),
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 165_000, userBytes: 165_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      async run(turn) {
        started.resolve();
        await proceed.promise;
        try {
          await turn.files.write(`chats/${turn.id}/output.txt`, "x".repeat(55_000));
          written.resolve();
        } catch (error) {
          written.reject(error);
          throw error;
        }
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (user: string, route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", user);
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const alice = (await (await call("alice", "/me")).json()).user;
  const createChat = async (user: string) => {
    const response = await call(user, "/chats", { method: "POST", body: "{}" });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.chat;
  };
  const aliceChat = await createChat("alice");
  const bobChat = await createChat("bob");
  const running = await call("alice", `/chats/${aliceChat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": alice.id },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(running.status, 200);
  await started.promise;
  const deleted = await call("bob", `/chats/${bobChat.id}`, {
    method: "DELETE",
    headers: { "if-match": bobChat.version },
  });
  assert.equal(deleted.status, 204);
  proceed.resolve();
  await written.promise;
  await running.text();
});

void test("side chats fork their parent, stay hidden without negotiation, and are deleted with it", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-side-chats-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject });
  }
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  t.after(() => proceed.resolve());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const userBytes = 400_000;
  const storageLimits = { globalBytes: 800_000, userBytes, freeFloorBytes: 1 };
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits,
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      mainJournalWorker: syntheticHistoryWorker,
      async run(turn) {
        if (turn.input.text === "Hello") {
          started.resolve();
          await proceed.promise;
        }
        await publishSyntheticReply(turn, `Answer to ${turn.input.text}`);
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const negotiated = "side-chats-v1";
  const call = (user: string, route: string, init?: RequestInit, capabilities = negotiated) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", user);
    headers.set("content-type", "application/json");
    if (capabilities) {
      headers.set("x-alcove-capabilities", capabilities);
    }
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const seed = async (profileId: string, chatId: string, question: string) => {
    const response = await call("alice", `/chats/${chatId}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": profileId },
      body: JSON.stringify({
        provider: "anthropic",
        text: question,
        credential: { accessToken: "synthetic-only" },
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(await response.text(), /"type":"done"/);
  };
  const profileOf = async (user: string) => (await (await call(user, "/me")).json()).user.id;
  const aliceId = await profileOf("alice");
  const bobId = await profileOf("bob");
  assert.equal((await (await call("alice", "/me")).json()).capabilities.sideChats, true);
  assert.equal(
    (await (await call("alice", "/me", {}, "")).json()).capabilities.sideChats,
    undefined,
  );

  const createChat = async (user: string) => {
    const response = await call(user, "/chats", { method: "POST", body: "{}" });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).chat as { id: string; version: string };
  };
  const startSide = (
    user: string,
    profileId: string,
    chatId: string,
    body: Record<string, unknown>,
    capabilities = negotiated,
  ) =>
    call(
      user,
      `/chats/${chatId}/side`,
      { method: "POST", headers: { "x-grogu-profile": profileId }, body: JSON.stringify(body) },
      capabilities,
    );
  const readChat = async (user: string, chatId: string, capabilities = negotiated) => {
    const response = await call(user, `/chats/${chatId}`, {}, capabilities);
    return { status: response.status, chat: (await response.json()).chat };
  };
  const listed = async (user: string, capabilities = negotiated) =>
    (await (await call(user, "/chats", {}, capabilities)).json()).chats as {
      id: string;
      side?: unknown;
    }[];

  const parent = await createChat("alice");
  const requestId = randomUUID();
  const empty = await startSide("alice", aliceId, parent.id, { requestId });
  assert.equal(empty.status, 422);
  assert.equal((await empty.json()).error.code, "side_unavailable");

  await seed(aliceId, parent.id, "Plan the trip");
  assert.equal((await startSide("alice", aliceId, parent.id, { requestId }, "")).status, 404);
  assert.equal((await startSide("alice", aliceId, parent.id, {})).status, 400);
  assert.equal((await startSide("alice", bobId, parent.id, { requestId })).status, 403);
  assert.equal((await startSide("bob", bobId, parent.id, { requestId })).status, 404);

  const usage = await (await call("alice", "/storage/chats")).json();
  storageLimits.userBytes = usage.usedBytes + 33_000;
  try {
    const overQuota = await startSide("alice", aliceId, parent.id, { requestId });
    assert.equal(overQuota.status, 413);
    assert.equal((await overQuota.json()).error.code, "quota_exceeded");
    assert.equal(
      (await listed("alice")).some(({ side }) => side !== undefined),
      false,
      "a refused fork leaves no side chat",
    );
  } finally {
    storageLimits.userBytes = userBytes;
  }

  const created = await startSide("alice", aliceId, parent.id, { requestId, title: "Detour" });
  assert.equal(created.status, 201);
  const createdSide: unknown = await created.json();
  assert.ok(Value.Check(ProtectedCreateSideChatResponseSchema, createdSide));
  const { chat: sideChat } = createdSide;
  assert.ok(sideChat.side);
  assert.equal(sideChat.title, "Detour");
  assert.equal(sideChat.side.parentId, parent.id);
  assert.equal(sideChat.side.forkedAt.messageCount, 2);
  const replayed = await startSide("alice", aliceId, parent.id, { requestId, title: "Detour" });
  assert.equal(replayed.status, 201);
  assert.equal((await replayed.json()).chat.id, sideChat.id);

  const read = await readChat("alice", sideChat.id);
  assert.equal(read.chat.side.parentId, parent.id);
  assert.deepEqual(read.chat.messages, []);
  assert.equal((await readChat("alice", sideChat.id, "")).chat.side, undefined);
  const mainResponse = await call(
    "alice",
    "/conversations/main",
    { headers: { "x-grogu-profile": aliceId } },
    "automation-conversations-v1",
  );
  assert.equal(mainResponse.status, 200, await mainResponse.clone().text());
  const main: unknown = await mainResponse.json();
  assert.ok(isRecord(main) && typeof main.chatId === "string");
  const mainId = main.chatId;
  const compareIds = (left: string, right: string) => left.localeCompare(right);
  assert.deepEqual(
    (await listed("alice")).map(({ id }) => id).toSorted(compareIds),
    [mainId, parent.id, sideChat.id].toSorted(compareIds),
  );
  const legacyList = await listed("alice", "");
  assert.deepEqual(
    legacyList.map(({ id }) => id).toSorted(compareIds),
    [mainId, parent.id].toSorted(compareIds),
  );
  assert.equal(legacyList[0]?.side, undefined);
  const artifactsOf = (chatId: string, capabilities = negotiated) =>
    call(
      "alice",
      `/chats/${chatId}/artifacts`,
      { headers: { "x-grogu-profile": aliceId } },
      capabilities,
    );
  assert.equal((await artifactsOf(sideChat.id)).status, 200);
  assert.equal((await artifactsOf(sideChat.id, "")).status, 404);
  assert.equal((await artifactsOf(parent.id, "")).status, 200);

  // Sending a side reply to the main chat needs the negotiation, a profile and a finished side reply.
  await seed(aliceId, sideChat.id, "Side question");
  const sideReply = (await readChat("alice", sideChat.id)).chat.messages.find(
    (message: { role: string }) => message.role === "assistant",
  );
  const sendBack = (
    user: string,
    profileId: string,
    chatId: string,
    body: Record<string, unknown>,
    capabilities = negotiated,
  ) =>
    call(
      user,
      `/chats/${chatId}/side/return`,
      { method: "POST", headers: { "x-grogu-profile": profileId }, body: JSON.stringify(body) },
      capabilities,
    );
  const sendRequest = { requestId: randomUUID(), messageIds: [sideReply.id], note: "Use this" };
  assert.equal((await sendBack("alice", aliceId, sideChat.id, sendRequest, "")).status, 404);
  assert.equal((await sendBack("alice", bobId, sideChat.id, sendRequest)).status, 403);
  assert.equal((await sendBack("bob", bobId, sideChat.id, sendRequest)).status, 404);
  assert.equal(
    (await sendBack("alice", aliceId, sideChat.id, { requestId: sendRequest.requestId })).status,
    400,
  );
  assert.equal(
    (
      await sendBack("alice", aliceId, sideChat.id, {
        ...sendRequest,
        messageIds: [sideReply.id, randomUUID(), randomUUID(), randomUUID()],
      })
    ).status,
    400,
  );
  const notSide = await sendBack("alice", aliceId, parent.id, sendRequest);
  assert.equal(notSide.status, 422);
  assert.equal((await notSide.json()).error.code, "side_unavailable");
  const sent = await sendBack("alice", aliceId, sideChat.id, sendRequest);
  assert.equal(sent.status, 200);
  const sentBody = await sent.json();
  assert.equal(sentBody.parent.id, parent.id);
  assert.deepEqual(sentBody.message.sideNote, { chatId: sideChat.id, title: "Detour" });
  assert.equal(sentBody.message.text, "Use this\n\nAnswer to Side question");
  const returned = (await readChat("alice", parent.id)).chat;
  assert.equal(returned.version, sentBody.parent.version);
  assert.deepEqual(returned.messages.at(-1), sentBody.message);
  assert.equal((await readChat("alice", parent.id, "")).chat.messages.at(-1).sideNote, undefined);
  const resent = await sendBack("alice", aliceId, sideChat.id, sendRequest);
  assert.equal(resent.status, 200);
  assert.deepEqual((await resent.json()).message, sentBody.message);
  assert.equal((await readChat("alice", parent.id)).chat.messages.length, returned.messages.length);

  // A side chat's own side chat branches from the same parent; the third chat fills the budget.
  const second = await startSide("alice", aliceId, sideChat.id, { requestId: randomUUID() });
  assert.equal(second.status, 201);
  const secondChat = (await second.json()).chat;
  assert.equal(secondChat.side.parentId, parent.id);
  const full = await startSide("alice", aliceId, parent.id, { requestId: randomUUID() });
  assert.equal(full.status, 422);
  assert.equal((await full.json()).error.code, "chat_limit_reached");

  // Deleting the parent waits while any of its side chats is running.
  const running = await call("alice", `/chats/${secondChat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": aliceId },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(running.status, 200);
  await started.promise;
  const busy = await call("alice", `/chats/${parent.id}`, {
    method: "DELETE",
    headers: { "if-match": (await readChat("alice", parent.id)).chat.version },
  });
  assert.equal(busy.status, 409);
  assert.equal((await readChat("alice", sideChat.id)).status, 200);

  // The main chat takes no new reply while it is running.
  const parentRun = await call("alice", `/chats/${parent.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": aliceId },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(parentRun.status, 200);
  const busySend = await sendBack("alice", aliceId, sideChat.id, {
    requestId: randomUUID(),
    messageIds: [sideReply.id],
  });
  assert.equal(busySend.status, 409);
  assert.equal((await busySend.json()).error.code, "busy");
  proceed.resolve();
  await running.text();
  await parentRun.text();

  // Every new send is charged to the member. A full account refuses it, but a retry still answers.
  await seed(aliceId, sideChat.id, "x".repeat(10_000));
  const longReply = (await readChat("alice", sideChat.id)).chat.messages.findLast(
    (message: { role: string }) => message.role === "assistant",
  );
  const beforeSends = (await readChat("alice", parent.id)).chat.messages.length;
  let accepted = 0;
  let refused: Response | undefined;
  while (!refused && accepted < 60) {
    const next = await sendBack("alice", aliceId, sideChat.id, {
      requestId: randomUUID(),
      messageIds: [longReply.id],
    });
    if (next.status === 413) {
      refused = next;
    } else {
      assert.equal(next.status, 200);
      accepted++;
    }
  }
  assert.ok(refused, "the account never reached its storage limit");
  assert.equal((await refused.json()).error.code, "quota_exceeded");
  assert.equal((await readChat("alice", parent.id)).chat.messages.length, beforeSends + accepted);
  assert.equal((await sendBack("alice", aliceId, sideChat.id, sendRequest)).status, 200);

  const deleted = await call("alice", `/chats/${parent.id}`, {
    method: "DELETE",
    headers: { "if-match": (await readChat("alice", parent.id)).chat.version },
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(
    (await deleted.json()).deletedSideChats.toSorted(),
    [sideChat.id, secondChat.id].toSorted(),
  );
  for (const id of [parent.id, sideChat.id, secondChat.id]) {
    assert.equal((await readChat("alice", id)).status, 404);
  }

  // Clients that did not negotiate side chats keep the empty delete response; the cascade still runs.
  const legacyParent = await createChat("alice");
  await seed(aliceId, legacyParent.id, "Another plan");
  const legacySide = (
    await (await startSide("alice", aliceId, legacyParent.id, { requestId: randomUUID() })).json()
  ).chat;
  const legacyDelete = await call(
    "alice",
    `/chats/${legacyParent.id}`,
    {
      method: "DELETE",
      headers: { "if-match": (await readChat("alice", legacyParent.id)).chat.version },
    },
    "",
  );
  assert.equal(legacyDelete.status, 204);
  assert.equal((await readChat("alice", legacySide.id)).status, 404);
});

void test("chat reads return one page only to clients that ask for it", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-chat-pages-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject: "alice" });
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice"] },
    verifyIdentity: async () => ({
      issuer: "https://identity.example",
      subject: "alice",
      kind: "human",
      sessionId: createHash("sha256").update("alice").digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 4_000_000, userBytes: 2_000_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      mainJournalWorker: syntheticHistoryWorker,
      run: (turn) => publishSyntheticReply(turn, `Answer to ${turn.input.text}`),
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const pages = "chat-pages-v1, side-chats-v1";
  const call = (route: string, capabilities = pages, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", "alice");
    headers.set("content-type", "application/json");
    if (capabilities) {
      headers.set("x-alcove-capabilities", capabilities);
    }
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const profileId = (await (await call("/me")).json()).user.id;
  const seed = async (chatId: string, question: string) => {
    const response = await call(`/chats/${chatId}/turns`, pages, {
      method: "POST",
      headers: { "x-grogu-profile": profileId },
      body: JSON.stringify({
        provider: "anthropic",
        text: question,
        credential: { accessToken: "synthetic-only" },
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(await response.text(), /"type":"done"/);
  };
  const read = async (chatId: string, query = "", capabilities = pages) => {
    const response = await call(`/chats/${chatId}${query}`, capabilities);
    return { status: response.status, body: await response.json() };
  };
  const created = await call("/chats", pages, { method: "POST", body: "{}" });
  assert.equal(created.status, 200, await created.clone().text());
  const parent = (await created.json()).chat as { id: string };
  for (const question of ["First", "Second", "Third"]) {
    await seed(parent.id, question);
  }

  const full = await read(parent.id);
  assert.equal(full.body.chat.messages.length, 6);
  assert.equal("page" in full.body, false);
  const legacy = await read(parent.id, "?limit=1", "");
  assert.equal(legacy.body.chat.messages.length, 6);
  assert.equal("page" in legacy.body, false);

  const newest = await read(parent.id, "?limit=1");
  assert.ok(Value.Check(ProtectedChatResponseSchema, newest.body));
  assert.deepEqual(newest.body.chat.messages, full.body.chat.messages.slice(4));
  assert.deepEqual(newest.body.page, { start: 4, total: 6 });
  const anchor = encodeURIComponent(newest.body.chat.messages[0]!.id);
  const older = await read(parent.id, `?limit=2&before=${anchor}`);
  assert.deepEqual(older.body.chat.messages, full.body.chat.messages.slice(2, 4));
  assert.deepEqual(older.body.page, { start: 2, total: 6 });
  await seed(parent.id, "Fourth");
  const window = await read(parent.id, `?limit=1&from=${anchor}`);
  assert.deepEqual(window.body.chat.messages.slice(0, 2), newest.body.chat.messages);
  assert.deepEqual(window.body.page, { start: 4, total: 8 });
  assert.deepEqual((await read(parent.id, "?limit=1&from=gone")).body.page, {
    start: 6,
    total: 8,
    reset: true,
  });
  for (const query of ["?limit=0", "?from=gone", "?limit=1&cursor=1"]) {
    const refused = await read(parent.id, query);
    assert.equal(refused.status, 400, query);
    assert.equal(refused.body.error.code, "invalid_request");
  }

  // A side chat counts its messages from the fork, so it is always read whole.
  const side = await call(`/chats/${parent.id}/side`, pages, {
    method: "POST",
    headers: { "x-grogu-profile": profileId },
    body: JSON.stringify({ requestId: randomUUID() }),
  });
  assert.equal(side.status, 201, await side.clone().text());
  const sideId = (await side.json()).chat.id;
  await seed(sideId, "Side one");
  await seed(sideId, "Side two");
  const sideRead = await read(sideId, "?limit=1");
  assert.equal(sideRead.body.chat.messages.length, 4);
  assert.equal("page" in sideRead.body, false);
});

void test("a new turn hides the previous issue before it publishes a successful terminal event", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-latest-turn-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const issuer = "https://identity.example";
  await addProtectedSubject(stateDir, { issuer, subject: "alice" });
  const origin = "https://family.example";
  const answering = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: issuer,
    stateDir,
    usersRoot: await root(stateDir),
    directory: { issuer, allowedSubjects: ["alice"] },
    verifyIdentity: async () => ({
      issuer,
      subject: "alice",
      kind: "human",
      sessionId: createHash("sha256").update("alice").digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 400_000, userBytes: 200_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic" }],
      async run(turn) {
        await turn.delta("A reply.");
        if (turn.input.text === "Fail") {
          throw new Error("Synthetic stream failure");
        }
        const publish = await admitSyntheticReply(turn);
        answering.resolve();
        await finish.promise;
        await publish("A reply.");
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (route: string, body?: object, profileId?: string) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...(body && { method: "POST", body: JSON.stringify(body) }),
        headers: {
          origin,
          cookie: "alice",
          "content-type": "application/json",
          "x-alcove-capabilities": "latest-turn-issue-v1",
          ...(profileId && { "x-grogu-profile": profileId }),
        },
      }),
    );
  const profileId = (await (await call("/me")).json()).user.id;
  const created = await call("/chats", {}, profileId);
  assert.equal(created.status, 200, await created.clone().text());
  const { chat } = await created.json();
  const route = `/chats/${chat.id}`;
  const send = (text: string) =>
    call(
      `${route}/turns`,
      {
        provider: "anthropic",
        text,
        credential: { accessToken: "synthetic-only" },
      },
      profileId,
    );
  const issue = async () =>
    (await (await call(route, undefined, profileId)).json()).latestTurnIssue;
  assert.match(await (await send("Fail")).text(), /"reason":"sdk_error"/u);
  assert.equal((await issue())?.outcome, "failed");
  const response = await send("Succeed");
  assert.equal(response.status, 200);
  try {
    await answering.promise;
    assert.equal(await issue(), null);
  } finally {
    finish.resolve();
  }
  const chunks = response.body!.pipeThrough(new TextDecoderStream());
  for await (const chunk of chunks) {
    if (chunk.includes('"type":"done"')) {
      assert.equal(await issue(), null);
      return;
    }
  }
  assert.fail("The successful turn did not publish done.");
});

void test("the widget stream event names the earlier widget of the same title in its chat", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-widget-chain-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject: "alice" });
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 400_000, userBytes: 200_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      // Each turn saves two widgets titled with its own text, as two show_widget calls would.
      async run(turn) {
        const publish = await admitSyntheticReply(turn);
        const widgets: NonNullable<ProtectedMessage["widgets"]> = [];
        for (let copy = 0; copy < 2; copy++) {
          const title = turn.input.text;
          const document = await createCanvasDocument(
            { title, html: "<p>x</p>" },
            { storage: { files: turn.files, directory: `chats/${turn.id}/widgets` } },
          );
          const widget = { id: document.id, title };
          widgets.push(widget);
          await turn.widget(widget);
        }
        await turn.delta("Done.");
        await publish("Done.", { widgets });
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", "alice");
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const aliceId = (await (await call("/me")).json()).user.id;
  const { chat } = await (await call("/chats", { method: "POST", body: "{}" })).json();
  const streamedWidgets = async (text: string) => {
    const response = await call(`/chats/${chat.id}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": aliceId },
      body: JSON.stringify({
        provider: "anthropic",
        text,
        credential: { accessToken: "synthetic-only" },
      }),
    });
    return (await response.text())
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "widget")
      .map(({ id, title, replaces }) => ({ id, title, replaces }));
  };
  const earlier = (await streamedWidgets("Plan")).at(-1)?.id;
  assert.ok(earlier);
  const plan = await streamedWidgets("Plan");
  assert.equal(plan.length, 2);
  assert.equal(plan[0]?.replaces, earlier, "a later turn replaces the chat's saved widget");
  assert.equal(plan[1]?.replaces, plan[0]?.id, "a widget replaces the one before it in the turn");
  const fresh = await streamedWidgets("Fresh");
  assert.equal(fresh[0]?.replaces, undefined);
  assert.equal(fresh[1]?.replaces, fresh[0]?.id);
});

void test("artifact pages expose only owned saved content through guarded reads", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-artifacts-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await prepareProtectedSharedState(stateDir, () => {});
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    encryption,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("This fixture does not steer turns.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (user: string, route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", user);
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const alice = (await (await call("alice", "/me")).json()).user;
  const bob = (await (await call("bob", "/me")).json()).user;
  const chatResponse = await call("alice", "/chats", {
    method: "POST",
    body: '{"title":"Synthetic chat"}',
  });
  assert.equal(chatResponse.status, 200, await chatResponse.clone().text());
  const { chat } = await chatResponse.json();
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: alice.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  t.after(() => files.dispose());
  const widget = await createCanvasDocument(
    { title: "Synthetic widget", html: "<p>widget content</p>" },
    { storage: { files, directory: `chats/${chat.id}/widgets` } },
  );
  await files.write(`chats/${chat.id}/widgets/cv_${"a".repeat(32)}/index.html`, "draft");
  const generatedName = `artifact-${randomUUID()}-portugal-itinerary.html`;
  await files.write(`chats/${chat.id}/artifacts/${generatedName}`, "<p>generated content</p>");
  for (let index = 0; index < 100; index++) {
    await files.write(`chats/${chat.id}/web-fetch/file-${String(index).padStart(3, "0")}.txt`, "x");
  }
  const profile = { "x-grogu-profile": alice.id };
  assert.equal((await call("alice", "/artifacts")).status, 403);
  assert.equal((await call("bob", "/artifacts", { headers: profile })).status, 403);
  assert.equal(
    (await call("alice", "/artifacts?cursor=invalid", { headers: profile })).status,
    400,
  );
  const first = await (await call("alice", "/artifacts", { headers: profile })).json();
  assert.equal(first.artifacts.length, 100);
  assert.ok(first.nextCursor);
  const second = await (
    await call("alice", `/artifacts?cursor=${first.nextCursor}`, { headers: profile })
  ).json();
  const all = [...first.artifacts, ...second.artifacts];
  assert.equal(all.length, 102);
  assert.equal(second.nextCursor, undefined);
  assert.equal(new Set(all.map((item: { id: string }) => item.id)).size, 102);
  assert.ok(
    all.every(
      (item: { chatId: string; chatTitle: string; updatedAt: number }) =>
        item.chatId === chat.id &&
        item.chatTitle === chat.title &&
        item.updatedAt === chat.updatedAt,
    ),
  );
  assert.ok(
    all.some(
      (item: { kind: string; id: string; title?: string }) =>
        item.kind === "widget" && item.id === widget.id && item.title === "Synthetic widget",
    ),
  );
  const generatedId = `generated~${chat.id}~${generatedName}`;
  assert.ok(
    all.some(
      (item: { kind: string; id: string; name?: string }) =>
        item.kind === "file" && item.id === generatedId && item.name === "portugal itinerary.html",
    ),
  );
  assert.deepEqual(
    (
      await (
        await call("bob", "/artifacts", {
          headers: { "x-grogu-profile": bob.id },
        })
      ).json()
    ).artifacts,
    [],
  );
  const versioned = (items: Array<{ id: string; version?: string }>, id: string) =>
    items.find((item) => item.id === id)?.version;
  assert.equal(versioned(all, widget.id), widget.id);
  assert.match(versioned(all, generatedId) ?? "", /^[a-f0-9]{64}$/);
  const otherChat = (
    await (
      await call("alice", "/chats", { method: "POST", body: '{"title":"Per-chat artifacts"}' })
    ).json()
  ).chat;
  const otherName = `artifact-${randomUUID()}-notes.html`;
  await files.write(`chats/${otherChat.id}/artifacts/${otherName}`, "<p>internal work</p>");
  const fileHeaders = { ...profile, "x-alcove-capabilities": "files-v1" };
  const requested = await call("alice", `/chats/${otherChat.id}/files`, {
    method: "POST",
    headers: fileHeaders,
    body: JSON.stringify({
      action: "create",
      filename: "notes.html",
      encoding: "utf8",
      content: "<p>first</p>",
    }),
  });
  assert.equal(requested.status, 200, await requested.clone().text());
  const saved = (await requested.json()).artifact;
  const otherRoute = `/chats/${otherChat.id}/artifacts`;
  assert.equal((await call("alice", otherRoute)).status, 403);
  assert.equal(
    (await call("bob", otherRoute, { headers: { "x-grogu-profile": bob.id } })).status,
    404,
  );
  assert.equal((await call("alice", "/chats/missing/artifacts", { headers: profile })).status, 404);
  const firstVersion = await (await call("alice", otherRoute, { headers: profile })).json();
  assert.deepEqual(
    firstVersion.artifacts.map((item: { chatId: string }) => item.chatId),
    [otherChat.id],
  );
  const repeatVersion = await (await call("alice", otherRoute, { headers: profile })).json();
  assert.equal(repeatVersion.artifacts[0].version, firstVersion.artifacts[0].version);
  const updated = await call("alice", `/chats/${otherChat.id}/files`, {
    method: "POST",
    headers: fileHeaders,
    body: JSON.stringify({
      action: "update",
      id: saved.id,
      expectedVersion: saved.version,
      encoding: "utf8",
      content: "<p>second</p>",
    }),
  });
  assert.equal(updated.status, 200, await updated.clone().text());
  const changedVersion = await (await call("alice", otherRoute, { headers: profile })).json();
  assert.notEqual(changedVersion.artifacts[0].version, firstVersion.artifacts[0].version);
  assert.equal((await call("bob", `/files/${generatedId}`)).status, 404);
  assert.equal((await call("bob", `/chats/${chat.id}/widgets/${widget.id}`)).status, 404);
  assert.equal(
    (
      await call("alice", `/files/${generatedId}`, {
        headers: { "x-grogu-profile": bob.id },
      })
    ).status,
    403,
  );
  const download = await call("alice", `/files/${generatedId}`, { headers: profile });
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.equal(await download.text(), "<p>generated content</p>");
  let migrated: ProtectedMemberArtifact | undefined;
  let fileCursor: string | undefined;
  do {
    const pageResponse = await call(
      "alice",
      `/chats/${chat.id}/artifacts${fileCursor ? `?cursor=${fileCursor}` : ""}`,
      { headers: fileHeaders },
    );
    assert.equal(pageResponse.status, 200, await pageResponse.clone().text());
    const page = await pageResponse.json();
    assert.ok(Value.Check(ProtectedMemberArtifactsSchema, page));
    migrated = page.artifacts.find((item) => item.kind === "file" && item.name === generatedName);
    fileCursor = page.nextCursor;
  } while (!migrated && fileCursor);
  assert.ok(migrated);
  const renamed = await call("alice", `/chats/${chat.id}/files`, {
    method: "POST",
    headers: fileHeaders,
    body: JSON.stringify({
      action: "rename",
      id: migrated.id,
      expectedVersion: migrated.version,
      filename: "trip.html",
    }),
  });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const renamedFiles = (await (await call("alice", "/files", { headers: profile })).json()).files;
  assert.equal(
    renamedFiles.find((item: { id: string }) => item.id === generatedId).name,
    "trip.html",
  );
  assert.equal(
    await (await call("alice", `/files/${generatedId}`, { headers: profile })).text(),
    "<p>generated content</p>",
  );
  assert.match(
    (
      await (
        await call("alice", `/chats/${chat.id}/widgets/${widget.id}`, {
          headers: profile,
        })
      ).json()
    ).html,
    /widget content/,
  );
});

void test("fixture blocks egress from work that outlives its test", () => {
  const script = `
    import { test } from "node:test";
    import { installFixtureFetch } from "./grogu/protected/test-fetch-guard.ts";
    globalThis.fetch = async () => new Response("escaped");
    const controller = new AbortController();
    test("cancelled fixture", { signal: controller.signal }, async (child) => {
      const release = Promise.withResolvers();
      installFixtureFetch(child, async () => new Response("blocked"), async () => {}, () => false);
      child.after(() => release.resolve());
      setImmediate(() => controller.abort());
      await release.promise;
      await new Promise((resolve) => setImmediate(resolve));
      const result = await fetch("https://outside.invalid");
      process.stdout.write("late fetch: " + await result.text() + "\\n");
    });
  `;
  const child = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.match(child.stdout, /late fetch: blocked/);
  assert.doesNotMatch(child.stdout, /late fetch: escaped/);
});

void test("Family HTTP isolates chats, relays device authorization, and durably revokes sessions", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-test-${randomUUID()}`);
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "users");
  const bundleDir = path.join(stateDir, "bundle");
  await Promise.all([
    mkdir(usersDir, { recursive: true, mode: 0o700 }),
    mkdir(path.join(bundleDir, "assets"), { recursive: true, mode: 0o700 }),
  ]);
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    assert.equal(
      await addProtectedSubject(stateDir, { issuer: "https://synthetic.example", subject }),
      "added",
    );
  }
  await Promise.all([
    writeFile(path.join(bundleDir, "index.html"), "<h1>Family notebook</h1>"),
    writeFile(path.join(bundleDir, "assets/index-Family.js"), "export {};"),
    writeFile(path.join(bundleDir, "assets/notebook-Ab12_cd.woff2"), "wOF2"),
    symlink("../index.html", path.join(bundleDir, "assets/index-Symlink.js")),
  ]);
  const release = Promise.withResolvers<void>();
  const renameStarted = Promise.withResolvers<void>();
  const releaseRename = Promise.withResolvers<void>();
  const shutdownApps: Array<() => Promise<void>> = [];
  t.after(async () => {
    release.resolve();
    releaseRename.resolve();
    await Promise.all(shutdownApps.map((shutdown) => shutdown()));
  });
  const staticClient = await createProtectedStaticClient(await root(bundleDir));
  const usersRoot = await root(usersDir);
  const expiresAt = Date.now() + 120_000;
  const verifyIdentity: ProtectedIdentityVerifier = async (request) => {
    const subject = request.headers.get("cookie")?.slice("synthetic=".length);
    if (subject !== "alice" && subject !== "bob" && subject !== "carol") {
      throw new ProtectedError(401, "unauthorized", "Sign in.");
    }
    let revalidations = 0;
    return {
      issuer: "https://synthetic.example",
      subject,
      kind: "human",
      expiresAt,
      sessionId: createHash("sha256").update(subject).digest("hex"),
      assertCurrent() {},
      async revalidate() {
        if (request.headers.has("x-synthetic-hold-rename") && ++revalidations === 2) {
          renameStarted.resolve();
          await releaseRename.promise;
        }
      },
    };
  };
  const submitted = Promise.withResolvers<void>();
  const origin = "https://family.example";
  const catalogExtensions = [travelFixtureAgent, protectedResearchAgent];
  let privateMainBytes = 0;
  let artifactBaselineBytes = 0;
  const open = async (
    freeFloorBytes = 1,
    agentExtensions: ProtectedAgentExtension[] = [],
    models: ProtectedModel[] = [
      { provider: "anthropic", id: "synthetic", label: "Synthetic only" },
    ],
    journalTurnHeadroom = 0,
  ) => {
    const observedAgents: Array<{
      id: string;
      name: string;
      description: string;
      instructions: string;
      tools: readonly string[];
      systemPrompt: string;
    }> = [];
    const app = createProtectedHttp({
      origin,
      accessIssuer: "https://synthetic.example",
      stateDir,
      usersRoot,
      verifyIdentity,
      directory: {
        issuer: "https://synthetic.example",
        allowedSubjects: ["alice", "bob", "carol"],
      },
      answerAccessProof: async (request) => Response.json({ answered: request.url }),
      agentExtensions,
      maxChatsPerUser: 3,
      maxFileBytes: 64_000,
      storageLimits: {
        globalBytes: 95_000 + 2 * (privateMainBytes + artifactBaselineBytes) + journalTurnHeadroom,
        userBytes: 58_000 + privateMainBytes + artifactBaselineBytes + journalTurnHeadroom,
        freeFloorBytes,
      },
      providerRelay: createProviderRelay(),
      turns: {
        models,
        mainJournalWorker: syntheticHistoryWorker,
        async run(turn) {
          observedAgents.push(turn.agent);
          if (turn.input.text === "Write an oversized file") {
            await turn.files.write(`chats/${turn.id}/oversized.txt`, "x".repeat(64_001));
            return;
          }
          submitted.resolve();
          await release.promise;
          await turn.delta("Synthetic reply without any committed transcript.");
        },
        async steer() {
          assert.fail("No steering should reach the runtime in this fixture.");
        },
      },
    });
    const server = createProtectedServer(origin, app.fetch, staticClient);
    const url = await listen(server);
    let shutdownPromise: Promise<void> | undefined;
    const shutdown = () => (shutdownPromise ??= closeProtectedServer(server, app, stateDir));
    shutdownApps.push(shutdown);
    const call = (user: string, route: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", headers.get("origin") ?? origin);
      headers.set("cookie", headers.get("cookie") ?? `synthetic=${user}`);
      headers.set("content-type", headers.get("content-type") ?? "application/json");
      return fetch(`${url}/api/protected/v1${route}`, { ...init, headers });
    };
    return {
      url,
      call,
      shutdown,
      observedAgents,
      revokeProfile: (id: string) => app.revokeProfile(id),
    };
  };
  const fixtureModels: ProtectedModel[] = [
    { provider: "anthropic", id: "synthetic", label: "Synthetic only" },
    {
      provider: "sparky",
      id: "synthetic-sparky",
      label: "Synthetic Sparky",
      thinking: { levels: ["low", "medium", "ultra"], default: "ultra" },
    },
  ];
  type MainStorageRow = {
    id: string;
    title: string;
    version: string;
    updatedAt: number;
    approximateBytes: number;
  };
  const mainRows = new Map<string, MainStorageRow>();
  const mainProfiles = new Map<string, string>();
  const artifactCharges = new Map<string, number>();
  const bootstrap = await open(1, catalogExtensions, fixtureModels);
  const mainHeadersFor = (subject: string) => {
    const profileId = mainProfiles.get(subject);
    assert.ok(profileId);
    return {
      "x-alcove-capabilities": "automation-conversations-v1",
      "x-grogu-profile": profileId,
    };
  };
  for (const subject of ["alice", "bob"]) {
    const admission = await bootstrap.call(subject, "/me");
    assert.equal(admission.status, 200, await admission.clone().text());
    const { user: admittedUser } = await admission.json();
    assert.equal(typeof admittedUser.id, "string");
    mainProfiles.set(subject, admittedUser.id);
    assert.deepEqual(
      (await (await bootstrap.call(subject, "/storage/chats")).json()).chats,
      [],
      "/me must not create Main",
    );
    const mainResponse = await bootstrap.call(subject, "/conversations/main", {
      headers: mainHeadersFor(subject),
    });
    assert.equal(mainResponse.status, 200, await mainResponse.clone().text());
    const { chatId } = await mainResponse.json();
    const chatResponse = await bootstrap.call(subject, `/chats/${chatId}`, {
      headers: mainHeadersFor(subject),
    });
    assert.equal(chatResponse.status, 200);
    const { chat: main } = await chatResponse.json();
    assert.equal(main.id, chatId);
    assert.equal(main.main, true);
    assert.equal(main.title, "Main");
    assert.deepEqual(main.messages, []);
    const storage: { usedBytes: number; chats: MainStorageRow[] } = await (
      await bootstrap.call(subject, "/storage/chats")
    ).json();
    assert.ok(Number.isSafeInteger(storage.usedBytes) && storage.usedBytes > 0);
    assert.deepEqual(storage.chats, [
      {
        id: chatId,
        title: main.title,
        version: main.version,
        updatedAt: main.updatedAt,
        approximateBytes: storage.usedBytes,
      },
    ]);
    const migrated = await bootstrap.call(subject, "/artifacts", {
      headers: mainHeadersFor(subject),
    });
    assert.equal(migrated.status, 200, await migrated.clone().text());
    const withArtifacts = await (await bootstrap.call(subject, "/storage/chats")).json();
    assert.deepEqual(withArtifacts.chats, storage.chats);
    const migrationBytes = withArtifacts.usedBytes - storage.usedBytes;
    assert.ok(Number.isSafeInteger(migrationBytes) && migrationBytes > 0);
    const repeated = await bootstrap.call(subject, "/artifacts", {
      headers: mainHeadersFor(subject),
    });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await (await bootstrap.call(subject, "/storage/chats")).json(), withArtifacts);
    artifactCharges.set(subject, migrationBytes);
    mainRows.set(subject, storage.chats[0]!);
  }
  const aliceMain = mainRows.get("alice");
  const bobMain = mainRows.get("bob");
  assert.ok(aliceMain && bobMain);
  assert.notEqual(aliceMain.id, bobMain.id);
  assert.equal(
    (await bootstrap.call("bob", `/chats/${aliceMain.id}`, { headers: mainHeadersFor("bob") }))
      .status,
    404,
  );
  assert.equal(
    (await bootstrap.call("alice", `/chats/${bobMain.id}`, { headers: mainHeadersFor("alice") }))
      .status,
    404,
  );
  assert.equal(aliceMain.approximateBytes, bobMain.approximateBytes);
  privateMainBytes = aliceMain.approximateBytes;
  assert.equal(artifactCharges.get("alice"), artifactCharges.get("bob"));
  artifactBaselineBytes = artifactCharges.get("alice")!;
  await bootstrap.shutdown();
  let first = await open(1, catalogExtensions, fixtureModels);
  t.after(() => first.shutdown());
  // The proof route answers from its own assertion; entering the verifier here would recurse.
  const proof = await fetch(`${first.url}/api/protected/v1/access-proof?challenge=c`);
  assert.deepEqual(await proof.json(), {
    answered: `${origin}/api/protected/v1/access-proof?challenge=c`,
  });
  const shell = await fetch(first.url);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("cache-control"), "no-store");
  assert.match(shell.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(shell.headers.get("content-security-policy") ?? "", /font-src 'self'/);
  assert.equal(await shell.text(), "<h1>Family notebook</h1>");
  const font = await fetch(`${first.url}/assets/notebook-Ab12_cd.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  const assetUrl = `${first.url}/assets/index-Family.js`;
  const asset = await fetch(assetUrl, { method: "HEAD" });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /^text\/javascript/);
  assert.equal(await asset.text(), "");
  assert.equal((await fetch(assetUrl, { method: "POST" })).status, 405);
  const publicSubmit = await fetch(`${first.url}/request-access/api`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      email: "requester@example.invalid",
      name: "Synthetic requester",
      note: "Synthetic access request",
    }),
  });
  const publicSubmitBody = await publicSubmit.text();
  assert.equal(publicSubmit.status, 201, publicSubmitBody);
  const receiptCookie = publicSubmit.headers.get("set-cookie");
  assert.match(receiptCookie ?? "", /^protected_access_receipt=[A-Za-z0-9_-]+;/u);
  const statusWithoutReceipt = await fetch(`${first.url}/request-access/api/status`, {
    headers: { origin },
  });
  assert.equal(statusWithoutReceipt.status, 200);
  const receipt = (receiptCookie ?? "").split(";", 1)[0]!;
  const statusWithReceipt = await fetch(`${first.url}/request-access/api/status`, {
    headers: { origin, cookie: receipt },
  });
  assert.equal(statusWithReceipt.status, 200);
  for (const route of [
    "/assets/index-Symlink.js",
    "/assets/notebook.Ab12.woff2",
    "/cdn-cgi/access/logout",
    "/api/unknown",
    "/no-spa",
  ]) {
    assert.equal((await fetch(`${first.url}${route}`)).status, 404);
  }
  const widgetHost = await first.call("alice", "/widget-sandbox");
  assert.equal(widgetHost.status, 200);
  assert.doesNotMatch(
    widgetHost.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  const measurement = await first.call("alice", "/widget-measurement");
  assert.equal(measurement.status, 200);
  for (const response of [widgetHost, measurement]) {
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.match(measurement.headers.get("content-security-policy") ?? "", /script-src 'none'/);
  assert.equal(measurement.headers.get("set-cookie"), null);
  assert.match(await measurement.text(), /<style data-widget-base>/);
  const me = await first.call("alice", "/me");
  assert.equal(me.status, 200);
  const meResponse = await me.json();
  assert.equal(Value.Check(ProtectedMeSchema, meResponse), false);
  const { user, capabilities } = meResponse;
  assert.deepEqual(capabilities, {
    copilotConnect: true,
    openaiConnect: false,
    admin: false,
  });
  const negotiatedMe = await first.call("alice", "/me", {
    headers: { "X-Alcove-Capabilities": "profile-v1, agents-v1" },
  });
  assert.equal(negotiatedMe.status, 200);
  const negotiatedMeResponse = await negotiatedMe.json();
  assert.equal(Value.Check(ProtectedMeSchema, negotiatedMeResponse), true);
  assert.deepEqual(negotiatedMeResponse.capabilities, capabilities);
  const automationCatalogResponse = await first.call("alice", "/automations/catalog");
  assert.equal(automationCatalogResponse.status, 200);
  const automationCatalog = await automationCatalogResponse.json();
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, automationCatalog), true);
  assert.deepEqual(automationCatalog.capabilities.automations, {
    catalog: true,
    draftValidation: true,
    list: true,
    create: true,
    scheduleControl: false,
    run: false,
    sharing: false,
    notifications: false,
  });
  assert.equal(automationCatalog.defaultAgentId, "grogu");
  assert.deepEqual(
    automationCatalog.agents.map((agent: { id: string }) => agent.id),
    ["grogu"],
  );
  assert.equal(automationCatalogResponse.headers.get("vary"), "X-Alcove-Capabilities");
  const automationCatalogV1 = await (
    await first.call("alice", "/automations/catalog", {
      headers: { "x-alcove-capabilities": "profile-v1, agents-v1" },
    })
  ).json();
  assert.equal(Value.Check(ProtectedAutomationCatalogV1Schema, automationCatalogV1), true);
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, automationCatalogV1), false);
  assert.deepEqual({ ...automationCatalogV1, agents: automationCatalog.agents }, automationCatalog);
  assert.equal(automationCatalog.capabilities.automations.chat, undefined);
  const negotiatedAutomationCatalogResponse = await first.call("alice", "/automations/catalog", {
    headers: { "X-Alcove-Capabilities": "profile-v1, automations-chat-v1" },
  });
  assert.equal(negotiatedAutomationCatalogResponse.status, 200);
  const negotiatedAutomationCatalog = await negotiatedAutomationCatalogResponse.json();
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, negotiatedAutomationCatalog), true);
  assert.deepEqual(negotiatedAutomationCatalog.capabilities.automations.chat, {
    list: true,
    read: true,
    proposeCreate: true,
    proposePatch: true,
  });
  const combinedAutomationCatalog = await (
    await first.call("alice", "/automations/catalog", {
      headers: { "X-Alcove-Capabilities": "agents-v1, automations-chat-v1" },
    })
  ).json();
  assert.equal(Value.Check(ProtectedAutomationCatalogV1Schema, combinedAutomationCatalog), true);
  assert.deepEqual(combinedAutomationCatalog.agents, automationCatalogV1.agents);
  assert.deepEqual(
    combinedAutomationCatalog.capabilities.automations.chat,
    negotiatedAutomationCatalog.capabilities.automations.chat,
  );
  assert.deepEqual(automationCatalog.schedule.everyMs, {
    minimum: 1,
    maximum: 8_640_000_000_000_000,
  });
  assert.deepEqual(automationCatalog.schedule.kinds, ["every", "cron"]);
  assert.deepEqual(automationCatalog.schedule.cron, {
    format: "5-field",
    repeats: ["daily", "weekdays", "saturday"],
    timeZones: ["America/Los_Angeles"],
    timePrecision: "minute",
    staggerMs: 0,
    daylightSaving: {
      nonexistentLocalTime: "skip",
      repeatedLocalTime: "first",
    },
  });
  assert.equal(automationCatalog.models.length, 1);
  assert.equal(automationCatalog.models[0].provider, "sparky");
  assert.deepEqual(automationCatalog.models[0].thinking.levels, ["low", "medium", "ultra"]);
  assert.equal(automationCatalog.models[0].thinking.default, "ultra");
  const automationDraft: ProtectedAutomationDraft = {
    name: "Synthetic morning summary",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    doneWhen: "The summary is complete.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const validationResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify(automationDraft),
  });
  assert.equal(validationResponse.status, 200);
  const validation = await validationResponse.json();
  assert.equal(Value.Check(ProtectedAutomationDraftValidationSchema, validation), true);
  assert.deepEqual(validation, {
    valid: true,
    draft: { ...automationDraft, thinking: "ultra" },
  });
  const invalidEnabledCreate = await first.call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, enabled: true }),
  });
  assert.equal(invalidEnabledCreate.status, 422);
  const createdAutomationResponse = await first.call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(automationDraft),
  });
  assert.equal(createdAutomationResponse.status, 201);
  const createdAutomationBody = await createdAutomationResponse.json();
  assert.equal(Value.Check(ProtectedAutomationResponseSchema, createdAutomationBody), true);
  const createdAutomation = createdAutomationBody.automation;
  assert.equal(createdAutomation.enabled, false);
  assert.equal(createdAutomation.state, "paused");
  assert.equal(createdAutomation.version, "1");
  assert.equal(createdAutomation.nextCheckAt, null);
  const automationListResponse = await first.call("alice", "/automations");
  assert.equal(automationListResponse.status, 200);
  const automationList = await automationListResponse.json();
  assert.equal(Value.Check(ProtectedAutomationListResponseSchema, automationList), true);
  assert.deepEqual(
    automationList.automations.map((automation: { id: string }) => automation.id),
    [createdAutomation.id],
  );
  const updatedAutomationResponse = await first.call(
    "alice",
    `/automations/${createdAutomation.id}`,
    {
      method: "PATCH",
      headers: { "if-match": createdAutomation.version },
      body: JSON.stringify({ enabled: false, name: "Updated synthetic morning summary" }),
    },
  );
  assert.equal(updatedAutomationResponse.status, 200);
  const updatedAutomationBody = await updatedAutomationResponse.json();
  assert.equal(Value.Check(ProtectedAutomationResponseSchema, updatedAutomationBody), true);
  assert.equal(updatedAutomationBody.automation.name, "Updated synthetic morning summary");
  assert.equal(updatedAutomationBody.automation.enabled, false);
  assert.equal(updatedAutomationBody.automation.state, "paused");
  assert.equal(updatedAutomationBody.automation.version, "2");
  const staleAutomationPatch = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": createdAutomation.version },
    body: JSON.stringify({ name: "Stale update" }),
  });
  assert.equal(staleAutomationPatch.status, 412);
  const unavailableAutomationStart = await first.call(
    "alice",
    `/automations/${createdAutomation.id}`,
    {
      method: "PATCH",
      headers: { "if-match": updatedAutomationBody.automation.version },
      body: JSON.stringify({ enabled: true }),
    },
  );
  assert.equal(unavailableAutomationStart.status, 503);
  assert.equal((await unavailableAutomationStart.json()).error.code, "scheduler_unavailable");
  const bobAutomationRead = await first.call("bob", `/automations/${createdAutomation.id}`);
  assert.equal(bobAutomationRead.status, 404);
  const bobAutomationPatch = await first.call("bob", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": updatedAutomationBody.automation.version },
    body: JSON.stringify({ name: "Bob's update" }),
  });
  assert.equal(bobAutomationPatch.status, 404);
  const unchangedAfterRejectedStart = await first.call(
    "alice",
    `/automations/${createdAutomation.id}`,
  );
  const unchangedAutomation = await unchangedAfterRejectedStart.json();
  assert.equal(unchangedAutomation.automation.version, "2");
  assert.equal(unchangedAutomation.automation.enabled, false);
  const quietHours = { start: "22:00", end: "06:00", tz: "America/Los_Angeles" };
  const quietClient = { "x-alcove-capabilities": "automations-quiet-hours-v1" };
  const legacyQuietPatch = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": "2" },
    body: JSON.stringify({ quietHours }),
  });
  assert.equal(legacyQuietPatch.status, 409);
  assert.equal((await legacyQuietPatch.json()).error.code, "quiet_hours_unavailable");
  const quietCatalog = await (
    await first.call("alice", "/automations/catalog", { headers: quietClient })
  ).json();
  assert.equal(quietCatalog.capabilities.automations.quietHours, true);
  const quietPatch = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": "2", ...quietClient },
    body: JSON.stringify({ quietHours }),
  });
  assert.equal(quietPatch.status, 200);
  assert.deepEqual((await quietPatch.json()).automation.quietHours, quietHours);
  const legacyRead = await (
    await first.call("alice", `/automations/${createdAutomation.id}`)
  ).json();
  assert.equal(Value.Check(ProtectedAutomationResponseSchema, legacyRead), true);
  assert.equal("quietHours" in legacyRead.automation, false);
  const legacyRename = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": "3" },
    body: JSON.stringify({ name: "Renamed by an older client" }),
  });
  assert.equal(legacyRename.status, 200);
  const retained = await (
    await first.call("alice", `/automations/${createdAutomation.id}`, { headers: quietClient })
  ).json();
  assert.deepEqual(retained.automation.quietHours, quietHours);
  const maximumName = "😀".repeat(40);
  const maximumNameResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, name: maximumName }),
  });
  assert.equal((await maximumNameResponse.json()).valid, true);
  const longNameResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, name: "😀".repeat(41) }),
  });
  const longName = await longNameResponse.json();
  assert.equal(longName.valid, false);
  assert.ok(
    longName.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "name" && entry.code === "too_long",
    ),
  );
  const longInstructionsResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, instructions: "😀".repeat(4_097) }),
  });
  const longInstructions = await longInstructionsResponse.json();
  assert.equal(longInstructions.valid, false);
  assert.ok(
    longInstructions.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "instructions" && entry.code === "too_long",
    ),
  );
  const longNotificationRuleResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, whenToNotify: "😀".repeat(1_025) }),
  });
  const longNotificationRule = await longNotificationRuleResponse.json();
  assert.equal(longNotificationRule.valid, false);
  assert.ok(
    longNotificationRule.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "whenToNotify" && entry.code === "too_long",
    ),
  );
  const longDoneWhenResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, doneWhen: " ".repeat(2_001) }),
  });
  const longDoneWhen = await longDoneWhenResponse.json();
  assert.equal(longDoneWhen.valid, false);
  assert.ok(
    longDoneWhen.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "doneWhen" && entry.code === "too_long",
    ),
  );
  const oversizedDefinitionResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, instructions: "\u0000".repeat(6_000) }),
  });
  const oversizedDefinition = await oversizedDefinitionResponse.json();
  assert.equal(oversizedDefinition.valid, false);
  assert.ok(oversizedDefinition.errors.some((entry: { field: string }) => entry.field === "draft"));
  const unsupportedAgentResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, agentId: "unlisted-agent" }),
  });
  assert.equal(unsupportedAgentResponse.status, 200);
  const unsupportedAgent = await unsupportedAgentResponse.json();
  assert.equal(unsupportedAgent.valid, false);
  assert.ok(unsupportedAgent.errors.some((entry: { field: string }) => entry.field === "agentId"));
  const unsupportedThinkingResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, thinking: "high" }),
  });
  const unsupportedThinking = await unsupportedThinkingResponse.json();
  assert.equal(unsupportedThinking.valid, false);
  assert.ok(
    unsupportedThinking.errors.some((entry: { field: string }) => entry.field === "thinking"),
  );
  const invalidIntervalResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({
      ...automationDraft,
      schedule: { kind: "every", everyMs: 8_640_000_000_000_001 },
    }),
  });
  assert.equal(invalidIntervalResponse.status, 200);
  assert.equal((await invalidIntervalResponse.json()).valid, false);
  const calendarDraft = {
    ...automationDraft,
    schedule: { kind: "cron", expr: "0 7 * * 1-5", tz: "America/Los_Angeles" },
  };
  const calendarValidationResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify(calendarDraft),
  });
  assert.deepEqual(await calendarValidationResponse.json(), {
    valid: true,
    draft: { ...calendarDraft, thinking: "ultra" },
  });
  assert.equal(first.observedAgents.length, 0);
  const automationStorage = await (await first.call("alice", "/storage/chats")).json();
  assert.ok(automationStorage.usedBytes > 0);
  assert.deepEqual(automationStorage.chats, [aliceMain]);
  assert.ok(
    automationStorage.usedBytes > aliceMain.approximateBytes + artifactBaselineBytes,
    "Automation data is charged in addition to the complete private Main and artifact baselines.",
  );
  const catalogResponse = await first.call("alice", "/agents");
  assert.equal(catalogResponse.status, 200);
  assert.equal(catalogResponse.headers.get("vary"), "X-Alcove-Capabilities");
  const catalog = await catalogResponse.json();
  assert.equal(Value.Check(ProtectedAgentCatalogSchema, catalog), true);
  assert.equal(catalog.defaultAgentId, "grogu");
  // Shipped strict clients get only new-chat choices, without metadata or tool names they reject.
  assert.deepEqual(
    catalog.agents.map((agent: { id: string }) => agent.id),
    ["grogu", "travel"],
  );
  assert.deepEqual(catalog.agents.find((agent: { id: string }) => agent.id === "travel")?.tools, [
    "web_fetch",
    "sessions_list",
    "sessions_history",
    "sessions_send",
  ]);
  assert.doesNotMatch(JSON.stringify(catalog), /Use concise, evidence-based summaries/);
  const catalogV1Response = await first.call("alice", "/agents", {
    headers: { "x-alcove-capabilities": "agents-v1" },
  });
  assert.equal(catalogV1Response.headers.get("vary"), "X-Alcove-Capabilities");
  const catalogV1 = await catalogV1Response.json();
  assert.equal(Value.Check(ProtectedAgentCatalogV1Schema, catalogV1), true);
  assert.deepEqual(
    catalogV1.agents.map((agent: { id: string; selectable: boolean }) => [
      agent.id,
      agent.selectable,
    ]),
    [
      ["grogu", true],
      ["general", false],
      ["travel", true],
      ["research", false],
    ],
  );
  const groguV1 = catalogV1.agents.find((agent: { id: string }) => agent.id === "grogu");
  const travelV1 = catalogV1.agents.find((agent: { id: string }) => agent.id === "travel");
  assert.deepEqual(groguV1.presentation, {
    icon: "grogu",
    reasoningIndicator: "grogu-eater",
    widgetWidth: "standard",
  });
  assert.deepEqual(travelV1.presentation, {
    icon: "plane",
    reasoningIndicator: "standard",
    widgetWidth: "wide",
  });
  assert.deepEqual(
    travelV1.skills.map((skill: { id: string }) => skill.id),
    ["travel-dashboard"],
  );
  assert.deepEqual(groguV1.examplePrompts, ["What can you help me with?"]);
  assert.ok(groguV1.tools.includes("web_search"));
  assert.ok(groguV1.tools.includes("sessions_search"));
  for (const agent of catalogV1.agents) {
    assert.deepEqual(agent.tools, groguV1.tools, "every agent shares one tool surface");
  }
  // Instructions and skill guidance stay server-side.
  assert.doesNotMatch(
    JSON.stringify(catalogV1),
    /evidence-based summaries|careful travel planner|trip-head/i,
  );
  const created = await first.call("alice", "/chats", {
    method: "POST",
    body: '{"title":"Alice private"}',
  });
  assert.equal(created.status, 200, await created.clone().text());
  let { chat } = await created.json();
  assert.equal(chat.selectedAgentId, "grogu");
  const route = `/chats/${chat.id}`;
  await t.test(
    "renames only an owned idle chat at its current version and persists on reload",
    async () => {
      const rename = (
        subject: string,
        title: unknown,
        version: string | undefined = chat.version,
      ) =>
        first.call(subject, `${route}/title`, {
          method: "PATCH",
          headers: version === undefined ? {} : { "if-match": version },
          body: JSON.stringify({ title }),
        });
      assert.equal(
        (await first.call("alice", `${route}/title`, { method: "PATCH", body: '{"title":"New"}' }))
          .status,
        428,
      );
      for (const title of ["", " \n ", "x".repeat(161), 42, null, undefined]) {
        const result = await rename("alice", title);
        assert.equal(result.status, 422);
        assert.equal((await result.json()).error.code, "invalid_title");
      }
      assert.equal((await rename("bob", "Not yours")).status, 404);
      assert.equal((await rename("unadmitted", "Not admitted")).status, 401);
      const stale = await rename("alice", "Stale", "stale");
      assert.equal(stale.status, 412);
      assert.equal((await stale.json()).error.code, "version_conflict");
      const maximumTitle = await rename("alice", "x".repeat(160));
      assert.equal(maximumTitle.status, 200);
      chat = (await maximumTitle.json()).chat;
      assert.equal(chat.title, "x".repeat(160));

      const renaming = first.call("alice", `${route}/title`, {
        method: "PATCH",
        headers: { "if-match": chat.version, "x-synthetic-hold-rename": "1" },
        body: '{"title":"  Alice renamed  "}',
      });
      await renameStarted.promise;
      try {
        const busy = await rename("alice", "Concurrent");
        assert.equal(busy.status, 409);
        assert.equal((await busy.json()).error.code, "busy");
        assert.equal(
          (
            await first.call("alice", route, {
              method: "DELETE",
              headers: { "if-match": chat.version },
            })
          ).status,
          409,
        );
      } finally {
        releaseRename.resolve();
      }
      const renamed = await renaming;
      assert.equal(renamed.status, 200, await renamed.clone().text());
      const updated = (await renamed.json()).chat;
      assert.equal(updated.title, "Alice renamed");
      assert.ok(Number(updated.version) > Number(chat.version));
      assert.deepEqual(updated.messages, chat.messages);
      assert.equal(updated.selectedAgentId, chat.selectedAgentId);
      assert.equal((await rename("alice", "Old version")).status, 412);
      chat = updated;
      const reload = await open(1, catalogExtensions);
      try {
        assert.deepEqual((await (await reload.call("alice", route)).json()).chat, chat);
        const listing: { chats: { id: string; title: string; version: string }[] } = await (
          await reload.call("alice", "/chats")
        ).json();
        assert.deepEqual(
          listing.chats.map((entry) => entry.id).toSorted((a, b) => a.localeCompare(b)),
          [aliceMain.id, chat.id].toSorted((a, b) => a.localeCompare(b)),
        );
        const renamedEntry = listing.chats.find((entry) => entry.id === chat.id);
        assert.ok(renamedEntry);
        assert.equal(renamedEntry.title, chat.title);
        assert.equal(renamedEntry.version, chat.version);
        assert.equal(listing.chats.find((entry) => entry.id === aliceMain.id)?.title, "Main");
      } finally {
        await reload.shutdown();
      }
    },
  );
  const retiredSelection = await first.call("alice", `${route}/agent`, {
    method: "PATCH",
    headers: { "if-match": chat.version },
    body: '{"selectedAgentId":"general"}',
  });
  assert.equal(retiredSelection.status, 422);
  assert.equal((await retiredSelection.json()).error.code, "agent_unavailable");
  // A chat saved while Research was selectable keeps it after Research leaves the new-chat choices.
  const earlierRuntime = await open(
    1,
    [{ ...protectedResearchAgent, selectable: true }],
    fixtureModels.filter(({ provider }) => provider === "sparky"),
  );
  t.after(() => earlierRuntime.shutdown());
  const pausedProviderMe = await (await earlierRuntime.call("alice", "/me")).json();
  assert.deepEqual(
    pausedProviderMe.models.map(({ provider }: { provider: string }) => provider),
    ["sparky"],
  );
  for (const provider of ["anthropic", "openai"]) {
    const unavailable = await earlierRuntime.call("alice", `${route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({
        provider,
        text: "Continue an existing chat.",
        credential: { accessToken: "synthetic-previously-connected" },
      }),
    });
    assert.equal(unavailable.status, 422);
    assert.equal((await unavailable.json()).error.code, "model_unavailable");
  }
  assert.deepEqual(earlierRuntime.observedAgents, []);
  const selected = await earlierRuntime.call("alice", `${route}/agent`, {
    method: "PATCH",
    headers: { "if-match": chat.version },
    body: '{"selectedAgentId":"research"}',
  });
  assert.equal(selected.status, 200);
  const selectedChat = (await selected.json()).chat;
  assert.equal(selectedChat.selectedAgentId, "research");
  const reloadedRuntime = await open(1, catalogExtensions);
  t.after(() => reloadedRuntime.shutdown());
  assert.equal((await reloadedRuntime.call("alice", "/automations/catalog")).status, 404);
  const reloadedChat = await reloadedRuntime.call("alice", route);
  assert.equal(reloadedChat.status, 200);
  assert.equal((await reloadedChat.json()).chat.selectedAgentId, "research");
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": selectedChat.version },
        body: '{"selectedAgentId":"research"}',
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": chat.version },
        body: '{"selectedAgentId":"travel"}',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": selectedChat.version },
        body: '{"selectedAgentId":"missing"}',
      })
    ).status,
    422,
  );
  const secondAlice = await first.call("alice", "/chats", { method: "POST", body: "{}" });
  assert.equal(secondAlice.status, 413);
  assert.equal((await secondAlice.json()).error.code, "quota_exceeded");
  assert.equal((await first.call("bob", route)).status, 404);
  const bobOwnMainResponse = await first.call("bob", `/chats/${bobMain.id}`);
  assert.equal(bobOwnMainResponse.status, 200, await bobOwnMainResponse.clone().text());
  const bobOwnMain = await bobOwnMainResponse.json();
  assert.equal(bobOwnMain.chat.id, bobMain.id);
  assert.deepEqual(await (await first.call("bob", "/export")).json(), {
    chats: [bobOwnMain.chat],
  });
  const storage = await (await first.call("alice", "/storage/chats")).json();
  assert.equal(storage.limitBytes, 58_000 + privateMainBytes + artifactBaselineBytes);
  assert.ok(storage.usedBytes > 0);
  assert.equal(storage.chats.length, 2);
  const chatStorage = storage.chats.find((entry: MainStorageRow) => entry.id === chat.id);
  assert.ok(chatStorage);
  assert.ok(chatStorage.approximateBytes > 0);
  assert.ok(chatStorage.approximateBytes <= storage.usedBytes - automationStorage.usedBytes);
  assert.deepEqual(
    storage.chats.find((entry: MainStorageRow) => entry.id === aliceMain.id),
    aliceMain,
  );
  const { approximateBytes: _chatBytes, ...chatStorageMetadata } = chatStorage;
  assert.deepEqual(chatStorageMetadata, {
    id: chat.id,
    title: "Alice renamed",
    version: selectedChat.version,
    updatedAt: selectedChat.updatedAt,
  });
  assert.deepEqual(await (await first.call("bob", "/storage/chats")).json(), {
    limitBytes: 58_000 + privateMainBytes + artifactBaselineBytes,
    usedBytes: bobMain.approximateBytes + artifactBaselineBytes,
    chats: [bobMain],
  });
  assert.equal(
    (await first.call("alice", route, { method: "DELETE", headers: { "if-match": "stale" } }))
      .status,
    409,
  );
  await earlierRuntime.shutdown();
  await reloadedRuntime.shutdown();
  await first.shutdown();
  first = await open(1, catalogExtensions, fixtureModels, 1_000_000);

  const turn = {
    method: "POST",
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  };
  assert.equal(
    (
      await first.call("alice", `${route}/turns`, {
        method: "POST",
        headers: { "x-grogu-profile": user.id },
        body: '{"provider":"sparky","text":"@missing Hello","mentions":[{"agentId":"missing"}]}',
      })
    ).status,
    400,
  );
  assert.equal((await first.call("alice", `${route}/turns`, turn)).status, 403);
  const running = await first.call("alice", `${route}/turns`, {
    ...turn,
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(running.status, 200);
  let runtimeEntered = false;
  const entered = submitted.promise.then(() => {
    runtimeEntered = true;
  });
  const streamEnded = running
    .clone()
    .text()
    .then((text) => {
      assert.ok(runtimeEntered, `Turn stream ended before the fixture runtime entered: ${text}`);
    });
  await Promise.race([entered, streamEnded]);
  const busyRename = await first.call("alice", `${route}/title`, {
    method: "PATCH",
    headers: { "if-match": selectedChat.version },
    body: '{"title":"Busy rename"}',
  });
  assert.equal(busyRename.status, 409);
  assert.equal((await busyRename.json()).error.code, "busy");
  assert.equal(first.observedAgents[0]?.id, "research");
  assert.match(first.observedAgents[0]?.instructions ?? "", /evidence-based summaries/);
  assert.match(
    first.observedAgents[0]?.systemPrompt ?? "",
    /^# Alcove\n[\s\S]*\n## Current agent: Research \(research\)\n\nUse concise/u,
  );
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": selectedChat.version },
        body: '{"selectedAgentId":"travel"}',
      })
    ).status,
    409,
  );
  const reader = running.body!.getReader();
  const start = await reader.read();
  const { runId } = JSON.parse(new TextDecoder().decode(start.value));
  assert.equal(
    (await first.call("bob", `${route}/runs/${runId}/stop`, { method: "POST" })).status,
    404,
  );
  assert.equal(await first.revokeProfile(user.id), true);
  release.resolve();
  const tail = await new Response(
    new ReadableStream({
      async pull(controller) {
        const read = await reader.read();
        if (read.done) {
          controller.close();
        } else {
          controller.enqueue(read.value);
        }
      },
    }),
  ).text();
  await streamEnded;
  assert.match(tail, /"code":"interrupted"/);
  assert.doesNotMatch(tail, /Synthetic reply|"type":"done"/);
  const bobMe = await (await first.call("bob", "/me")).json();
  const originalFetch = globalThis.fetch;
  const githubExchange = Promise.withResolvers<void>();
  const providerCalls: string[] = [];
  const patch = t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }
      const endpoint = `${url.origin}${url.pathname}`;
      providerCalls.push(endpoint);
      const form = init?.body;
      switch (endpoint) {
        case "https://github.com/login/device/code":
          assert.ok(form instanceof URLSearchParams);
          assert.equal(form.get("client_id"), "Iv1.b507a08c87ecfe98");
          return Response.json({
            device_code: "synthetic-device-github",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 60,
            interval: 1,
          });
        case "https://github.com/login/oauth/access_token":
          assert.ok(form instanceof URLSearchParams);
          assert.equal(form.get("device_code"), "synthetic-device-github");
          githubExchange.resolve();
          return Response.json({ access_token: "synthetic-github", token_type: "bearer" });
        default:
          return assert.fail(`Unexpected provider endpoint: ${endpoint}`);
      }
    },
  );
  try {
    const providerPost = (endpoint: string) =>
      first.call("bob", endpoint, {
        method: "POST",
        headers: { "x-grogu-profile": bobMe.user.id },
      });
    assert.equal(
      (await first.call("bob", "/providers/github-copilot/connect", { method: "POST" })).status,
      403,
    );
    for (const endpoint of [
      "/providers/openai/connect",
      "/providers/openai/renew",
      "/providers/anthropic/connect",
    ]) {
      assert.equal((await providerPost(endpoint)).status, 404, endpoint);
    }
    assert.deepEqual(providerCalls, []);
    const connect = "/providers/github-copilot/connect";
    const begin = await providerPost(connect);
    assert.equal(begin.status, 200);
    const challenge = await begin.json();
    assert.equal(challenge.verificationUrl, "https://github.com/login/device");
    const poll = `${connect}/${challenge.id}/poll`;
    await githubExchange.promise;
    const response = await providerPost(poll);
    assert.equal(response.status, 200, `Copilot calls: ${providerCalls.join(", ")}`);
    const result = await response.json();
    assert.equal(result.status, "authorized");
    assert.equal(
      result.credential.accessToken,
      bindGithubCopilotToken("synthetic-github", "github.com"),
    );
    assert.equal((await providerPost(poll)).status, 404);
  } finally {
    patch.mock.restore();
  }
  const bobChat = await (await first.call("bob", "/chats", { method: "POST", body: "{}" })).json();
  const uncommitted = await first.call("bob", `/chats/${bobChat.chat.id}/turns`, {
    ...turn,
    headers: { "x-grogu-profile": bobMe.user.id },
  });
  const uncommittedStream = await uncommitted.text();
  assert.match(uncommittedStream, /"code":"save_failed"/);
  assert.doesNotMatch(uncommittedStream, /"type":"done"/);
  const oversized = await first.call("bob", `/chats/${bobChat.chat.id}/turns`, {
    ...turn,
    body: '{"provider":"sparky","text":"Write an oversized file"}',
    headers: { "x-grogu-profile": bobMe.user.id },
  });
  assert.match(await oversized.text(), /"code":"file_too_large"/);
  await first.shutdown();
  first = await open(1, catalogExtensions, fixtureModels);
  const full = await first.call("carol", "/chats", { method: "POST", body: "{}" });
  assert.equal(full.status, 413);
  assert.equal((await full.json()).error.code, "quota_exceeded");
  assert.equal(
    (
      await first.call("bob", `/chats/${bobChat.chat.id}`, {
        method: "DELETE",
        headers: { "if-match": bobChat.chat.version },
      })
    ).status,
    204,
  );
  assert.equal((await first.call("carol", "/chats", { method: "POST", body: "{}" })).status, 200);
  const bobStorageAfterDelete = await (await first.call("bob", "/storage/chats")).json();
  assert.deepEqual(bobStorageAfterDelete.chats, [bobMain]);
  assert.ok(
    bobStorageAfterDelete.usedBytes > bobMain.approximateBytes + artifactBaselineBytes,
    "90-day run telemetry remains charged in addition to private Main and the artifact marker",
  );
  assert.equal((await first.call("bob", "/logout", { method: "POST" })).status, 204);
  await first.shutdown();

  const reopened = await open(Number.MAX_SAFE_INTEGER);
  assert.equal((await reopened.call("alice", "/me")).status, 401);
  assert.equal((await reopened.call("bob", "/me")).status, 401);
  const lowDisk = await reopened.call("carol", "/chats", { method: "POST", body: "{}" });
  assert.equal(lowDisk.status, 507);
  assert.equal((await lowDisk.json()).error.code, "storage_full");
});

void test("Family directory lists admitted people and isolates the development identity", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-test-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const usersRoot = await root(usersDir);
  const origin = "https://family.example";
  const issuer = "https://synthetic.example";
  const subjects = {
    alice: "11111111-1111-1111-1111-111111111111",
    bob: "22222222-2222-2222-2222-222222222222",
    development: `service-token:${"b".repeat(32)}.access`,
  };
  const allowedSubjects = [subjects.alice, subjects.bob, subjects.development];
  const expiresAt = Date.now() + 120_000;
  const verifyIdentity: ProtectedIdentityVerifier = async (request) => {
    const name = request.headers.get("cookie")?.slice("synthetic=".length);
    if (name !== "alice" && name !== "bob" && name !== "development") {
      throw new ProtectedError(401, "unauthorized", "Sign in.");
    }
    const subject = subjects[name];
    return {
      issuer,
      subject,
      kind: name === "development" ? "development" : "human",
      expiresAt,
      sessionId: createHash("sha256").update(subject).digest("hex"),
      assertCurrent() {},
      async revalidate() {},
    };
  };
  const open = async () => {
    const app = createProtectedHttp({
      origin,
      accessIssuer: issuer,
      stateDir,
      usersRoot,
      verifyIdentity,
      directory: { issuer, allowedSubjects },
      maxChatsPerUser: 3,
      maxFileBytes: 64_000,
      turns: {
        models: [],
        async run() {},
        async steer() {
          assert.fail("This fixture does not run turns.");
        },
      },
    });
    const server = createProtectedServer(origin, app.fetch);
    const url = await listen(server);
    const call = (
      user: keyof typeof subjects,
      route: string,
      init?: RequestInit,
      profileCapability = true,
    ) =>
      fetch(`${url}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${user}`,
          "content-type": "application/json",
          ...(profileCapability ? { "x-alcove-capabilities": "profile-v1" } : {}),
          ...init?.headers,
        },
      });
    return { server, call, revokeProfile: (id: string) => app.revokeProfile(id) };
  };
  const first = await open();
  t.after(() => close(first.server));
  const alice = (await (await first.call("alice", "/me")).json()).user;
  const bob = (await (await first.call("bob", "/me")).json()).user;
  const development = (await (await first.call("development", "/me")).json()).user;
  for (const capabilities of [undefined, "", "profile-v10, unknown-v1"]) {
    const headers: Record<string, string> =
      capabilities === undefined ? {} : { "x-alcove-capabilities": capabilities };
    const legacyMe = await first.call("alice", "/me", { headers }, false);
    assert.deepEqual((await legacyMe.json()).user, { id: alice.id, displayName: "User" });
    const legacyAccount = await first.call("alice", "/account", { headers }, false);
    assert.deepEqual((await legacyAccount.json()).user, {
      id: alice.id,
      displayName: "Family member",
    });
    const legacyPeople = await first.call("alice", "/people", { headers }, false);
    assert.ok(
      (await legacyPeople.json()).people.every(
        (person: Record<string, unknown>) => !Object.hasOwn(person, "icon"),
      ),
    );
    assert.equal(legacyMe.headers.get("vary"), "X-Alcove-Capabilities");
    assert.equal(legacyAccount.headers.get("vary"), "X-Alcove-Capabilities");
    assert.equal(legacyPeople.headers.get("vary"), "X-Alcove-Capabilities");
  }
  assert.deepEqual(alice, { id: alice.id, displayName: "", setupRequired: true, icon: null });
  const combined = await first.call("alice", "/me", {
    headers: { "x-alcove-capabilities": "agents-v1, profile-v1 ,unknown-v2" },
  });
  assert.deepEqual((await combined.json()).user, alice);
  assert.equal(combined.headers.get("vary"), "X-Alcove-Capabilities");
  assert.deepEqual(await (await first.call("alice", "/account")).json(), {
    user: { id: alice.id, displayName: "", setupRequired: true, icon: null },
    directory: { description: "", hidden: false },
  });
  assert.equal((await (await first.call("development", "/account")).json()).directory.hidden, true);
  const put = (user: keyof typeof subjects, route: string, value: unknown) =>
    first.call(user, route, { method: "PUT", body: JSON.stringify(value) });

  // Setup saves About and icon before the name; only the name completes setup.
  assert.equal(
    (await put("alice", "/account/directory-settings", { description: "", hidden: false })).status,
    200,
  );
  const emoji = await put("alice", "/account/icon", { icon: { kind: "emoji", emoji: "🦊" } });
  assert.equal(emoji.status, 200);
  assert.deepEqual(await emoji.json(), { icon: { kind: "emoji", emoji: "🦊" } });
  assert.equal((await (await first.call("alice", "/me")).json()).user.setupRequired, true);
  const named = await put("alice", "/account/name", { displayName: " Alice " });
  assert.equal(named.status, 200);
  assert.deepEqual((await named.json()).user, {
    id: alice.id,
    displayName: "Alice",
    setupRequired: false,
    icon: { kind: "emoji", emoji: "🦊" },
  });
  assert.equal((await (await first.call("alice", "/me")).json()).user.setupRequired, false);
  const legacyNamed = await first.call(
    "alice",
    "/account/name",
    { method: "PUT", body: JSON.stringify({ displayName: "Alice" }) },
    false,
  );
  assert.deepEqual((await legacyNamed.json()).user, { id: alice.id, displayName: "Alice" });
  assert.equal(legacyNamed.headers.get("vary"), "X-Alcove-Capabilities");
  for (const icon of [
    { kind: "emoji", emoji: "ab" },
    { kind: "emoji", emoji: "🦊🦊" },
    { kind: "image", url: `/api/protected/v1/people/${alice.id}/icon?v=x` },
  ]) {
    assert.equal((await put("alice", "/account/icon", { icon })).status, 400);
  }
  const family = await put("alice", "/account/icon", {
    icon: { kind: "emoji", emoji: "👨‍👩‍👧" },
  });
  assert.deepEqual(await family.json(), { icon: { kind: "emoji", emoji: "👨‍👩‍👧" } });
  assert.deepEqual(await (await put("alice", "/account/icon", { icon: null })).json(), {
    icon: null,
  });
  assert.equal((await (await first.call("alice", "/account")).json()).user.icon, null);

  assert.equal((await put("bob", "/account/name", { displayName: "Bob" })).status, 200);
  assert.equal(
    (
      await put("bob", "/account/directory-settings", {
        description: "Enjoys books",
        hidden: false,
      })
    ).status,
    200,
  );
  assert.equal(
    (await put("development", "/account/directory-settings", { description: "", hidden: false }))
      .status,
    403,
  );
  const list = async (user: keyof typeof subjects): Promise<ProtectedPeople["people"]> =>
    (await (await first.call(user, "/people")).json()).people;
  assert.deepEqual(
    (await list("alice")).toSorted((a, b) => a.displayName.localeCompare(b.displayName)),
    [
      { id: alice.id, displayName: "Alice", description: "", icon: null },
      { id: bob.id, displayName: "Bob", description: "Enjoys books", icon: null },
    ],
  );
  assert.deepEqual(await list("development"), []);
  assert.notEqual(development.id, alice.id);
  assert.notEqual(development.id, bob.id);

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = (user: keyof typeof subjects, bytes: Buffer, type: string) =>
    first.call(user, "/account/icon/image", {
      method: "PUT",
      body: new Uint8Array(bytes),
      headers: { "content-type": type },
    });
  const rejected = async (response: Response) => [
    response.status,
    (await response.json()).error.code,
  ];
  assert.deepEqual(await rejected(await upload("bob", png, "image/gif")), [
    415,
    "icon_unsupported_type",
  ]);
  assert.deepEqual(await rejected(await upload("bob", png, "image/jpeg")), [
    415,
    "icon_unsupported_type",
  ]);
  // Declare an oversized body without sending it; the server must refuse from the header.
  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    const address = first.server.address();
    assert.ok(address && typeof address !== "string");
    const pending = httpRequest(
      {
        host: "127.0.0.1",
        port: address.port,
        method: "PUT",
        path: "/api/protected/v1/account/icon/image",
        headers: {
          origin,
          cookie: "synthetic=bob",
          "content-type": "image/png",
          "content-length": String(512 * 1024 + 1),
        },
      },
      (response) => {
        response.resume();
        pending.destroy();
        resolve(response.statusCode);
      },
    );
    pending.on("error", reject);
    pending.flushHeaders();
  });
  assert.equal(oversized, 413);
  const uploaded = await upload("bob", png, "image/png");
  assert.equal(uploaded.status, 200);
  const bobIcon = (await uploaded.json()).icon;
  const revision = createHash("sha256").update(png).digest("hex");
  assert.deepEqual(bobIcon, {
    kind: "image",
    url: `/api/protected/v1/people/${bob.id}/icon?v=${revision}-png`,
  });
  assert.deepEqual((await list("alice")).find((person) => person.id === bob.id)?.icon, bobIcon);
  const legacyPeople = (await (await first.call("alice", "/people", undefined, false)).json()) as {
    people: Array<Record<string, unknown>>;
  };
  assert.deepEqual(
    legacyPeople.people.find((person) => person.id === bob.id),
    { id: bob.id, displayName: "Bob", description: "Enjoys books" },
  );
  const iconRoute = bobIcon.url.slice("/api/protected/v1".length);
  for (const user of ["bob", "alice"] as const) {
    const served = await first.call(user, iconRoute);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.equal(served.headers.get("cache-control"), "private, no-cache");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
    const cached = await first.call(user, iconRoute, {
      headers: { "if-none-match": served.headers.get("etag")! },
    });
    assert.equal(cached.status, 304);
  }
  assert.equal((await first.call("development", iconRoute)).status, 404);
  assert.equal((await first.call("alice", `/people/${randomUUID()}/icon`)).status, 404);
  assert.equal((await first.call("alice", `/people/${alice.id}/icon`)).status, 404);
  assert.equal(
    (await put("bob", "/account/icon", { icon: { kind: "emoji", emoji: "📚" } })).status,
    200,
  );
  assert.equal((await first.call("bob", iconRoute)).status, 404);
  assert.equal((await upload("development", png, "image/png")).status, 200);
  assert.equal((await first.call("development", `/people/${development.id}/icon`)).status, 200);
  assert.equal((await first.call("alice", `/people/${development.id}/icon`)).status, 404);
  assert.equal((await put("bob", "/account/icon", { icon: null })).status, 200);

  const hide = await put("bob", "/account/directory-settings", {
    description: "Not published",
    hidden: true,
  });
  assert.equal(hide.status, 400);
  assert.equal((await hide.json()).error.code, "directory_visibility_required");
  assert.equal(
    (await list("alice")).find((person) => person.id === bob.id)?.description,
    "Enjoys books",
  );
  assert.equal((await put("alice", "/account/name", { displayName: "a".repeat(41) })).status, 400);
  assert.equal(
    (
      await put("alice", "/account/directory-settings", {
        description: "a".repeat(141),
        hidden: false,
      })
    ).status,
    400,
  );
  assert.equal(
    (await put("alice", "/account/name", { id: bob.id, displayName: "Not Bob" })).status,
    400,
  );
  const stateOptions = {
    env: {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PROTECTED_STORAGE_KEY_FILE: sqliteEncryptionKeyFile,
    },
  };
  assert.equal(
    (
      await setCanonicalUserPreferences(
        bob.id,
        { "grogu.protected.directory": { description: "Invalid visibility" } },
        stateOptions,
      )
    )?.ok,
    true,
  );
  assert.deepEqual(
    (await list("alice")).find((person) => person.id === bob.id),
    {
      id: bob.id,
      displayName: "Bob",
      description: "",
      icon: null,
    },
  );
  assert.equal(
    (
      await setCanonicalUserPreferences(
        bob.id,
        { "grogu.protected.directory": { description: "Previously private", hidden: true } },
        stateOptions,
      )
    )?.ok,
    true,
  );
  await close(first.server);

  const reopened = await open();
  t.after(() => close(reopened.server));
  const afterRestart = await (await reopened.call("alice", "/people")).json();
  assert.deepEqual(
    afterRestart.people.toSorted((a: { displayName: string }, b: { displayName: string }) =>
      a.displayName.localeCompare(b.displayName),
    ),
    [
      { id: alice.id, displayName: "Alice", description: "", icon: null },
      { id: bob.id, displayName: "Bob", description: "", icon: null },
    ],
  );
  assert.deepEqual((await (await reopened.call("bob", "/account")).json()).directory, {
    description: "",
    hidden: false,
  });
  assert.equal(
    (
      await reopened.call("bob", "/account/directory-settings", {
        method: "PUT",
        body: JSON.stringify({ description: "Enjoys books", hidden: false }),
      })
    ).status,
    200,
  );
  assert.equal((await (await reopened.call("alice", "/people")).json()).people.length, 2);
  await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://other.example", subject: subjects.alice },
    stateOptions,
  );
  const expectedIds = new Set([alice.id, bob.id]);
  for (let index = 0; index < 101; index++) {
    const subject = `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
    allowedSubjects.push(subject);
    const created = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer, subject },
      stateOptions,
    );
    expectedIds.add(created.id);
  }
  const page = await (await reopened.call("alice", "/people")).json();
  assert.equal(page.people.length, 100);
  assert.ok(page.nextCursor);
  const lastPage = await (
    await reopened.call("alice", `/people?cursor=${encodeURIComponent(page.nextCursor)}`)
  ).json();
  assert.equal(lastPage.nextCursor, null);
  assert.deepEqual(
    new Set([...page.people, ...lastPage.people].map((person: { id: string }) => person.id)),
    expectedIds,
  );
  assert.equal(await reopened.revokeProfile(bob.id), true);
  const afterRevoke = await (await reopened.call("alice", "/people")).json();
  const remainingPage = await (
    await reopened.call("alice", `/people?cursor=${encodeURIComponent(afterRevoke.nextCursor)}`)
  ).json();
  assert.ok(
    ![...afterRevoke.people, ...remainingPage.people].some(
      (person: { id: string }) => person.id === bob.id,
    ),
  );

  await mergeCanonicalUserProfiles(alice.id, bob.id, stateOptions);
  await assert.rejects(
    setCanonicalUserProfileDisplayName(alice.id, "Not Bob", {
      ...stateOptions,
      requireExactProfile: true,
    }),
  );
  assert.equal(
    await setCanonicalUserPreferences(
      alice.id,
      { "grogu.protected.directory": { description: "Not Bob", hidden: false } },
      { ...stateOptions, requireExactProfile: true },
    ),
    undefined,
  );
  assert.equal(
    await getCanonicalUserPreferences(alice.id, ["grogu.protected.directory"], {
      ...stateOptions,
      requireExactProfile: true,
    }),
    undefined,
  );
  assert.deepEqual(
    (await getCanonicalUserPreferences(bob.id, ["grogu.protected.directory"], stateOptions))
      ?.entries["grogu.protected.directory"],
    { description: "Enjoys books", hidden: false },
  );
});

void test("Family rate limits separate busy Sparky from personal plan limits", () => {
  const limited = (provider: string) =>
    publicError(
      new Error("Run failed", {
        cause: new FailoverError("Concurrency limit reached for this token owner", {
          reason: "rate_limit",
          provider,
        }),
      }),
    ).code;
  assert.equal(limited("sparky"), "provider_busy");
  assert.equal(limited("github-copilot"), "provider_rate_limited");
});

void test("An in-flight session capability stops when its profile is merged", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-merge-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  let staleAuthorityAccepted = false;
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://synthetic.example",
    directory: { issuer: "https://synthetic.example", allowedSubjects: [] },
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      const subject = request.headers.get("cookie") ?? "";
      return {
        issuer: "https://synthetic.example",
        subject,
        kind: "human",
        expiresAt,
        sessionId: createHash("sha256").update(subject).digest("hex"),
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      async run(turn) {
        entered.resolve();
        await release.promise;
        turn.sessionAccess.assertCurrent();
        staleAuthorityAccepted = true;
        await turn.sessionAccess.resolve({
          action: "history",
          requesterSessionKey: turn.target.sessionKey,
          reference: turn.id,
        });
        await turn.delta("Must not cross the profile merge.");
      },
      async steer() {
        assert.fail("Unexpected steering.");
      },
    },
  });
  const call = (subject: string, route: string, init?: RequestInit) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: subject,
          "content-type": "application/json",
          ...init?.headers,
        },
      }),
    );
  const alice = (await (await call("alice", "/me")).json()).user;
  const bob = (await (await call("bob", "/me")).json()).user;
  const created = await call("alice", "/chats", {
    method: "POST",
    body: '{"title":"Alice private"}',
  });
  const createdBody = await created.json();
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const { chat } = createdBody;
  const turn = await call("alice", `/chats/${chat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": alice.id },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(turn.status, 200);
  await entered.promise;
  await mergeCanonicalUserProfiles(alice.id, bob.id, {
    env: {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PROTECTED_STORAGE_KEY_FILE: sqliteEncryptionKeyFile,
    },
  });
  release.resolve();
  const events = await turn.text();
  assert.equal(staleAuthorityAccepted, false);
  assert.match(events, /"type":"error"/);
  assert.doesNotMatch(events, /Must not cross the profile merge|"type":"done"/);
});

void test("a member at full storage can still sign in before Main exists", async (t) => {
  const stateDir = path.resolve(".artifacts", `me-full-storage-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://full.example";
  const issuer = "https://identity.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async () => ({
      issuer,
      subject: "bob",
      kind: "human" as const,
      sessionId: "bob",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 2_000, userBytes: 1_000, freeFloorBytes: 1 },
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Sign-in proof does not run an agent.");
      },
      async steer() {
        assert.fail("Sign-in proof does not steer an agent.");
      },
    },
  });
  t.after(() => app.shutdown());
  assert.equal(await addProtectedSubject(stateDir, { issuer, subject: "bob" }), "added");
  const call = (route: string) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        headers: { origin, cookie: "synthetic=bob", "content-type": "application/json" },
      }),
    );
  const me = await call("/me");
  assert.equal(me.status, 200, await me.clone().text());
  assert.equal(typeof (await me.json()).user.id, "string");
  const storage = await call("/storage/chats");
  assert.equal(storage.status, 200, await storage.clone().text());
  assert.deepEqual((await storage.json()).chats, []);
});

void test("automation definitions consume member and global storage quota", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-quota-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://quota.example";
  const expiresAt = Date.now() + 120_000;
  const options = {
    origin,
    stateDir,
    accessIssuer: "https://identity.example",
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer: "https://identity.example",
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Automation quota proof does not run an agent.");
      },
      async steer() {
        assert.fail("Automation quota proof does not steer an agent.");
      },
    },
  };
  const fetchFrom =
    (target: ReturnType<typeof createProtectedHttp>) =>
    (subject: string, route: string, init?: RequestInit) =>
      target.fetch(
        new Request(`${origin}/api/protected/v1${route}`, {
          ...init,
          headers: mergeRequestHeaders(
            { origin, cookie: `synthetic=${subject}`, "content-type": "application/json" },
            init?.headers,
          ),
        }),
      );
  // A member's first /me creates base state; budget the definitions on top of it.
  const setup = createProtectedHttp(options);
  const setupCall = fetchFrom(setup);
  const used: Record<string, number> = {};
  let bob: { id: string } | undefined;
  for (const subject of ["alice", "bob"]) {
    assert.equal(
      await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject }),
      "added",
    );
    const me = await (await setupCall(subject, "/me")).json();
    bob = subject === "bob" ? me.user : bob;
    used[subject] = (await (await setupCall(subject, "/storage/chats")).json()).usedBytes;
  }
  await setup.shutdown();
  assert.ok(bob);
  const baseBytes = Math.max(used.alice!, used.bob!);
  const app = createProtectedHttp({
    ...options,
    storageLimits: {
      globalBytes: used.alice! + used.bob! + 12_000,
      userBytes: baseBytes + 8_000,
      freeFloorBytes: 1,
    },
  });
  t.after(() => app.shutdown());
  const call = fetchFrom(app);
  const draft = {
    name: "Synthetic quota test",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const firstCreated = await call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(firstCreated.status, 201, await firstCreated.clone().text());
  const firstAutomation = (await firstCreated.json()).automation;

  const secondAliceCreate = await call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(secondAliceCreate.status, 413);
  assert.equal((await secondAliceCreate.json()).error.code, "quota_exceeded");

  const firstBobCreate = await call("bob", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(firstBobCreate.status, 201);
  const bobAutomation = (await firstBobCreate.json()).automation;

  const secondBobCreate = await call("bob", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(secondBobCreate.status, 413);
  assert.equal((await secondBobCreate.json()).error.code, "quota_exceeded");

  const oversizedPatch = await call("alice", `/automations/${firstAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": firstAutomation.version },
    body: JSON.stringify({ instructions: "x".repeat(6_000) }),
  });
  assert.equal(oversizedPatch.status, 413);
  assert.equal((await oversizedPatch.json()).error.code, "quota_exceeded");
  const unchanged = await call("alice", `/automations/${firstAutomation.id}`);
  const unchangedAutomation = (await unchanged.json()).automation;
  assert.equal(unchangedAutomation.version, firstAutomation.version);
  assert.equal(unchangedAutomation.instructions, draft.instructions);

  await app.startAutomations(() => {});
  const legacyCatalog = await (await call("alice", "/automations/catalog")).json();
  assert.equal(legacyCatalog.capabilities.automations.delete, undefined);
  const deleteCatalog = await (
    await call("alice", "/automations/catalog", {
      headers: { "x-alcove-capabilities": "automation-delete-v1" },
    })
  ).json();
  assert.equal(deleteCatalog.capabilities.automations.delete, true);
  const binding = await bindProtectedAutomationJobWithAdmission(
    captureProtectedStateWorkerContext(stateDir),
    {
      profileId: bob.id,
      automationId: bobAutomation.id,
      jobId: randomUUID(),
      definitionRevision: Number(bobAutomation.version),
      now: Date.now(),
    },
    { profileId: bob.id, assertCurrent() {} },
  );
  assert.equal(binding.status, "bound");
  const boundDelete = await call("bob", `/automations/${bobAutomation.id}?deleteRunChats=true`, {
    method: "DELETE",
    headers: {
      "if-match": bobAutomation.version,
      "x-alcove-capabilities": "automation-delete-run-chats-v1",
    },
  });
  assert.equal(boundDelete.status, 409);
  assert.equal((await boundDelete.json()).error.code, "automation_busy");
  const route = `/automations/${firstAutomation.id}`;
  const deleteAutomation = (subject: string, version?: string) =>
    call(subject, route, {
      method: "DELETE",
      headers: version === undefined ? {} : { "if-match": version },
    });
  assert.equal((await deleteAutomation("alice")).status, 428);
  assert.equal((await deleteAutomation("bob", firstAutomation.version)).status, 404);
  const staleDelete = await deleteAutomation("alice", "999");
  assert.equal(staleDelete.status, 412);
  assert.equal((await staleDelete.json()).error.code, "version_mismatch");
  assert.equal((await deleteAutomation("alice", firstAutomation.version)).status, 204);
  assert.equal((await deleteAutomation("alice", firstAutomation.version)).status, 404);
  const replacement = await call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(replacement.status, 201);

  const withoutStorageLimits = createProtectedHttp(options);
  t.after(() => withoutStorageLimits.shutdown());
  const catalogWithoutLimits = await withoutStorageLimits.fetch(
    new Request(`${origin}/api/protected/v1/automations/catalog`, {
      headers: { origin, cookie: "synthetic=alice" },
    }),
  );
  const disabledCatalog = await catalogWithoutLimits.json();
  assert.equal(disabledCatalog.capabilities.automations.list, false);
  assert.equal(disabledCatalog.capabilities.automations.create, false);
  const disabledCreate = await withoutStorageLimits.fetch(
    new Request(`${origin}/api/protected/v1/automations`, {
      method: "POST",
      headers: {
        origin,
        cookie: "synthetic=alice",
        "content-type": "application/json",
      },
      body: JSON.stringify(draft),
    }),
  );
  assert.equal(disabledCreate.status, 404);
});

void test("owner automation inventory lists every person's automations behind its capability", async (t) => {
  const stateDir = path.resolve(".artifacts", `owner-automation-inventory-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://inventory.example";
  const issuer = "https://identity.example";
  const expiresAt = Date.now() + 120_000;
  const alice = "00000000-0000-4000-8000-0000000000a1";
  const bob = "00000000-0000-4000-8000-0000000000b2";
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [alice, bob] });
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    ownerSubject: alice,
    directory: { issuer, allowedSubjects: [alice, bob] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== alice && subject !== bob) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 1_000_000, userBytes: 500_000, freeFloorBytes: 1 },
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("The automation inventory does not run an agent.");
      },
      async steer() {
        assert.fail("The automation inventory does not steer an agent.");
      },
    },
  });
  t.after(() => app.shutdown());
  const inventoryCapabilities = `feedback-v1, owner-usage-v2, ${PROTECTED_OWNER_AUTOMATION_INVENTORY_CAPABILITY}`;
  const call = (subject: string, route: string, init?: RequestInit) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: mergeRequestHeaders(
          { origin, cookie: `synthetic=${subject}`, "content-type": "application/json" },
          init?.headers,
        ),
      }),
    );
  for (const subject of [alice, bob]) {
    const user = (await (await call(subject, "/me")).json()).user;
    const named = await call(subject, "/account/name", {
      method: "PUT",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({ displayName: "Synthetic person" }),
    });
    assert.equal(named.status, 200, await named.text());
  }
  const draft = {
    name: "Synthetic inventory",
    instructions: "Synthetic private instructions must stay private.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const created: Record<string, string> = {};
  for (const subject of [alice, bob]) {
    const response = await call(subject, "/automations", {
      method: "POST",
      body: JSON.stringify({ ...draft, name: `${draft.name} ${subject.slice(-2)}` }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    created[subject] = (await response.json()).automation.id;
  }
  const { people } = await (
    await call(alice, "/admin/people", {
      headers: { "x-alcove-capabilities": inventoryCapabilities },
    })
  ).json();
  const personBySubject = new Map(
    people.map((person: { subject: string; id: string }) => [person.subject, person.id]),
  );

  const legacyMe = await (
    await call(alice, "/me", {
      headers: { "x-alcove-capabilities": "feedback-v1, owner-usage-v2" },
    })
  ).json();
  assert.equal("ownerAutomationInventory" in legacyMe.capabilities, false);
  const me = await (
    await call(alice, "/me", { headers: { "x-alcove-capabilities": inventoryCapabilities } })
  ).json();
  assert.equal(me.capabilities.ownerAutomationInventory, true);
  const memberMe = await (
    await call(bob, "/me", { headers: { "x-alcove-capabilities": inventoryCapabilities } })
  ).json();
  assert.equal("ownerAutomationInventory" in memberMe.capabilities, false);

  assert.equal(
    (
      await call(alice, "/admin/automations", {
        headers: { "x-alcove-capabilities": "feedback-v1, owner-usage-v2" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(bob, "/admin/automations", {
        headers: { "x-alcove-capabilities": inventoryCapabilities },
      })
    ).status,
    403,
  );
  for (const query of [
    "?cursor=not-a-uuid",
    "?other=1",
    `?cursor=${created[alice]}&cursor=${created[bob]}`,
  ]) {
    assert.equal(
      (
        await call(alice, `/admin/automations${query}`, {
          headers: { "x-alcove-capabilities": inventoryCapabilities },
        })
      ).status,
      400,
    );
  }

  const response = await call(alice, "/admin/automations", {
    headers: { "x-alcove-capabilities": inventoryCapabilities },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const text = await response.clone().text();
  assert.doesNotMatch(text, /Synthetic private instructions|Only when there is|accountGrantId/u);
  const inventory: unknown = await response.json();
  assert.ok(Value.Check(ProtectedOwnerAutomationInventoryResponseSchema, inventory));
  assert.equal(inventory.total, 2);
  assert.equal(inventory.active, 0);
  assert.equal(inventory.paused, 2);
  assert.equal(inventory.nextCursor, null);
  const ordered = [created[alice]!, created[bob]!].toSorted();
  assert.deepEqual(
    inventory.items.map((item) => item.id),
    ordered,
  );
  for (const subject of [alice, bob]) {
    const item: ProtectedOwnerAutomationInventoryItem | undefined = inventory.items.find(
      (entry) => entry.id === created[subject],
    );
    assert.equal(item?.person.id, personBySubject.get(subject));
    assert.equal(item?.name, `${draft.name} ${subject.slice(-2)}`);
    assert.equal(item?.state, "paused");
    assert.deepEqual(item?.schedule, draft.schedule);
    assert.deepEqual(item?.model, draft.model);
    assert.equal(item?.lastRun, null);
  }
  const next = await call(alice, `/admin/automations?cursor=${ordered[0]}`, {
    headers: { "x-alcove-capabilities": inventoryCapabilities },
  });
  assert.equal(next.status, 200);
  assert.deepEqual(
    ((await next.json()) as { items: { id: string }[] }).items.map((item) => item.id),
    [ordered[1]],
  );
});

void test("automation deletion opts in to owned run chats and retries failed cleanup", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-delete-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  protectedTestStateDirs.add(stateDir);
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://delete.example";
  const issuer = "https://identity.example";
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer, subject });
  }
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const options = {
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["alice", "bob"] },
    usersRoot,
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie");
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 20,
    maxFileBytes: 64_000,
    turns: {
      mainJournalWorker: syntheticHistoryWorker,
      models: [
        withThinking({
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic",
        }),
      ],
      async run() {
        assert.fail("Deletion does not run an agent.");
      },
      async steer() {
        assert.fail("Deletion does not steer an agent.");
      },
    },
  };
  const app = createProtectedHttp({
    ...options,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
  });
  t.after(() => app.shutdown());
  const call = (subject: string, route: string, init?: RequestInit) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: subject,
          "x-alcove-capabilities": "automation-delete-run-chats-v1, automation-runs-v1",
          "content-type": "application/json",
          ...init?.headers,
        },
      }),
    );
  const alice = (await (await call("alice", "/me")).json()).user;
  const bob = (await (await call("bob", "/me")).json()).user;
  await app.startAutomations(() => {});
  const createAutomation = async () => {
    const response = await call("alice", "/automations", {
      method: "POST",
      body: JSON.stringify({
        name: "Delete proof",
        instructions: "Use synthetic data.",
        whenToNotify: "When useful.",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic-sparky" },
        schedule: { kind: "every", everyMs: 60_000 },
      }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).automation as { id: string; version: string };
  };
  const chats = createProtectedChats({ ...options, agentCatalog: createProtectedAgentCatalog() });
  const authority = { profileId: alice.id, assertCurrent() {} };
  const runChat = (automationId: string, profileId = alice.id) =>
    chats.create({ ...authority, profileId }, "Run proof", "grogu", undefined, {
      chatId: randomUUID(),
      automationId,
    });
  const first = await createAutomation();
  const kept = await runChat(first.id);
  const second = await createAutomation();
  const target = `/automations/${second.id}`;
  const previous = await runChat(second.id);
  const blocked = await runChat(second.id);
  const foreign = await runChat(second.id, bob.id);
  const ordinary = await chats.create(authority, "Member chat");
  const draft = await chats.create(authority, "Authoring draft", "grogu", {
    kind: "automation",
    automationId: second.id,
  });
  const gone = await runChat(second.id);
  assert.equal(
    (
      await call("alice", `/chats/${gone.id}`, {
        method: "DELETE",
        headers: { "if-match": gone.version },
      })
    ).status,
    204,
  );
  const preview = await call("alice", `${target}/delete-preview`);
  const previewBody = await preview.json();
  assert.equal(preview.status, 200);
  assert.ok(Value.Check(ProtectedAutomationDeletePreviewSchema, previewBody));
  assert.deepEqual(previewBody, { version: second.version, runChatCount: 2 });
  assert.equal((await call("bob", `${target}/delete-preview`)).status, 404);
  assert.equal(
    (
      await call("alice", `${target}/delete-preview`, {
        headers: { "x-alcove-capabilities": "" },
      })
    ).status,
    404,
  );
  const remove = (
    version?: string,
    query = "?deleteRunChats=true",
    subject = "alice",
    capabilities = "automation-delete-run-chats-v1",
  ) =>
    call(subject, `${target}${query}`, {
      method: "DELETE",
      headers: {
        ...(version === undefined ? {} : { "if-match": version }),
        "x-alcove-capabilities": capabilities,
      },
    });
  assert.equal((await remove()).status, 428);
  assert.equal((await remove("stale")).status, 412);
  assert.equal((await remove(second.version, "?deleteRunChats=true", "bob")).status, 404);
  assert.equal((await remove(second.version, "?deleteRunChats=true", "alice", "")).status, 409);
  assert.equal((await remove(second.version, "?deleteRunChats=yes")).status, 400);
  assert.equal(
    (await remove(second.version, "?deleteRunChats=true&deleteRunChats=false")).status,
    400,
  );
  assert.equal((await chats.automationRunChats(authority, second.id)).length, 2);

  const userDirectory = path.join(stateDir, authorizedUserFilesDirectory(alice.id));
  await mkdir(path.join(userDirectory, "chats"), { recursive: true, mode: 0o700 });
  const external = path.join(stateDir, "external-proof");
  await mkdir(external);
  await writeFile(path.join(external, "keep"), "must remain");
  const blockedDirectory = path.join(userDirectory, "chats", blocked.id);
  await symlink(external, blockedDirectory, "dir");
  const failed = await remove(second.version);
  assert.notEqual(failed.status, 204);
  assert.equal((await call("alice", target)).status, 200);
  assert.ok((await chats.automationRunChats(authority, second.id)).length > 0);
  assert.equal(await readFile(path.join(external, "keep"), "utf8"), "must remain");
  await rm(blockedDirectory);
  assert.equal((await remove(second.version)).status, 204);
  assert.equal((await call("alice", target)).status, 404);
  assert.equal((await call("alice", `/chats/${previous.id}`)).status, 404);
  assert.equal((await call("alice", `/chats/${blocked.id}`)).status, 404);
  for (const chat of [kept, ordinary, draft]) {
    assert.equal((await call("alice", `/chats/${chat.id}`)).status, 200);
  }
  assert.equal((await call("bob", `/chats/${foreign.id}`)).status, 200);
  assert.equal(
    (
      await call("alice", `/automations/${first.id}`, {
        method: "DELETE",
        headers: { "if-match": first.version },
      })
    ).status,
    204,
  );
  assert.equal((await call("alice", `/chats/${kept.id}`)).status, 200);
});

void test("the owner sets member storage limits and is exempt from them", async (t) => {
  const stateDir = path.resolve(".artifacts", `storage-limit-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://limits.example";
  const issuer = "https://identity.example";
  const expiresAt = Date.now() + 120_000;
  const MiB = 1024 * 1024;
  const options = {
    origin,
    stateDir,
    accessIssuer: issuer,
    ownerSubject: "alice",
    directory: { issuer, allowedSubjects: ["alice", "bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Storage limit proof does not run an agent.");
      },
      async steer() {
        assert.fail("Storage limit proof does not steer an agent.");
      },
    },
  };
  const app = createProtectedHttp({
    ...options,
    storageLimits: { globalBytes: 64 * MiB, userBytes: 32 * MiB, freeFloorBytes: 1 },
  });
  t.after(() => app.shutdown());
  const fetchFrom = (target: typeof app) => (subject: string, route: string, init?: RequestInit) =>
    target.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${subject}`,
          "content-type": "application/json",
          ...init?.headers,
        },
      }),
    );
  const call = fetchFrom(app);
  for (const subject of ["alice", "bob"]) {
    assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
    await call(subject, "/me");
  }
  const people = (await (await call("alice", "/admin/people")).json()).people as {
    id: string;
    subject?: string;
  }[];
  const bobId = people.find((person) => person.subject === "bob")!.id;
  const aliceId = people.find((person) => person.subject === "alice")!.id;
  const route = (id: string) => `/admin/people/${id}/storage-limit`;
  const errorCode = async (response: Response) => (await response.json()).error.code;

  assert.equal((await call("bob", route(bobId))).status, 403);
  const initial = await (await call("alice", route(bobId))).json();
  assert.deepEqual(
    { ...initial, usedBytes: typeof initial.usedBytes },
    {
      usedBytes: "number",
      limitBytes: 32 * MiB,
      defaultLimitBytes: 32 * MiB,
      customLimitBytes: null,
      exempt: false,
      minLimitBytes: 16 * MiB,
      maxLimitBytes: 64 * MiB,
      version: "default",
    },
  );
  const put = (id: string, value: unknown, version?: string) =>
    call("alice", route(id), {
      method: "PUT",
      headers: version ? { "if-match": version } : {},
      body: JSON.stringify(value),
    });
  const missingVersion = await put(bobId, { limitBytes: 20 * MiB });
  assert.equal(missingVersion.status, 428);
  assert.equal(await errorCode(missingVersion), "version_required");
  for (const value of [
    { limitBytes: 1 },
    { limitBytes: 65 * MiB },
    { limitBytes: 20 * MiB, x: 1 },
  ]) {
    const rejected = await put(bobId, value, "default");
    assert.equal(rejected.status, 400);
    assert.equal(await errorCode(rejected), "invalid_limit");
  }
  const updated = await put(bobId, { limitBytes: 20 * MiB }, initial.version);
  assert.equal(updated.status, 200);
  const custom = await updated.json();
  assert.equal(custom.limitBytes, 20 * MiB);
  assert.equal(custom.customLimitBytes, 20 * MiB);
  assert.notEqual(custom.version, initial.version);
  const stale = await put(bobId, { limitBytes: 24 * MiB }, initial.version);
  assert.equal(stale.status, 409);
  assert.equal(await errorCode(stale), "version_conflict");

  // Quota admission and the member's storage view read the same effective limit.
  assert.equal((await (await call("bob", "/storage/chats")).json()).limitBytes, 20 * MiB);
  assert.equal((await (await call("alice", "/storage/chats")).json()).limitBytes, null);

  const owner = await (await call("alice", route(aliceId))).json();
  assert.equal(owner.exempt, true);
  assert.equal(owner.limitBytes, null);
  const exempt = await put(aliceId, { limitBytes: 20 * MiB }, owner.version);
  assert.equal(exempt.status, 409);
  assert.equal(await errorCode(exempt), "limit_exempt");

  const reset = await call("alice", route(bobId), {
    method: "DELETE",
    headers: { "if-match": custom.version },
  });
  assert.equal(reset.status, 200);
  const restored = await reset.json();
  assert.equal(restored.customLimitBytes, null);
  assert.equal(restored.limitBytes, 32 * MiB);
  const unknown = await call("alice", route(randomUUID()));
  assert.equal(unknown.status, 404);
  assert.equal(await errorCode(unknown), "person_not_found");

  // With a tiny budget above each member's base state, the owner can exceed both limits;
  // members then see the shared-budget reason.
  const used = async (id: string) =>
    (await (await call("alice", route(id))).json()).usedBytes as number;
  const aliceUsed = await used(aliceId);
  const bobUsed = await used(bobId);
  const small = createProtectedHttp({
    ...options,
    storageLimits: {
      globalBytes: aliceUsed + bobUsed + 12_000,
      userBytes: Math.max(aliceUsed, bobUsed) + 8_000,
      freeFloorBytes: 1,
    },
  });
  t.after(() => small.shutdown());
  const smallCall = fetchFrom(small);
  const draft = {
    name: "Synthetic limit test",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  for (let index = 0; index < 3; index += 1) {
    const created = await smallCall("alice", "/automations", {
      method: "POST",
      body: JSON.stringify(draft),
    });
    assert.equal(created.status, 201);
  }
  const blocked = await smallCall("bob", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(blocked.status, 413);
  const blockedError = (await blocked.json()).error;
  assert.equal(blockedError.code, "quota_exceeded");
  assert.match(blockedError.message, /shared storage/u);
});

void test("an automation update proposal keeps the run model and requires a versioned Save", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-setup-model-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});

  const origin = "https://authoring.example";
  const issuer = "https://identity.example";
  const subject = randomUUID();
  const expiresAt = Date.now() + 120_000;
  assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
  const setupModel = { provider: "openai", id: "synthetic-openai" } as const;
  const scheduledModel = { provider: "sparky", id: "synthetic-sparky" } as const;
  const usedModels: Pick<ProtectedModel, "provider" | "id">[] = [];
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: [subject] },
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      assert.equal(request.headers.get("cookie"), `synthetic=${subject}`);
      return {
        issuer,
        subject,
        kind: "human",
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 5,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 4_000_000, userBytes: 2_000_000, freeFloorBytes: 1 },
    turns: {
      mainJournalWorker: syntheticHistoryWorker,
      models: [
        {
          ...scheduledModel,
          label: "Synthetic Sparky",
          thinking: { levels: ["low"], default: "low" },
        },
        { ...setupModel, label: "Synthetic OpenAI" },
      ],
      async run(turn) {
        const { provider, model } = turn.input;
        usedModels.push({ provider, id: model });
        const tools = turn.automationChat;
        assert.ok(tools);
        const proposal = await tools.proposePatch({
          automationId: automation.id,
          expectedVersion: automation.version,
          patch: { name: "Revised project updates" },
        });
        assert.equal(proposal.status, "proposed");
        await publishSyntheticReply(turn, "Ready for review.");
      },
      async steer() {
        assert.fail("This setup proof does not steer a turn.");
      },
    },
  });
  t.after(() => app.shutdown());
  const negotiated = "automations-chat-v1";
  const profile = { id: undefined as string | undefined };
  const call = (route: string, init?: RequestInit, capabilities = negotiated) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${subject}`,
          "content-type": "application/json",
          "x-alcove-capabilities": capabilities,
          ...(profile.id ? { "x-grogu-profile": profile.id } : {}),
          ...init?.headers,
        },
      }),
    );
  const me = await call("/me");
  assert.equal(me.status, 200, await me.clone().text());
  profile.id = (await me.json()).user.id;
  const draft = {
    name: "Synthetic project updates",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: scheduledModel,
    schedule: { kind: "every", everyMs: 60_000 },
  } satisfies ProtectedAutomationDraft;
  const created = await call("/automations", { method: "POST", body: JSON.stringify(draft) });
  assert.equal(created.status, 201, await created.clone().text());
  const { automation } = await created.json();
  const opened = await call("/chats", { method: "POST", body: "{}" });
  assert.equal(opened.status, 200, await opened.clone().text());
  const { chat } = await opened.json();
  const turn = (
    selection: Pick<ProtectedTurnRequest, "provider" | "model" | "credential">,
    capabilities = negotiated,
  ) =>
    call(
      `/chats/${chat.id}/turns`,
      {
        method: "POST",
        body: JSON.stringify({
          ...selection,
          text: "Propose a revised name for this automation.",
        }),
      },
      capabilities,
    );
  const unconnected = await turn({ provider: "github-copilot", model: "synthetic-copilot" });
  assert.equal(unconnected.status, 401);
  assert.equal((await unconnected.json()).error.code, "provider_credential_required");
  const selection = {
    provider: setupModel.provider,
    model: setupModel.id,
    credential: { accessToken: "synthetic-openai-credential" },
  };
  const streamed = await turn(selection);
  const streamBody = await streamed.text();
  assert.equal(streamed.status, 200, streamBody);
  const events = streamBody
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ProtectedTurnEvent);
  assert.equal(events.at(-1)?.type, "done", streamBody);
  const proposed = events.find((event) => event.type === "automation-proposal")?.receipt;
  assert.ok(proposed?.kind === "update");
  assert.equal(proposed.expectedVersion, automation.version);
  assert.deepEqual(proposed.draft.model, scheduledModel);
  assert.deepEqual(usedModels, [setupModel]);
  const original = await call(`/automations/${automation.id}`);
  assert.equal((await original.json()).automation.name, draft.name);
  const patch = async () =>
    call(`/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": proposed.expectedVersion },
      body: JSON.stringify(proposed.patch),
    });
  const confirmed = await patch();
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  assert.equal((await patch()).status, 412);
  const saved = await call(`/automations/${automation.id}`);
  assert.equal(saved.status, 200, await saved.clone().text());
  const savedRecord: unknown = await saved.json();
  assert.ok(Value.Check(ProtectedAutomationResponseSchema, savedRecord));
  assert.equal(savedRecord.automation.name, "Revised project updates");
  assert.equal(savedRecord.automation.enabled, false);
  assert.deepEqual(savedRecord.automation.model, scheduledModel);
});
