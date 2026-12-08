import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CopilotRuntimeAuthError } from "../../extensions/github-copilot/runtime-auth-error.js";
import { ToolInputError } from "../../src/agents/tool-input-error.js";
import { appendTranscriptMessage } from "../../src/config/sessions/session-accessor.js";
import { closeSessionTranscriptReconcileWorkerPool } from "../../src/config/sessions/session-transcript-reconcile-pool.js";
import { authorizedUserFilesDirectory } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import type { Deferred } from "../../src/shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db-cache.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import * as chatStorage from "./chats.js";
import { ProtectedError } from "./errors.js";
import { readProtectedTurnToolEvidence } from "./feedback-store.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { MemberWorkerConnectionLost } from "./member-worker-contract.js";
import * as modelAccountStorage from "./model-accounts.js";
import * as models from "./models.js";
import {
  nativeSendErrorDiagnostic,
  retireIdleNativeChat,
  runNativeProtectedTurn,
} from "./native-protected-turn.js";
import { protectedMaxFileBytes } from "./settings.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import type { ProtectedTurns } from "./turns.js";

const modelId = "gpt-6-luna";
const secondModelId = "gpt-6-sol";
const contextSizes = {
  options: [32_000, 128_000] satisfies [number, number],
  default: 32_000,
  longContextSurcharge: true,
};

test("native send diagnostics retain useful metadata without copying input or stack paths", () => {
  const message = "Private prompt text.\n    at spoof (/tmp/dist/http.js:17:42)";
  const failure = Object.assign(new TypeError(message), {
    statusCode: 502,
    stack: [
      `TypeError: ${message}`,
      "    at privateTool (/Users/private/grogu/protected/native-protected-turn.ts:380:12)",
      "    at privateFile (/Users/private/private-file.js:1:2)",
    ].join("\n"),
  });
  assert.equal(
    nativeSendErrorDiagnostic(failure, "tool", "travel_awards"),
    "Native send: TypeError: HTTP 502: event=tool: tool=travel_awards: " +
      "stack=native-protected-turn.ts:380:12: Exception message withheld.",
  );
  Object.defineProperty(failure, "stack", {
    get: () => {
      throw new Error("Stack unavailable.");
    },
  });
  assert.equal(
    nativeSendErrorDiagnostic(failure, "tool", "travel_awards"),
    "Native send: TypeError: HTTP 502: event=tool: tool=travel_awards: Exception message withheld.",
  );
});

test("native send diagnostics include only fixed trusted sessions_send input errors", () => {
  const known = new ToolInputError("sessionKey required");
  assert.equal(
    nativeSendErrorDiagnostic(known, "tool", "sessions_send"),
    "Native send: ToolInputError: HTTP 400: event=tool: tool=sessions_send: sessionKey required",
  );
  assert.match(
    nativeSendErrorDiagnostic(new ToolInputError("Private argument"), "tool", "sessions_send"),
    /: Exception message withheld\.$/u,
  );
  assert.match(
    nativeSendErrorDiagnostic(
      Object.assign(new Error(known.message), { status: 400 }),
      "tool",
      "sessions_send",
    ),
    /: Exception message withheld\.$/u,
  );
});

// Server accounts are prepared with the turn's authority; their liveness checks must outlive
// the HTTP request that admitted the turn.
async function serverAccountFixture(
  t: TestContext,
  turns: Pick<
    ProtectedTurns,
    "run" | "requestNativeChatWarm" | "canPrimeNativeChatWarm" | "retireIdleNativeChat"
  >,
) {
  t.mock.method(globalThis, "fetch", () => assert.fail("This fixture never calls a provider."));
  const account = { revoked: false, token: "gho_synthetic", revision: 0 };
  let catalogReads = 0;
  let catalogWarm: () => Promise<void> = async () => {};
  let beforeCatalogRead: (() => Promise<void>) | undefined;
  let afterCatalogWarm: (() => void) | undefined;
  t.mock.module(new URL("./model-accounts.ts", import.meta.url).href, {
    namedExports: {
      ...modelAccountStorage,
      createProtectedModelAccounts(
        ...args: Parameters<typeof modelAccountStorage.createProtectedModelAccounts>
      ) {
        const accounts = modelAccountStorage.createProtectedModelAccounts(...args);
        return {
          ...accounts,
          async prepare(authority: Parameters<typeof accounts.prepare>[0]) {
            await authority.revalidate();
            const { token, revision } = account;
            const assertCurrent = () => {
              authority.assertCurrent();
              if (account.revoked || account.token !== token || account.revision !== revision) {
                throw new ProtectedError(
                  401,
                  "model_account_reconnect_required",
                  "Your server account permission changed.",
                );
              }
            };
            const revalidate = async () => {
              await authority.revalidate();
              assertCurrent();
            };
            assertCurrent();
            return {
              requestProfileId: authority.profileId,
              authProfileId: "synthetic-server-account",
              grant: undefined,
              credential: { accessToken: token },
              assertCurrent,
              revalidateOwnSelection: revalidate,
              revalidate,
              async invalidate() {},
            };
          },
        };
      },
    },
  });
  t.mock.module(new URL("./models.ts", import.meta.url).href, {
    namedExports: {
      ...models,
      createProtectedCopilotModelLookup() {
        const lookup = models.createProtectedCopilotModelLookup(async () => ({
          CopilotRuntimeAuthError,
          resolveCopilotRuntimeAuth: async ({ githubToken }) => ({
            apiKey: githubToken,
            baseUrl: "https://api.individual.githubcopilot.com",
            source: "synthetic",
          }),
          async fetchCopilotModelCatalog() {
            catalogReads++;
            await beforeCatalogRead?.();
            return [modelId, secondModelId].map((id) => ({
              id,
              name: id,
              api: "openai-responses",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_000,
              maxTokens: 1024,
            }));
          },
          isCopilotCatalogModelVisible: () => true,
          getCopilotCatalogVendor: () => undefined,
          getCopilotCatalogContextSizes: () => contextSizes,
        }));
        const warm = lookup.warm;
        return Object.assign(lookup, {
          async warm(...args: Parameters<typeof warm>) {
            await Promise.all([warm(...args), catalogWarm()]);
            afterCatalogWarm?.();
          },
        });
      },
    },
  });
  const { createProtectedHttp } = await import("./http.js");
  const stateDir = path.resolve(".artifacts", `server-account-lifetime-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const scope = await useTestStorageKey(t, stateDir);
  scope.defer(() => rm(stateDir, { recursive: true, force: true }));
  scope.defer(async () => {
    await closeSessionTranscriptReconcileWorkerPool();
    await closeOpenClawAgentDatabasesAsync(stateDir);
    await closeOpenClawStateDatabaseAsync();
  });
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://server-account-lifetime.example";
  await migrateProtectedSubjects(stateDir, { issuer: origin, subjects: ["owner"] });
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: origin,
    ownerSubject: "owner",
    directory: { issuer: origin, allowedSubjects: ["owner"] },
    stateDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 8,
    maxFileBytes: protectedMaxFileBytes,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    verifyIdentity: async () => ({
      issuer: origin,
      subject: "owner",
      kind: "human",
      sessionId: "synthetic-owner",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    turns: {
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          thinking: { levels: ["medium"], default: "medium" },
        },
        { provider: "github-copilot", id: modelId, label: modelId },
      ],
      ...turns,
      async steer() {
        assert.fail("No steering in this fixture.");
      },
    },
  });
  scope.defer(() => app.shutdown());
  const call = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("content-type", "application/json");
    if (!headers.has("x-alcove-capabilities")) {
      headers.set(
        "x-alcove-capabilities",
        "first-turn-v1, model-accounts-server-v1, model-context-v1, model-defaults-v1, chat-warm-v1, automation-runs-v1, automation-results-v1, automations-context-v1, automation-conversations-v1",
      );
    }
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const me = await call("/me");
  assert.equal(me.status, 200);
  const { user, capabilities } = await me.json();
  const memberRequest = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("x-grogu-profile", user.id);
    return call(route, { ...init, headers });
  };
  const firstTurn = (
    text: string,
    signal?: AbortSignal,
    requestId = randomUUID(),
    provider: "github-copilot" | "sparky" = "github-copilot",
  ) => {
    return {
      id: chatStorage.firstTurnChatId(authorizedUserFilesDirectory(user.id), requestId),
      response: call("/first-turns", {
        method: "POST",
        headers: { "x-grogu-profile": user.id },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          requestId,
          provider,
          ...(provider === "github-copilot" && { model: modelId, account: "server" }),
          text,
        }),
      }),
    };
  };
  const readChat = async (id: string) => {
    const response = await call(`/chats/${id}`, { headers: { "x-grogu-profile": user.id } });
    assert.equal(response.status, 200, response.ok ? "" : await response.text());
    return (await response.json()).chat as {
      title: string;
      version: string;
      messages: { role: string; text: string }[];
    };
  };
  return {
    stateDir,
    account,
    catalogReads: () => catalogReads,
    onCatalogWarm: (warm: () => Promise<void>) => {
      catalogWarm = warm;
    },
    holdCatalogWarm: (beforeRead: () => Promise<void>, afterWarm: () => void) => {
      beforeCatalogRead = beforeRead;
      afterCatalogWarm = afterWarm;
      return () => {
        beforeCatalogRead = undefined;
        afterCatalogWarm = undefined;
      };
    },
    capabilities,
    memberRequest,
    firstTurn,
    readChat,
    startAutomations: () => app.startAutomations(() => {}),
  };
}

void test("server-account first turns preserve warm routing and account lifetime", async (t) => {
  type Gate = {
    started: Deferred<void>;
    release: Deferred<void>;
    outcome: Deferred<string>;
  };
  const gates = new Map<string, Gate>();
  type Warm = Parameters<NonNullable<ProtectedTurns["requestNativeChatWarm"]>>;
  const warmups: Warm[] = [];
  let nativeDraftProof = true;
  const warmStarted = createDeferred<void>();
  const firstPromptReady = createDeferred<void>();
  const finishWarmPreparation = createDeferred<void>();
  let heldWarmWorkspace: string | undefined;
  let coldOpens = 0;
  let ready = createDeferred<void>();
  const claims: string[] = [];
  const automationToolAccess = {
    member: createDeferred<boolean>(),
    isolated: createDeferred<boolean>(),
  };
  const starts = new Map<string, string | undefined>();
  const warmModels = new Map<string, string>();
  const sends: string[] = [];
  let lastPrompt: string | undefined;
  let lastEffort: string | undefined;
  let lastModel: string | undefined;
  let lastContextTier: string | undefined;
  let rejectCopilotAuth = false;
  let nativeSendFailure: Error | undefined;
  let failAfterNativeOutput = false;
  const nativePartialOutput = new Set<string>();
  let guestSdkFailure: string | undefined;
  const parked = new Set<string>();
  const closeDisconnected = new MemberWorkerConnectionLost("Resident close disconnected.");
  let disconnectCloseFor: string | undefined;
  let evictResident = false;
  let warmWorkspace: string | undefined;
  let holdWarm = true;
  const warmErrors: unknown[] = [];
  const brokerOptions: Parameters<typeof createProtectedScriptBroker>[0] = {
    enabled: true,
    onCleanupError(error) {
      assert.ok(error instanceof MemberWorkerConnectionLost, String(error));
      warmErrors.push(error);
    },
    control: {
      async exchange(request, assertCurrent, signal, onDispatch, lease) {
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
            return { ...base, ready: true };
          case "readiness.native":
            return {
              ...base,
              ready: true,
              sdkCache: true,
              memoryAdmission: true,
              warmAdmission: true,
              residentAdmission: true,
              contextTiers: true,
            };
          case "workspace.open":
            if (request.priority === "warm") {
              warmWorkspace = request.workspaceId;
            } else {
              coldOpens++;
            }
            return { ...base, opened: true };
          case "workspace.close":
            if (request.workspaceId === disconnectCloseFor) {
              disconnectCloseFor = undefined;
              throw closeDisconnected;
            }
            parked.delete(request.workspaceId);
            return { ...base, closing: true, settled: true };
          case "native.start":
            assert.equal(request.traceSdk, undefined);
            starts.set(request.workspaceId, request.sdkCache);
            return { ...base, accepted: true };
          case "native.claim": {
            const resident = parked.delete(request.workspaceId);
            assert.ok(resident || request.workspaceId === warmWorkspace);
            claims.push(request.workspaceId);
            return { ...base, claimed: !(resident && evictResident) };
          }
          case "native.exchange": {
            const frame = request.frame;
            if (frame === null && nativePartialOutput.delete(request.jobId) && nativeSendFailure) {
              throw nativeSendFailure;
            }
            if (frame?.type === "open") {
              if (holdWarm && lease?.background && frame.prepareSdk === true) {
                heldWarmWorkspace = request.workspaceId;
                warmStarted.resolve();
                await finishWarmPreparation.promise;
                assert.equal(
                  signal?.aborted,
                  false,
                  "Send must not abort a dispatched warm exchange.",
                );
              }
              if (frame.prepareSdk === true) {
                warmModels.set(request.workspaceId, frame.model);
                if (request.workspaceId !== heldWarmWorkspace) {
                  ready.resolve();
                }
              }
              return {
                ...base,
                admitted: true,
                frame: {
                  type: "ready",
                  contextTiers: true,
                  ...(frame.prepareSdk && { prepareSdk: true }),
                  ...(!frame.prepareSdk && {
                    launchTiming: {
                      prepareMs: 11,
                      containerCreateMs: 17,
                      containerPidMs: 43,
                      peerAdmissionMs: 7,
                    },
                    openTiming: {
                      runtimeStartMs: 28,
                      runtimeWaitMs: 12,
                      sessionMs: 31,
                      guestOpenMs: 47,
                    },
                  }),
                  ...(starts.get(request.workspaceId) && { retainedState: true }),
                },
              };
            }
            if (frame?.type === "turn") {
              sends.push(request.workspaceId);
              lastPrompt = frame.prompt;
              lastEffort = frame.reasoningEffort;
              lastModel = frame.model;
              lastContextTier = frame.contextTier;
              if (nativeSendFailure) {
                if (failAfterNativeOutput) {
                  nativePartialOutput.add(request.jobId);
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "delta", turnId: frame.turnId, text: "Partial fixture output." },
                  };
                }
                throw nativeSendFailure;
              }
              return {
                ...base,
                admitted: true,
                frame: rejectCopilotAuth
                  ? {
                      type: "requestFailed",
                      turnId: frame.turnId,
                      reason: "auth",
                      status: 401,
                      replaySafe: false,
                    }
                  : guestSdkFailure
                    ? {
                        type: "requestFailed",
                        turnId: frame.turnId,
                        reason: "sdk_error",
                        status: null,
                        replaySafe: false,
                        diagnostic: {
                          name: "TypeError",
                          message: guestSdkFailure,
                          code: "ERR_INVALID_STATE",
                        },
                      }
                    : { type: "complete", turnId: frame.turnId, text: "Exact local reply." },
              };
            }
            if (frame?.type === "park") {
              assert.equal(frame.resident, true);
              parked.add(request.workspaceId);
              return { ...base, admitted: true, frame: { type: "parked", turnId: frame.turnId } };
            }
            return { ...base, admitted: true, frame: null };
          }
          default:
            assert.fail(`Unexpected worker operation: ${request.op}`);
        }
      },
    },
  };
  let broker = createProtectedScriptBroker(brokerOptions);
  t.after(() => {
    finishWarmPreparation.resolve();
    return broker.shutdown();
  });
  const fixture = await serverAccountFixture(t, {
    retireIdleNativeChat: (profileId, chatId) => retireIdleNativeChat(broker, profileId, chatId),
    canPrimeNativeChatWarm: (memberId) => nativeDraftProof && broker.canPrimeHot(memberId),
    requestNativeChatWarm: (...args) => {
      if (nativeDraftProof) {
        const [
          invocation,
          binding,
          model,
          github,
          traceSdk,
          provider,
          journal,
          prime,
          startupBinding,
        ] = args;
        assert.equal(provider, "github-copilot");
        broker.requestHot(
          invocation,
          binding,
          model,
          github,
          traceSdk,
          undefined,
          journal,
          prime,
          startupBinding,
        );
      } else {
        warmups.push(args);
      }
    },
    async run(turn) {
      if (turn.automationContextAccess) {
        assert.equal(turn.input.provider, "sparky");
        const hasGithubTools = Boolean(await turn.prepareNativeGithubTools?.());
        await turn.saveUserMessage();
        await appendTranscriptMessage(
          {
            ...turn.target,
            sessionId: turn.target.nativeSessionId,
            env: { OPENCLAW_STATE_DIR: fixture.stateDir },
          },
          {
            message: {
              role: "assistant",
              content: "Automation replay complete.",
              stopReason: "stop",
              timestamp: Date.now(),
            },
          },
        );
        automationToolAccess[turn.automationContextAccess].resolve(hasGithubTools);
        return;
      }
      if (nativeDraftProof) {
        assert.ok(turn.nativeHistory);
        return await runNativeProtectedTurn({
          turn: {
            ...turn,
            markStep(step) {
              turn.markStep(step);
              if (holdWarm && step === "nativePromptReady") {
                firstPromptReady.resolve();
              }
            },
          },
          scriptBroker: broker,
          history: turn.nativeHistory,
          tools: [],
          systemPrompt: "Return only the exact local reply.",
          resolveSparkyKey: async () => assert.fail("Luna must not read a Sparky key."),
        });
      }
      if (turn.input.text === "while away") {
        assert.equal(turn.target.nativeSessionId, warmups[0]?.[0].sessionId);
        assert.equal(turn.nativeHotBinding, warmups[0]?.[1]);
      }
      if (turn.input.provider === "sparky") {
        assert.equal(turn.input.credential, undefined, "Tool auth is not an inference credential");
        const tools = await turn.prepareNativeGithubTools?.();
        assert.deepEqual(tools?.github, warmups[1]?.[3]);
        assert.ok(tools);
        tools.assertCurrent();
      }
      await turn.saveUserMessage();
      const gate = gates.get(turn.input.text);
      const answer = () =>
        appendTranscriptMessage(
          {
            ...turn.target,
            sessionId: turn.target.nativeSessionId,
            env: { OPENCLAW_STATE_DIR: fixture.stateDir },
          },
          {
            message: {
              role: "assistant",
              content: `Answer to ${turn.input.text}`,
              stopReason: "stop",
              timestamp: Date.now(),
            },
          },
        );
      assert.ok(gate);
      gate.started.resolve();
      await gate.release.promise;
      try {
        turn.assertCurrent();
        await turn.revalidate();
        await answer();
        gate.outcome.resolve("saved");
      } catch (error) {
        gate.outcome.resolve(error instanceof ProtectedError ? error.code : String(error));
        throw error;
      }
    },
  });
  await t.test(
    "a first turn claims pending preparation and keeps the saved chat resident",
    async () => {
      assert.equal(fixture.capabilities.chatWarm, true);
      for (const run of ["pending", "ready"]) {
        const draftRequestId = randomUUID();
        holdWarm = run === "pending";
        if (holdWarm) {
          const warm = await fixture.memberRequest("/chat-warm", {
            method: "POST",
            body: JSON.stringify({ draftRequestId, provider: "github-copilot", model: modelId }),
          });
          assert.equal(warm.status, 204);
        }
        assert.equal((await fixture.memberRequest(`/first-turns/${draftRequestId}`)).status, 404);
        await withinTest(
          holdWarm ? warmStarted.promise : ready.promise,
          AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]),
        );
        await setImmediate();
        const offeredWorkspace = warmWorkspace;
        const firstModel = run === "ready" ? secondModelId : modelId;
        const sendsBefore = sends.length;
        const coldOpensBefore = coldOpens;
        const responsePromise = fixture.memberRequest("/first-turns", {
          method: "POST",
          body: JSON.stringify({
            requestId: draftRequestId,
            provider: "github-copilot",
            model: firstModel,
            account: "server",
            thinking: "medium",
            ...(run === "ready" && { contextSize: contextSizes.default }),
            text: `Local warm first turn (${run}).`,
          }),
        });
        if (holdWarm) {
          try {
            await withinTest(firstPromptReady.promise, t.signal);
            assert.equal(sends.length, sendsBefore);
          } finally {
            holdWarm = false;
            finishWarmPreparation.resolve();
          }
        }
        const response = await responsePromise;
        const stream = await response.text();
        assert.equal(response.status, 200, stream);
        assert.match(stream, /"type":"done"/u);
        assert.doesNotMatch(stream, /"type":"error"/u);
        assert.match(stream, /Exact local reply\./u);
        assert.equal(sends.length, sendsBefore + 1, "Send must not replay the prompt.");
        assert.ok(offeredWorkspace);
        assert.equal(claims.at(-1), offeredWorkspace);
        assert.equal(sends.at(-1), offeredWorkspace, `Expected ${run} lease routing`);
        assert.equal(coldOpens, coldOpensBefore);
        assert.equal(
          starts.get(sends.at(-1)!),
          undefined,
          "A first turn must use the ordinary SDK configuration.",
        );
        const chatId = /"chatId":"([^"]+)"/u.exec(stream)?.[1];
        assert.ok(chatId);
        const saved = await fixture.readChat(chatId);
        assert.deepEqual(
          saved.messages.map(({ role, text }) => [role, text]),
          [
            ["user", `Local warm first turn (${run}).`],
            ["assistant", "Exact local reply."],
          ],
        );
        const workspace = sends.at(-1);
        if (run === "ready") {
          assert.equal(warmModels.get(offeredWorkspace), modelId);
          assert.equal(lastModel, secondModelId);
          assert.equal(lastContextTier, "default");
        }
        const followUp = await fixture.memberRequest(`/chats/${chatId}/turns`, {
          method: "POST",
          body: JSON.stringify({
            provider: "github-copilot",
            model: firstModel,
            account: "server",
            thinking: run === "ready" ? "low" : "medium",
            ...(run === "ready" && { contextSize: contextSizes.default }),
            text: "Continue the saved chat.",
          }),
        });
        const followUpStream = await followUp.text();
        assert.equal(followUp.status, 200, followUpStream);
        assert.match(followUpStream, /"type":"done"/u);
        assert.doesNotMatch(followUpStream, /"type":"error"/u);
        assert.equal(sends.at(-1), workspace, "The next Send must use the first turn's workspace.");
        assert.equal(claims.at(-1), workspace);
        assert.equal(lastEffort, run === "ready" ? "low" : "medium");
        assert.equal(lastPrompt, "Continue the saved chat.");
        assert.deepEqual(
          (await fixture.readChat(chatId)).messages.map(({ role, text }) => [role, text]),
          [
            ["user", `Local warm first turn (${run}).`],
            ["assistant", "Exact local reply."],
            ["user", "Continue the saved chat."],
            ["assistant", "Exact local reply."],
          ],
        );
        if (run === "ready") {
          const changedSettings = [
            {
              contextSize: contextSizes.default,
              tier: "default",
              text: "Continue on another model.",
            },
            {
              contextSize: contextSizes.options[1],
              tier: "long_context",
              text: "Use the larger context.",
            },
          ] as const;
          const reusedSettings: Record<string, boolean> = {};
          for (const { contextSize, tier, text } of changedSettings) {
            const beforeChange = sends.at(-1);
            assert.equal((await fixture.memberRequest(`/chats/${chatId}`)).status, 200);
            const changed = await fixture.memberRequest(`/chats/${chatId}/turns`, {
              method: "POST",
              body: JSON.stringify({
                provider: "github-copilot",
                model: modelId,
                account: "server",
                thinking: "low",
                contextSize,
                text,
              }),
            });
            const changedStream = await changed.text();
            assert.equal(changed.status, 200, changedStream);
            assert.match(changedStream, /"type":"done"/u);
            assert.doesNotMatch(changedStream, /"type":"error"/u);
            assert.equal(lastModel, modelId);
            assert.equal(lastContextTier, tier);
            reusedSettings[text] =
              sends.at(-1) === beforeChange &&
              claims.at(-1) === beforeChange &&
              Object.is(lastPrompt, text);
          }
          assert.deepEqual(reusedSettings, {
            "Continue on another model.": true,
            "Use the larger context.": true,
          });
          const refilledWorkspace = warmWorkspace;
          assert.ok(refilledWorkspace && refilledWorkspace !== workspace);
          evictResident = true;
          const returning = await fixture.memberRequest(`/chats/${chatId}/turns`, {
            method: "POST",
            body: JSON.stringify({
              provider: "github-copilot",
              model: modelId,
              account: "server",
              thinking: "medium",
              text: "Return after resident eviction.",
            }),
          });
          const returningStream = await returning.text();
          assert.equal(returning.status, 200, returningStream);
          assert.match(returningStream, /"type":"done"/u);
          assert.doesNotMatch(returningStream, /"type":"error"/u);
          assert.equal(sends.at(-1), refilledWorkspace);
          assert.deepEqual(claims.slice(-2), [workspace, refilledWorkspace]);
          assert.deepEqual(JSON.parse(lastPrompt!.split("\n").at(-1)!), [
            { role: "user", text: "Local warm first turn (ready)." },
            { role: "assistant", text: "Exact local reply." },
            { role: "user", text: "Continue the saved chat." },
            { role: "assistant", text: "Exact local reply." },
            ...changedSettings.flatMap(({ text }) => [
              { role: "user", text },
              { role: "assistant", text: "Exact local reply." },
            ]),
            { role: "user", text: "Return after resident eviction." },
          ]);
          assert.ok(
            parked.has(refilledWorkspace),
            "The settled chat must own a resident workspace.",
          );
          const stale = await fixture.memberRequest(`/chats/${chatId}`, {
            method: "DELETE",
            headers: { "if-match": "1" },
          });
          assert.equal(stale.status, 409);
          assert.ok(
            parked.has(refilledWorkspace),
            "A rejected delete must not retire the resident.",
          );
          const { version } = await fixture.readChat(chatId);
          disconnectCloseFor = refilledWorkspace;
          const deleted = await fixture.memberRequest(`/chats/${chatId}`, {
            method: "DELETE",
            headers: { "if-match": version },
          });
          assert.equal(deleted.status, 204, deleted.ok ? "" : await deleted.text());
          assert.equal((await fixture.memberRequest(`/chats/${chatId}`)).status, 404);
          assert.equal(
            parked.has(refilledWorkspace),
            false,
            "Delete must release resident capacity.",
          );
        }
      }
      assert.equal(sends.length, 7);
      assert.deepEqual(warmErrors, [closeDisconnected]);
    },
  );
  await t.test(
    "opening a persisted chat prepares the spare that ordinary Send claims",
    async (subtest) => {
      await broker.shutdown();
      broker = createProtectedScriptBroker(brokerOptions);
      evictResident = false;
      warmWorkspace = undefined;
      ready = createDeferred<void>();
      const defaults = await fixture.memberRequest("/account/model-defaults", {
        method: "PUT",
        body: JSON.stringify({ chat: { provider: "github-copilot", id: modelId } }),
      });
      assert.equal(defaults.status, 200, await defaults.text());
      const created = await fixture.memberRequest("/chats", {
        method: "POST",
        body: JSON.stringify({ title: "Persisted cold chat" }),
      });
      assert.equal(created.status, 200, created.ok ? "" : await created.text());
      const { chat } = await created.json();
      assert.equal(warmWorkspace, undefined);
      const headers = { "x-alcove-capabilities": "model-accounts-server-v1" };
      const opened = await fixture.memberRequest(`/chats/${chat.id}`, { headers });
      assert.equal(opened.status, 200, await opened.text());
      await withinTest(ready.promise, AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]));
      await setImmediate();
      const offeredWorkspace = warmWorkspace;
      assert.ok(offeredWorkspace);
      assert.equal(warmModels.get(offeredWorkspace), modelId);
      const sent = await fixture.memberRequest(`/chats/${chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          provider: "github-copilot",
          model: secondModelId,
          account: "server",
          thinking: "medium",
          text: "Reply with only the exact local reply.",
        }),
      });
      const stream = await sent.text();
      assert.equal(sent.status, 200, stream);
      assert.doesNotMatch(stream, /"type":"error"/u);
      assert.match(stream, /"type":"done"/u);
      assert.equal(claims.at(-1), offeredWorkspace);
      assert.equal(sends.at(-1), offeredWorkspace);
      assert.equal(lastModel, secondModelId);
      const readsBeforeDenial = fixture.catalogReads();
      const sendAgain = (text: string, requestId?: string) =>
        fixture.memberRequest(`/chats/${chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            provider: "github-copilot",
            model: secondModelId,
            account: "server",
            text,
            requestId,
          }),
        });
      rejectCopilotAuth = true;
      try {
        assert.match(await (await sendAgain("Synthetic auth denial.")).text(), /"type":"error"/u);
      } finally {
        rejectCopilotAuth = false;
      }
      assert.equal(fixture.catalogReads(), readsBeforeDenial);
      const retried = await (await sendAgain("Retry after auth denial.")).text();
      assert.match(retried, /"type":"done"/u);
      assert.equal(fixture.catalogReads(), readsBeforeDenial + 1);

      const records: string[] = [];
      const observe = console.info;
      subtest.mock.method(console, "info", (tag: unknown, payload: unknown, ...rest: unknown[]) => {
        if (tag === "[protected-turn-timing]" && typeof payload === "string") {
          records.push(payload);
        } else {
          observe(tag, payload, ...rest);
        }
      });
      const hostFailure = Object.assign(new TypeError("Private synthetic input."), {
        code: "ERR_INVALID_STATE",
        stack:
          "TypeError: Private synthetic input.\n    at send (/test/native-protected-turn.ts:380:12)",
      });
      for (const reason of ["sdk_error", "stream_error"]) {
        const requestId = randomUUID();
        nativeSendFailure = hostFailure;
        failAfterNativeOutput = reason === "stream_error";
        try {
          const failedStream = await (await sendAgain("Synthetic SDK failure.", requestId)).text();
          assert.match(failedStream, new RegExp(`"reason":"${reason}"`, "u"));
        } finally {
          nativeSendFailure = undefined;
          failAfterNativeOutput = false;
        }
        const retained = records.find((record) => JSON.parse(record).requestId === requestId);
        assert.ok(retained);
        assert.doesNotMatch(retained, /Private synthetic input|\/test\//u);
        assert.deepEqual(JSON.parse(retained).sdkFailure, {
          provider: "github-copilot",
          model: secondModelId,
          code: "ERR_INVALID_STATE",
          errorClass: "TypeError",
          frames: ["native-protected-turn.ts:380:12"],
          message: "Exception message withheld.",
        });
        const evidence = await readProtectedTurnToolEvidence(
          fixture.stateDir,
          JSON.parse(retained).evidenceRunId ?? requestId,
        );
        assert.equal(evidence?.sdkErrorDiagnostic, undefined);
      }
      const guestRequestId = randomUUID();
      guestSdkFailure = `Private guest SDK input. Authorization: Bearer synthetic-secret-bearer\n${"é".repeat(200)}`;
      try {
        const guestStream = await (
          await sendAgain("Synthetic guest SDK failure.", guestRequestId)
        ).text();
        assert.match(guestStream, /"reason":"sdk_error"/u);
        assert.doesNotMatch(guestStream, /Private guest SDK input|synthetic-secret-bearer/u);
      } finally {
        guestSdkFailure = undefined;
      }
      const guestRetained = records.find(
        (record) => JSON.parse(record).requestId === guestRequestId,
      );
      assert.ok(guestRetained);
      assert.doesNotMatch(guestRetained, /Private guest SDK input/u);
      assert.deepEqual(JSON.parse(guestRetained).sdkFailure, {
        provider: "github-copilot",
        model: secondModelId,
        code: "ERR_INVALID_STATE",
        errorClass: "TypeError",
        frames: [],
        message: "Exception message withheld.",
      });
      const guestEvidence = await readProtectedTurnToolEvidence(
        fixture.stateDir,
        JSON.parse(guestRetained).evidenceRunId ?? guestRequestId,
      );
      const saved = guestEvidence?.sdkErrorDiagnostic;
      assert.ok(saved?.startsWith("native-sdk:"));
      assert.doesNotMatch(saved, /synthetic-secret-bearer/u);
      const { phase, code, message } = JSON.parse(saved.slice("native-sdk:".length));
      assert.equal(phase, "sdk_session");
      assert.equal(code, "ERR_INVALID_STATE");
      assert.match(message, /^Private guest SDK input\./u);
      assert.ok(Buffer.byteLength(message) <= 300);
      assert.doesNotMatch(message, /\uFFFD/u);
      const toolRequestId = randomUUID();
      guestSdkFailure = "Invalid tool arguments for field 'path': synthetic private argument";
      try {
        const toolStream = await (await sendAgain("Synthetic tool error.", toolRequestId)).text();
        assert.doesNotMatch(toolStream, /synthetic private argument/u);
      } finally {
        guestSdkFailure = undefined;
      }
      const toolTiming = records.find((record) => JSON.parse(record).requestId === toolRequestId);
      assert.ok(toolTiming);
      const toolFailureEvidence = await readProtectedTurnToolEvidence(
        fixture.stateDir,
        JSON.parse(toolTiming).evidenceRunId ?? toolRequestId,
      );
      assert.match(
        toolFailureEvidence?.sdkErrorDiagnostic ?? "",
        /Tool-related SDK message withheld/u,
      );
      assert.doesNotMatch(
        toolFailureEvidence?.sdkErrorDiagnostic ?? "",
        /synthetic private argument/u,
      );
    },
  );
  await t.test("startup prepares the catalog and spare before a saved chat opens", async () => {
    await broker.shutdown();
    broker = createProtectedScriptBroker(brokerOptions);
    warmWorkspace = undefined;
    ready = createDeferred<void>();
    const catalogStarted = createDeferred<void>();
    const releaseCatalog = createDeferred<void>();
    const catalogSettled = createDeferred<void>();
    const resetCatalog = fixture.holdCatalogWarm(() => {
      catalogStarted.resolve();
      return releaseCatalog.promise;
    }, catalogSettled.resolve);
    const reads = fixture.catalogReads();
    const token = fixture.account.token;
    fixture.account.token = "gho_replacement";
    try {
      const startup = fixture.startAutomations();
      await withinTest(catalogStarted.promise, t.signal);
      // Scheduler startup must resolve even when the public provider is stalled.
      await withinTest(startup, AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]));
      assert.equal(fixture.catalogReads(), reads + 1);
      releaseCatalog.resolve();
      await withinTest(catalogSettled.promise, t.signal);
      await withinTest(ready.promise, t.signal);
      for (const resaved of [false, true]) {
        const offered: string | undefined = warmWorkspace;
        assert.ok(offered);
        const created = await fixture.memberRequest("/chats", {
          method: "POST",
          body: JSON.stringify({ title: "After listener startup" }),
        });
        assert.equal(created.status, 200, created.ok ? "" : await created.text());
        const { chat } = await created.json();
        await fixture.readChat(chat.id);
        if (resaved) {
          fixture.account.revision++;
        }
        ready = createDeferred<void>();
        const focused = await fixture.memberRequest("/chat-warm", {
          method: "POST",
          body: JSON.stringify({
            chatId: chat.id,
            provider: "github-copilot",
            model: secondModelId,
          }),
        });
        assert.equal(focused.status, 204);
        const sent = await fixture.memberRequest(`/chats/${chat.id}/turns`, {
          method: "POST",
          body: JSON.stringify({
            provider: "github-copilot",
            model: secondModelId,
            account: "server",
            text: "Send after focusing the composer.",
          }),
        });
        const stream = await sent.text();
        assert.equal(sent.status, 200, stream);
        assert.match(stream, /"type":"done"/u);
        assert.doesNotMatch(stream, /"type":"error"/u);
        if (resaved) {
          assert.notEqual(sends.at(-1), offered, "Send must not claim a stale account lease.");
        } else {
          assert.equal(sends.at(-1), offered);
          await withinTest(ready.promise, t.signal);
        }
      }
      assert.equal(fixture.catalogReads(), reads + 1, "Send must reuse the confirmed replacement.");
    } finally {
      releaseCatalog.resolve();
      resetCatalog();
      await broker.shutdown();
      fixture.account.token = token;
    }
  });
  nativeDraftProof = false;

  // The client goes away after the provider request starts; the admitted run still settles.
  const disconnect = async (
    text: string,
    beforeRelease = () => {},
    requestId?: ReturnType<typeof randomUUID>,
    provider?: "github-copilot" | "sparky",
  ) => {
    const gate: Gate = {
      started: createDeferred<void>(),
      release: createDeferred<void>(),
      outcome: createDeferred<string>(),
    };
    gates.set(text, gate);
    t.after(() => gate.release.resolve());
    const client = new AbortController();
    const turn = fixture.firstTurn(text, client.signal, requestId, provider);
    const response = await turn.response;
    assert.equal(response.status, 200, response.ok ? "" : await response.text());
    await withinTest(gate.started.promise, t.signal);
    client.abort();
    await response.body?.cancel().catch(() => {});
    beforeRelease();
    gate.release.resolve();
    return { id: turn.id, outcome: await withinTest(gate.outcome.promise, t.signal) };
  };

  await t.test(
    "a composer warm-up is not a chat, and the real Send outlives its client",
    async () => {
      assert.equal(fixture.capabilities.chatWarm, true);
      const draftRequestId = randomUUID();
      const catalog = createDeferred<void>();
      let catalogStarted = false;
      fixture.onCatalogWarm(() => {
        catalogStarted = true;
        return catalog.promise;
      });
      try {
        const warm = await withinTest(
          fixture.memberRequest("/chat-warm", {
            method: "POST",
            body: JSON.stringify({ draftRequestId, provider: "github-copilot", model: modelId }),
          }),
          t.signal,
        );
        assert.equal(warm.status, 204);
        assert.equal(catalogStarted, true);
      } finally {
        catalog.resolve();
        fixture.onCatalogWarm(async () => {});
      }
      assert.equal(warmups.length, 1);
      assert.equal(warmups[0]?.[2], modelId);
      assert.equal((await fixture.memberRequest(`/first-turns/${draftRequestId}`)).status, 404);
      const away = await disconnect("while away", undefined, draftRequestId);
      assert.equal(away.outcome, "saved");
      const saved = await fixture.readChat(away.id);
      assert.equal(saved.title, "while away");
      assert.ok(saved.messages.some((message) => message.text === "Answer to while away"));
      assert.equal(warmups.length, 1, "Reading a chat never requests warm-up");
    },
  );

  await t.test("default Sparky warms and sends with its own GitHub tool account", async () => {
    const draftRequestId = randomUUID();
    const defaultWarm = await fixture.memberRequest("/chat-warm", {
      method: "POST",
      body: JSON.stringify({ draftRequestId, provider: "sparky" }),
    });
    assert.equal(defaultWarm.status, 204);
    assert.deepEqual(warmups[1]?.slice(2, 6), [
      "synthetic",
      { kind: "member-oauth", token: "gho_synthetic" },
      undefined,
      "sparky",
    ]);
    assert.equal(
      (await disconnect("Sparky fixture", undefined, draftRequestId, "sparky")).outcome,
      "saved",
    );
  });

  await t.test("member and isolated Sparky automations both get GitHub tools", async () => {
    await fixture.startAutomations();
    for (const contextAccess of ["member", "isolated"] as const) {
      const created = await fixture.memberRequest("/automations", {
        method: "POST",
        body: JSON.stringify({
          name: `${contextAccess} tool access`,
          instructions: "Return an automation result.",
          whenToNotify: "Never",
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          contextAccess,
          schedule: { kind: "every", everyMs: 3_600_000 },
        }),
      });
      assert.equal(created.status, 201, created.ok ? "" : await created.text());
      const { automation } = await created.json();
      const run = await fixture.memberRequest(`/automations/${automation.id}/run`, {
        method: "POST",
      });
      assert.equal(run.status, 202, run.ok ? "" : await run.text());
      assert.equal(await withinTest(automationToolAccess[contextAccess].promise, t.signal), true);
    }
  });

  await t.test("account revocation still stops a detached reply", async () => {
    const revoked = await disconnect("after revocation", () => {
      fixture.account.revoked = true;
    });
    assert.equal(revoked.outcome, "model_account_reconnect_required");
    await assert.rejects(warmups[0]![0].revalidate(), /permission changed/u);
    const stopped = await fixture.readChat(revoked.id);
    assert.equal(
      stopped.messages.some((message) => message.text === "Answer to after revocation"),
      false,
    );
    const warmCount = warmups.length;
    const warm = await fixture.memberRequest("/chat-warm", {
      method: "POST",
      body: JSON.stringify({ draftRequestId: randomUUID(), provider: "sparky" }),
    });
    assert.equal(warm.status, 401, await warm.clone().text());
    assert.equal((await warm.json()).error.code, "provider_credential_required");
    assert.equal(warmups.length, warmCount, "No session warms without a current GitHub account");
  });
});
