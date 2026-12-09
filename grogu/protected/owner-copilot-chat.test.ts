import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, watch, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  ProtectedActivity,
  ProtectedMessage,
  ProtectedTurnDiagnostics,
} from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import * as copilotApi from "../../extensions/github-copilot/api.js";
import { MEMORY_SEARCH_TOOL_CONTRACT } from "../../extensions/memory-core/src/memory-tool-contract.js";
import {
  isProtectedFileAction,
  PROTECTED_FILES_CAPABILITY,
} from "../../packages/gateway-protocol/src/protected-files.js";
import {
  PROTECTED_AUTOMATION_MODELS_CAPABILITY,
  PROTECTED_CHAT_FALLBACK_MODEL_CAPABILITY,
  PROTECTED_DELEGATED_MODEL_LIMITS_CAPABILITY,
  PROTECTED_MODEL_ACCOUNT_DELEGATION_CAPABILITY,
  PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY,
} from "../../packages/gateway-protocol/src/protected-model-accounts.js";
import * as codingTools from "../../src/agents/agent-tools.js";
import { refreshPreparedModelRuntimeSnapshots } from "../../src/agents/prepared-model-runtime.js";
import { ToolInputError } from "../../src/agents/tool-input-error.js";
import { getHostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import { INLINE_PNG_BASE64 } from "../../src/gateway/server-methods/chat-message.test-fixtures.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { captureEnv } from "../../src/test-utils/env.js";
import { resolveResearchMemberToolPolicy } from "../plugins/research-topics/index.js";
import { isResearchMemberBinding } from "../plugins/research-topics/ledger.js";
import { parseRequest } from "../plugins/research-topics/schema.js";
import { attachmentPath } from "./attachments.js";
import {
  protectedUserModelText,
  renderMainAutomationPostContext,
} from "./automation-notification-text.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import { createStorageAdmission } from "./capacity.js";
import { createCanonicalProtectedTurns } from "./embedded-turns.test-support.js";
import { ProtectedError } from "./errors.js";
import { alcoveFileDefinition } from "./files/contract.js";
import { maintainLunaTestGrant } from "./maintain-luna-test-grant.js";
import { managedResearchId } from "./managed-research.js";
import { createProtectedMemberMemory } from "./member-memory.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerFailure,
  OWNER_WORKER_INFERENCE_REQUEST_BYTES,
  type MemberWorkerRequest,
  type NativeSessionFrame,
} from "./member-worker-contract.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import { runNativeProtectedTurn } from "./native-protected-turn.js";
import { declareProtectedNativeTools } from "./native-tool-declarations.js";
import { createNativeProtectedTurns } from "./native-turn-runner.js";
import type {
  SyntheticForegroundCalendarList,
  SyntheticForegroundRecentMessages,
} from "./personal-mcp.js";
import {
  captureProtectedReportChatReference,
  projectProtectedReportChat,
  projectReportReaderActivity,
} from "./report-chat.js";
import { createProtectedReportReader, issueProtectedReportReader } from "./report-reader.js";
import { createProtectedResearchStorage } from "./research-storage.js";
import { isScriptBindings, SCRIPT_PLUGIN_ID } from "./script-tools/contract.js";
import {
  parseRuntimeSettings,
  protectedMaxFileBytes,
  protectedOpenClawConfig,
  sparkyRef,
} from "./settings.js";
import { createSharingFixture, subjects } from "./sharing-fixture.test-support.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";
import { createProtectedSharedTurnRuntime } from "./turn-runtime.js";
import { listProtectedUsage } from "./usage-store.js";

test("only the owner can persist the platform chat fallback; members can use it after an outage", async (t) => {
  const luna = "gpt-6-luna";
  const sparkySdkModel = "sparky/synthetic";
  t.mock.module(new URL("../../extensions/github-copilot/api.ts", import.meta.url).href, {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        assert.ok(["github_pat_syntheticDedicated", "gho_syntheticoauth"].includes(githubToken));
        return {
          apiKey: githubToken,
          source: "fixture",
          baseUrl: "https://api.individual.githubcopilot.com",
        };
      },
      async fetchCopilotModelCatalog() {
        return [
          {
            id: luna,
            name: "Luna",
            api: "openai-responses",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 1024,
          },
        ];
      },
      isCopilotCatalogModelVisible: () => true,
    },
  });
  const stateDir = path.resolve(".artifacts", `protected-luna-fallback-${randomUUID()}`);
  await mkdir(path.dirname(stateDir), { recursive: true });
  const cleanup = await useTestStorageKey(t, stateDir);
  const fixture = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    {
      stateDir,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: "github_pat_syntheticDedicated" },
    },
  );
  const { call, chats, id, ok } = fixture;
  const settings = { enabled: true, replacementModel: { provider: "github-copilot", id: luna } };
  const update = { method: "PUT", body: settings };
  assert.deepEqual(await ok(await call("recipient", "/model-fallback")), {
    ...settings,
    sparkyHealth: "unknown",
  });
  assert.equal((await call("recipient", "/model-fallback", update)).status, 403);
  assert.equal((await call("recipient", "/model-fallback?catalog=1")).status, 403);
  assert.deepEqual(await ok(await call("admin", "/model-fallback?catalog=1")), {
    models: [{ ...settings.replacementModel, label: "Luna" }],
  });
  assert.equal(
    (
      await call("admin", "/model-fallback", {
        method: "PUT",
        body: { ...settings, replacementModel: null },
      })
    ).status,
    400,
  );
  const disabled = { enabled: false, replacementModel: null };
  await ok(await call("admin", "/model-fallback", { method: "PUT", body: disabled }));
  let heartbeatSignal: AbortSignal | undefined;
  await fixture.restart({
    heartbeatSparky(signal) {
      heartbeatSignal = signal;
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(null), { once: true }),
      );
    },
    readPersonalConnectionsStatus: async (profileId) =>
      profileId === id("admin")
        ? [
            { id: "owner-calendar", kind: "calendar", state: "connected" },
            { id: "owner-messages", kind: "seaglass", state: "connected" },
            { id: "owner-gmail", kind: "gmail", state: "connected" },
          ]
        : [],
  });
  assert.equal(heartbeatSignal?.aborted, false);
  assert.deepEqual(await ok(await call("recipient", "/model-fallback")), {
    ...disabled,
    sparkyHealth: "unknown",
  });
  assert.deepEqual(await ok(await call("admin", "/model-fallback", update)), {
    ...settings,
    replacementModel: { ...settings.replacementModel, label: "Luna" },
    sparkyHealth: "unknown",
  });
  assert.deepEqual((await ok(await call("recipient", "/model-fallback"))).replacementModel, {
    ...settings.replacementModel,
    label: "Luna",
  });
  const openedModels: string[] = [];
  const requests: Extract<MemberWorkerRequest, { op: "native.exchange" }>[] = [];
  const rateLimit = { reason: "rate_limit", status: 429 } as const;
  const outage = { reason: "server_error", status: 530 } as const;
  let refusal: typeof rateLimit | typeof outage | undefined;
  let travelTurnId: string | undefined;
  t.mock.module("./seats-aero-mcp.js", {
    namedExports: {
      async *relaySeatsAeroMcp(
        ...args: Parameters<typeof import("./seats-aero-mcp.js").relaySeatsAeroMcp>
      ) {
        assert.equal(JSON.parse(args[0].body ?? "").method, "initialize");
        args[4]?.({
          phase: "connect",
          httpStatus: 429,
          latencyMs: 2,
          credentialMs: 0,
          responseHeadersMs: 1,
          responseBytes: 0,
          reason: "http_error",
        });
        yield { phase: "status", status: 429 };
        yield { phase: "end" };
      },
    },
  });
  const scripts = createProtectedScriptBroker({
    enabled: true,
    onCleanupError: (error) => assert.fail(String(error)),
    control: {
      async exchange(request, assertCurrent, _signal, onDispatch) {
        assertCurrent();
        onDispatch?.();
        const base = {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ...("workspaceId" in request && { workspaceId: request.workspaceId }),
          ...("jobId" in request && { jobId: request.jobId }),
        };
        switch (request.op) {
          case "readiness":
          case "readiness.native":
            return { ...base, ready: true };
          case "workspace.open":
            return { ...base, opened: true };
          case "workspace.close":
            return { ...base, closing: true, settled: true };
          case "native.start":
            return { ...base, accepted: true };
          case "workspace.status":
            return {
              ...base,
              state: "exited",
              settled: true,
              executionSettled: true,
              workspaceClosed: false,
              exitCode: 0,
              textBytes: 0,
              textTruncated: false,
            };
          case "native.exchange": {
            const { frame } = request;
            if (frame?.type === "open") {
              openedModels.push(frame.model);
              return { ...base, admitted: true, frame: { type: "ready" } };
            }
            if (frame?.type === "turn") {
              requests.push(request);
              assert.ok(
                Buffer.byteLength(JSON.stringify(request)) <= OWNER_WORKER_INFERENCE_REQUEST_BYTES,
              );
              if (frame.seatsAero && !refusal) {
                travelTurnId = frame.turnId;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "seatsRequest",
                    turnId: frame.turnId,
                    requestId: randomUUID(),
                    method: "POST",
                    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
                  },
                };
              }
              return {
                ...base,
                admitted: true,
                frame:
                  frame.model === sparkySdkModel && refusal
                    ? {
                        type: "requestFailed",
                        turnId: frame.turnId,
                        ...refusal,
                        replaySafe: true,
                      }
                    : { type: "complete", turnId: frame.turnId, text: `${frame.model} reply.` },
              };
            }
            if (frame?.type === "seatsResponse") {
              if (frame.phase === "status") {
                assert.equal(frame.status, 429);
                return { ...base, admitted: true, frame: null };
              }
              assert.equal(frame.phase, "end");
              return {
                ...base,
                admitted: true,
                frame: {
                  type: "pluginLoad",
                  turnId: frame.turnId,
                  plugin: "travel",
                  phase: "settled",
                  status: "connector_failed",
                  loadMs: 3,
                  connectMs: 2,
                  listMs: null,
                  toolCount: 0,
                },
              };
            }
            assert.ok(frame === null || frame.type === "close", frame?.type ?? "missing frame");
            if (frame === null && travelTurnId) {
              const turnId = travelTurnId;
              travelTurnId = undefined;
              return {
                ...base,
                admitted: true,
                frame: { type: "complete", turnId, text: `${sparkySdkModel} reply.` },
              };
            }
            return { ...base, admitted: true, frame: null };
          }
          default:
            assert.fail(`Unexpected fallback worker operation: ${request.op}`);
        }
      },
    },
  });
  cleanup.defer(() => scripts.shutdown());
  fixture.useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      assert.equal(
        heartbeatSignal?.aborted,
        true,
        "Chat admission must yield no slot to the probe.",
      );
      assert.ok(turn.nativeHistory);
      return runNativeProtectedTurn({
        turn: {
          ...turn,
          seatsAeroEligible:
            !refusal && turn.input.text === "Synthetic outage question." ? true : undefined,
        },
        scriptBroker: scripts,
        history: turn.nativeHistory,
        tools: [],
        systemPrompt: "Answer from the admitted chat.",
        sparkyBaseUrl: "https://sparky.example/v1",
        resolveSparkyKey: async () => "synthetic-only",
      });
    },
    async steer() {
      assert.fail("This fixture does not steer turns.");
    },
  });
  const { chat } = await ok(await call("recipient", "/chats", { method: "POST", body: {} }));
  const endpoint = `/chats/${chat.id}`;
  const text = "Synthetic outage question.";
  const notice = "Newest fallback notice.";
  const marker = {
    reason: "sparky_unavailable",
    requestedModel: { provider: "sparky", id: "synthetic" },
    effectiveModel: { ...settings.replacementModel, label: "Luna" },
  };
  const ownerTest = { "x-test-login": "owner-test", "x-grogu-profile": id("development") };
  const chatIds = async (member: "admin" | "development") =>
    (await ok(await call(member, "/chats"))).chats.map((entry: { id: string }) => entry.id);
  const ownerChatsBefore = await chatIds("admin");
  const testChatsBefore = await chatIds("development");
  assert.equal(
    (await call("admin", "/model-fallback", { ...update, headers: ownerTest })).status,
    403,
  );
  await createProtectedModelAccounts(stateDir, () => {}).connect(
    { profileId: id("admin"), assertCurrent() {}, async revalidate() {} },
    { accessToken: "gho_syntheticoauth" },
  );
  const accounts = async (headers?: Record<string, string>) =>
    (await ok(await call("admin", "/model-accounts", { headers }, ""))).accounts[0].status;
  assert.equal(await accounts(), "ready");
  assert.equal(await accounts(ownerTest), "ready");
  // Automation model catalogs also list the owner's account models on the test profile.
  const automationModels = async (headers?: Record<string, string>) =>
    (
      await ok(await call("admin", "/automations/catalog", { headers }, "automations-models-v1"))
    ).models
      .filter((model: { provider: string }) => model.provider === "github-copilot")
      .map((model: { id: string }) => model.id);
  assert.deepEqual(await automationModels(ownerTest), await automationModels());
  assert.ok((await automationModels(ownerTest)).includes(luna));
  // Every owner sign-in reports the same status on the test profile.
  const connections = async (headers?: Record<string, string>) =>
    (
      await ok(
        await call(
          "admin",
          "/personal-connections/status",
          { headers },
          "personal-connections-status-v2",
        ),
      )
    ).connections;
  assert.deepEqual(await connections(ownerTest), await connections());
  assert.deepEqual(
    (await connections(ownerTest)).map(({ kind }: { kind: string }) => kind).toSorted(),
    ["calendar", "gmail", "seaglass"],
  );
  assert.deepEqual(
    await ok(await call("admin", "/personal-connections/seats-aero", { headers: ownerTest })),
    await ok(await call("admin", "/personal-connections/seats-aero")),
  );
  assert.equal(
    (
      await call("admin", "/personal-connections/seats-aero", {
        method: "POST",
        body: {},
        headers: ownerTest,
      })
    ).status,
    404,
  );
  refusal = rateLimit;
  const ownerStart = openedModels.length;
  const ownerTurn = await call(
    "admin",
    "/first-turns",
    {
      method: "POST",
      headers: ownerTest,
      body: {
        provider: "sparky",
        model: "synthetic",
        setup: "automation",
        text: "Synthetic owner-test rate limit.",
        requestId: randomUUID(),
      },
    },
    "first-turn-v1,automations-chat-v1",
  );
  const ownerEvents = (await ownerTurn.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(ownerEvents.at(-1)?.type, "done", JSON.stringify(ownerEvents));
  assert.deepEqual(ownerEvents.at(-1)?.modelFallback, marker);
  assert.equal(ownerEvents.at(-1)?.diagnostics?.attempts[0]?.issue?.reason, "rate_limit");
  assert.equal(ownerEvents.at(-1)?.diagnostics?.attempts[0]?.issue?.httpStatus, 429);
  assert.deepEqual(openedModels.slice(ownerStart), [sparkySdkModel, luna]);
  // The owner test profile uses the owner's model accounts but stores its chat separately.
  assert.deepEqual(await chatIds("admin"), ownerChatsBefore);
  assert.equal((await chatIds("development")).length, testChatsBefore.length + 1);
  assert.equal((await ok(await call("recipient", "/model-fallback"))).sparkyHealth, "unknown");
  for (const [expected, failure, health] of [
    [[sparkySdkModel], undefined, "up"],
    [[sparkySdkModel, luna], rateLimit, "down"],
    [[luna], outage, "down"],
  ] as const) {
    refusal = failure;
    const mainRetry = failure === rateLimit;
    let target = endpoint;
    if (mainRetry) {
      const { chatId } = await ok(
        await call("recipient", "/conversations/main", {}, "automation-conversations-v1"),
      );
      target = `/chats/${chatId}`;
      const probe = requests.at(-1);
      assert.ok(probe?.frame?.type === "turn");
      const older = "Oversized fallback notice.";
      const context = renderMainAutomationPostContext([{ text: older }, { text: notice }]);
      const quoted = JSON.stringify(protectedUserModelText(text, context)).slice(1, -1);
      const prompt = probe.frame.prompt.replace(text, () => quoted);
      const available =
        OWNER_WORKER_INFERENCE_REQUEST_BYTES -
        Buffer.byteLength(JSON.stringify({ ...probe, frame: { ...probe.frame, prompt } }));
      assert.ok(available > 0);
      for (const post of [older + "x".repeat(available), notice]) {
        await chats.appendConversationMessage(
          { profileId: id("recipient"), assertCurrent() {} },
          chatId,
          {
            operationId: randomUUID(),
            text: `[[GROGU_NOTIFICATION]]\n${post}\n[[/GROGU_NOTIFICATION]]`,
            alert: {
              automationId: randomUUID(),
              resultId: randomUUID(),
              runId: randomUUID(),
              audience: "owner",
            },
          },
        );
      }
    }
    const start = openedModels.length;
    const turn = await call("recipient", `${target}/turns`, {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        text,
        requestId: randomUUID(),
      },
    });
    const events = (await turn.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "done", JSON.stringify(events));
    if (!failure) {
      assert.ok(
        events.some(
          (event) =>
            event.type === "activity" &&
            event.status === "failed" &&
            event.label ===
              "Seats.aero could not connect: Seats.aero rejected the request (HTTP 429)",
        ),
      );
    }
    assert.deepEqual(events.at(-1)?.modelFallback, refusal ? marker : undefined);
    if (refusal === rateLimit) {
      assert.equal(events.at(-1)?.diagnostics?.attempts[0]?.issue?.reason, "rate_limit");
      assert.equal(events.at(-1)?.diagnostics?.attempts[0]?.issue?.httpStatus, 429);
    }
    assert.deepEqual(openedModels.slice(start), expected);
    if (mainRetry) {
      const [primary, fallback] = requests.slice(-2).map(({ frame }) => {
        assert.ok(frame?.type === "turn");
        return frame.prompt;
      });
      assert.equal(fallback, primary);
      assert.match(fallback ?? "", /Newest fallback notice\./u);
      assert.doesNotMatch(fallback ?? "", /Oversized fallback notice/u);
    }
    const { chat: reloaded } = await ok(await call("recipient", target));
    assert.equal(reloaded.messages.at(-1)?.text, `${expected.at(-1)} reply.`);
    assert.deepEqual(reloaded.messages.at(-1)?.modelFallback, refusal ? marker : undefined);
    assert.equal((await ok(await call("recipient", "/model-fallback"))).sparkyHealth, health);
  }
  assert.deepEqual((await ok(await call("recipient", "/model-health"))).models, [
    marker.requestedModel,
  ]);
  const openedBeforeDevelopment = openedModels.length;
  const developmentCatalog = await ok(await call("development", "/me"));
  assert.ok(
    !developmentCatalog.models.some(({ provider }: { provider: string }) => provider === "sparky"),
  );
  const memberCatalog = await ok(await call("recipient", "/me"));
  assert.ok(
    memberCatalog.models.some(({ provider }: { provider: string }) => provider === "sparky"),
  );
  const developmentTurn = await call(
    "development",
    "/first-turns",
    {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        text: "Synthetic service-token question.",
        requestId: randomUUID(),
      },
    },
    "first-turn-v1",
  );
  const developmentEvents = await developmentTurn.text();
  assert.match(developmentEvents, /"code":"provider_credential_required"/u);
  assert.equal(openedModels.length, openedBeforeDevelopment);
});

test("native idle cache uses only exact saved chat history and falls back before sending", async (t) => {
  t.mock.module(new URL("../../extensions/github-copilot/api.ts", import.meta.url).href, {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        assert.equal(githubToken, "gho_syntheticoauth");
        return {
          apiKey: githubToken,
          source: "fixture",
          baseUrl: "https://api.individual.githubcopilot.com",
        };
      },
      async fetchCopilotModelCatalog() {
        return [];
      },
    },
  });
  const stateDir = path.resolve(".artifacts", `protected-native-idle-${randomUUID()}`);
  await mkdir(path.dirname(stateDir), { recursive: true });
  const cleanup = await useTestStorageKey(t, stateDir);
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  process.env.OPENCLAW_STATE_DIR = stateDir;
  cleanup.defer(async () => env.restore());
  const attempts: (string | undefined)[] = [];
  const prompts: string[] = [];
  let forkImageCount: number | undefined;
  let linkFixtureSent = false;
  const workspaces = new Map<string, string>();
  const jobs = new Map<
    string,
    {
      resumed: boolean;
      memberKey: string;
      receipt?: string;
      sourceTurn?: string;
      missingFetchPending?: boolean;
      linkFixture?: boolean;
    }
  >();
  const fixtureSources = [{ url: "https://studio.example/classes", title: "studio.example" }];
  const memoryPrompt = "Search the synthetic member memory.";
  const researchListPrompt = "Read the large synthetic Research list.";
  const researchRows = Array.from({ length: 50 }, (_, index) => ({
    id: `topic-${index}`,
    title: `Synthetic topic ${index}`,
    notes: "🌲".repeat(180),
  }));
  let firstResearchPageSize = 0;
  const inlineSource = { url: "https://studio.example/booking", title: "Book a class" };
  const filename = "studio.png";
  let parkedMemberKey: string | undefined;
  let parkedReceipt: string | undefined;
  let refusal: "missing" | "corrupt" | undefined;
  let cacheCapable = true;
  let rejectGithubTools = false;
  let failHostTool = false;
  const toolAdmissions: boolean[] = [];
  let nativeReady = true;
  let startFailure:
    | "terminated"
    | "disconnected"
    | "admission"
    | "admission-disconnected"
    | "admission-deadline"
    | "post-ready-disconnected"
    | undefined;
  const admissionDeadline = new AbortController();
  let closeRefusals = 0;
  const setupMarks: string[] = [];
  const reply = (request: MemberWorkerRequest) => {
    switch (request.op) {
      case "readiness":
        return { ready: true };
      case "readiness.native":
        return !nativeReady
          ? { error: "not-ready" }
          : cacheCapable
            ? { ready: true, sdkCache: true }
            : { ready: true };
      case "workspace.open":
        assert.equal(workspaces.size, 0);
        workspaces.set(request.workspaceId, request.memberKey);
        return { opened: true };
      case "workspace.close":
        if (startFailure === "disconnected") {
          closeRefusals++;
          return { error: "not-found" };
        }
        assert.ok(workspaces.delete(request.workspaceId));
        return { closing: true, settled: true };
      case "native.start": {
        if (startFailure === "terminated") {
          return {
            error: "execution-failed",
            termination: { exitCode: 70, errorClass: "boot_clock_outside_interval" },
          };
        }
        if (startFailure === "disconnected") {
          throw new MemberWorkerConnectionLost("Synthetic private socket details");
        }
        attempts.push(request.sdkCache);
        if (cacheCapable) {
          assert.ok(request.sdkCache);
        } else {
          assert.equal("sdkCache" in request, false);
        }
        const memberKey = workspaces.get(request.workspaceId);
        assert.ok(memberKey);
        const resumed = request.sdkCache !== undefined && request.sdkCache !== "seed";
        if (resumed) {
          assert.equal(request.sdkCache, parkedReceipt);
          assert.equal(memberKey, parkedMemberKey);
        }
        if (resumed && refusal === "missing") {
          return { error: "not-found" };
        }
        jobs.set(request.jobId, { resumed, memberKey });
        return { accepted: true };
      }
      case "native.exchange": {
        const { frame } = request;
        const job = jobs.get(request.jobId);
        assert.ok(job);
        if (frame === null && startFailure === "admission") {
          return {
            error: "execution-failed",
            admissionTermination: { stage: "early-exit", exitCode: 1, stderr: "runtime-failed" },
          };
        }
        if (frame === null && startFailure === "admission-disconnected") {
          throw new MemberWorkerConnectionLost("Synthetic private socket details");
        }
        if (frame === null && startFailure === "admission-deadline") {
          setImmediate(() =>
            admissionDeadline.abort(new DOMException("Fixture deadline", "TimeoutError")),
          );
          return { admitted: false, frame: null };
        }
        switch (frame?.type) {
          case "open":
            if (startFailure === "post-ready-disconnected") {
              throw Object.assign(
                new MemberWorkerConnectionLost("Synthetic private socket details"),
                {
                  operation: request.op,
                },
              );
            }
            if (rejectGithubTools) {
              toolAdmissions.push(Boolean(frame.github));
              if (frame.github) {
                return { admitted: true, frame: { type: "githubToolsUnavailable" } };
              }
            }
            return {
              admitted: true,
              frame:
                refusal === "corrupt" && job.resumed
                  ? { type: "resumeMiss" }
                  : cacheCapable
                    ? { type: "ready", retainedState: true, workspacePublication: true }
                    : { type: "ready", workspacePublication: true },
            };
          case "turn":
            assert.ok(
              Buffer.byteLength(JSON.stringify(request)) <= OWNER_WORKER_INFERENCE_REQUEST_BYTES,
            );
            prompts.push(frame.prompt);
            if (frame.prompt.includes(researchListPrompt)) {
              return {
                admitted: true,
                frame: {
                  type: "tool",
                  turnId: frame.turnId,
                  callId: "research-list-first",
                  name: "research_topics",
                  arguments: { action: "list", limit: 50 },
                },
              };
            }
            if (frame.prompt.includes(memoryPrompt)) {
              return {
                admitted: true,
                frame: {
                  type: "tool",
                  turnId: frame.turnId,
                  callId: "memory-search",
                  name: "memory_search",
                  arguments: { query: "synthetic trail", max_results: 2, min_score: 0.2 },
                },
              };
            }
            if (frame.prompt.includes("Open the synthetic browser.")) {
              job.sourceTurn = frame.turnId;
              return {
                admitted: true,
                frame: {
                  type: "activity",
                  turnId: frame.turnId,
                  callId: "failed-browser-open",
                  name: "open_alcove_browser",
                  status: "failed",
                  durationMs: 27,
                  browserFailure: {
                    stage: "open",
                    error: "unknown",
                    pageState: "unknown",
                    rpcPhase: "discover",
                    errorClass: "Error",
                    errorMessage: "Alcove could not discover Playwright tools.",
                  },
                },
              };
            }
            if (frame.prompt.includes("Read the missing synthetic page.")) {
              job.sourceTurn = frame.turnId;
              job.missingFetchPending = true;
              return {
                admitted: true,
                frame: {
                  type: "activity",
                  turnId: frame.turnId,
                  callId: "missing-page",
                  name: "web_fetch",
                  status: "running",
                  target: "https://studio.example",
                },
              };
            }
            if (frame.prompt.includes("Synthetic fork image budget.")) {
              forkImageCount = frame.imageCount;
            }
            if (failHostTool) {
              assert.deepEqual(
                frame.tools.map(({ name }) => name),
                ["sessions_send"],
              );
              return {
                admitted: true,
                frame: {
                  type: "tool",
                  turnId: frame.turnId,
                  callId: "rejected-main-post",
                  name: "sessions_send",
                  arguments: {},
                },
              };
            }
            if (frame.prompt.includes("Cache fixture seed.")) {
              job.linkFixture = !linkFixtureSent;
              linkFixtureSent = true;
              assert.ok(frame.tools.some(({ name }) => name === "publish_workspace_file"));
              return {
                admitted: true,
                frame: {
                  type: "tool",
                  turnId: frame.turnId,
                  callId: "save-studio",
                  name: "publish_workspace_file",
                  arguments: { path: "output/studio.png", filename },
                },
              };
            }
            return {
              admitted: true,
              frame: { type: "complete", turnId: frame.turnId, text: "Cache fixture reply." },
            };
          case undefined: {
            const turnId = job.sourceTurn;
            if (!turnId) {
              return { admitted: true, frame: null };
            }
            if (job.missingFetchPending) {
              delete job.missingFetchPending;
              return {
                admitted: true,
                frame: {
                  type: "activity",
                  turnId,
                  callId: "missing-page",
                  name: "web_fetch",
                  status: "failed",
                  httpStatus: 404,
                  fetchOutcome: "not_found",
                },
              };
            }
            delete job.sourceTurn;
            return {
              admitted: true,
              frame: {
                type: "complete",
                turnId,
                text: job.linkFixture
                  ? "[Book a class](https://studio.example/booking?tracking=private) or [old page](https://studio.example/old)."
                  : "Cache fixture reply.",
              },
            };
          }
          case "workspaceFileRead":
            assert.equal(frame.callId, "save-studio");
            assert.equal(frame.offset, 0);
            return {
              admitted: true,
              frame: {
                type: "workspaceFileChunk",
                turnId: frame.turnId,
                callId: frame.callId,
                offset: 0,
                totalBytes: Buffer.from(INLINE_PNG_BASE64, "base64").length,
                data: INLINE_PNG_BASE64,
              },
            };
          case "toolResult":
            if (frame.callId === "research-list-first" || frame.callId === "research-list-next") {
              const { topics, nextCursor } = JSON.parse(frame.text);
              if (frame.callId === "research-list-first") {
                firstResearchPageSize = topics.length;
                assert.ok(firstResearchPageSize > 0 && firstResearchPageSize < researchRows.length);
                assert.deepEqual(topics, researchRows.slice(0, firstResearchPageSize));
                assert.equal(nextCursor, topics.at(-1)?.id);
                return {
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "research-list-next",
                    name: "research_topics",
                    arguments: { action: "list", limit: 50, after: nextCursor },
                  },
                };
              }
              assert.deepEqual(topics, researchRows.slice(firstResearchPageSize));
              assert.equal(nextCursor, null);
              return {
                admitted: true,
                frame: {
                  type: "complete",
                  turnId: frame.turnId,
                  text: "Read all synthetic Research topics.",
                },
              };
            }
            if (frame.callId === "memory-search") {
              return {
                admitted: true,
                frame: {
                  type: "complete",
                  turnId: frame.turnId,
                  text: frame.text,
                },
              };
            }
            if (frame.callId === "save-studio") {
              assert.ok(!frame.text.includes(INLINE_PNG_BASE64.slice(0, 20)));
              job.sourceTurn = frame.turnId;
              return {
                admitted: true,
                frame: {
                  type: "sources",
                  turnId: frame.turnId,
                  sources: ["https://studio.example/classes?token=private#secret"],
                  missingPages: ["https://studio.example/old"],
                },
              };
            }
            assert.equal(frame.callId, "rejected-main-post");
            assert.match(frame.text, /could not confirm success.*Do not claim it succeeded/u);
            assert.doesNotMatch(frame.text, /private downstream details/u);
            return {
              admitted: true,
              frame: {
                type: "complete",
                turnId: frame.turnId,
                text: "Report saved without a Main post.",
              },
            };
          case "park":
            assert.ok(cacheCapable);
            parkedReceipt = randomUUID();
            parkedMemberKey = job.memberKey;
            job.receipt = parkedReceipt;
            return { admitted: true, frame: { type: "parked", turnId: frame.turnId } };
          case "imageChunk":
          case "close":
            return { admitted: true, frame: null };
          default:
            assert.fail(`Unexpected native cache frame: ${frame?.type}`);
        }
      }
      case "workspace.status":
        return {
          state: "exited",
          settled: true,
          executionSettled: true,
          workspaceClosed: false,
          exitCode: 0,
          textBytes: 0,
          textTruncated: false,
          sdkCacheReceipt: jobs.get(request.jobId)?.receipt,
        };
      default:
        assert.fail(`Unexpected native cache operation: ${request.op}`);
    }
  };
  const scripts = createProtectedScriptBroker({
    enabled: true,
    onCleanupError(error) {
      assert.ok(
        startFailure === "disconnected" &&
          error instanceof MemberWorkerFailure &&
          error.operation === "workspace.close" &&
          error.reason === "not-found",
        String(error),
      );
    },
    control: {
      async exchange(request, assertCurrent, _signal, onDispatch) {
        assertCurrent();
        onDispatch?.();
        return {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ...("workspaceId" in request && { workspaceId: request.workspaceId }),
          ...("jobId" in request && { jobId: request.jobId }),
          ...reply(request),
        };
      },
    },
  });
  cleanup.defer(() => scripts.shutdown());
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, useCanonicalTurns, chats, id, databasePath } = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    {
      stateDir,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: "github_pat_syntheticDedicated" },
      reportReader: createProtectedReportReader({
        digest,
        ownerSubject: subjects.admin,
        testClientId,
      }),
    },
  );
  for (const member of ["admin", "recipient"] as const) {
    await createProtectedModelAccounts(stateDir, () => {}).connect(
      { profileId: id(member), assertCurrent() {}, async revalidate() {} },
      { accessToken: "gho_syntheticoauth" },
    );
  }
  useCanonicalTurns({
    models: [
      {
        provider: "sparky",
        id: "synthetic",
        label: "Synthetic",
        thinking: { levels: ["low"], default: "low" },
        attachments: { inputs: ["text", "image"], maxImages: 2 },
      },
    ],
    async run(turn) {
      assert.ok(turn.nativeHistory);
      setupMarks.length = 0;
      return await runNativeProtectedTurn({
        turn: rejectGithubTools
          ? {
              ...turn,
              prepareNativeGithubTools: async () => ({
                github: { kind: "member-oauth", token: "gho_syntheticoauth" },
                assertCurrent: turn.assertCurrent,
              }),
            }
          : {
              ...turn,
              markStep(step, observedAt) {
                setupMarks.push(step);
                turn.markStep(step, observedAt);
              },
            },
        scriptBroker: scripts,
        history: turn.nativeHistory,
        tools: failHostTool
          ? [
              {
                name: "sessions_send",
                label: "Stage Main report",
                description: "Stage a report.",
                parameters: Type.Object({}),
                async execute() {
                  throw new ToolInputError("private downstream details");
                },
              },
            ]
          : turn.input.text === memoryPrompt
            ? [
                {
                  ...MEMORY_SEARCH_TOOL_CONTRACT,
                  description: "Search synthetic member memory.",
                  async execute(_callId, input) {
                    assert.deepEqual(input, {
                      query: "synthetic trail",
                      maxResults: 2,
                      minScore: 0.2,
                    });
                    return {
                      content: [{ type: "text", text: "Synthetic memory found." }],
                      details: {},
                    };
                  },
                },
              ]
            : [
                ...(turn.input.text === researchListPrompt
                  ? [
                      {
                        name: "research_topics",
                        label: "Research topics",
                        description: "Read synthetic topics.",
                        parameters: Type.Object({
                          action: Type.Literal("list"),
                          limit: Type.Integer(),
                          after: Type.Optional(Type.String()),
                        }),
                        async execute(_callId: string, input: unknown) {
                          const after =
                            input && typeof input === "object" && "after" in input
                              ? input.after
                              : undefined;
                          const start =
                            after === undefined
                              ? 0
                              : researchRows.findIndex(({ id }) => id === after) + 1;
                          const details = { topics: researchRows.slice(start), nextCursor: null };
                          return {
                            content: [{ type: "text" as const, text: JSON.stringify(details) }],
                            details,
                          };
                        },
                      },
                    ]
                  : []),
                {
                  ...alcoveFileDefinition,
                  label: "File",
                  async execute(_callId, input) {
                    assert.ok(turn.fileActions);
                    assert.ok(isProtectedFileAction(input));
                    const result = await turn.fileActions.execute(input);
                    return {
                      content: [{ type: "text", text: JSON.stringify(result) }],
                      details: result,
                    };
                  },
                },
              ],
        systemPrompt: "Answer from the admitted chat.",
        sparkyBaseUrl: "https://sparky.example/v1",
        resolveSparkyKey: async () => "synthetic-only",
      });
    },
    async steer() {
      assert.fail("This fixture does not steer turns.");
    },
  });
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const send = async (
    text: string,
    member: "admin" | "recipient" = "admin",
    chatId = chat.id,
    replyTo?: { postId: string; text: string; automationName: string; postedAt: number },
  ) => {
    const response = await call(
      member,
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        body: { provider: "sparky", model: "synthetic", text, requestId: randomUUID(), replyTo },
      },
      `side-chats-v1,${PROTECTED_FILES_CAPABILITY}`,
    );
    assert.equal(response.status, 200);
    const frames = await response.text();
    if (rejectGithubTools) {
      assert.match(frames, /"code":"provider_unavailable"/u);
    } else {
      assert.match(frames, /"type":"done"/u);
      assert.doesNotMatch(frames, /"type":"error"/u);
    }
    return frames;
  };
  const seed = await send("Cache fixture seed.");
  const seedFrames = seed
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(seedFrames.find(({ type }) => type === "sources")?.sources, fixtureSources);
  assert.deepEqual(seedFrames.filter(({ type }) => type === "sources").at(-1)?.sources, [
    inlineSource,
  ]);
  const seedRunId = seedFrames.find(({ type }) => type === "start")?.runId;
  assert.equal(typeof seedRunId, "string");
  const seedTelemetry = await ok(
    await call("development", `/report-reader/telemetry?runId=${seedRunId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  const evidence = seedTelemetry.runs[0]?.toolCalls;
  assert.equal(evidence?.truncated, false);
  assert.equal(evidence?.calls.length, 1);
  const { durationMs, outputBytes, ...callEvidence } = evidence.calls[0];
  assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
  assert.ok(Number.isSafeInteger(outputBytes) && outputBytes > 0);
  assert.deepEqual(callEvidence, {
    tool: "publish_workspace_file",
    operation: "publish_workspace_file",
    status: "done",
    inputBytes: Buffer.byteLength(JSON.stringify({ path: "output/studio.png", filename })),
  });
  const savedFile = seedFrames.find(({ type }) => type === "file")?.file;
  assert.equal(savedFile?.name, filename);
  const { chat: savedSeed } = await ok(
    await call("admin", `/chats/${chat.id}`, {}, PROTECTED_FILES_CAPABILITY),
  );
  assert.deepEqual(savedSeed.messages.at(-1)?.sources, [...fixtureSources, inlineSource]);
  assert.deepEqual(savedSeed.messages.at(-1)?.files, [savedFile]);
  const download = await call(
    "admin",
    `/artifacts/${savedFile.id}/download`,
    { headers: { "if-match": savedFile.version } },
    PROTECTED_FILES_CAPABILITY,
  );
  assert.equal(download.status, 200);
  assert.deepEqual(
    Buffer.from(await download.arrayBuffer()),
    Buffer.from(INLINE_PNG_BASE64, "base64"),
  );
  await send("Cache fixture resume.");
  refusal = "missing";
  await send("Cache fixture missing.");
  refusal = "corrupt";
  await send("Cache fixture corrupt.");
  assert.equal(setupMarks.filter((step) => step === "nativeWorkspaceOpenDispatched").length, 1);
  assert.equal(setupMarks.filter((step) => step === "nativeWorkspaceReady").length, 1);
  refusal = undefined;
  const authority = { profileId: id("admin"), assertCurrent() {} };
  const entry = await chats.readEntry(authority, chat.id);
  await chats.saveUserMessage(authority, chat.id, {
    runId: randomUUID(),
    text: "Saved separately after the cache was parked.",
    timestamp: Date.now(),
    parentLifecycleRevision: entry.lifecycleRevision ?? null,
  });
  await send("Cache fixture stale.");
  const { chat: foreign } = await ok(
    await call("recipient", "/chats", { method: "POST", body: {} }),
  );
  const originalMemberKey = parkedMemberKey;
  await send("Other member's first turn.", "recipient", foreign.id);
  assert.notEqual(parkedMemberKey, originalMemberKey);
  cacheCapable = false;
  await send("Old worker starts cold.");
  assert.deepEqual(
    attempts.map((attempt) =>
      attempt === undefined ? "cold" : attempt === "seed" ? "seed" : "resume",
    ),
    ["seed", "resume", "resume", "seed", "resume", "seed", "seed", "seed", "cold"],
  );
  assert.equal(prompts.length, 7);
  assert.equal(prompts[1], "Cache fixture resume.");
  for (const prompt of prompts.slice(2, 5)) {
    assert.equal(prompt.split("Cache fixture seed.").length - 1, 1);
  }
  assert.match(prompts[4] ?? "", /Saved separately after the cache was parked/u);
  assert.doesNotMatch(prompts[5] ?? "", /Cache fixture/u);
  assert.equal(prompts[6]?.split("Cache fixture seed.").length, 2);
  const readback = await ok(await call("admin", `/chats/${chat.id}`));
  assert.equal(
    readback.chat.messages.filter(({ role }: { role: string }) => role === "assistant").length,
    6,
  );
  rejectGithubTools = true;
  const promptCount = prompts.length;
  await send("Do not send without the admitted GitHub identity.");
  assert.deepEqual(toolAdmissions, [true]);
  assert.equal(prompts.length, promptCount);

  rejectGithubTools = false;
  const sideCreated = await call(
    "admin",
    `/chats/${chat.id}/side`,
    { method: "POST", body: { requestId: randomUUID() } },
    "side-chats-v1",
  );
  assert.equal(sideCreated.status, 201, await sideCreated.clone().text());
  const { chat: side } = await sideCreated.json();
  await send("Synthetic parent after the fork.");
  await send("Synthetic side fork question.", "admin", side.id);
  assert.match(prompts.at(-1) ?? "", /Cache fixture seed\./u);
  assert.doesNotMatch(prompts.at(-1) ?? "", /Synthetic parent after the fork\./u);
  const { chat: savedSide } = await ok(
    await call("admin", `/chats/${side.id}`, {}, "side-chats-v1"),
  );
  assert.deepEqual(
    savedSide.messages.map(({ text }: { text: string }) => text),
    ["Synthetic side fork question.", "Cache fixture reply."],
  );

  const { chat: imageParent } = await ok(
    await call("admin", "/chats", { method: "POST", body: {} }),
  );
  const sendImages = async (chatId: string, text: string, count: number) => {
    const response = await call(
      "admin",
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        body: {
          provider: "sparky",
          model: "synthetic",
          text,
          requestId: randomUUID(),
          attachments: Array.from({ length: count }, (_, i) => ({
            name: `image-${i}.png`,
            mimeType: "image/png",
            data: INLINE_PNG_BASE64,
          })),
        },
      },
      "side-chats-v1,chat-attachments-v1",
    );
    assert.equal(response.status, 200, await response.clone().text());
    const frames = await response.text();
    assert.doesNotMatch(frames, /"type":"error"/u);
    assert.match(frames, /Cache fixture reply\./u);
  };
  for (let i = 0; i < 5; i++) {
    await sendImages(imageParent.id, `Parent images ${i}.`, 2);
  }
  const imageSideCreated = await call(
    "admin",
    `/chats/${imageParent.id}/side`,
    {
      method: "POST",
      body: { requestId: randomUUID() },
    },
    "side-chats-v1",
  );
  assert.equal(imageSideCreated.status, 201, await imageSideCreated.clone().text());
  const { chat: imageSide } = await imageSideCreated.json();
  await sendImages(imageSide.id, "Synthetic fork image budget.", 1);
  assert.equal(forkImageCount, 10, prompts.at(-1) ?? "The fork did not send a prompt.");
  assert.match(prompts.at(-1) ?? "", /"text":"Parent images 0\.","images":\[0\]/u);
  assert.match(prompts.at(-1) ?? "", /"text":"Parent images 4\.","images":\[7,8\]/u);
  assert.match(prompts.at(-1) ?? "", /"text":"Synthetic fork image budget\.","images":\[9\]/u);

  failHostTool = true;
  const failedHostFrames = await send("Continue after a staged Main post fails.");
  const failedHostRun = failedHostFrames
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(({ type }) => type === "start")?.runId;
  const failedHostTelemetry = await ok(
    await call("development", `/report-reader/telemetry?runId=${failedHostRun}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(failedHostTelemetry.runs[0]?.toolCalls?.calls[0]?.toolFailure, {
    stage: "host",
    errorClass: "ToolInputError",
    reason: "exception",
  });
  const afterToolFailure = await ok(await call("admin", `/chats/${chat.id}`));
  assert.equal(afterToolFailure.chat.messages.at(-1)?.text, "Report saved without a Main post.");
  failHostTool = false;

  nativeReady = false;
  const refused = await call(
    "admin",
    "/first-turns",
    {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        text: "Readiness refusal fixture.",
        requestId: randomUUID(),
      },
    },
    "first-turn-v1",
  );
  assert.equal(refused.status, 200);
  const events = (await refused.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const runId = events.find(({ type }) => type === "start")?.runId;
  assert.equal(typeof runId, "string");
  assert.equal(events.find(({ type }) => type === "error")?.code, "script_worker_failed");
  using database = new DatabaseSync(databasePath, { readOnly: true });
  const diagnostic = database
    .prepare("SELECT error_diagnostic FROM protected_feedback_runs WHERE id = ?")
    .get(runId);
  assert.equal(
    diagnostic?.error_diagnostic,
    "Native worker refusal: not-ready (readiness.native).",
  );
  nativeReady = true;
  const timingRecords: {
    requestId?: string;
    failurePhase?: string;
    failureReason?: string;
    providerRequestStartMs?: number | null;
    workerFailure?: unknown;
  }[] = [];
  const originalInfo = console.info;
  t.mock.method(console, "info", (tag: unknown, payload: unknown) => {
    if (tag === "[protected-turn-timing]" && typeof payload === "string") {
      timingRecords.push(JSON.parse(payload));
    } else {
      originalInfo(tag, payload);
    }
  });
  const telemetry = (query: string) =>
    call("development", `/report-reader/telemetry?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(ok);
  const expected = {
    terminated: {
      refusalReason: "execution-failed",
      errorClass: "boot_clock_outside_interval",
      exitCode: 70,
    },
    disconnected: { refusalReason: "connection-lost", errorClass: "control_disconnected" },
    admission: {
      refusalReason: "execution-failed",
      errorClass: "worker_admission_failed",
      stage: "early-exit",
      exitCode: 1,
      stderr: "runtime-failed",
    },
    "admission-disconnected": {
      refusalReason: "connection-lost",
      errorClass: "control_disconnected",
    },
    "admission-deadline": {
      refusalReason: "control-timeout",
      errorClass: "control_timeout",
      controlPhase: "admission",
    },
    "post-ready-disconnected": undefined,
  };
  const promptsBeforeFailures = prompts.length;
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutMock = t.mock.method(AbortSignal, "timeout", (delay: number) =>
    startFailure === "admission-deadline" && delay === 30_000
      ? admissionDeadline.signal
      : originalTimeout(delay),
  );
  for (const mode of [
    "terminated",
    "disconnected",
    "admission",
    "admission-disconnected",
    "admission-deadline",
    "post-ready-disconnected",
  ] as const) {
    startFailure = mode;
    const duringAdmission = mode.startsWith("admission");
    const requestId = randomUUID();
    const response = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: "sparky",
        text: "Synthetic workspace startup failure.",
        requestId,
      },
    });
    assert.equal(response.status, 200);
    const frames = await response.text();
    assert.doesNotMatch(
      frames,
      /workerFailure|boot_clock_outside_interval|runtime-failed|Synthetic private socket details/u,
    );
    const failedEvents = frames
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const failedRunId = failedEvents.find(({ type }) => type === "start")?.runId;
    const failure = failedEvents.find(({ type }) => type === "error");
    assert.equal(timingRecords.at(-1)?.requestId, requestId);
    if (mode === "post-ready-disconnected") {
      assert.equal(failure?.diagnostics?.issue?.reason, "worker_died");
      assert.notEqual(
        failure?.message,
        "Grogu's workspace opened, but its chat worker did not become ready. Try again.",
      );
      assert.equal(timingRecords.at(-1)?.workerFailure, undefined);
      continue;
    }
    assert.equal(failure?.code, "script_worker_failed");
    assert.equal(
      failure?.message,
      duringAdmission
        ? "Grogu's workspace opened, but its chat worker did not become ready. Try again."
        : "Grogu could not start its workspace for your reply. Try again.",
    );
    const workerFailure = {
      operation: duringAdmission ? "native.exchange" : "native.start",
      ...expected[mode],
    };
    assert.equal(failure.diagnostics.issue.phase, "worker");
    assert.equal(timingRecords.at(-1)?.failurePhase, "worker");
    assert.equal(timingRecords.at(-1)?.failureReason, "worker_died");
    assert.deepEqual(timingRecords.at(-1)?.workerFailure, workerFailure);
    const {
      runs: [run],
    } = await telemetry(`runId=${failedRunId}`);
    assert.equal(run.id, failedRunId);
    assert.equal(run.diagnostics.issue.phase, "worker");
    assert.deepEqual(run.workerFailure, workerFailure);
    assert.equal(run.errorDiagnostic, undefined);
    const byChat = await telemetry(`chatId=${chat.id}`);
    assert.deepEqual(
      byChat.runs.find((row: { id: string }) => row.id === failedRunId)?.workerFailure,
      workerFailure,
    );
  }
  timeoutMock.mock.restore();
  assert.equal(closeRefusals, 3);
  assert.equal(prompts.length, promptsBeforeFailures);
  startFailure = undefined;

  const noConnectionRequestId = randomUUID();
  const denied = await call(
    "development",
    "/first-turns",
    {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        text: "Test the travel skill without an approved connection.",
        requestId: noConnectionRequestId,
      },
    },
    "first-turn-v1",
  );
  assert.equal(denied.status, 200);
  const deniedEvents = (await denied.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const deniedStart = deniedEvents.find(({ type }) => type === "start");
  const deniedError = deniedEvents.at(-1);
  assert.equal(deniedStart.requestId, noConnectionRequestId);
  assert.equal(deniedError.type, "error");
  assert.equal(deniedError.code, "provider_credential_required");
  assert.match(deniedError.message, /Use a test account with an approved connection/u);
  const settled = await ok(
    await call("development", `/chats/${deniedStart.chatId}/turn-diagnostics`),
  );
  assert.equal(settled.diagnostics[0].issue.summary, deniedError.message);
  const deniedTiming = timingRecords.find(({ requestId }) => requestId === noConnectionRequestId);
  assert.equal(deniedTiming?.failurePhase, "provider_request");
  assert.equal(deniedTiming.failureReason, "auth");
  assert.equal(deniedTiming.providerRequestStartMs, null);
  assert.equal(prompts.length, promptsBeforeFailures);

  cacheCapable = true;
  const { chatId: mainId } = await ok(
    await call("admin", "/conversations/main", {}, "automation-conversations-v1"),
  );
  const notice = "The synthetic lighthouse is visible again.";
  await chats.appendConversationMessage(authority, mainId, {
    operationId: randomUUID(),
    text: `[[GROGU_NOTIFICATION]]\n${notice}\n[[/GROGU_NOTIFICATION]]`,
    alert: {
      automationId: randomUUID(),
      resultId: randomUUID(),
      runId: randomUUID(),
      audience: "owner",
    },
  });
  await send("What is new?", "admin", mainId);
  assert.equal(prompts.at(-1)?.split(notice).length, 2);
  await send("What else?", "admin", mainId);
  assert.equal(prompts.at(-1), "What else?");
  refusal = "missing";
  await send("Continue after a cold open.", "admin", mainId);
  assert.equal(prompts.at(-1)?.split(notice).length, 2);

  cacheCapable = false;
  for (let index = 0; index < 6; index++) {
    await chats.appendConversationMessage(authority, mainId, {
      operationId: randomUUID(),
      text: `[[GROGU_NOTIFICATION]]\nLarge post [${index}] ${"界".repeat(7_000)}\n[[/GROGU_NOTIFICATION]]`,
      alert: {
        automationId: randomUUID(),
        resultId: randomUUID(),
        runId: randomUUID(),
        audience: "owner",
      },
    });
  }
  await send("Explain that older notice.", "admin", mainId, {
    postId: "older-notice",
    text: "Explicit earlier quote.",
    automationName: "Synthetic lighthouse",
    postedAt: 2_000,
  });
  assert.match(prompts.at(-1) ?? "", /Explicit earlier quote\./u);
  assert.doesNotMatch(prompts.at(-1) ?? "", /Large post/u);
  await send("What is the latest notice?", "admin", mainId);
  assert.match(prompts.at(-1) ?? "", /Large post \[5\]/u);
  assert.doesNotMatch(prompts.at(-1) ?? "", /Large post \[0\]/u);
  assert.deepEqual((await chats.readForTurn(authority, mainId, "send")).automationPosts?.posts, []);
  await send("Keep going.", "admin", mainId);
  assert.match(prompts.at(-1) ?? "", /Keep going\./u);
  assert.doesNotMatch(prompts.at(-1) ?? "", /Large post \[0\]/u);
  assert.ok((prompts.at(-1) ?? "").split("Large post [5]").length <= 2);
  const failedFetch = (await send("Read the missing synthetic page."))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const failedFetchRunId = failedFetch.find(({ type }) => type === "start")?.runId;
  const issue = failedFetch.at(-1)?.diagnostics?.issue;
  assert.equal(issue?.toolName, "web_fetch");
  assert.equal(issue?.httpStatus, 404);
  const failedFetchTelemetry = await telemetry(`runId=${failedFetchRunId}`);
  const missingPage = failedFetchTelemetry.runs[0]?.toolCalls?.calls.find(
    (receipt: { tool: string }) => receipt.tool === "web_fetch",
  );
  assert.equal(missingPage?.fetchOutcome, "not_found");
  assert.deepEqual(missingPage?.toolFailure, {
    stage: "sdk",
    errorClass: "other",
    reason: "http_error",
  });
  const { diagnostics: savedDiagnostics } = await ok(
    await call("admin", `/chats/${chat.id}/turn-diagnostics`),
  );
  assert.deepEqual(
    savedDiagnostics.find((entry: { runId: string }) => entry.runId === failedFetchRunId)?.issue,
    issue,
  );
  const failedBrowser = (await send("Open the synthetic browser."))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const browserIssue = failedBrowser.at(-1)?.diagnostics?.issue;
  assert.equal(browserIssue?.toolName, "open_alcove_browser");
  assert.match(browserIssue?.summary ?? "", /Error not reported/u);
  assert.deepEqual(browserIssue?.browserFailure, {
    stage: "open",
    cause: "unknown",
    rpcPhase: "discover",
    errorClass: "Error",
    errorMessage: "Alcove could not discover Playwright tools.",
    durationMs: 27,
  });
  const browserRunId = failedBrowser.find(({ type }) => type === "start")?.runId;
  const { diagnostics: savedBrowserDiagnostics } = await ok(
    await call("admin", `/chats/${chat.id}/turn-diagnostics`),
  );
  assert.deepEqual(
    savedBrowserDiagnostics.find((entry: { runId: string }) => entry.runId === browserRunId)?.issue,
    browserIssue,
  );
  assert.match(await send(memoryPrompt), /Synthetic memory found\./u);
  assert.match(await send(researchListPrompt), /Read all synthetic Research topics\./u);
});

test("native turns preserve chat history and read owner connectors as ordinary tools", async (t) => {
  const copilotModel = "gpt-6-luna";
  const otherCopilotModel = "claude-haiku-4.5";
  const delegationPat = "github_pat_syntheticDedicated";
  let catalogLookups = 0;
  let expectPreparedProposalModels = false;
  const timingRecords: Record<string, unknown>[] = [];
  const authoringRecords: Record<string, unknown>[] = [];
  const proposalFailures: Record<string, unknown>[] = [];
  const originalInfo = console.info;
  t.mock.method(console, "info", (tag: unknown, payload: unknown) => {
    if (tag === "[protected-turn-timing]" && typeof payload === "string") {
      timingRecords.push(JSON.parse(payload));
    } else if (tag === "[protected-automation-authoring]" && typeof payload === "string") {
      authoringRecords.push(JSON.parse(payload));
    } else if (tag === "[protected-automation-proposal-failure]" && typeof payload === "string") {
      proposalFailures.push(JSON.parse(payload));
    } else {
      originalInfo(tag, payload);
    }
  });
  t.mock.module(new URL("../../extensions/github-copilot/api.ts", import.meta.url).href, {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        catalogLookups++;
        return {
          apiKey: githubToken,
          source: "fixture",
          baseUrl: "https://api.individual.githubcopilot.com",
        };
      },
      async fetchCopilotModelCatalog() {
        return [copilotModel, otherCopilotModel].map((id) => ({
          id,
          name: id,
          api: "openai-responses",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 1024,
        }));
      },
      isCopilotCatalogModelVisible: () => true,
      getCopilotCatalogContextSizes: (definition: { id: string }) =>
        definition.id === copilotModel
          ? { options: [128_000, 256_000], default: 128_000, longContextSurcharge: true }
          : undefined,
    },
  });
  const stateDir = path.resolve(".artifacts", `protected-native-chat-test-${randomUUID()}`);
  await mkdir(path.dirname(stateDir), { recursive: true });
  const cleanup = await useTestStorageKey(t, stateDir);
  const env = captureEnv(["OPENCLAW_CONFIG_PATH"]);
  cleanup.defer(() => env.restore());
  const fixture = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    {
      stateDir,
      maxChatsPerUser: 10,
      maxFileBytes: protectedMaxFileBytes,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: delegationPat },
    },
  );
  const { call, ok } = fixture;
  const accounts = createProtectedModelAccounts(stateDir, () => {});
  const setPlatformFallback = (enabled: boolean) =>
    call("admin", "/model-fallback", {
      method: "PUT",
      body: {
        enabled,
        replacementModel: enabled ? { provider: "github-copilot", id: copilotModel } : null,
      },
    }).then(ok);
  await setPlatformFallback(false);
  for (const memberName of ["admin", "recipient"] as const) {
    await accounts.connect(
      { profileId: fixture.id(memberName), assertCurrent() {}, async revalidate() {} },
      { accessToken: memberName === "admin" ? "github_pat_syntheticOwner" : "gho_syntheticMember" },
    );
  }
  let messagesReads = 0;
  const messagesRevoked = new AbortController();
  cleanup.defer(() => messagesRevoked.abort());
  const syntheticForegroundRecentMessages: SyntheticForegroundRecentMessages = {
    id: "synthetic_messages",
    profileId: fixture.id("admin"),
    revoked: messagesRevoked.signal,
    client: {
      async callTool(operation) {
        messagesReads++;
        assert.deepEqual(operation, { name: "recent_messages", arguments: { day: "today" } });
        const reply = {
          source: "live_chat_db",
          newest_source_ts: 1_790_000_000,
          since: "2026-09-21T00:00:00-07:00",
          until: "2026-09-22T00:00:00-07:00",
          limit: 50,
          next_cursor: null,
          messages: [
            {
              message_id: 7,
              chat_id: 9,
              ts: 1_789_999_940,
              is_from_me: false,
              handle: "synthetic@example.invalid",
              has_attachment: false,
              text: "Synthetic message body.",
            },
          ],
        };
        return { content: [{ type: "text", text: JSON.stringify(reply) }] };
      },
    },
  };
  let calendarReads = 0;
  const syntheticCalendarId = "synthetic-native-calendar";
  const syntheticForegroundCalendarList: SyntheticForegroundCalendarList = {
    id: "synthetic_calendar",
    profileId: fixture.id("admin"),
    revoked: messagesRevoked.signal,
    // The default registration reads every granted calendar.
    selectedCalendars: [],
    client: {
      async callTool(operation) {
        calendarReads++;
        const args = operation.arguments as { calendarId?: string; start: string; end: string };
        assert.equal(args.calendarId, undefined);
        const start = Date.parse(args.start) + 3_600_000;
        const reply = {
          events: [
            {
              calendarId: syntheticCalendarId,
              calendarName: "Synthetic family",
              title: "Synthetic dentist visit",
              start: new Date(start).toISOString(),
              end: new Date(start + 1_800_000).toISOString(),
              isAllDay: false,
            },
          ],
          truncated: false,
        };
        return { content: [{ type: "text", text: JSON.stringify(reply) }] };
      },
    },
  };
  const connectors = { syntheticForegroundRecentMessages, syntheticForegroundCalendarList };
  await fixture.restart(connectors);
  // The owner test profile reads the owner's connectors; only its chat storage is separate.
  const ownerTestRead = await ok(
    await call(
      "admin",
      "/personal-connections/recent-messages",
      {
        method: "POST",
        body: { sinceTs: 1_789_996_400, beforeTs: 1_790_000_000, limit: 1 },
        headers: { "x-test-login": "owner-test", "x-grogu-profile": fixture.id("development") },
      },
      "foreground-recent-messages-v1",
    ),
    201,
  );
  await ok(
    await call(
      "admin",
      `/personal-connections/recent-messages/${ownerTestRead.id}`,
      {
        method: "DELETE",
        headers: { "x-test-login": "owner-test", "x-grogu-profile": fixture.id("development") },
      },
      "foreground-recent-messages-v1",
    ),
    204,
  );
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
  const workspaceDir = path.join(stateDir, "workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const config = protectedOpenClawConfig(stateDir, process.cwd(), true);
  const provider = config.models?.providers?.sparky;
  const modelDefinition = provider?.models[0];
  assert.ok(provider && modelDefinition);
  provider.baseUrl = "https://synthetic.example/v1";
  const model = { provider: "sparky", id: "synthetic", label: "Synthetic" } as const;
  provider.models = [{ ...modelDefinition, id: model.id }];
  await writeFile(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    startup: true,
    catalogMode: "static",
    allowGatewaySubagentBinding: false,
    defaultWorkspaceDir: workspaceDir,
  });

  const prompts: string[] = [];
  const parityLanes = new Set<string>();
  const setupFrames = new Map<string, { prefix: string; tools: string[] }>();
  let preparedDefinitions: ReturnType<typeof declareProtectedNativeTools>;
  t.mock.module(new URL("../../src/agents/agent-tools.ts", import.meta.url).href, {
    namedExports: {
      ...codingTools,
      async createOpenClawCodingToolsInternalAsync(
        ...args: Parameters<typeof codingTools.createOpenClawCodingToolsInternalAsync>
      ) {
        const [options] = args;
        if (
          options?.config &&
          options.agentId &&
          options.sessionKey &&
          options.sessionId &&
          options.workspaceDir &&
          options.runtimeToolAllowlist
        ) {
          const host = getHostSessionAccess();
          const research = options.toolRuntimeBindings?.["research-topics"];
          const scripts = options.toolRuntimeBindings?.[SCRIPT_PLUGIN_ID];
          preparedDefinitions = declareProtectedNativeTools({
            config: options.config,
            agentId: options.agentId,
            sessionKey: options.sessionKey,
            sessionId: options.sessionId,
            workspaceDir: options.workspaceDir,
            names: options.runtimeToolAllowlist,
            memoryAudience: options.memoryAudience,
            senderIsOwner: options.senderIsOwner,
            runtimePluginToolGrant: options.runtimePluginToolGrant,
            hasInstalledSkills: Boolean(options.installedSkills?.length),
            canPostResult: host?.postResult !== undefined,
            declarationPolicies: {
              [SCRIPT_PLUGIN_ID]: isScriptBindings(scripts)
                ? scripts.publish
                  ? "publish"
                  : "temporary"
                : false,
              "research-topics": isResearchMemberBinding(research)
                ? resolveResearchMemberToolPolicy(research)
                : false,
            },
          });
        }
        return codingTools.createOpenClawCodingToolsInternalAsync(...args);
      },
    },
  });
  const pending = new Map<string, { turnId: string; step: number; reasoning?: true }>();
  const promptContexts: (string | undefined)[] = [];
  const restoredHistories: string[] = [];
  const githubToolJobs = new Set<string>();
  const delegatedGithubToolJobs = new Set<string>();
  const twoCallPrompt = "Synthetic question answered after a second model call.";
  const copilotPending = new Map<
    string,
    { id: string; reasoning: boolean; secondCall: boolean; partial?: "send" | "fail" }
  >();
  let setupRetryTurnId: string | undefined;
  let copilotTurns = 0;
  let copilotOpens = 0;
  const setupDraft = {
    name: "Synthetic project releases",
    instructions: "Check the public project release page.",
    whenToNotify: "Only when a new version is published.",
    agentId: "grogu",
    model: model.id,
    schedule: { kind: "cron", expr: "0 8,20 * * *", tz: "America/Los_Angeles" },
  };
  const reviseSetup = "Keep everything else, but change the schedule to 9 AM.";
  const editSavedSetup = "Rename the saved automation to Morning release check.";
  let savedSetup: { id: string; version: string } | undefined;
  let setupProposalJob: string | undefined;
  let onCopilotTurn: (() => Promise<void>) | undefined;
  let scheduledWorkspace: string | undefined;
  let scheduledWorkspaceClosed = false;
  let scheduleMessagesRead = false;
  let interactiveMessagesRead = false;
  let interactiveCalendarRead = false;
  let scheduledMessagesRead = false;
  let scheduledResearchTurn: string | undefined;
  let sawIsolatedTurn = false;
  let activeResearchPass = false;
  let sawManagedResearchTurn = false;
  let managedResearchDueCount: number | undefined;
  let managedResearchCalls:
    | import("../../src/state/protected-tool-telemetry.js").ProtectedToolEvidence
    | undefined;
  let expectDelegatedGithub = false;
  const scriptOutput = "42\n";
  const oversizedScriptMessage =
    "Temporary file text exceeds 48 KiB in UTF-8. Write a smaller file or append in chunks with temporary_file_edit.";
  const scriptSteps = [
    {
      name: "temporary_file_write",
      arguments: { path: "oversized.py", text: "\u00e9".repeat(24_577) },
    },
    { name: "temporary_file_write", arguments: { path: "calc.py", text: "print(6 * 7)" } },
    { name: "script_execute", arguments: { language: "python", path: "calc.py" } },
    { name: "script_status", arguments: {} },
    { name: "script_output", arguments: {} },
  ];
  const scriptCompletions = new Map<string, string>();
  const scriptWriteRefused = new Map<string, string>();
  const fallbackPrompt = "Synthetic native fallback question.";
  const sdkTimeoutPrompt = "Synthetic worker SDK idle timeout.";
  const partialFailurePrompt = "Synthetic fallback stops after output.";
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === `${provider.baseUrl}/chat/completions`) {
      assert.equal(init?.method, "POST");
      assert.equal(typeof init?.body, "string");
      const text = String(init?.body);
      assert.ok(text.includes(fallbackPrompt) || text.includes(partialFailurePrompt));
      return Promise.resolve(
        new Response(null, { status: text.includes(fallbackPrompt) ? 530 : 503 }),
      );
    }
    return fetchOriginal(input, init);
  });
  const connectionTools = new Set([
    "calendar_list_events",
    "gmail_search_threads",
    "recent_messages",
    "count_messages",
    "search_messages",
  ]);
  const assertMessagesResult = (text: string) => {
    const outcome = JSON.parse(text);
    assert.equal(outcome.status, "ok");
    assert.match(outcome.result, /"handle":"synthetic@example\.invalid"/u);
    assert.match(outcome.result, /"text":"Synthetic message body\."/u);
  };
  const bootGeneration = randomUUID();
  type WorkerTurn = Extract<NativeSessionFrame, { type: "turn" }>;
  const sentWarmSettings = new Map<string, WorkerTurn>();
  const claimedJobs = new Set<string>();
  const turnsOnClaimedJobs = new Set<string>();
  type JournalStart = Extract<MemberWorkerRequest, { op: "native.start" }>;
  const journalJobs = new Map<
    string,
    {
      journal: NonNullable<JournalStart["journal"]>;
      files: Record<"events.jsonl" | "workspace.yaml", Buffer>;
      closed: boolean;
      forkSessionId?: string;
      input?: { frame: WorkerTurn; messageId: string };
    }
  >();
  const journalEvent = (type: string, data: object) =>
    Buffer.from(`${JSON.stringify({ type, id: randomUUID(), data })}\n`);
  const scripts = createProtectedScriptBroker({
    enabled: true,
    onCleanupError: (error) => assert.fail(String(error)),
    control: {
      async exchange(request, assertCurrent) {
        assertCurrent();
        const base = {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
          ...("jobId" in request ? { jobId: request.jobId } : {}),
        };
        switch (request.op) {
          case "readiness":
          case "readiness.networkless":
            return { ...base, ready: true };
          case "readiness.native":
            return {
              ...base,
              ready: true,
              bootGeneration,
              warmAdmission: true,
              contextTiers: true,
            };
          case "readiness.nativeJournal":
            assert.equal(request.journalRouting, true);
            return { ...base, ready: true, bootGeneration, journalRouting: true };
          case "native.start": {
            assert.equal(request.expectedBootGeneration, bootGeneration);
            assert.ok(request.journal);
            journalJobs.set(request.jobId, {
              journal: request.journal,
              files: {
                "events.jsonl": Buffer.alloc(0),
                "workspace.yaml": request.journal.restore
                  ? Buffer.alloc(0)
                  : Buffer.from("fixture: true\n"),
              },
              closed: false,
            });
            return { ...base, accepted: true };
          }
          case "native.claim":
            assert.ok(journalJobs.has(request.jobId));
            claimedJobs.add(request.jobId);
            return { ...base, claimed: true };
          case "native.journal.restore": {
            const job = journalJobs.get(request.jobId);
            assert.ok(job?.journal.restore);
            assert.equal(request.leaseId, job.journal.leaseId);
            const prior = job.files[request.name];
            assert.equal(request.offset, prior.length);
            const bytes = Buffer.concat([prior, Buffer.from(request.chunk.data, "base64")]);
            job.files[request.name] = bytes;
            return { ...base, nextOffset: bytes.length, complete: request.chunk.eof };
          }
          case "native.journal.manifest":
          case "native.journal.read": {
            const job = journalJobs.get(request.jobId);
            assert.ok(job?.input || job?.closed);
            assert.equal(request.leaseId, job.journal.leaseId);
            if (request.op === "native.journal.manifest") {
              return {
                ...base,
                leaseId: job.journal.leaseId,
                sdkSessionId: job.forkSessionId ?? job.journal.sessionId,
                files: Object.entries(job.files).map(([name, content]) => ({
                  name,
                  bytes: content.length,
                  sha256: createHash("sha256").update(content).digest("hex"),
                })),
              };
            }
            const file = job.files[request.name];
            const data = file.subarray(request.offset, request.offset + request.limit);
            return {
              ...base,
              data: data.toString("base64"),
              totalBytes: file.length,
              eof: request.offset + data.length === file.length,
            };
          }
          case "workspace.open":
            return { ...base, opened: true };
          case "workspace.write":
            return { ...base, nextOffset: request.totalBytes, complete: true };
          case "workspace.execute":
            return { ...base, accepted: true };
          case "workspace.status": {
            const journal = journalJobs.get(request.jobId);
            assert.ok(!journal || journal.closed);
            return {
              ...base,
              state: "exited",
              settled: true,
              executionSettled: true,
              workspaceClosed: false,
              exitCode: 0,
              textBytes: journal ? 0 : Buffer.byteLength(scriptOutput),
              textTruncated: false,
            };
          }
          case "workspace.output":
            return {
              ...base,
              data: Buffer.from(scriptOutput).toString("base64"),
              eof: true,
              totalBytes: Buffer.byteLength(scriptOutput),
            };
          case "network.exchange":
            return {
              ...base,
              channelId: request.channelId,
              networkVersion: request.networkVersion,
              messages: [],
            };
          case "workspace.close":
            if (scheduledWorkspace && request.workspaceId === scheduledWorkspace) {
              scheduledWorkspaceClosed = true;
            }
            return { ...base, closing: true, settled: true };
          case "native.exchange": {
            const job = journalJobs.get(request.jobId);
            assert.ok(job);
            const received = request.frame;
            if (received?.type === "close") {
              job.closed = true;
              return { ...base, admitted: true, frame: null };
            }
            if (received?.type === "historyImport") {
              assert.equal(received.message.role, "assistant");
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                journalEvent("assistant.message", {
                  messageId: received.message.messageId,
                  content: received.text,
                }),
              ]);
              return {
                ...base,
                admitted: true,
                frame: { type: "historyImported", turnId: received.turnId },
              };
            }
            if (received?.type === "historyFork") {
              assert.ok(job.journal.restore);
              if (received.eventId) {
                const rows = job.files["events.jsonl"].toString("utf8").trimEnd().split("\n");
                const cut = rows.findIndex((row) => JSON.parse(row).id === received.eventId);
                assert.ok(cut > 0);
                job.files["events.jsonl"] = Buffer.from(`${rows.slice(0, cut).join("\n")}\n`);
              }
              job.forkSessionId = randomUUID();
              return {
                ...base,
                admitted: true,
                frame: {
                  type: "historyForked",
                  turnId: received.turnId,
                  sdkSessionId: job.forkSessionId,
                },
              };
            }
            let admittedFrame = received;
            if (received?.type === "turn") {
              assert.ok(received.clientTurnId);
              if (claimedJobs.has(request.jobId)) {
                turnsOnClaimedJobs.add(received.clientTurnId);
              }
              if (received.prompt.startsWith("Check warm settings:")) {
                sentWarmSettings.set(received.clientTurnId, received);
              }
              assert.ok(!job.input);
              if (job.journal.restore) {
                restoredHistories.push(job.files["events.jsonl"].toString("utf8"));
              }
              const messageId = randomUUID();
              const content = received.displayPrompt ?? received.prompt;
              job.input = { frame: received, messageId };
              if (!received.resumeFirstMessage) {
                job.files["events.jsonl"] = Buffer.concat([
                  job.files["events.jsonl"],
                  journalEvent("user.message", {
                    messageId,
                    content,
                    clientTurnId: received.clientTurnId,
                  }),
                ]);
              }
              if (received.commitFirstMessage) {
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "firstMessageSaved", turnId: received.turnId, messageId },
                };
              }
            } else if (received?.type === "firstMessageCommitted") {
              assert.ok(job.input);
              assert.equal(received.turnId, job.input.frame.turnId);
              assert.equal(received.messageId, job.input.messageId);
              admittedFrame = job.input.frame;
            }
            if (admittedFrame?.type === "turn") {
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                journalEvent("assistant.turn_start", { turnId: admittedFrame.turnId }),
              ]);
            }
            const infer = async (frame: NativeSessionFrame | null) => {
              if (frame?.type === "open") {
                if (
                  frame.github?.kind === "delegated-copilot" &&
                  frame.github.token === "github_pat_syntheticOwner"
                ) {
                  githubToolJobs.add(request.jobId);
                }
                if (frame.github?.token === delegationPat) {
                  delegatedGithubToolJobs.add(request.jobId);
                }
                if (frame.model === copilotModel) {
                  copilotOpens++;
                }
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "ready",
                    ...(frame.prepareSdk && { prepareSdk: true }),
                    reasoningSummaries: true,
                    streamReasoning: true,
                    contextTiers: true,
                    retainedState: true,
                  },
                };
              }
              if (
                frame?.type === "turn" &&
                (frame.model === copilotModel || frame.model === otherCopilotModel)
              ) {
                if (onCopilotTurn) {
                  assert.ok(delegatedGithubToolJobs.has(request.jobId));
                  assert.equal(githubToolJobs.has(request.jobId), false);
                }
                copilotTurns++;
                if (frame.prompt.includes(sdkTimeoutPrompt)) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "requestFailed",
                      turnId: frame.turnId,
                      reason: "timeout",
                      status: null,
                      timeoutMs: 60_000,
                      replaySafe: false,
                    },
                  };
                }
                await onCopilotTurn?.();
                onCopilotTurn = undefined;
                copilotPending.set(request.jobId, {
                  id: frame.turnId,
                  reasoning: frame.reasoningSummary === "concise",
                  secondCall: frame.prompt.includes(twoCallPrompt),
                  ...(frame.prompt.includes(partialFailurePrompt) && { partial: "send" }),
                });
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "usage",
                    turnId: frame.turnId,
                    inputTokens: 100,
                    cacheReadTokens: 30,
                    outputTokens: 10,
                  },
                };
              }
              const copilotTurn = copilotPending.get(request.jobId);
              if (copilotTurn && frame === null) {
                if (copilotTurn.partial === "send") {
                  copilotTurn.partial = "fail";
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "delta",
                      turnId: copilotTurn.id,
                      text: "Synthetic partial response.",
                    },
                  };
                }
                if (copilotTurn.partial === "fail") {
                  copilotPending.delete(request.jobId);
                  throw new Error("Synthetic private transport detail.");
                }
                if (copilotTurn.secondCall) {
                  copilotTurn.secondCall = false;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "usage",
                      turnId: copilotTurn.id,
                      inputTokens: 120,
                      cacheReadTokens: 110,
                      outputTokens: 5,
                    },
                  };
                }
                if (copilotTurn.reasoning) {
                  copilotTurn.reasoning = false;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "reasoning",
                      turnId: copilotTurn.id,
                      text: "Checking the answer.",
                    },
                  };
                }
                copilotPending.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: copilotTurn.id,
                    text: "Synthetic Copilot reply.",
                  },
                };
              }
              if (frame?.type === "turn") {
                const deepContainer = (value: unknown, keys: string[]): string | undefined => {
                  if (typeof value !== "object" || value === null) {
                    return undefined;
                  }
                  if (keys.length === 16) {
                    return keys.join(".");
                  }
                  for (const [key, child] of Object.entries(value)) {
                    const tooDeep = deepContainer(child, [...keys, key]);
                    if (tooDeep) {
                      return tooDeep;
                    }
                  }
                  return undefined;
                };
                for (const tool of frame.tools) {
                  const wire: string = JSON.stringify({
                    ...request,
                    frame: { ...frame, tools: [tool] },
                  });
                  assert.equal(deepContainer(JSON.parse(wire), []), undefined, tool.name);
                }
                if (expectPreparedProposalModels) {
                  const proposal = frame.tools.find(({ name }) => name === "automations_propose");
                  assert.partialDeepStrictEqual(proposal?.parameters, {
                    properties: {
                      draft: {
                        properties: {
                          model: { enum: [otherCopilotModel, copilotModel, model.id] },
                        },
                      },
                    },
                  });
                }
                const setup = [
                  editSavedSetup,
                  reviseSetup,
                  "Compare ordinary tools.",
                  "Compare authoring tools.",
                ].find((text) => frame.prompt.includes(text));
                if (setup) {
                  assert.equal(frame.seatsAero, true);
                  assert.equal(
                    frame.preloadSkill,
                    setup === "Compare authoring tools." ? "automations" : undefined,
                  );
                  setupFrames.set(setup, {
                    prefix: frame.promptContext ?? "",
                    tools: frame.tools.map(({ name }) => name).toSorted(),
                  });
                  if (setup === "Compare authoring tools.") {
                    setupProposalJob = request.jobId;
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: "setup-proposal-invalid",
                        name: "automations_propose",
                        arguments: {
                          edit: { patch: { name: setupDraft.name } },
                        },
                      },
                    };
                  }
                  if (setup === reviseSetup) {
                    assert.ok(setupProposalJob);
                    assert.notEqual(request.jobId, setupProposalJob);
                    assert.ok(frame.promptContext);
                    const proposal = JSON.parse(frame.promptContext.split("\n").at(-1)!);
                    assert.equal(proposal.kind, "create");
                    assert.equal(proposal.draft.instructions, setupDraft.instructions);
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: "setup-proposal",
                        name: "automations_propose",
                        arguments: {
                          draft: {
                            ...proposal.draft,
                            model: proposal.draft.model.id,
                            schedule: { ...proposal.draft.schedule, expr: "0 9 * * *" },
                          },
                        },
                      },
                    };
                  }
                  if (setup === editSavedSetup) {
                    assert.ok(savedSetup);
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: "setup-proposal",
                        name: "automations_propose",
                        arguments: {
                          edit: {
                            automationId: savedSetup.id,
                            expectedVersion: savedSetup.version,
                            patch: { name: "Morning release check" },
                          },
                        },
                      },
                    };
                  }
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "complete", turnId: frame.turnId, text: "Compared tools." },
                  };
                }
                if (frame.prompt === partialFailurePrompt || frame.prompt === fallbackPrompt) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "sparkyRequest",
                      turnId: frame.turnId,
                      requestId: randomUUID(),
                      data: Buffer.from(
                        JSON.stringify({
                          model: model.id,
                          messages: [{ role: "user", content: frame.prompt }],
                        }),
                      ).toString("base64"),
                      last: true,
                    },
                  };
                }
                if (frame.prompt.includes("Synthetic script question.")) {
                  const step = scriptSteps[0]!;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "native-script-0",
                      ...step,
                    },
                  };
                }
                const memberTurn = frame.prompt.includes("Synthetic member question.");
                const isolatedTurn = frame.prompt.includes("Isolated native catalog proof");
                const lane = isolatedTurn ? "isolated" : memberTurn ? "guest" : "owner";
                if (!parityLanes.has(lane)) {
                  assert.equal(
                    frame.seatsAero,
                    true,
                    `Shared Travel connection is missing for ${lane}`,
                  );
                  assert.ok(preparedDefinitions, `The ${lane} declaration must be complete`);
                  assert.deepEqual(
                    preparedDefinitions.map(({ name }) => name),
                    frame.tools.map(({ name }) => name),
                    `${lane} tool names and order`,
                  );
                  for (const [index, definition] of preparedDefinitions.entries()) {
                    if (definition.name === "automations_propose") {
                      assert.partialDeepStrictEqual(frame.tools[index]?.parameters, {
                        properties: { draft: { properties: { model: { enum: [model.id] } } } },
                      });
                      continue;
                    }
                    assert.equal(
                      JSON.stringify(definition),
                      JSON.stringify(frame.tools[index]),
                      `${lane} ${definition.name} wire definition`,
                    );
                  }
                  parityLanes.add(lane);
                }
                if (isolatedTurn) {
                  assert.ok(
                    githubToolJobs.has(request.jobId),
                    "Isolated runs retain GitHub tools.",
                  );
                }
                if (memberTurn) {
                  assert.equal(delegatedGithubToolJobs.has(request.jobId), expectDelegatedGithub);
                  assert.equal(githubToolJobs.has(request.jobId), false);
                }
                for (const name of ["file", "script_execute", "temporary_file_write"]) {
                  assert.ok(
                    frame.tools.some((tool) => tool.name === name),
                    `${name} is missing`,
                  );
                }
                assert.doesNotMatch(frame.prompt, /Travel dashboard: Plan a trip/u);
                assert.ok(!frame.tools.some(({ name }) => name === "skills_read"));
                if (frame.prompt.includes("Add a research topic in this side chat.")) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "native-research-topic",
                      name: "research_topics",
                      arguments: {
                        action: "add",
                        id: "native-research",
                        title: "Synthetic native research",
                      },
                    },
                  };
                }
                if (activeResearchPass) {
                  assert.ok(frame.tools.some(({ name }) => name === "research_topics"));
                  sawManagedResearchTurn = true;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "managed-research-due",
                      name: "research_topics",
                      arguments: { action: "due", limit: 3 },
                    },
                  };
                }
                assert.deepEqual(
                  frame.tools
                    .map(({ name }) => name)
                    .filter((name) => connectionTools.has(name))
                    .toSorted(),
                  memberTurn || isolatedTurn
                    ? []
                    : [
                        "calendar_list_events",
                        "count_messages",
                        "recent_messages",
                        "search_messages",
                      ],
                );
                if (memberTurn || isolatedTurn) {
                  sawIsolatedTurn ||= isolatedTurn;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "complete",
                      turnId: frame.turnId,
                      text: memberTurn ? "Synthetic member reply." : "Synthetic isolated reply.",
                    },
                  };
                }
                if (scheduleMessagesRead) {
                  const researchTool = frame.tools.find(({ name }) => name === "research_topics");
                  assert.ok(researchTool);
                  const { parameters } = researchTool;
                  assert.ok("properties" in parameters);
                  const { properties } = parameters;
                  assert.ok(properties && typeof properties === "object");
                  assert.match(JSON.stringify(properties), /"record_check"/u);
                  for (const field of ["id", "expectedRevision", "operationId"]) {
                    assert.ok(Object.hasOwn(properties, field), field);
                  }
                  scheduledWorkspace = request.workspaceId;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "scheduled-private-request",
                      name: "recent_messages",
                      arguments: { day: "today" },
                    },
                  };
                }
                prompts.push(frame.prompt);
                promptContexts.push(frame.promptContext);
                assert.ok(
                  !frame.tools.some(({ name }) => name === "web_search" || name === "exec"),
                );
                pending.set(request.jobId, {
                  turnId: frame.turnId,
                  step: 0,
                  reasoning: frame.streamReasoning,
                });
                if (prompts.length === 1) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "interactive-private-request",
                      name: "recent_messages",
                      arguments: { day: "today" },
                    },
                  };
                }
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: "synthetic-search",
                    name: "web_search",
                    status: "running",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "setup-proposal-invalid") {
                assert.match(frame.text, /"code":"invalid_arguments"/u);
                setupRetryTurnId = frame.turnId;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: frame.callId,
                    name: "automations_propose",
                    status: "done",
                  },
                };
              }
              if (frame === null && setupProposalJob === request.jobId && setupRetryTurnId) {
                const turnId = setupRetryTurnId;
                setupRetryTurnId = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId,
                    callId: "setup-proposal",
                    name: "automations_propose",
                    arguments: { draft: setupDraft },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "setup-proposal") {
                assert.match(frame.text, /"status":"proposed","writeApplied":false/u);
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "complete", turnId: frame.turnId, text: "Ready for review." },
                };
              }
              if (frame?.type === "toolResult" && frame.callId.startsWith("native-script-")) {
                const index = Number(frame.callId.slice("native-script-".length));
                if (index === 0) {
                  assert.equal(frame.text, oversizedScriptMessage);
                  scriptWriteRefused.set(request.jobId, frame.turnId);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "activity",
                      turnId: frame.turnId,
                      callId: frame.callId,
                      name: "temporary_file_write",
                      status: "done",
                    },
                  };
                }
                const next = scriptSteps[index + 1];
                if (!next) {
                  scriptCompletions.set(request.jobId, frame.turnId);
                }
                return {
                  ...base,
                  admitted: true,
                  frame: next
                    ? {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: `native-script-${index + 1}`,
                        ...next,
                      }
                    : {
                        type: "activity",
                        turnId: frame.turnId,
                        callId: frame.callId,
                        name: "script_output",
                        status: "done",
                      },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "native-research-topic") {
                assert.match(frame.text, /"id":"native-research"/u);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "Added the research topic.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "managed-research-due") {
                const { topics } = JSON.parse(frame.text);
                assert.ok(Array.isArray(topics));
                managedResearchDueCount = topics.length;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "Synthetic research reply.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "scheduled-private-request") {
                assertMessagesResult(frame.text);
                scheduledMessagesRead = true;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "scheduled-research-invalid-check",
                    name: "research_topics",
                    arguments: { action: "record_check", id: "synthetic-topic" },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                frame.callId === "scheduled-research-invalid-check"
              ) {
                assert.match(frame.text, /Missing: expectedRevision, operationId/u);
                scheduledResearchTurn = frame.turnId;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: frame.callId,
                    name: "research_topics",
                    status: "done",
                  },
                };
              }
              if (frame === null && scheduledResearchTurn && scheduleMessagesRead) {
                const turnId = scheduledResearchTurn;
                scheduledResearchTurn = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId,
                    text: "Synthetic scheduled reply.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "interactive-private-request") {
                assertMessagesResult(frame.text);
                interactiveMessagesRead = true;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "interactive-calendar-request",
                    name: "calendar_list_events",
                    arguments: {},
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "interactive-calendar-request") {
                const outcome = JSON.parse(frame.text);
                assert.equal(outcome.status, "ok");
                assert.match(outcome.result, /Synthetic dentist visit/u);
                assert.match(outcome.result, /Synthetic family/u);
                assert.doesNotMatch(outcome.result, /synthetic-native-calendar/u);
                interactiveCalendarRead = true;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: "synthetic-search",
                    name: "web_search",
                    status: "running",
                  },
                };
              }
              assert.ok(!frame || frame.type !== "toolResult", "Unexpected tool result.");
              const refusedTurn = scriptWriteRefused.get(request.jobId);
              if (refusedTurn && frame === null) {
                scriptWriteRefused.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: refusedTurn,
                    callId: "native-script-1",
                    ...scriptSteps[1]!,
                  },
                };
              }
              const scriptTurnId = scriptCompletions.get(request.jobId);
              if (scriptTurnId && frame === null) {
                scriptCompletions.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "complete", turnId: scriptTurnId, text: "The script printed 42." },
                };
              }
              const turn = pending.get(request.jobId);
              if (turn && frame === null) {
                if (turn.step === 1 && !turn.reasoning) {
                  turn.step++;
                }
                const step = turn.step++;
                switch (step) {
                  case 0:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-search",
                        name: "web_search",
                        status: "done",
                      },
                    };
                  case 1:
                    return {
                      ...base,
                      admitted: true,
                      frame: { type: "reasoning", turnId: turn.turnId, text: " A \u{1F9EA} " },
                    };
                  case 2:
                  case 3:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-browser",
                        name: "browser_click",
                        ...(step === 2
                          ? { status: "running", target: "  Log in\nbutton  " }
                          : {
                              status: "failed",
                              browserFailure: {
                                stage: "click",
                                error: "navigation-timeout",
                                pageState: "navigated",
                                timeoutMs: 5000,
                                origin: "https://example.com",
                              },
                            }),
                      },
                    };
                  case 4:
                  case 5:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-fetch",
                        name: "web_fetch",
                        ...(step === 4
                          ? { status: "running", target: "https://example.test" }
                          : { status: "failed", httpStatus: 403 }),
                      },
                    };
                  case 6:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "delta",
                        turnId: turn.turnId,
                        text: `Synthetic native reply.${prompts.length === 2 ? "x".repeat(84 * 1024) : ""}`,
                        sdkFirstTextMs: 140,
                      },
                    };
                  case 7:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "usage",
                        turnId: turn.turnId,
                        transport: "http",
                        websocketFallbackStartedThisCall: true,
                        websocketFallbackAfterMs: 2810,
                      },
                    };
                }
                pending.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: turn.turnId,
                    text: `Synthetic native reply.${prompts.length === 2 ? "x".repeat(84 * 1024) : ""}`,
                  },
                };
              }
              return { ...base, admitted: true, frame: null };
            };
            const result = await infer(admittedFrame);
            const event = result.frame;
            if (event?.type === "complete" || event?.type === "reasoning") {
              assert.ok(job.input);
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                event.type === "reasoning"
                  ? journalEvent("assistant.reasoning", {
                      turnId: event.turnId,
                      content: event.text,
                    })
                  : Buffer.concat([
                      journalEvent("assistant.message", {
                        turnId: event.turnId,
                        content: event.text,
                        ...(job.input.frame.commitFirstMessage || job.input.frame.resumeFirstMessage
                          ? {}
                          : { originatingMessageId: job.input.messageId }),
                      }),
                      journalEvent("assistant.turn_end", { turnId: event.turnId }),
                    ]),
              ]);
            }
            return result;
          }
          default:
            assert.fail(`Unexpected synthetic worker request: ${request.op}`);
        }
      },
    },
  });
  cleanup.defer(() => scripts.shutdown());
  await scripts.start();
  const runtimeSettings = {
    stateDir,
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: "https://synthetic.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    allowedSubjects: [],
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: path.join(stateDir, "copilot-requests-pat"),
    storageLimits: {
      globalBytes: 64 * 1024 * 1024,
      userBytes: 32 * 1024 * 1024,
      freeFloorBytes: 1,
    },
  };
  assert.doesNotThrow(() => parseRuntimeSettings(runtimeSettings));
  assert.throws(
    () => parseRuntimeSettings({ ...runtimeSettings, nativeDispatcher: false }),
    /Remove nativeDispatcher/u,
  );
  assert.throws(() => parseRuntimeSettings({ ...runtimeSettings, nativeDispatcher: "false" }));
  const sharedRuntime = createProtectedSharedTurnRuntime({ config, workspaceDir, agentDir }, [
    model,
    { provider: "github-copilot" },
  ]);
  await sharedRuntime.warm("protected");
  let sharedNativeTurns = 0;
  const memberMemory = createProtectedMemberMemory();
  cleanup.defer(() => memberMemory.close());
  const profileFiles = await createAuthorizedUserFiles({
    profileId: fixture.id("admin"),
    assertCurrent() {},
    usersRoot: fixture.usersRoot,
    maxBytes: null,
    encryption: fixture.encryption,
  });
  try {
    await profileFiles.write(
      "member-memory/USER.md",
      "- Home city: Porto, Portugal\nPrivate note.",
    );
  } finally {
    profileFiles.dispose();
  }
  const turnOptions = {
    config,
    workspaceDir,
    agentDir,
    models: [{ ...model, thinking: { levels: ["low", "medium"], default: "low" } }],
    resolveSparkyKey: async () => "synthetic-only",
    scripts,
    memberMemory,
    sharedTurnRuntime: {
      ...sharedRuntime,
      async acquire(...args: Parameters<typeof sharedRuntime.acquire>) {
        const lease = await sharedRuntime.acquire(...args);
        if (lease) {
          sharedNativeTurns++;
        }
        return lease;
      },
    },
  } satisfies Parameters<typeof createNativeProtectedTurns>[0];
  const turns = createNativeProtectedTurns(turnOptions);
  const warm = turns.requestNativeChatWarm;
  assert.ok(warm);
  const warmedTargets: string[] = [];
  const claimedRequests = new Set<string>();
  let failure: unknown;
  fixture.useCanonicalTurns({
    ...turns,
    requestNativeChatWarm(...args) {
      warmedTargets.push(args[0].sessionId);
      warm(...args);
    },
    async run(turn) {
      if (turn.input.text.startsWith("Check warm settings: traced")) {
        assert.equal(turn.traceNativeSdk, true);
      }
      activeResearchPass = turn.researchPass !== undefined;
      try {
        const result = await turns.run({
          ...turn,
          markStep(step) {
            if (step === "nativeHotClaimed") {
              assert.equal(turn.automationContextAccess, undefined);
              assert.ok(turn.input.requestId);
              claimedRequests.add(turn.input.requestId);
            }
            turn.markStep(step);
          },
        });
        if (activeResearchPass) {
          managedResearchCalls = turn.toolCalls?.snapshot();
        }
        return result;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        activeResearchPass = false;
      }
    },
  });

  const invalidZone = await call(
    "admin",
    "/first-turns",
    {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "First synthetic question.",
        requestId: randomUUID(),
        timeZone: "Nowhere/Unknown",
      },
    },
    "first-turn-v1",
  );
  assert.equal(invalidZone.status, 400);
  assert.equal(await fixture.errorCode(invalidZone), "invalid_time_zone");
  let timedChatId: string | undefined;
  for (const text of ["First synthetic question.", "What was the first question?"]) {
    const first = !timedChatId;
    if (!first) {
      const { models } = await ok(
        await call("admin", "/automations/catalog", {}, PROTECTED_AUTOMATION_MODELS_CAPABILITY),
      );
      assert.ok(models.some(({ id }: { id: string }) => id === copilotModel));
      expectPreparedProposalModels = true;
    }
    const lookupsBeforeSend = catalogLookups;
    const response = await call(
      "admin",
      first ? "/first-turns" : `/chats/${timedChatId}/turns`,
      {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text,
          ...(first ? { timeZone: "Pacific/Auckland" } : {}),
          thinking: "low",
          requestId: randomUUID(),
        },
      },
      first
        ? `activity-details-v1,activity-timing-v1,first-turn-v1,${PROTECTED_AUTOMATION_MODELS_CAPABILITY}`
        : `activity-details-v1,activity-timing-v1,${PROTECTED_AUTOMATION_MODELS_CAPABILITY}`,
    );
    assert.equal(response.status, 200);
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expectPreparedProposalModels = false;
    assert.equal(catalogLookups, lookupsBeforeSend, "Send must not discover scheduled models.");
    assert.ifError(failure);
    assert.equal(events.at(-1)?.type, "done", JSON.stringify(events));
    if (first) {
      timedChatId = events.find(({ type }) => type === "start")?.chatId;
      assert.ok(timedChatId);
    }
    assert.ok(
      events.some(
        (event) => event.type === "delta" && event.text.startsWith("Synthetic native reply."),
      ),
    );
    assert.deepEqual(
      events
        .filter((event) => event.type === "activity")
        .map(({ label, tool, status }: { label: string; tool: string; status: string }) => [
          label,
          tool,
          status,
        ]),
      [
        ["Searching the web", "Web search", "running"],
        ["Searching the web", "Web search", "done"],
        ["browser_click · Log in button", "browser_click · Log in button", "running"],
        [
          "browser_click · Navigation timed out · 5s limit · Last nav: https://example.com",
          "browser_click · Navigation timed out · 5s limit",
          "failed",
        ],
        ["Fetching a source", "Web page", "running"],
        ["Fetching a source", "Web page", "failed"],
      ],
    );
    assert.equal(
      events.find(
        (event) =>
          event.type === "activity" &&
          event.tool?.startsWith("browser_click") &&
          event.status === "failed",
      )?.detail?.target,
      "Navigation timed out · 5s limit · Last nav: https://example.com",
    );
  }
  assert.ok(timedChatId);
  const chat = { id: timedChatId };
  assert.equal(interactiveMessagesRead, true);
  assert.equal(messagesReads, 1);
  assert.equal(interactiveCalendarRead, true);
  assert.equal(calendarReads, 1);
  const withOrder = await ok(
    await call(
      "admin",
      `/chats/${chat.id}`,
      {},
      "activity-details-v1,activity-reasoning-order-v1,activity-timing-v1",
    ),
  );
  const orderedReply: ProtectedMessage | undefined = withOrder.chat.messages.find(
    (message: ProtectedMessage) => message.role === "assistant" && message.activityOrder,
  );
  assert.equal(orderedReply?.reasoning, " A \u{1F9EA} ");
  assert.deepEqual(orderedReply?.activityOrder, [
    { activityId: "synthetic-search", reasoningOffset: 0 },
    { activityId: "synthetic-browser", reasoningOffset: " A \u{1F9EA} ".length },
    { activityId: "synthetic-fetch", reasoningOffset: " A \u{1F9EA} ".length },
  ]);
  const fetchActivity = orderedReply?.activity?.find(({ id }) => id === "synthetic-fetch");
  assert.deepEqual(fetchActivity?.detail, { target: "example.test", httpStatus: 403 });
  assert.ok(Number.isInteger(fetchActivity?.durationMs));
  const oldClient = await ok(await call("admin", `/chats/${chat.id}`, {}, "activity-details-v1"));
  assert.ok(oldClient.chat.messages.every((message: ProtectedMessage) => !message.activityOrder));
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], "First synthetic question.");
  assert.equal(prompts[1], "What was the first question?");
  assert.match(promptContexts[0] ?? "", /local time zone for this turn is Pacific\/Auckland/u);
  const secondContext = promptContexts[1];
  assert.ok(secondContext);
  assert.doesNotMatch(secondContext, /Pacific\/Auckland|Private note/u);
  assert.match(secondContext, /saved home area is "Porto, Portugal"/u);
  assert.match(restoredHistories[0] ?? "", /First synthetic question\./u);
  assert.match(restoredHistories[0] ?? "", /Synthetic native reply\./u);
  const continued = await call("admin", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: {
      provider: model.provider,
      model: model.id,
      text: `Current question: ${"y".repeat(15_980)}`,
      requestId: randomUUID(),
    },
  });
  assert.match(await continued.text(), /Synthetic native reply/u);
  assert.ifError(failure);
  assert.equal(prompts.length, 3);
  assert.equal(sharedNativeTurns, 3);
  const nativeTimings = timingRecords.filter((record) => record.nativeSdkFirstTextMs !== undefined);
  assert.equal(nativeTimings.length, 3);
  for (const record of nativeTimings) {
    assert.equal(record.nativeSdkFirstTextMs, 140);
    assert.equal(record.nativeFirstRequestWebSocket, 0);
    assert.equal(record.nativeFirstRequestStartedWsFallback, 1);
    assert.equal(record.nativeFirstRequestWsFallbackMs, 2810);
  }
  assert.match(prompts[2]!, /Current question:/u);
  assert.doesNotMatch(prompts[2]!, /x{100}/u);
  const fallbackCapabilities = `${PROTECTED_CHAT_FALLBACK_MODEL_CAPABILITY},${PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY}`;
  const result = await ok(
    await call("admin", `/chats/${chat.id}`, {}, `activity-details-v1,${fallbackCapabilities}`),
  );
  const replies = result.chat.messages.filter(({ role }: { role: string }) => role === "assistant");
  assert.equal(replies.length, 3);
  assert.match(replies[1].text, /x{100}/u);
  for (const reply of replies) {
    for (const field of ["answeringModel", "fallbackReason", "requestedModel"]) {
      assert.equal(Object.hasOwn(reply, field), false, field);
    }
    assert.deepEqual(
      reply.activity.map(({ tool, status }: { tool: string; status: string }) => [tool, status]),
      [
        ["Web search", "done"],
        ["browser_click · Navigation timed out · 5s limit", "failed"],
        ["Web page", "failed"],
      ],
    );
    assert.equal(
      reply.activity.find(({ id }: { id: string }) => id === "synthetic-browser")?.detail?.target,
      "Navigation timed out · 5s limit · Last nav: https://example.com",
    );
  }
  const reportSource = await fixture.chats.readReportChatSource(
    { profileId: fixture.id("admin"), assertCurrent() {} },
    chat.id,
    { submitting: true },
  );
  const evidence = projectProtectedReportChat({
    ...reportSource,
    reference: captureProtectedReportChatReference(
      reportSource.events,
      [],
      Date.now(),
      "Synthetic chat",
      reportSource.source,
    ),
    responseId: replies[0].id,
    reportedFileIds: [],
  });
  assert.equal(evidence.state, "available");
  const reportedActivity = projectReportReaderActivity(reportSource.chat, new Set([replies[0].id]));
  assert.match(JSON.stringify(reportedActivity), /browser_click/u);
  assert.doesNotMatch(
    JSON.stringify({ evidence, reportedActivity }),
    /example\.com|protectedBrowserFailure/u,
  );
  const previousNormal = await ok(
    await call("admin", `/chats/${chat.id}`, {}, PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY),
  );
  assert.deepEqual(previousNormal.chat.messages.at(-1).answeringModel, {
    provider: model.provider,
    id: model.id,
  });
  const { chat: scriptChat } = await ok(
    await call("admin", "/chats", { method: "POST", body: {} }),
  );
  const scriptRun = await call(
    "admin",
    `/chats/${scriptChat.id}/turns`,
    {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Synthetic script question.",
        requestId: randomUUID(),
      },
    },
    "activity-details-v1,member-scripts-v1",
  );
  assert.equal(scriptRun.status, 200);
  const scriptEvents = (await scriptRun.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ifError(failure);
  assert.equal(scriptEvents.at(-1)?.type, "done", JSON.stringify(scriptEvents));
  const scriptActivity = scriptEvents.find(
    (event) => event.type === "activity" && event.status === "done" && event.tool === "Script",
  );
  assert.deepEqual(scriptActivity?.script, {
    kind: "output",
    text: scriptOutput,
    offset: 0,
    totalBytes: Buffer.byteLength(scriptOutput),
  });
  const writeFailure = { kind: "error", text: oversizedScriptMessage };
  assert.deepEqual(
    scriptEvents.find(
      (event) =>
        event.type === "activity" && event.tool === "Temporary file" && event.status === "failed",
    )?.script,
    writeFailure,
  );
  const savedScript = await ok(
    await call("admin", `/chats/${scriptChat.id}`, {}, "activity-details-v1,member-scripts-v1"),
  );
  assert.deepEqual(
    savedScript.chat.messages
      .flatMap((message: ProtectedMessage) => message.activity ?? [])
      .find((item: ProtectedActivity) => item.tool === "Script")?.script,
    scriptActivity?.script,
  );
  assert.deepEqual(
    savedScript.chat.messages
      .flatMap((message: ProtectedMessage) => message.activity ?? [])
      .find((item: ProtectedActivity) => item.tool === "Temporary file" && item.status === "failed")
      ?.script,
    writeFailure,
  );
  const { share } = await ok(await call("admin", `/chats/${chat.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const shared = await ok(
    await call(
      "recipient",
      `/shared/chats/${fixture.id("admin")}/${chat.id}`,
      {},
      "sharing-v1,activity-details-v1",
    ),
  );
  assert.doesNotMatch(JSON.stringify(shared), /Log in button|example\.com|Navigation timed out/u);
  assert.match(JSON.stringify(shared), /"label":"browser_click"/u);
  failure = undefined;
  const member = await ok(await call("recipient", "/chats", { method: "POST", body: {} }));
  const memberTurn = await call("recipient", `/chats/${member.chat.id}/turns`, {
    method: "POST",
    body: {
      provider: model.provider,
      model: model.id,
      text: "Synthetic member question.",
      requestId: randomUUID(),
    },
  });
  assert.match(await memberTurn.text(), /Synthetic member reply/u);
  assert.ifError(failure);

  const setupCaps = "chat-warm-v1,first-turn-v1,automations-chat-v1,automations-context-v1";
  for (const [text, setup] of [
    ["Compare ordinary tools.", undefined],
    ["Compare authoring tools.", "automation"],
  ] as const) {
    const requestId = randomUUID();
    const warming = await call(
      "recipient",
      "/chat-warm",
      {
        method: "POST",
        body: { provider: model.provider, model: model.id, draftRequestId: requestId },
      },
      setupCaps,
    );
    assert.equal(warming.status, 204, await warming.text());
    const response = await call(
      "recipient",
      "/first-turns",
      {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text,
          requestId,
          ...(setup && { setup }),
        },
      },
      setupCaps,
    );
    const stream = await response.text();
    assert.ifError(failure);
    assert.equal(response.status, 200, stream);
    assert.match(stream, /"type":"done"/u);
    const events = stream
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const chatId = events.find(({ type }) => type === "start")?.chatId;
    assert.ok(chatId);
    assert.equal(warmedTargets.at(-1), chatId);
    assert.ok(claimedRequests.has(requestId), "First Send must claim its prepared worker.");
    assert.ok(turnsOnClaimedJobs.has(requestId), "First Send must use the claimed job.");
    assert.deepEqual(
      authoringRecords.filter((record) => record.requestId === requestId),
      setup ? [{ requestId, finalKind: "tool_call" }] : [],
    );
    if (setup) {
      assert.deepEqual(
        proposalFailures.filter((record) => record.requestId === requestId),
        [{ requestId, reason: "invalid_arguments" }],
      );
      assert.ok(
        events.some(
          ({ type, status, label }) =>
            type === "activity" &&
            status === "failed" &&
            label === "The automation proposal was missing or had invalid details.",
        ),
      );
      const cards = events.filter(({ type }) => type === "automation-proposal");
      assert.equal(cards.length, 1);
      const [{ receipt }] = cards;
      assert.equal(receipt.kind, "create");
      const { chat: reopened } = await ok(await call("recipient", `/chats/${chatId}`));
      assert.deepEqual(
        reopened.messages.flatMap((message: { automationProposal?: unknown }) =>
          message.automationProposal ? [message.automationProposal] : [],
        ),
        [receipt],
      );
      const before = await ok(await call("recipient", "/automations"));
      assert.deepEqual(
        before.automations.filter(({ managed }: { managed?: boolean }) => !managed),
        [],
        "Proposing must not save an automation.",
      );
      const followup = await call(
        "recipient",
        `/chats/${chatId}/turns`,
        {
          method: "POST",
          body: {
            provider: model.provider,
            model: model.id,
            text: reviseSetup,
            requestId: randomUUID(),
          },
        },
        setupCaps,
      );
      const revisionEvents = (await followup.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.ok(revisionEvents.some(({ type }) => type === "done"));
      const revisions = revisionEvents.filter(({ type }) => type === "automation-proposal");
      assert.equal(revisions.length, 1);
      const { draft: revised } = revisions[0].receipt;
      assert.deepEqual(revised, {
        ...receipt.draft,
        schedule: { ...receipt.draft.schedule, expr: "0 9 * * *" },
      });
      const { automation } = await ok(
        await call("recipient", "/automations", { method: "POST", body: revised }, setupCaps),
        201,
      );
      const saved = await ok(await call("recipient", `/automations/${automation.id}`));
      assert.equal(saved.automation.enabled, false);
      assert.deepEqual(saved.automation.schedule, revised.schedule);
      savedSetup = saved.automation;
      const editResponse = await call(
        "recipient",
        `/chats/${chatId}/turns`,
        {
          method: "POST",
          body: {
            provider: model.provider,
            model: model.id,
            text: editSavedSetup,
            requestId: randomUUID(),
          },
        },
        setupCaps,
      );
      const editCards = (await editResponse.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(({ type }) => type === "automation-proposal");
      assert.equal(editCards.length, 1);
      assert.equal(editCards[0].receipt.kind, "update");
      assert.equal(editCards[0].receipt.automationId, automation.id);
      assert.deepEqual(editCards[0].receipt.patch, { name: "Morning release check" });
      assert.deepEqual(await ok(await call("recipient", `/automations/${automation.id}`)), saved);
    }
  }
  const ordinaryFrame = setupFrames.get("Compare ordinary tools.");
  assert.ok(ordinaryFrame);
  assert.deepEqual(
    ordinaryFrame.tools.filter((name) => name.startsWith("automations_propose")),
    ["automations_propose"],
  );
  assert.ok(!ordinaryFrame.tools.includes("automations_start"));
  assert.ok(!ordinaryFrame.tools.includes("automation_draft_save"));
  assert.deepEqual(setupFrames.get("Compare authoring tools."), ordinaryFrame);

  const delegatedCaps = `${PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY},${PROTECTED_MODEL_ACCOUNT_DELEGATION_CAPABILITY},${PROTECTED_DELEGATED_MODEL_LIMITS_CAPABILITY}`;
  const { grant } = await ok(
    await call(
      "admin",
      "/model-accounts/grants",
      {
        method: "POST",
        body: {
          recipientPersonId: fixture.id("recipient"),
          provider: "github-copilot",
          modelId: copilotModel,
        },
      },
      delegatedCaps,
    ),
  );
  const limitPath = `/model-accounts/grants/${grant.id}/limits`;
  const groupedPath = "/model-accounts/grants?groupBy=recipient";
  await fixture.stop();
  await closeOpenClawStateDatabaseByPathAsync(fixture.databasePath);
  {
    using database = new DatabaseSync(fixture.databasePath);
    database.exec(`
      ALTER TABLE user_model_account_grants DROP COLUMN uncached_input_limit;
      ALTER TABLE user_model_account_grants DROP COLUMN output_limit;
    `);
  }
  await fixture.restart(connectors);
  const limitRequest = (limits: { uncachedInput24h: number | null; output24h: number | null }) => ({
    method: "PUT",
    body: limits,
  });
  const limits = { uncachedInput24h: null, output24h: 10 };
  assert.equal(
    (await call("recipient", limitPath, limitRequest(limits), delegatedCaps)).status,
    403,
  );
  assert.equal((await call("recipient", groupedPath, {}, delegatedCaps)).status, 403);
  await ok(
    await call(
      "admin",
      limitPath,
      limitRequest({ uncachedInput24h: 1, output24h: null }),
      delegatedCaps,
    ),
  );
  const copilotTurn = (
    memberName: "admin" | "recipient",
    chatId: string,
    accountGrantId?: string,
    thinking?: "medium",
  ) =>
    call(
      memberName,
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        body: {
          provider: "github-copilot",
          model: copilotModel,
          text: thinking ? twoCallPrompt : "Synthetic quota question.",
          requestId: randomUUID(),
          account: "server",
          ...(thinking && { thinking }),
          ...(accountGrantId && { accountGrantId }),
        },
      },
      delegatedCaps,
    );
  const forecast = await copilotTurn("recipient", member.chat.id, grant.id);
  assert.equal(forecast.status, 200);
  const forecastEvents = (await forecast.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const { diagnostics: forecastDiagnostics, ...forecastError } = forecastEvents.at(-1);
  assert.equal(forecastDiagnostics.issue.reason, "plan_limit");
  assert.deepEqual(forecastError, {
    type: "error",
    code: "delegated_limit_reached",
    message: "This delegated model reached its usage limit for this turn. Choose another model.",
    provider: "github-copilot",
    modelId: copilotModel,
    limit: "uncachedInput24h",
    resetsAt: null,
  });
  assert.equal(copilotOpens, 0, "forecast rejection does not open the native worker");
  failure = undefined;
  await ok(
    await call("admin", limitPath, limitRequest({ ...limits, output24h: 20 }), delegatedCaps),
  );
  onCopilotTurn = async () => {
    await ok(await call("admin", limitPath, limitRequest(limits), delegatedCaps));
  };
  assert.match(
    await (await copilotTurn("recipient", member.chat.id, grant.id)).text(),
    /Synthetic Copilot reply/u,
  );
  assert.ifError(failure);
  const blocked = await copilotTurn("recipient", member.chat.id, grant.id);
  const { error } = await ok(blocked, 429);
  assert.equal(error.code, "delegated_limit_reached");
  assert.equal(error.limit, "output24h");
  assert.equal(error.diagnostics.issue.reason, "plan_limit");
  assert.ok(error.resetsAt > Date.now());
  assert.equal(copilotTurns, 1);
  assert.equal(copilotOpens, 1);
  const thought = (await (await copilotTurn("admin", chat.id, undefined, "medium")).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === "reasoning" || type === "delta");
  assert.deepEqual(thought, [
    { type: "reasoning", text: "Checking the answer." },
    { type: "delta", text: "Synthetic Copilot reply." },
  ]);
  const savedThought = await ok(await call("admin", `/chats/${chat.id}`));
  assert.equal(savedThought.chat.messages.at(-1)?.reasoning, "Checking the answer.");
  // The context meter shows the latest call's prompt, not the sum of calls with cache counted twice.
  assert.equal(savedThought.usage?.contextTokens, 120);
  assert.match(
    await (await copilotTurn("recipient", member.chat.id)).text(),
    /Synthetic Copilot reply/u,
  );
  await setPlatformFallback(true);
  const { chat: fallbackChat } = await ok(
    await call("recipient", "/chats", { method: "POST", body: {} }),
  );
  const fallbackPath = `/chats/${fallbackChat.id}`;
  const fallbackTurn = await call(
    "recipient",
    `${fallbackPath}/turns`,
    {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: fallbackPrompt,
        requestId: randomUUID(),
      },
    },
    fallbackCapabilities,
  );
  const fallbackTrace = await fallbackTurn.text();
  assert.ifError(failure);
  assert.match(fallbackTrace, /"type":"done"/u);
  const fallbackDetails: ProtectedTurnDiagnostics = fallbackTrace
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .at(-1).diagnostics;
  assert.equal(fallbackDetails.outcome, "degraded");
  assert.deepEqual(
    fallbackDetails.attempts.map((attempt) => [
      attempt.provider,
      attempt.model,
      attempt.issue?.httpStatus,
    ]),
    [
      ["sparky", model.id, 530],
      ["github-copilot", copilotModel, undefined],
    ],
  );
  const timedOut = await call(
    "recipient",
    `${fallbackPath}/turns`,
    {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: sdkTimeoutPrompt,
        requestId: randomUUID(),
      },
    },
    fallbackCapabilities,
  );
  assert.equal(timedOut.status, 200, await timedOut.clone().text());
  const timeoutEvents = (await timedOut.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const timeoutError = timeoutEvents.find(({ type }) => type === "error");
  assert.equal(timeoutError.code, "model_fallback_unavailable");
  assert.match(
    timeoutError.message,
    /Sparky is unavailable and the replacement model could not answer/u,
  );
  assert.deepEqual(timeoutError.diagnostics.issue, {
    phase: "sdk_session",
    reason: "timeout",
    timeoutMs: 60_000,
    summary: "Stopped: worker timed out after 60 s.",
  });
  assert.deepEqual(
    (timeoutError.diagnostics as ProtectedTurnDiagnostics).attempts.map((attempt) => [
      attempt.provider,
      attempt.model,
      attempt.issue?.reason,
      attempt.issue?.httpStatus,
    ]),
    [["github-copilot", copilotModel, "timeout", undefined]],
  );
  assert.deepEqual(
    (await ok(await call("recipient", `${fallbackPath}/turn-diagnostics`))).diagnostics,
    [timeoutError.diagnostics, fallbackDetails],
  );
  const catalog = await ok(
    await call(
      "recipient",
      "/providers/github-copilot/models",
      {
        method: "POST",
        body: { account: "server" },
      },
      delegatedCaps,
    ),
  );
  assert.ok(
    catalog.models.some(
      (choice: { accountGrantId?: string; limitReached?: boolean; resetsAt?: number }) =>
        choice.accountGrantId === grant.id &&
        choice.limitReached &&
        choice.resetsAt === error.resetsAt,
    ),
  );
  assert.ok(
    catalog.models.some(
      (choice: { accountGrantId?: string; limitReached?: boolean }) =>
        !choice.accountGrantId && choice.limitReached === undefined,
    ),
  );
  const grouped = await ok(await call("admin", groupedPath, {}, delegatedCaps));
  assert.deepEqual(grouped, {
    groups: [
      {
        recipient: grant.recipient,
        grants: [{ ...grant, limits, usage: { uncachedInput: 70, output: 10 } }],
      },
    ],
  });
  await fixture.restart(connectors);
  assert.deepEqual(await ok(await call("admin", groupedPath, {}, delegatedCaps)), grouped);
  await ok(
    await call(
      "admin",
      limitPath,
      limitRequest({ uncachedInput24h: null, output24h: null }),
      delegatedCaps,
    ),
  );
  assert.match(
    await (await copilotTurn("recipient", member.chat.id, grant.id)).text(),
    /Synthetic Copilot reply/u,
  );

  const capabilities =
    "automation-runs-v1,automation-results-v1,automations-context-v1,automation-conversations-v1";
  const { automation } = await ok(
    await call(
      "admin",
      "/automations",
      {
        method: "POST",
        body: {
          name: "Scheduled native Messages read",
          instructions: "Request the synthetic Messages read.",
          whenToNotify: "Never",
          agentId: "grogu",
          model: { provider: model.provider, id: model.id },
          contextAccess: "member",
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      },
      capabilities,
    ),
    201,
  );
  const { automation: isolated } = await ok(
    await call(
      "admin",
      "/automations",
      {
        method: "POST",
        body: {
          name: "Isolated native catalog proof",
          instructions: "Reply with the isolated result.",
          whenToNotify: "Never",
          agentId: "grogu",
          model: { provider: model.provider, id: model.id },
          contextAccess: "isolated",
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      },
      capabilities,
    ),
    201,
  );
  const scheduled = new Map<string, Parameters<GatewayScheduler["schedule"]>[0]>();
  const researchId = managedResearchId(fixture.id("admin"));
  const originalSchedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (
        ![automation.id, isolated.id, researchId].some(
          (id) => input.id === `protected-automation:${id}`,
        )
      ) {
        return originalSchedule.call(this, input);
      }
      scheduled.set(input.id, input);
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  await ok(
    await call(
      "admin",
      `/automations/${automation.id}`,
      { method: "PATCH", headers: { "if-match": automation.version }, body: { enabled: true } },
      capabilities,
    ),
  );
  scheduleMessagesRead = true;
  failure = undefined;
  const scheduledRun = scheduled.get(`protected-automation:${automation.id}`);
  assert.ok(scheduledRun && "atMs" in scheduledRun);
  await scheduledRun.run();
  assert.ifError(failure);
  assert.equal(scheduledMessagesRead, true);
  assert.equal(messagesReads, 2);
  assert.ok(scheduledWorkspaceClosed);
  const { runs: researchRuns } = await ok(
    await call("admin", `/automations/${automation.id}/run-history`, {}, capabilities),
  );
  const { chat: researchChat } = await ok(
    await call("admin", `/chats/${researchRuns[0].runChatId}`, {}, "activity-details-v1"),
  );
  const researchActivity = researchChat.messages
    .flatMap((message: { activity?: { id: string; status: string }[] }) => message.activity ?? [])
    .find(({ id }: { id: string }) => id === "scheduled-research-invalid-check");
  assert.equal(researchActivity?.status, "failed");

  scheduleMessagesRead = false;
  await ok(
    await call(
      "admin",
      `/automations/${isolated.id}`,
      { method: "PATCH", headers: { "if-match": isolated.version }, body: { enabled: true } },
      capabilities,
    ),
  );
  const isolatedRun = scheduled.get(`protected-automation:${isolated.id}`);
  assert.ok(isolatedRun && "atMs" in isolatedRun);
  const beforeAutomationClaims = claimedJobs.size;
  assert.equal(
    (
      await call(
        "admin",
        "/chat-warm",
        {
          method: "POST",
          body: { provider: model.provider, model: model.id, chatId: chat.id },
        },
        setupCaps,
      )
    ).status,
    204,
  );
  await isolatedRun.run();
  assert.ifError(failure);
  assert.equal(sawIsolatedTurn, true);
  assert.equal(claimedJobs.size, beforeAutomationClaims, "Scheduled runs never claim a spare.");
  assert.deepEqual(parityLanes, new Set(["owner", "guest", "isolated"]));
  const { chat: researchSide } = await ok(
    await call(
      "admin",
      `/chats/${chat.id}/side`,
      { method: "POST", body: { requestId: randomUUID() } },
      "side-chats-v1",
    ),
    201,
  );
  const sideRequestId = randomUUID();
  assert.equal(
    (
      await call(
        "admin",
        "/chat-warm",
        {
          method: "POST",
          body: { provider: model.provider, model: model.id, chatId: researchSide.id },
        },
        setupCaps,
      )
    ).status,
    204,
  );
  const sideTurn = await call(
    "admin",
    `/chats/${researchSide.id}/turns`,
    {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Add a research topic in this side chat.",
        requestId: sideRequestId,
      },
    },
    "side-chats-v1",
  );
  assert.equal(sideTurn.status, 200);
  const sideStream = await sideTurn.text();
  assert.ifError(failure);
  assert.match(sideStream, /"type":"done"/u);
  assert.ok(claimedRequests.has(sideRequestId), "Side chat must claim its restored worker.");
  assert.ok(turnsOnClaimedJobs.has(sideRequestId), "Side chat must use the claimed job.");
  const {
    automationId,
    version: researchVersion,
    enabled: researchEnabled,
  } = await ok(await call("admin", "/research", {}, capabilities));
  assert.equal(automationId, researchId);
  const patchResearch = (version: string, enabled: boolean) =>
    call(
      "admin",
      `/automations/${researchId}`,
      { method: "PATCH", headers: { "if-match": version }, body: { enabled } },
      capabilities,
    ).then(ok);
  const pausedVersion = researchEnabled
    ? (await patchResearch(researchVersion, false)).automation.version
    : researchVersion;
  await patchResearch(pausedVersion, true);
  const researchRun = scheduled.get(`protected-automation:${researchId}`);
  assert.ok(researchRun && "atMs" in researchRun);
  await researchRun.run();
  assert.ifError(failure);
  if (!sawManagedResearchTurn) {
    const { runs } = await ok(
      await call("admin", `/automations/${researchId}/run-history`, {}, capabilities),
    );
    assert.fail(`Research did not reach the worker: ${JSON.stringify(runs)}`);
  }
  const dueCall = managedResearchCalls?.calls.find(({ operation }) => operation === "due");
  assert.notEqual(managedResearchDueCount, undefined);
  assert.equal(dueCall?.requestedLimit, 3);
  assert.equal(dueCall?.returnedCount, managedResearchDueCount);
  assert.equal(dueCall?.status, "done");
  assert.doesNotMatch(JSON.stringify(dueCall), /native-research|Synthetic native research/u);

  const partialRunId = randomUUID();
  const { chat: partialChat } = await ok(
    await call("admin", "/chats", { method: "POST", body: {} }),
  );
  const partial = await call(
    "admin",
    `/chats/${partialChat.id}/turns`,
    {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: partialFailurePrompt,
        requestId: partialRunId,
      },
    },
    fallbackCapabilities,
  );
  assert.equal(partial.status, 200);
  const partialBody = await partial.text();
  assert.equal(String(failure), "Error: Synthetic private transport detail.");
  failure = undefined;
  assert.match(partialBody, /Synthetic partial response\./u);
  assert.doesNotMatch(partialBody, /private transport detail/u);
  const partialError = partialBody
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(({ type }) => type === "error");
  assert.equal(partialError.code, "model_fallback_unavailable");
  assert.equal(partialError.diagnostics.runId, partialRunId);
  assert.deepEqual(partialError.diagnostics.issue, {
    phase: "stream",
    reason: "stream_error",
    summary: "The response stopped after the model began answering.",
  });
  assert.deepEqual(
    (partialError.diagnostics as ProtectedTurnDiagnostics).attempts.map((attempt) => [
      attempt.provider,
      attempt.issue?.reason,
    ]),
    [
      ["sparky", "overloaded"],
      ["github-copilot", "stream_error"],
    ],
  );
  await setPlatformFallback(false);

  await accounts.revoke({
    profileId: fixture.id("recipient"),
    assertCurrent() {},
    async revalidate() {},
  });
  assert.equal(
    (await call("admin", `/model-accounts/grants/${grant.id}`, { method: "DELETE" }, delegatedCaps))
      .status,
    204,
  );
  const revokedLuna = await copilotTurn("recipient", member.chat.id, grant.id);
  assert.equal(revokedLuna.status, 403);
  assert.equal(await fixture.errorCode(revokedLuna), "model_account_grant_revoked");
  expectDelegatedGithub = true;
  const delegatedSparky = await call("recipient", `/chats/${member.chat.id}/turns`, {
    method: "POST",
    body: {
      provider: model.provider,
      model: model.id,
      text: "Synthetic member question.",
      requestId: randomUUID(),
    },
  });
  assert.match(await delegatedSparky.text(), /Synthetic member reply/u);
  assert.ifError(failure);
  const restartedGrant = await ok(
    await call(
      "admin",
      "/model-accounts/grants",
      {
        method: "POST",
        body: {
          recipientPersonId: fixture.id("recipient"),
          provider: "github-copilot",
          modelId: copilotModel,
          regrantId: grant.id,
        },
      },
      delegatedCaps,
    ),
  );
  assert.equal(restartedGrant.grant.id, grant.id);

  const warmCaps = `${setupCaps},${PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY},model-context-v1,automation-conversations-v1`;
  for (const { label, chatId, selectedModel, thinking, contextSize } of [
    { label: "resumed", chatId: chat.id, selectedModel: copilotModel },
    { label: "model", chatId: chat.id, selectedModel: otherCopilotModel },
    { label: "reasoning", chatId: chat.id, selectedModel: copilotModel, thinking: "medium" },
    { label: "context", chatId: chat.id, selectedModel: copilotModel, contextSize: 256_000 },
  ] satisfies {
    label: string;
    chatId: string;
    selectedModel: string;
    thinking?: string;
    contextSize?: number;
  }[]) {
    const requestId = randomUUID();
    const warmed = await call(
      "admin",
      "/chat-warm",
      {
        method: "POST",
        body: { provider: "github-copilot", model: copilotModel, chatId },
      },
      warmCaps,
    );
    assert.equal(warmed.status, 204, await warmed.text());
    const response = await call(
      "admin",
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        body: {
          provider: "github-copilot",
          model: selectedModel,
          account: "server",
          requestId,
          text: `Check warm settings: ${label}.`,
          ...(thinking && { thinking }),
          ...(contextSize && { contextSize }),
        },
      },
      warmCaps,
    );
    const stream = await response.text();
    assert.equal(failure, undefined, `${label} Send failed: ${String(failure)}`);
    assert.equal(response.status, 200, stream);
    assert.match(stream, /"type":"done"/u);
    assert.ok(claimedRequests.has(requestId), `${label} Send must claim its prepared worker.`);
    assert.ok(turnsOnClaimedJobs.has(requestId), `${label} Send must use the claimed job.`);
    const frame = sentWarmSettings.get(requestId);
    assert.equal(frame?.model, selectedModel);
    if (thinking) {
      assert.equal(frame?.reasoningEffort, thinking);
    }
    if (contextSize) {
      assert.equal(frame?.contextTier, "long_context");
    }
  }

  const traceHeaders = {
    "x-test-login": "owner-test",
    "x-grogu-profile": fixture.id("development"),
    "x-alcove-native-sdk-timing": "1",
  };
  const { models: traceModels } = await ok(
    await call(
      "admin",
      "/providers/github-copilot/models",
      { method: "POST", headers: traceHeaders, body: { account: "server" } },
      warmCaps,
    ),
  );
  assert.ok(traceModels.some(({ id }: { id: string }) => id === copilotModel));
  const traceId = randomUUID();
  const traceWarm = await call(
    "admin",
    "/chat-warm",
    {
      method: "POST",
      headers: traceHeaders,
      body: { provider: "github-copilot", model: copilotModel, draftRequestId: traceId },
    },
    warmCaps,
  );
  assert.equal(traceWarm.status, 204, await traceWarm.text());
  const traced = await call(
    "admin",
    "/first-turns",
    {
      method: "POST",
      headers: traceHeaders,
      body: {
        provider: "github-copilot",
        model: copilotModel,
        account: "server",
        requestId: traceId,
        text: "Check warm settings: traced.",
      },
    },
    warmCaps,
  );
  const traceStream = await traced.text();
  assert.ifError(failure);
  assert.equal(traced.status, 200, traceStream);
  assert.match(traceStream, /"type":"done"/u);
  assert.ok(claimedRequests.has(traceId), "Traced Send must claim its prepared worker.");
  assert.ok(turnsOnClaimedJobs.has(traceId), "Traced Send must use the claimed job.");
  const tracedChatId = warmedTargets.at(-1);
  assert.ok(tracedChatId);
  assert.equal((await call("admin", `/chats/${tracedChatId}`)).status, 404);
  assert.equal(
    (await call("admin", `/chats/${tracedChatId}`, { headers: traceHeaders })).status,
    200,
  );
  const { chatId: mainId } = await ok(
    await call("admin", "/conversations/main", { headers: traceHeaders }, warmCaps),
  );
  for (const [label, chatId] of [
    ["traced resume", tracedChatId],
    ["traced Main", mainId],
  ] as const) {
    const requestId = randomUUID();
    await ok(
      await call(
        "admin",
        "/chat-warm",
        {
          method: "POST",
          headers: traceHeaders,
          body: { provider: "github-copilot", model: copilotModel, chatId },
        },
        warmCaps,
      ),
      204,
    );
    const response = await call(
      "admin",
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        headers: traceHeaders,
        body: {
          provider: "github-copilot",
          model: copilotModel,
          account: "server",
          requestId,
          text: `Check warm settings: ${label}.`,
        },
      },
      warmCaps,
    );
    const stream = await response.text();
    assert.equal(failure, undefined, `${label} Send failed: ${String(failure)}`);
    assert.equal(response.status, 200, stream);
    assert.match(stream, /"type":"done"/u);
    assert.ok(claimedRequests.has(requestId), `${label} Send must claim its prepared worker.`);
    assert.ok(turnsOnClaimedJobs.has(requestId), `${label} Send must use the claimed job.`);
  }
});

test("the configured owner chat uses the worker for Sparky and its own Copilot account", async (t) => {
  const luna = "gpt-6-luna";
  const copilotBase = "https://api.individual.githubcopilot.com";
  const token = "gho_syntheticOwnerOAuth";
  const delegationToken = "github_pat_syntheticDelegationOnly";
  const accessIssuer = "https://synthetic.cloudflareaccess.com";
  let accountChecks = 0;
  const checkedTokens: string[] = [];
  const searchCalls: unknown[] = [];
  t.mock.module(new URL("../../src/agents/tools/web-search.ts", import.meta.url).href, {
    namedExports: {
      createWebSearchTool() {
        return {
          async execute(id: string, args: unknown, signal: AbortSignal) {
            signal.throwIfAborted();
            searchCalls.push({ id, args });
            if (id === "call_failed_search") {
              return {
                content: [{ type: "text", text: "Synthetic search failure." }],
                details: { kind: "error" },
              };
            }
            return {
              content: [{ type: "text", text: "Synthetic search result." }],
              details: { results: [{ title: "Test", url: "https://example.com/" }] },
            };
          },
        };
      },
    },
  });
  let longContextSurcharge = true;
  t.mock.module(new URL("../../extensions/github-copilot/api.ts", import.meta.url).href, {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        accountChecks++;
        checkedTokens.push(githubToken);
        assert.ok(githubToken === token || githubToken === delegationToken);
        return { apiKey: githubToken, source: "fixture", baseUrl: copilotBase };
      },
      async fetchCopilotModelCatalog() {
        return [
          {
            id: luna,
            name: "Luna",
            api: "openai-responses",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1_000_000,
            maxTokens: 1024,
          },
        ];
      },
      isCopilotCatalogModelVisible: () => true,
      getCopilotCatalogContextSizes: () => ({
        options: [272_000, 872_000],
        default: longContextSurcharge ? 272_000 : 872_000,
        longContextSurcharge,
      }),
    },
  });
  const home = path.resolve(".artifacts", `owner-copilot-chat-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const secretsDir = path.join(home, "secrets");
  await mkdir(secretsDir, { recursive: true, mode: 0o700 });
  const cleanup = await useTestStorageKey(t, stateDir, path.join(secretsDir, "storage-key"));
  const serviceEnv = captureEnv(["HOME", "OPENCLAW_CONFIG_PATH"]);
  process.env.HOME = home;
  process.env.OPENCLAW_CONFIG_PATH = path.join(home, "config", "openclaw.json");
  cleanup.defer(async () => {
    serviceEnv.restore();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    {
      stateDir,
      accessIssuer,
      maxChatsPerUser: 10,
      maxFileBytes: 16 * 1024,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: delegationToken },
    },
  );
  const { call, ok } = fixture;
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  await createProtectedModelAccounts(stateDir, () => {}).connect(
    { profileId: fixture.id("admin"), assertCurrent() {}, async revalidate() {} },
    { accessToken: token },
  );
  const automationCapabilities = `automation-conversations-v1, automations-context-v1, automation-runs-v1, automation-results-v1, ${PROTECTED_AUTOMATION_MODELS_CAPABILITY}, ${PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY}`;
  const automationCall = (route: string, init?: Parameters<typeof call>[2]) =>
    call("admin", route, init, automationCapabilities);
  await fixture.restart({ ownerTestStorageSubject: subjects.development });
  const { automation } = await ok(
    await automationCall("/automations", {
      method: "POST",
      body: {
        name: "Scheduled SDK pilot",
        instructions: "Report the synthetic lighthouse result.",
        whenToNotify: "Report a confirmed result.",
        doneWhen: "The synthetic result is confirmed.",
        agentId: "grogu",
        model: { provider: "github-copilot", id: luna },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 60_000 },
        pacing: { minMs: 60_000, maxMs: 180_000 },
      },
    }),
    201,
  );
  async function waitForRun(
    trigger: "manual" | "scheduled",
    request = automationCall,
    automationId = automation.id,
    expectedError?: string,
    previousRunId?: string,
  ) {
    for await (const _ of watch(stateDir, { recursive: true, signal: t.signal })) {
      const { runs } = await ok(await request(`/automations/${automationId}/run-history`));
      const run = runs.find((entry: { trigger: string }) => entry.trigger === trigger);
      if (run?.id === previousRunId) {
        continue;
      }
      if (expectedError && run?.status === "failed") {
        assert.equal(run.errorCode, expectedError);
        return run;
      }
      assert.notEqual(run?.status, "failed", run?.errorCode);
      assert.notEqual(run?.status, "skipped", run?.errorCode);
      if (run?.delivery === "delivered") {
        assert.equal(expectedError, undefined);
        assert.equal(run.status, "succeeded");
        return run;
      }
    }
    return assert.fail("The scheduler stopped before result delivery.");
  }
  // Owner test profile automations use the owner's model account at run time; their runs stay
  // in the test client's storage.
  const ownerTestCall = (route: string, init?: Parameters<typeof call>[2]) =>
    call(
      "admin",
      route,
      {
        ...init,
        headers: {
          "x-test-login": "owner-test",
          "x-grogu-profile": fixture.id("development"),
        },
      },
      automationCapabilities,
    );
  const ownerTestModels = (await ok(await ownerTestCall("/automations/catalog"))).models;
  assert.ok(
    ownerTestModels.some(
      (model: { provider: string; id: string }) =>
        model.provider === "github-copilot" && model.id === luna,
    ),
  );
  const { automation: ownerTestAutomation } = await ok(
    await ownerTestCall("/automations", {
      method: "POST",
      body: {
        name: "Owner test profile pilot",
        instructions: "Report the synthetic lighthouse result.",
        whenToNotify: "Report a confirmed result.",
        doneWhen: "The synthetic result is confirmed.",
        agentId: "grogu",
        model: { provider: "github-copilot", id: luna },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 60_000 },
        pacing: { minMs: 60_000, maxMs: 180_000 },
      },
    }),
    201,
  );
  const ownerTestRun = waitForRun("manual", ownerTestCall, ownerTestAutomation.id);
  await ok(
    await ownerTestCall(`/automations/${ownerTestAutomation.id}/run`, { method: "POST" }),
    202,
  );
  assert.ok((await ownerTestRun).runChatId);
  assert.equal(
    (await ok(await automationCall("/automations"))).automations.some(
      ({ id }: { id: string }) => id === ownerTestAutomation.id,
    ),
    false,
  );
  const manual = waitForRun("manual");
  await ok(await automationCall(`/automations/${automation.id}/run`, { method: "POST" }), 202);
  const { runChatId } = await manual;
  assert.ok(runChatId);
  const { chatId: mainChatId } = await ok(await automationCall("/conversations/main"));
  const stagedReport =
    "[[GROGU_NOTIFICATION]]\n💡 Lighthouse signal confirmed\n\nThe synthetic lighthouse is visible again.\n[[/GROGU_NOTIFICATION]]";
  const researchReport =
    "[[GROGU_NOTIFICATION]]\n☀️ Weather check complete\n\nThe synthetic weather changed.\n[[/GROGU_NOTIFICATION]]";
  const memberResearchFinding = "The member's synthetic weather changed.";
  const memberResearchReport = researchReport.replace(
    "The synthetic weather changed.",
    memberResearchFinding,
  );
  const researchObservation = "The synthetic forecast calls for sun.";
  accountChecks = 0;
  const prompts: string[] = [];
  const embeddedProviders: string[] = [];
  const extendedText = `Extended context fixture. ${"漢".repeat(14_000)}`;
  let extendedDispatches = 0;
  const documentText = `Synthetic document marker. ${"Page contents. ".repeat(188)}`;
  let documentsReady = false;
  let webReady = false;
  let fetchReady = false;
  let browserSessions = 0;
  let browserCloses = 0;
  const webPrompt = "Check a public page through the host.";
  let documentDispatches = 0;
  let documentFailure: unknown;
  let imageDispatches = 0;
  let imageHistoryDispatches = 0;
  let imageFailure: unknown;
  const scheduledProfiles: string[] = [];
  const memberMemory = createProtectedMemberMemory();
  cleanup.defer(() => memberMemory.close());
  let memberContextReady = false;
  let memberContextDispatches = 0;
  let rejectMemberContext = false;
  let memberContextFailure: unknown;
  const broker = createProtectedScriptBroker({
    onCleanupError(error) {
      throw new Error("Unexpected broker cleanup failure.", { cause: error });
    },
  });
  const canonicalOptions = {
    config: {
      models: { providers: { sparky: { baseUrl: "https://provider.test/v1", models: [] } } },
    },
    workspaceDir: path.join(stateDir, "workspace"),
    agentDir: path.join(stateDir, "agent"),
    models: [
      {
        provider: "sparky",
        id: "synthetic",
        label: "Synthetic",
        thinking: { levels: ["off", "low", "medium"], default: "off" },
      },
    ],
    resolveSparkyKey: async () => assert.fail("Credentials are resolved by the real broker only."),
    browser: {
      async shutdown() {},
      openSession({ snapshotPageChars }) {
        if (snapshotPageChars !== undefined) {
          browserSessions++;
        }
        const page = {
          status: "ok" as const,
          httpStatus: 200,
          readiness: "settled" as const,
          url: "https://example.test/",
          title: "Synthetic title",
          snapshot: "A synthetic browser marker.",
          truncated: false,
          snapshotOffset: 0,
          snapshotTotalChars: 27,
          captureLimited: false,
        };
        return {
          bindings: {
            browser: "fresh" as const,
            async open({ url }) {
              assert.equal(url, page.url);
              return page;
            },
            snapshot: async () => page,
            followLink: async () => page,
            back: async () => page,
          },
          async close() {
            if (snapshotPageChars !== undefined) {
              browserCloses++;
            }
          },
        };
      },
    },
    memberMemory,
    sharedTurnRuntime: {
      async acquire() {
        assert.fail("The legacy fallback does not run a native turn.");
      },
      async warm() {},
      async run(_agentId: string, provider: string) {
        embeddedProviders.push(provider);
        throw new ProtectedError(503, "provider_unavailable", "Synthetic embedded route.");
      },
    },
    scripts: {
      ...broker,
      async supportsOwnerDocuments() {
        return documentsReady;
      },
      async supportsOwnerWeb(_assertCurrent, _signal, fetch) {
        return fetch ? fetchReady : webReady;
      },
      async supportsOwnerScheduled(...args: Parameters<typeof broker.supportsOwnerScheduled>) {
        return !args[3] || memberContextReady;
      },
      async runOwnerCopilotTurn(invocation, input) {
        await invocation.revalidate();
        if (input.prompt.includes(webPrompt)) {
          if (!webReady) {
            assert.equal(input.publicWebTools, undefined);
            return "Older media keeps this reply.";
          }
          const fetch = input.publicWebTools?.find((tool) => tool.name === "web_fetch");
          const browser = input.publicWebTools?.find((tool) => tool.name === "browser_open");
          assert.ok(browser);
          assert.equal(Boolean(fetch), fetchReady);
          assert.equal(input.webSearch, undefined);
          if (fetch) {
            assert.match(
              (
                await fetch.execute(
                  "call_blocked",
                  { url: "https://127.0.0.1/" },
                  invocation.assertCurrent,
                  invocation.signal,
                )
              ).content[0]?.text ?? "",
              /public web fetch policy/u,
            );
          }
          const page = await browser.execute(
            "call_browser",
            { url: "https://example.test/" },
            invocation.assertCurrent,
            invocation.signal,
          );
          assert.match(page.content[0]?.text ?? "", /A synthetic browser marker/u);
          return "The fresh browser read the page.";
        }
        if (input.extendedContext) {
          extendedDispatches++;
          assert.ok(input.prompt.includes(extendedText));
          assert.ok(input.prompt.includes("First-turn owner-wide reply."));
          assert.equal(input.extendedContext.size, 872_000);
          assert.ok(input.onProviderUsage);
          input.onProviderUsage({ input: 14_010, output: 4 });
          return "Extended reply.";
        }
        if (input.imageHistory) {
          imageHistoryDispatches++;
          try {
            const imageMessage = input.imageHistory.findIndex(
              (message) => message.role === "user" && message.images.length > 0,
            );
            assert.deepEqual(input.imageHistory[imageMessage], {
              role: "user",
              text: "",
              images: [{ type: "image", mimeType: "image/png", data: INLINE_PNG_BASE64 }],
            });
            assert.deepEqual(input.imageHistory[imageMessage + 1], {
              role: "assistant",
              text: "The worker used the image.",
            });
            assert.ok(!input.prompt.includes(INLINE_PNG_BASE64));
            assert.equal(input.images?.length ?? 0, imageHistoryDispatches - 1);
            await input.onEvent({ type: "usage", inputTokens: 7, outputTokens: 2 });
            return "The worker used earlier images.";
          } catch (error) {
            imageFailure = error;
            throw error;
          }
        }
        if (input.images) {
          imageDispatches++;
          try {
            assert.deepEqual(input.images, [
              { type: "image", mimeType: "image/png", data: INLINE_PNG_BASE64 },
            ]);
            assert.ok(!input.prompt.includes(INLINE_PNG_BASE64));
            if (!input.documentTool) {
              await input.onEvent({ type: "usage", inputTokens: 7, outputTokens: 2 });
              return "The worker used the image.";
            }
          } catch (error) {
            imageFailure = error;
            throw error;
          }
        }
        if (input.documentTool) {
          documentDispatches++;
          try {
            const id = /"id":"([^"]+)","name":"proof\.txt"/u.exec(input.prompt)?.[1];
            assert.ok(id);
            assert.ok(!input.prompt.includes(documentText.slice(0, 40)));
            const read = async (args: object) => {
              const result = await input.documentTool?.execute(
                "document",
                args,
                invocation.assertCurrent,
                invocation.signal,
              );
              const text = result?.content[0]?.text;
              assert.ok(text);
              return JSON.parse(text);
            };
            const first = await read({ id });
            assert.equal(first.text, documentText.slice(0, first.nextOffset));
            assert.ok(first.nextOffset > 0 && first.nextOffset < documentText.length);
            assert.deepEqual(await read({ id, offset: first.nextOffset }), {
              text: documentText.slice(first.nextOffset),
            });
            await assert.rejects(read({ id: randomUUID() }), { code: "attachment_not_found" });
            input.onProviderUsage?.({ input: 7, output: 2 });
            return input.images
              ? "The worker used the image and read the document."
              : "The worker read the saved document.";
          } catch (error) {
            documentFailure = error;
            throw error;
          }
        }
        if (input.automationTools) {
          let toolCall = 0;
          const execute = async (name: string, args: unknown) => {
            const tool = input.automationTools?.find((candidate) => candidate.name === name);
            assert.ok(tool);
            return JSON.stringify(
              await tool.execute(
                `call_${name}_${++toolCall}`,
                args,
                invocation.assertCurrent,
                invocation.signal,
              ),
            );
          };
          const memberContext = input.automationTools.some(({ name }) => name === "member_context");
          // Member automations also get research_topics; only managed Research passes carry its queue prompt.
          const research = /least-served|fair due queue/u.test(input.prompt);
          if (memberContext) {
            memberContextDispatches++;
            if (rejectMemberContext) {
              throw new ProtectedError(503, "provider_unavailable", "Synthetic worker failure.");
            }
            try {
              const read = (args: object) => execute("member_context", args);
              assert.doesNotMatch(input.prompt, /synthetic blue boats|Synthetic Main history/u);
              assert.match(
                await read({ action: "history", sessionKey: "main" }),
                /Synthetic Main history/u,
              );
              for (const sessionKey of research ? [] : [foreignChatId, runChatId]) {
                assert.match(
                  await read({ action: "history", sessionKey }),
                  /"status"\s*:\s*"unavailable"/u,
                );
              }
              assert.match(
                await read({ action: "memory_get", path: "MEMORY.md" }),
                /synthetic blue boats/u,
              );
              if (!research) {
                assert.match(
                  await read({ action: "memory_search", query: "blue boats" }),
                  /synthetic blue boats/u,
                );
                await assert.rejects(read({ action: "memory_store", content: "Denied" }), {
                  status: 422,
                });
                await execute("notification_decision", { notify: false });
                return "Member context read complete.";
              }
              assert.ok(input.publicWebTools?.some(({ name }) => name === "web_fetch"));
            } catch (error) {
              memberContextFailure = error;
              throw error;
            }
          }
          if (research) {
            const topicId = memberContext ? "member-weather" : "isolated-weather";
            const report = memberContext ? memberResearchReport : researchReport;
            const reportText = memberContext
              ? memberResearchFinding
              : "The synthetic weather changed.";
            assert.equal(invocation.memberId, fixture.id("admin"));
            assert.match(input.prompt, /least-served|fair due queue/u);
            assert.deepEqual(
              input.automationTools.map(({ name }) => name),
              [
                "notification_decision",
                "next_check",
                "automation_state",
                "research_topics",
                "sessions_send",
                ...(memberContext ? ["member_context"] : []),
              ],
            );
            const due = JSON.parse(await execute("research_topics", { action: "due", limit: 1 }));
            assert.equal(due.details.topics[0]?.id, topicId);
            if (memberContext) {
              await assert.rejects(
                execute("research_topics", { action: "get", id: "isolated-weather" }),
                /Unknown research topic/u,
              );
            }
            const before = due.details.topics[0];
            const checked = JSON.parse(
              await execute("research_topics", {
                action: "record_check",
                id: topicId,
                expectedRevision: before.revision,
                operationId: "synthetic-weather-check",
                observation: researchObservation,
                workState: "monitoring",
                monitoringReason: "Wait for the next forecast.",
                nextDueAtMs: Date.now() + 86_400_000,
              }),
            ).details;
            assert.equal(checked.serviceCount, before.serviceCount + 1);
            assert.ok(JSON.stringify(checked.observations).includes(researchObservation));
            assert.match(await execute("notification_decision", { notify: true }), /decided/u);
            assert.match(
              await execute("sessions_send", {
                mode: "post",
                sessionKey: "main",
                contextId: checked.deliveryContextId,
                message: report,
              }),
              /pending-source-commit/u,
            );
            const { chat: main } = await ok(await automationCall(`/chats/${mainChatId}`));
            assert.ok(!JSON.stringify(main.messages).includes(reportText));
            input.onProviderUsage?.({ input: 7, output: 2 });
            return "A new forecast was checked and a report staged.";
          }
          scheduledProfiles.push(invocation.memberId);
          if (invocation.memberId === fixture.id("admin")) {
            assert.equal(invocation.sessionId, runChatId);
          }
          assert.doesNotMatch(input.prompt, /Synthetic reply for the automation/u);
          assert.deepEqual(
            input.automationTools.map((tool) => tool.name),
            [
              "notification_decision",
              "next_check",
              "automation_complete",
              "automation_state",
              "sessions_send",
            ],
          );
          assert.match(await execute("notification_decision", { notify: true }), /decided/u);
          assert.match(await execute("next_check", { in: "2m" }), /proposed/u);
          assert.match(
            await execute("automation_complete", { reason: "Signal verified." }),
            /recorded/u,
          );
          assert.match(
            await execute("sessions_send", {
              mode: "post",
              sessionKey: "main",
              message: stagedReport,
            }),
            /pending-source-commit/u,
          );
          assert.ok(input.onProviderUsage);
          input.onProviderUsage({ input: 7, output: 2 });
          return "The run finished. The full report was staged separately.";
        }
        prompts.push(input.prompt);
        if (input.prompt.includes("Fail delegated search.")) {
          assert.ok(input.webSearch);
          assert.ok(input.onProviderUsage);
          input.onProviderUsage({ input: 11, output: 3 });
          await input.webSearch("call_failed_search", "synthetic failure", invocation.signal);
          assert.fail("A failed search must not continue inference.");
        }
        if (input.prompt === "Delegated Luna proof.") {
          assert.ok(input.webSearch);
          assert.ok(input.onProviderUsage);
          input.onProviderUsage({ input: 11, output: 3 });
          assert.equal(
            await input.webSearch("call_search", "synthetic weather", invocation.signal),
            "Synthetic search result.",
          );
        } else {
          assert.equal(input.webSearch, undefined);
        }
        if (input.model === luna) {
          assert.equal(input.provider, "github-copilot");
          assert.equal(input.baseUrl, copilotBase);
          const expectedCredential =
            invocation.memberId === fixture.id("development") ? delegationToken : token;
          assert.ok(
            (await input.resolveCredential(invocation.signal)) === expectedCredential,
            "Inference must use the credential admitted for this member.",
          );
          assert.equal(input.reasoningEffort, "medium");
          assert.ok(input.onReasoningSummary);
          await input.onReasoningSummary("Checking the answer.");
        }
        if (input.prompt === "Plain delegated Luna proof.") {
          assert.equal(input.skills?.catalog[0]?.id, "travel-dashboard");
          const skill = input.skills?.catalog[0];
          assert.ok(skill && input.skills);
          await input.skills.onRead("call_skill", skill.name);
        }
        const reply = [
          "First reply.",
          "Second reply.",
          "Luna reply.",
          "Plain delegated reply.",
          "Delegated reply.",
          undefined,
          "Owner-wide reply.",
          "First-turn owner-wide reply.",
        ][prompts.length - 1];
        assert.ok(reply);
        await input.onEvent({ type: "delta", text: reply });
        if (input.onProviderUsage) {
          input.onProviderUsage({ input: 7, output: 2 });
          await input.onEvent({ type: "usage", inputTokens: 700, outputTokens: 200 });
        } else {
          await input.onEvent({ type: "usage", inputTokens: 7, outputTokens: 2 });
        }
        return reply;
      },
    },
  } satisfies Parameters<typeof createCanonicalProtectedTurns>[0];
  fixture.useCanonicalTurns(createCanonicalProtectedTurns(canonicalOptions));
  await fixture.restart({
    ownerCopilotChat: chat.id,
    copilotTestSubject: subjects.development,
  });
  const rejected = await call("admin", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: {
      text: "Reject this client token before provider discovery.",
      provider: "github-copilot",
      model: luna,
      credential: { accessToken: "synthetic-client-token" },
      requestId: randomUUID(),
    },
  });
  assert.equal(rejected.status, 422);
  assert.equal(await fixture.errorCode(rejected), "model_unavailable");
  // Restart warms the owner account in the background; only the client token must never be checked.
  assert.ok(!checkedTokens.includes("synthetic-client-token"));
  const f15Capabilities =
    "sharing-v1, model-accounts-server-v1, model-context-v1, automation-conversations-v1";
  for (const [text, reply, route] of [
    ["First question.", "First reply.", { provider: "sparky", model: "synthetic" }],
    ["What was my first question?", "Second reply.", { provider: "sparky", model: "synthetic" }],
    [
      "Try the same chat with Luna.",
      "Luna reply.",
      { provider: "github-copilot", model: luna, account: "server", contextSize: 272_000 },
    ],
  ] as const) {
    const response = await call(
      "admin",
      `/chats/${chat.id}/turns`,
      {
        method: "POST",
        body: {
          text,
          ...route,
          thinking: route.provider === "github-copilot" ? "medium" : "off",
          ...(route.provider === "sparky" ? { requestId: randomUUID() } : {}),
        },
      },
      f15Capabilities,
    );
    assert.equal(response.status, 200, await response.clone().text());
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "done", JSON.stringify(events));
    assert.ok(events.some((event) => event.type === "delta" && event.text === reply));
    if (route.provider === "github-copilot") {
      assert.deepEqual(
        events.filter((event) => event.type === "reasoning"),
        [{ type: "reasoning", text: "Checking the answer." }],
      );
    }
  }
  assert.equal(prompts[0], "First question.");
  assert.ok(prompts[1]?.includes("First question."));
  assert.ok(prompts[1]?.includes("First reply."));
  const { chat: saved } = await ok(await call("admin", `/chats/${chat.id}`));
  assert.equal(saved.messages.at(-1)?.reasoning, "Checking the answer.");
  assert.deepEqual(
    saved.messages.map(({ role, text }: { role: string; text: string }) => [role, text]),
    [
      ["user", "First question."],
      ["assistant", "First reply."],
      ["user", "What was my first question?"],
      ["assistant", "Second reply."],
      ["user", "Try the same chat with Luna."],
      ["assistant", "Luna reply."],
    ],
  );
  const denied = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { text: "Not my chat", provider: "sparky", model: "synthetic", requestId: randomUUID() },
  });
  assert.equal(denied.status, 404);
  assert.equal(prompts.length, 3);

  const delegation = `${f15Capabilities}, model-account-delegation-v1`;
  const picker = "/model-accounts/test-grant-recipient";
  assert.equal((await call("owner", picker, {}, delegation)).status, 404);
  assert.equal((await call("development", picker, {}, delegation)).status, 404);
  assert.deepEqual(await ok(await call("admin", picker, {}, delegation)), {
    recipient: { personId: fixture.id("development"), displayName: "Alcove test account" },
    modelId: luna,
  });
  const { people } = await ok(await call("admin", "/people", {}, delegation));
  assert.ok(people.every(({ id }: { id: string }) => id !== fixture.id("development")));
  const grantPath = "/model-accounts/grants";
  const grantBody = {
    recipientPersonId: fixture.id("development"),
    provider: "github-copilot",
    modelId: luna,
  };
  assert.equal(
    (await call("owner", grantPath, { method: "POST", body: grantBody }, delegation)).status,
    403,
  );
  assert.equal(
    (
      await call(
        "admin",
        grantPath,
        { method: "POST", body: { ...grantBody, modelId: "other-model" } },
        delegation,
      )
    ).status,
    422,
  );
  const { chat: testChat } = await ok(
    await call("development", "/chats", { method: "POST", body: {} }),
  );
  const settings = parseRuntimeSettings({
    stateDir,
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer,
    accessAudience: "a".repeat(64),
    allowedSubjects: [],
    ownerSubject: subjects.admin,
    testClientId: `${"d".repeat(32)}.access`,
    memberScripts: true,
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: path.join(stateDir, "copilot-requests-pat"),
    storageLimits: {
      globalBytes: 64 * 1024 * 1024,
      userBytes: 32 * 1024 * 1024,
      freeFloorBytes: 1,
    },
  });
  await writeFile(settings.ownerCopilotDelegationCredentialFile, delegationToken, { mode: 0o600 });
  const stopListener = async () => {
    await fixture.stop();
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(process.env));
  };
  await stopListener();
  const listenerOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(listenerOwner);
  try {
    await assert.rejects(maintainLunaTestGrant(settings, "grant"), { code: "state_busy" });
  } finally {
    listenerOwner.release();
  }
  assert.deepEqual(await maintainLunaTestGrant(settings, "grant"), {
    operation: "grant",
    status: "granted",
  });
  assert.deepEqual(await maintainLunaTestGrant(settings, "grant"), {
    operation: "grant",
    status: "present",
  });
  await fixture.restart({ ownerCopilotChat: chat.id, copilotTestSubject: subjects.development });
  const { grants } = await ok(await call("admin", grantPath, {}, delegation));
  assert.equal(grants.length, 1);
  const [grant] = grants;
  const catalogPath = "/providers/github-copilot/models";
  const catalogRequest = {
    method: "POST",
    body: { account: "server", accountGrantId: grant.id },
  };
  const enabledCatalog = await ok(
    await call("development", catalogPath, catalogRequest, delegation),
  );
  assert.deepEqual(
    enabledCatalog.models.map(({ id, accountGrantId }: { id: string; accountGrantId: string }) => ({
      id,
      accountGrantId,
    })),
    [{ id: luna, accountGrantId: grant.id }],
  );
  const delegated = {
    method: "POST",
    body: {
      text: "Delegated Luna proof.",
      provider: "github-copilot",
      model: luna,
      account: "server",
      accountGrantId: grant.id,
      thinking: "medium",
      contextSize: 272_000,
    },
  };
  const first = await call(
    "development",
    "/first-turns",
    { ...delegated, body: { ...delegated.body, requestId: randomUUID() } },
    `${delegation}, first-turn-v1`,
  );
  assert.equal(first.status, 403);
  assert.equal(await fixture.errorCode(first), "model_account_grant_unavailable");
  await fixture.restart({ ownerCopilotChat: chat.id });
  const checksBeforeRetiredCatalog = accountChecks;
  const retiredCatalog = await call("development", catalogPath, catalogRequest, delegation);
  assert.equal(retiredCatalog.status, 403);
  assert.equal(await fixture.errorCode(retiredCatalog), "model_account_grant_unavailable");
  assert.equal(accountChecks, checksBeforeRetiredCatalog);
  const unconfigured = await call(
    "development",
    `/chats/${testChat.id}/turns`,
    delegated,
    delegation,
  );
  assert.equal(unconfigured.status, 403);
  assert.equal(await fixture.errorCode(unconfigured), "model_account_grant_unavailable");
  await fixture.restart({ ownerCopilotChat: chat.id, copilotTestSubject: subjects.development });
  const { chat: plainTestChat } = await ok(
    await call("development", "/chats", { method: "POST", body: {} }),
  );
  const plainDelegatedTurn = await call(
    "development",
    `/chats/${plainTestChat.id}/turns`,
    { ...delegated, body: { ...delegated.body, text: "Plain delegated Luna proof." } },
    delegation,
  );
  assert.equal(plainDelegatedTurn.status, 200);
  const plainStream = await plainDelegatedTurn.text();
  assert.match(plainStream, /"type":"delta","text":"Plain delegated reply\."/);
  assert.match(plainStream, /"id":"call_skill"[^\n]*"status":"done"/);
  assert.deepEqual(searchCalls, []);
  fixture.useCanonicalTurns(
    createCanonicalProtectedTurns({ ...canonicalOptions, copilotTestWebSearch: true }),
  );
  const delegatedTurn = await call(
    "development",
    `/chats/${testChat.id}/turns`,
    delegated,
    delegation,
  );
  assert.equal(delegatedTurn.status, 200);
  const stream = await delegatedTurn.text();
  assert.match(stream, /"type":"reasoning","text":"Checking the answer\."/);
  assert.match(stream, /"type":"delta","text":"Delegated reply\."/);
  assert.deepEqual(searchCalls, [
    { id: "call_search", args: { query: "synthetic weather", count: 3 } },
  ]);
  const delegatedEvents = stream
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const contextUsage = delegatedEvents.find(({ type }) => type === "usage");
  assert.equal(contextUsage?.inputTokens, 7);
  assert.equal(contextUsage?.outputTokens, 2);
  const usage = await listProtectedUsage(stateDir, fixture.id("development"), Date.now());
  assert.equal(usage.find(({ models }) => models.includes(`github-copilot/${luna}`))?.tokens, 32);
  assert.deepEqual(
    delegatedEvents
      .filter((event) => event.type === "activity")
      .map(({ id, status }) => [id, status]),
    [
      ["call_search", "running"],
      ["call_search", "done"],
    ],
  );
  assert.deepEqual(delegatedEvents.find(({ type }) => type === "sources")?.sources, [
    { url: "https://example.com/", title: "Test" },
  ]);
  const { chat: delegatedSaved } = await ok(await call("development", `/chats/${testChat.id}`));
  assert.deepEqual(
    delegatedSaved.messages.map(({ role, text }: { role: string; text: string }) => [role, text]),
    [
      ["user", "Delegated Luna proof."],
      ["assistant", "Delegated reply."],
    ],
  );
  assert.deepEqual(delegatedSaved.messages[1].sources, [
    { url: "https://example.com/", title: "Test" },
  ]);
  assert.deepEqual(
    delegatedSaved.messages[1].activity.map(({ id, status }: { id: string; status: string }) => [
      id,
      status,
    ]),
    [["call_search", "done"]],
  );
  const failedSearch = await call(
    "development",
    `/chats/${testChat.id}/turns`,
    { ...delegated, body: { ...delegated.body, text: "Fail delegated search." } },
    delegation,
  );
  assert.equal(failedSearch.status, 200);
  const failedEvents = (await failedSearch.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(failedEvents.some(({ type, status }) => type === "activity" && status === "failed"));
  assert.ok(!failedEvents.some(({ type }) => type === "sources" || type === "delta"));
  const failedUsage = await listProtectedUsage(stateDir, fixture.id("development"), Date.now());
  assert.equal(
    failedUsage.find(({ models }) => models.includes(`github-copilot/${luna}`))?.tokens,
    46,
  );
  await stopListener();
  assert.deepEqual(await maintainLunaTestGrant(settings, "revoke"), {
    operation: "revoke",
    status: "revoked",
  });
  assert.deepEqual(await maintainLunaTestGrant(settings, "revoke"), {
    operation: "revoke",
    status: "absent",
  });
  await fixture.restart({ ownerCopilotChat: chat.id, copilotTestSubject: subjects.development });
  const revoked = await call("development", `/chats/${testChat.id}/turns`, delegated, delegation);
  assert.equal(revoked.status, 403);
  assert.equal(await fixture.errorCode(revoked), "model_account_grant_revoked");
  assert.equal(prompts.length, 6);
  assert.deepEqual(embeddedProviders, []);

  const { chat: secondChat } = await ok(
    await call("admin", "/chats", { method: "POST", body: {} }),
  );
  const ownerWideBody = {
    text: "An owner chat with no individually configured UUID.",
    provider: "github-copilot",
    model: luna,
    account: "server",
    thinking: "medium",
  };
  await fixture.restart();
  assert.match(
    await (
      await call(
        "admin",
        `/chats/${secondChat.id}/turns`,
        { method: "POST", body: ownerWideBody },
        f15Capabilities,
      )
    ).text(),
    /"code":"provider_unavailable"/,
  );
  assert.equal(prompts.length, 6);
  await fixture.restart({ ownerCopilotAllChats: true });
  assert.match(
    await (
      await call(
        "admin",
        `/chats/${secondChat.id}/turns`,
        { method: "POST", body: ownerWideBody },
        f15Capabilities,
      )
    ).text(),
    /"type":"delta","text":"Owner-wide reply\."/,
  );
  const firstOwnerResponse = await call(
    "admin",
    "/first-turns",
    { method: "POST", body: { ...ownerWideBody, requestId: randomUUID() } },
    `${f15Capabilities}, first-turn-v1`,
  );
  const firstOwnerEvents = (await firstOwnerResponse.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    firstOwnerEvents.some(
      (event) => event.type === "delta" && event.text === "First-turn owner-wide reply.",
    ),
  );
  const extendedChatId = firstOwnerEvents.find((event) => event.type === "start")?.chatId;
  assert.equal(typeof extendedChatId, "string");
  assert.equal(prompts.length, 8);
  assert.deepEqual(embeddedProviders, ["github-copilot"]);
  await fixture.restart({ ownerCopilotScheduled: true });
  t.after(() => t.mock.timers.reset());
  const runScheduled = async (
    request: typeof automationCall,
    id: string,
    options?: { cadenceMs: number; expectedError?: string; previousRunId?: string; now?: number },
  ) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: options?.now ?? Date.now() });
    const { automation: beforeEnable } = await ok(await request(`/automations/${id}`));
    await ok(
      await request(`/automations/${id}`, {
        method: "PATCH",
        headers: { "if-match": beforeEnable.version },
        body: { enabled: true },
      }),
    );
    const scheduled = waitForRun(
      "scheduled",
      request,
      id,
      options?.expectedError,
      options?.previousRunId,
    );
    t.mock.timers.tick(options?.cadenceMs ?? 60_000);
    const wake = Date.now();
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date"], now: wake });
    try {
      return await scheduled;
    } finally {
      t.mock.timers.reset();
    }
  };
  const run = await runScheduled(automationCall, automation.id);
  const { chat: main } = await ok(await automationCall(`/chats/${mainChatId}`));
  assert.equal(
    main.messages.filter((message: { text: string }) =>
      message.text.includes("The synthetic lighthouse is visible again."),
    ).length,
    1,
  );
  assert.equal(run.runChatId, runChatId);
  const { automation: completed } = await ok(await automationCall(`/automations/${automation.id}`));
  assert.equal(completed.enabled, false);

  await stopListener();
  assert.equal((await maintainLunaTestGrant(settings, "grant")).status, "granted");
  await fixture.restart({ copilotTestSubject: subjects.development });
  const { grants: scheduledGrants } = await ok(await call("admin", grantPath, {}, delegation));
  const scheduledGrant = scheduledGrants.find(
    ({ status }: { status: string }) => status === "ready",
  );
  assert.ok(scheduledGrant);
  const hiddenCall: typeof automationCall = (route, init) =>
    call("development", route, init, `${automationCapabilities}, ${delegation}`);
  const { automation: hidden } = await ok(
    await hiddenCall("/automations", {
      method: "POST",
      body: {
        name: "Scheduled SDK journey",
        instructions: "Report the synthetic lighthouse result.",
        whenToNotify: "Report a confirmed result.",
        doneWhen: "The synthetic result is confirmed.",
        agentId: "grogu",
        model: { provider: "github-copilot", id: luna, accountGrantId: scheduledGrant.id },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 60_000 },
        pacing: { minMs: 60_000, maxMs: 180_000 },
      },
    }),
    201,
  );
  const deniedManual = waitForRun("manual", hiddenCall, hidden.id, "turn_failed");
  await ok(await hiddenCall(`/automations/${hidden.id}/run`, { method: "POST" }), 202);
  await deniedManual;
  await runScheduled(hiddenCall, hidden.id);
  assert.deepEqual(scheduledProfiles, [fixture.id("admin"), fixture.id("development")]);
  assert.deepEqual(embeddedProviders, ["github-copilot"]);

  await fixture.restart({ ownerCopilotScheduled: true });
  const research = await ok(await automationCall("/research"));
  const routeBatches: { day: string; counts: Record<string, number> }[] = [];
  const originalInfo = console.info;
  t.mock.method(console, "info", (tag: unknown, payload: unknown) => {
    if (tag === "[protected-owner-route-counts]" && typeof payload === "string") {
      routeBatches.push(JSON.parse(payload));
    } else {
      originalInfo(tag, payload);
    }
  });
  const admission = createStorageAdmission({
    ...protectedStorageMeasurement({
      stateDir,
      usersRoot: fixture.usersRoot,
      encryption: fixture.encryption,
      chats: fixture.chats,
      maxFileBytes: 4096,
    }),
    limits: fixture.storageLimits,
  });
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const storage = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: (memberGrant, operation) =>
      admission(
        memberGrant.profileId,
        memberGrant.assertCurrent,
        operation,
        fixture.storageLimits.userBytes,
      ),
    retireStoredData: (entries) =>
      admission.retiredStoredData(entries.map((removed) => ({ removed }))),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  const authority = { profileId: fixture.id("admin"), assertCurrent() {}, async revalidate() {} };
  const seedTopic = async (
    lane: "isolated" | "member",
    id: string,
    title: string,
    brief?: string,
  ) => {
    const ledger = storage.ledger(authority, lane);
    await storage.mutate(authority, lane, (assertCurrent, mutation) =>
      ledger.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: {
              request: parseRequest({
                action: "add",
                id,
                title,
                ...(brief !== undefined ? { brief } : {}),
              }),
              now: Date.now(),
            },
          }),
        assertCurrent,
        true,
        mutation,
      ),
    );
  };
  await seedTopic("isolated", "isolated-weather", "Synthetic isolated weather topic");
  cleanup.defer(() => storage.close());
  await ok(
    await automationCall(`/automations/${research.automationId}`, {
      method: "PATCH",
      headers: { "if-match": research.version },
      body: { enabled: false, model: { provider: "github-copilot", id: luna } },
    }),
  );
  const researchRun = await runScheduled(automationCall, research.automationId, {
    cadenceMs: 1_200_000,
  });
  const { chat: researchMain } = await ok(await automationCall(`/chats/${mainChatId}`));
  assert.equal(
    researchMain.messages.filter((message: { text: string }) =>
      message.text.includes("The synthetic weather changed."),
    ).length,
    1,
  );
  const { chat: foreign } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const foreignChatId = foreign.id;
  const owner = { profileId: fixture.id("admin"), assertCurrent() {} };
  const mainEntry = await fixture.chats.readEntry(owner, mainChatId);
  await fixture.chats.saveUserMessage(owner, mainChatId, {
    runId: randomUUID(),
    text: "Synthetic Main history",
    timestamp: Date.now(),
    parentLifecycleRevision: mainEntry.lifecycleRevision ?? null,
  });
  const files = await createAuthorizedUserFiles({
    ...owner,
    usersRoot: fixture.usersRoot,
    maxBytes: null,
    encryption: fixture.encryption,
  });
  try {
    await files.write("member-memory/MEMORY.md", "This member prefers synthetic blue boats.");
  } finally {
    files.dispose();
  }
  const pauseResearch = async () => {
    const { automation: definition } = await ok(
      await automationCall(`/automations/${research.automationId}`),
    );
    await ok(
      await automationCall(`/automations/${research.automationId}`, {
        method: "PATCH",
        headers: { "if-match": definition.version },
        body: { enabled: false },
      }),
    );
  };
  await pauseResearch();
  await seedTopic("member", "member-weather", "Synthetic member weather topic");
  memberContextReady = true;
  const beforeMemberResearch = embeddedProviders.length;
  const oldMediaResearch = await runScheduled(automationCall, research.automationId, {
    cadenceMs: 1_200_000,
    expectedError: "turn_failed",
    previousRunId: researchRun.id,
    now: researchRun.finishedAtMs,
  });
  assert.equal(memberContextDispatches, 0);
  assert.deepEqual(embeddedProviders.slice(beforeMemberResearch), ["github-copilot"]);
  await pauseResearch();
  fetchReady = true;
  const memberResearch = await runScheduled(automationCall, research.automationId, {
    cadenceMs: 1_200_000,
    previousRunId: oldMediaResearch.id,
    now: oldMediaResearch.finishedAtMs,
  }).catch((error: unknown) => {
    throw memberContextFailure ?? error;
  });
  assert.equal(memberContextDispatches, 1);
  fetchReady = false;
  const { chat: memberResearchMain } = await ok(await automationCall(`/chats/${mainChatId}`));
  assert.equal(
    memberResearchMain.messages.filter((message: { text: string }) =>
      message.text.includes(memberResearchFinding),
    ).length,
    1,
  );
  memberContextReady = false;
  await pauseResearch();
  await seedTopic(
    "isolated",
    "large-weather",
    "Next unchecked topic with a large brief",
    "x".repeat(30_000),
  );
  const beforeEmbedded = embeddedProviders.length;
  const oversizedResearch = await runScheduled(automationCall, research.automationId, {
    cadenceMs: 1_200_000,
    expectedError: "turn_failed",
    previousRunId: memberResearch.id,
    now: memberResearch.finishedAtMs,
  });
  assert.deepEqual(embeddedProviders.slice(beforeEmbedded), ["github-copilot"]);
  await pauseResearch();

  const createMemberRun = async (explicit: boolean) => {
    const { automation: definition } = await ok(
      await call(
        "admin",
        "/automations",
        {
          method: "POST",
          body: {
            name: "Scheduled member context",
            instructions: "Look up this member's Main history and boat preference.",
            whenToNotify: "Never notify.",
            agentId: "grogu",
            model: { provider: "github-copilot", id: luna },
            ...(explicit ? { contextAccess: "member" } : {}),
            schedule: { kind: "every", everyMs: 60_000 },
          },
        },
        explicit
          ? automationCapabilities
          : automationCapabilities.replace("automations-context-v1, ", ""),
      ),
      201,
    );
    const { automation: normalized } = await ok(
      await automationCall(`/automations/${definition.id}`),
    );
    assert.equal(normalized.contextAccess, "member");
    return definition.id;
  };
  const oldMedia = await createMemberRun(true);
  const beforeMemberRuns = embeddedProviders.length;
  const declined = await runScheduled(automationCall, oldMedia, {
    cadenceMs: 60_000,
    expectedError: "turn_failed",
    now: oversizedResearch.finishedAtMs,
  });
  assert.equal(memberContextDispatches, 1);
  assert.deepEqual(embeddedProviders.slice(beforeMemberRuns), ["github-copilot"]);
  const { automation: oldMediaDefinition } = await ok(
    await automationCall(`/automations/${oldMedia}`),
  );
  await ok(
    await automationCall(`/automations/${oldMedia}`, {
      method: "PATCH",
      headers: { "if-match": oldMediaDefinition.version },
      body: { enabled: false },
    }),
  );

  memberContextReady = true;
  const memberRun = await createMemberRun(false);
  const proof = await runScheduled(automationCall, memberRun, {
    cadenceMs: 60_000,
    now: declined.finishedAtMs,
  }).catch((error: unknown) => {
    throw memberContextFailure ?? error;
  });
  assert.equal(memberContextDispatches, 2);
  rejectMemberContext = true;
  const { automation: beforeRetry } = await ok(await automationCall(`/automations/${memberRun}`));
  await ok(
    await automationCall(`/automations/${memberRun}`, {
      method: "PATCH",
      headers: { "if-match": beforeRetry.version },
      body: { enabled: false },
    }),
  );
  await runScheduled(automationCall, memberRun, {
    cadenceMs: 60_000,
    expectedError: "turn_failed",
    previousRunId: proof.id,
    now: proof.finishedAtMs,
  });
  assert.equal(memberContextDispatches, 3);
  assert.deepEqual(embeddedProviders.slice(beforeMemberRuns), ["github-copilot"]);

  await fixture.restart({ ownerCopilotAllChats: true });
  const scheduledRouteBatches = routeBatches.splice(0);
  for (const rule of ["worker-unavailable", "worker-scheduled-not-ready"]) {
    assert.equal(
      scheduledRouteBatches.reduce((sum, { counts }) => sum + (counts[rule] ?? 0), 0),
      1,
    );
  }
  const documentTurn = (
    text: string,
    attachments?: { name: string; mimeType: string; data: string }[],
  ) =>
    call(
      "admin",
      `/chats/${chat.id}/turns`,
      {
        method: "POST",
        body: {
          text,
          provider: "github-copilot",
          model: luna,
          account: "server",
          requestId: randomUUID(),
          attachments,
        },
      },
      `${f15Capabilities}, chat-attachments-v1`,
    );
  documentsReady = true;
  for (const response of [
    () =>
      documentTurn("", [
        {
          name: "proof.txt",
          mimeType: "text/plain",
          data: Buffer.from(documentText).toString("base64"),
        },
      ]),
    () => documentTurn("Check the saved report again."),
  ]) {
    const body = await (await response()).text();
    if (documentFailure) {
      throw documentFailure;
    }
    assert.match(body, /The worker read the saved document\./u);
    assert.match(body, /"type":"done"/u);
  }
  assert.equal(documentDispatches, 2);
  documentsReady = false;
  const beforeDocumentDecline = embeddedProviders.length;
  const declinedDocument = await documentTurn("Check the saved report using older media.");
  assert.match(await declinedDocument.text(), /"code":"provider_unavailable"/u);
  documentsReady = true;
  const oversizedDocument = await documentTurn("Keep this larger document on the embedded route.", [
    {
      name: "large.txt",
      mimeType: "text/plain",
      data: Buffer.alloc(12 * 1024 + 1, "x").toString("base64"),
    },
  ]);
  assert.match(await oversizedDocument.text(), /"code":"provider_unavailable"/u);
  assert.deepEqual(embeddedProviders.slice(beforeDocumentDecline), [
    "github-copilot",
    "github-copilot",
  ]);
  assert.equal(documentDispatches, 2);
  const imageTurn = (text: string, upload: boolean) =>
    call(
      "admin",
      `/chats/${secondChat.id}/turns`,
      {
        method: "POST",
        body: {
          text,
          provider: "github-copilot",
          model: luna,
          account: "server",
          requestId: randomUUID(),
          ...(upload && {
            attachments: [{ name: "proof.png", mimeType: "image/png", data: INLINE_PNG_BASE64 }],
          }),
        },
      },
      `${f15Capabilities}, chat-attachments-v1`,
    );
  const imageReply = await (await imageTurn("", true)).text();
  if (imageFailure) {
    throw imageFailure;
  }
  assert.match(imageReply, /The worker used the image\./u);
  assert.match(imageReply, /"type":"done"/u);
  for (const upload of [false, true]) {
    const imageHistory = await (await imageTurn("What was in the earlier image?", upload)).text();
    if (imageFailure) {
      throw imageFailure;
    }
    assert.match(imageHistory, /The worker used earlier images\./u);
    assert.match(imageHistory, /"type":"done"/u);
  }
  const { chat: savedImageChat } = await ok(
    await call(
      "admin",
      `/chats/${secondChat.id}`,
      undefined,
      `${f15Capabilities}, chat-attachments-v1`,
    ),
  );
  const savedImage = savedImageChat.messages.find(
    (message: { attachments?: unknown[] }) => message.attachments?.length,
  )?.attachments[0];
  assert.ok(savedImage);
  const imagePath = attachmentPath(savedImage);
  const storedPath = path.join(
    fixture.usersRoot.rootReal,
    authorizedUserFilesDirectory(owner.profileId),
    imagePath,
  );
  const sealed = await readFile(storedPath);
  const corrupt = Buffer.from(sealed);
  corrupt[corrupt.length - 1] = (corrupt.at(-1) ?? 0) ^ 1;
  await writeFile(storedPath, corrupt);
  const damagedImage = await (await imageTurn("What was in the damaged image?", false)).text();
  assert.match(damagedImage, /"code":"provider_unavailable"/u);
  const imageFiles = await createAuthorizedUserFiles({
    ...owner,
    usersRoot: fixture.usersRoot,
    maxBytes: null,
    encryption: fixture.encryption,
  });
  try {
    await imageFiles.removeFile(imagePath);
  } finally {
    imageFiles.dispose();
  }
  const missingImage = await (await imageTurn("What was in the missing image?", false)).text();
  assert.match(missingImage, /"code":"provider_unavailable"/u);
  assert.equal(imageHistoryDispatches, 2);
  assert.equal(imageDispatches, 1);

  longContextSurcharge = false;
  const extended = await call(
    "admin",
    `/chats/${extendedChatId}/turns`,
    {
      method: "POST",
      body: { ...ownerWideBody, text: extendedText, contextSize: 872_000 },
    },
    f15Capabilities,
  );
  assert.equal(extended.status, 200);
  const extendedEvents = (await extended.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(extendedEvents.at(-1)?.type, "done", JSON.stringify(extendedEvents));
  assert.ok(
    extendedEvents.some((event) => event.type === "delta" && event.text === "Extended reply."),
  );
  assert.deepEqual(
    extendedEvents.find((event) => event.type === "usage"),
    {
      type: "usage",
      contextTokens: 14_010,
      inputTokens: 14_010,
      outputTokens: 4,
      contextSize: 872_000,
    },
  );
  const { usage: extendedUsage } = await ok(
    await call("admin", `/chats/${extendedChatId}`, undefined, f15Capabilities),
  );
  assert.equal(extendedUsage?.contextSize, 872_000);
  const standard = await call(
    "admin",
    `/chats/${extendedChatId}/turns`,
    {
      method: "POST",
      body: { ...ownerWideBody, contextSize: 272_000 },
    },
    f15Capabilities,
  );
  assert.match(await standard.text(), /"code":"provider_unavailable"/u);
  assert.equal(extendedDispatches, 1);

  const { chat: mixedChat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const mixedTurn = () =>
    call(
      "admin",
      `/chats/${mixedChat.id}/turns`,
      {
        method: "POST",
        body: {
          ...ownerWideBody,
          text: "",
          requestId: randomUUID(),
          attachments: [
            { name: "proof.png", mimeType: "image/png", data: INLINE_PNG_BASE64 },
            {
              name: "proof.txt",
              mimeType: "text/plain",
              data: Buffer.from(documentText).toString("base64"),
            },
          ],
        },
      },
      `${f15Capabilities}, chat-attachments-v1`,
    );
  documentsReady = false;
  assert.match(await (await mixedTurn()).text(), /"code":"provider_unavailable"/u);
  assert.equal(imageDispatches, 1);
  documentsReady = true;
  const mixed = await mixedTurn();
  const mixedReply = await mixed.text();
  if (imageFailure || documentFailure) {
    throw imageFailure ?? documentFailure;
  }
  assert.equal(mixed.status, 200, mixedReply);
  assert.match(mixedReply, /The worker used the image and read the document\./u);
  assert.match(mixedReply, /"type":"done"/u);
  assert.equal(imageDispatches, 2);
  assert.equal(documentDispatches, 3);

  const extendedWithMedia = await call(
    "admin",
    `/chats/${mixedChat.id}/turns`,
    {
      method: "POST",
      body: { ...ownerWideBody, contextSize: 872_000 },
    },
    f15Capabilities,
  );
  assert.match(await extendedWithMedia.text(), /"code":"provider_unavailable"/u);
  const { chat: webChat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const webTurn = () =>
    call(
      "admin",
      `/chats/${webChat.id}/turns`,
      { method: "POST", body: { ...ownerWideBody, text: webPrompt } },
      f15Capabilities,
    );
  assert.match(await (await webTurn()).text(), /Older media keeps this reply\./u);
  assert.equal(browserSessions, 0);
  webReady = true;
  assert.match(await (await webTurn()).text(), /The fresh browser read the page\./u);
  assert.equal(browserSessions, 1);
  assert.equal(browserCloses, 1);
  fetchReady = true;
  assert.match(await (await webTurn()).text(), /The fresh browser read the page\./u);
  assert.equal(browserSessions, 2);
  assert.equal(browserCloses, 2);

  assert.equal(routeBatches.length, 0);
  await fixture.stop();
  const totals: Record<string, number> = {};
  for (const batch of routeBatches) {
    assert.deepEqual(Object.keys(batch).toSorted(), ["counts", "day"]);
    assert.match(batch.day, /^\d{4}-\d{2}-\d{2}$/u);
    for (const [rule, count] of Object.entries(batch.counts)) {
      totals[rule] = (totals[rule] ?? 0) + count;
    }
  }
  assert.deepEqual(totals, {
    sdk: 10,
    "worker-documents-not-ready": 2,
    "unsupported-attachment": 1,
    "saved-image-unavailable": 2,
    "unsupported-context": 1,
    "extended-context-attachments": 1,
  });
});
