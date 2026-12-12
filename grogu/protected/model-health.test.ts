import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { createSparkyHealth } from "./chat-model-fallback.js";
import { ProtectedError } from "./errors.js";
import type { ProtectedTurnTelemetryInput } from "./feedback-store.js";
import { createProtectedHttp } from "./http.js";
import { MemberWorkerFailure } from "./member-worker-contract.js";
import {
  exchangeNativeSparkyResponse,
  prepareNativeSparkyHeartbeat,
  prepareNativeSparkyRelay,
} from "./member-worker-native-sparky.js";
import { readSparkyRequestOutcomes } from "./reply-repeat-evidence.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { turnErrorIssue } from "./turn-diagnostics.js";
import { recordProtectedUsage } from "./usage-store.js";

void test("Sparky reports usage for a reasoning-only response with no final answer", async (t) => {
  const signal = new AbortController().signal;
  const receipts: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        'data: {"choices":[{"index":0,"delta":{"reasoning_content":"do-not-export"},"finish_reason":"length"}]}\n\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":700,"completion_tokens":91}}\n\n' +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const frames = exchangeNativeSparkyResponse(
    prepareNativeSparkyRelay({
      baseUrl: "https://provider.test/v1",
      model: "fixture",
      resolveCredential: async () => "synthetic",
    }),
    JSON.stringify({ model: "fixture", stream: true, messages: [] }),
    { assertCurrent() {}, async revalidate() {} },
    signal,
    "turn",
    "request",
    undefined,
    () => assert.fail("No visible reply text was returned."),
    (outcome) => receipts.push(outcome),
  );
  for await (const frame of frames) {
    if (frame.phase === "end") {
      assert.deepEqual(receipts, [
        { finishReason: "length", promptTokens: 700, completionTokens: 91 },
      ]);
    }
  }
  assert.equal(receipts.length, 1);
});

void test("an aborted Sparky exchange before headers remains the last dispatched request", async (t) => {
  const controller = new AbortController();
  const aborted = new Error("Synthetic cancellation");
  const receipts: unknown[] = [];
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (...[, init]: Parameters<typeof globalThis.fetch>) => {
      controller.abort(aborted);
      init?.signal?.throwIfAborted();
      assert.fail("The request signal must carry the abort.");
    },
  );
  const relay = prepareNativeSparkyRelay({
    baseUrl: "https://provider.test/v1",
    model: "fixture",
    resolveCredential: async () => "synthetic",
  });

  const authority = { assertCurrent() {}, async revalidate() {} };
  const exchange = (model: string) =>
    exchangeNativeSparkyResponse(
      relay,
      JSON.stringify({ model, messages: [] }),
      authority,
      controller.signal,
      "turn",
      "request",
      undefined,
      undefined,
      (outcome) => receipts.push(outcome),
    );
  await assert.rejects(exchange("wrong").next(), /Invalid native Sparky request/u);
  assert.deepEqual(receipts, []);
  await assert.rejects(exchange("fixture").next(), aborted);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(receipts, [{}]);
});

for (const disconnected of [false, true]) {
  const termination = disconnected
    ? "upstream_stream_disconnected"
    : "upstream_stream_closed_without_finish";
  void test(`a partial Sparky response retains ${termination}`, async (t) => {
    const partial = new TextEncoder().encode('data: {"choices":[]}\n\n');
    const receipts: unknown[] = [];
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
        controller.enqueue(partial);
      },
    });
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    const frames = exchangeNativeSparkyResponse(
      prepareNativeSparkyRelay({
        baseUrl: "https://provider.test/v1",
        model: "fixture",
        resolveCredential: async () => "synthetic",
      }),
      JSON.stringify({ model: "fixture", stream: true, messages: [] }),
      { assertCurrent() {}, async revalidate() {} },
      new AbortController().signal,
      "turn",
      "request",
      undefined,
      undefined,
      (outcome) => receipts.push(outcome),
    );
    t.after(async () => void (await frames.return(undefined)));
    assert.equal((await frames.next()).value?.phase, "status");
    assert.equal((await frames.next()).value?.phase, "data");
    if (disconnected) {
      upstream.error(new TypeError("synthetic-private-transport"));
      await assert.rejects(frames.next(), (error: unknown) => {
        assert.ok(error instanceof ProtectedError);
        assert.equal(error.code, "provider_stream_disconnected");
        assert.deepEqual(turnErrorIssue(error, "stream"), {
          phase: "stream",
          reason: "stream_error",
          summary: "The connection to Sparky stopped before the response finished.",
        });
        return true;
      });
    } else {
      upstream.close();
      assert.equal((await frames.next()).value?.phase, "end");
    }
    const retained = readSparkyRequestOutcomes({ requests: receipts, truncated: false });
    assert.ok(retained);
    assert.equal(retained.requests.length, 1);
    const [request] = retained.requests;
    assert.equal(request?.termination, termination);
    assert.equal(request?.responseBytes, partial.byteLength);
  });
}

void test("Sparky closes an idle relay before handing control back to the SDK", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dispatched = Promise.withResolvers<void>();
  const receipts: number[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    const response = Promise.withResolvers<Response>();
    const signal = init.signal;
    assert.ok(signal);
    signal.addEventListener("abort", () => response.reject(signal.reason), { once: true });
    dispatched.resolve();
    return await response.promise;
  });
  const frames = exchangeNativeSparkyResponse(
    prepareNativeSparkyRelay({
      baseUrl: "https://provider.test/v1",
      model: "fixture",
      resolveCredential: async () => "synthetic",
    }),
    JSON.stringify({ model: "fixture", messages: [] }),
    { assertCurrent() {}, async revalidate() {} },
    new AbortController().signal,
    "turn",
    "request",
    undefined,
    undefined,
    (_outcome, openedAt) => receipts.push(openedAt),
  );
  const terminal = frames.next();
  await dispatched.promise;
  t.mock.timers.tick(300_000);
  assert.equal((await terminal).value?.phase, "idle");
  assert.equal(receipts.length, 1);
  assert.equal((await frames.next()).done, true);
});

void test("Sparky health uses recent chats and confirms recovery with authenticated inference", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const system = { role: "system", content: "Synthetic SDK-generated new-chat prefix." };
  const signal = new AbortController().signal;
  const reports: Record<string, unknown>[] = [];
  t.mock.method(process.stderr, "write", (line: string) => {
    reports.push(JSON.parse(line));
    return true;
  });
  let status = 200;
  let empty = false;
  let spareAvailable = true;
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, request: RequestInit) => {
    assert.equal(url.pathname, "/v1/chat/completions");
    assert.equal(new Headers(request.headers).get("authorization"), "Bearer fixture");
    const body = JSON.parse(String(request.body));
    assert.deepEqual(body.messages[0], system);
    assert.equal(body.tool_choice, "none");
    assert.equal(body.stream, false);
    assert.ok(body.max_tokens <= 64);
    return new Response(
      status === 200 && !empty
        ? JSON.stringify({
            choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          })
        : "{}",
      { status },
    );
  });
  const check = prepareNativeSparkyHeartbeat(
    {
      baseUrl: "https://sparky.example/v1",
      model: "fixture",
      resolveCredential: async () => "fixture",
    },
    {
      async openNativeCopilot(_invocation, opening, route, _markSetup, warm) {
        assert.ok(route);
        assert.ok(warm, "The heartbeat must use spare worker capacity.");
        assert.equal(opening.prepareSdk, true);
        assert.equal(opening.github, null);
        if (!spareAvailable) {
          throw new MemberWorkerFailure("capacity", "workspace.open");
        }
        return {
          sessionId: opening.sessionId,
          async close() {},
          async claim() {
            return true;
          },
          async send({ authority, turn }) {
            const body = JSON.stringify({
              model: route.model,
              messages: [system, { role: "user", content: turn.prompt }],
            });
            for await (const frame of exchangeNativeSparkyResponse(
              prepareNativeSparkyRelay(route),
              body,
              authority,
              authority.signal,
              "turn",
              "request",
            )) {
              assert.fail(`The provider response reached the SDK: ${frame.phase}`);
            }
            assert.fail("Expected a heartbeat result.");
          },
        };
      },
    },
    () => {},
  );
  const health = createSparkyHealth();
  const refresh = () => health.refresh(() => check(signal));
  const ageChat = () => t.mock.timers.tick(2 * 60_000);
  health.turn("up");
  await refresh();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(health.status(), "up");
  ageChat();
  status = 429;
  await refresh();
  assert.equal(health.status(), "down");
  status = 200;
  ageChat();
  await refresh();
  assert.equal(health.status(), "down");
  ageChat();
  await refresh();
  assert.equal(health.status(), "up");
  status = 401;
  ageChat();
  await refresh();
  assert.equal(health.status(), "unknown");
  status = 200;
  empty = true;
  ageChat();
  await refresh();
  assert.equal(health.status(), "down");
  status = 503;
  ageChat();
  await refresh();
  assert.equal(health.status(), "down");
  spareAvailable = false;
  ageChat();
  await refresh();
  assert.equal(fetch.mock.callCount(), 6);
  assert.deepEqual(
    reports.map(({ phase, reason, httpStatus }) => [phase, reason, httpStatus]),
    [
      ["provider_request", "http_error", 429],
      ["provider_request", "completed", 200],
      ["provider_request", "completed", 200],
      ["provider_request", "http_error", 401],
      ["provider_request", "invalid_completion", 200],
      ["provider_request", "http_error", 503],
      ["sdk_session", "worker_capacity", null],
    ],
  );
  assert.doesNotMatch(JSON.stringify(reports), /synthetic sdk|bearer fixture/i);
});

void test("a heartbeat cannot replace newer chat evidence and stale health expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const health = createSparkyHealth();
  const slow = Promise.withResolvers<"down">();
  const staleHeartbeat = health.refresh(() => slow.promise);
  health.turn("up");
  slow.resolve("down");
  await staleHeartbeat;
  assert.equal(health.status(), "up");
  t.mock.timers.tick(3 * 60_000);
  await health.refresh(async () => null);
  assert.equal(health.status(), "unknown");
  health.turn("down");
  assert.equal(health.status(), "down");
  t.mock.timers.tick(3 * 60_000);
  assert.equal(health.status(), "unknown");
});

void test("native Sparky checks live authority once after resolving the key, before sending", async (t) => {
  const signal = new AbortController().signal;
  const revoked = new Error("Grant revoked while resolving the key");
  let keyResolved = false;
  let current = true;
  let grantReads = 0;
  const relay = prepareNativeSparkyRelay({
    baseUrl: "https://sparky.example/v1",
    model: "fixture",
    async resolveCredential() {
      keyResolved = true;
      current = false;
      return "fixture";
    },
  });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("The request crossed a revoked grant."),
  );
  const authority = {
    assertCurrent() {},
    async revalidate() {
      grantReads++;
      if (!current) {
        throw revoked;
      }
    },
  };
  const payload = JSON.stringify({
    model: "fixture",
    messages: [{ role: "user", content: "Synthetic prompt" }],
  });
  await assert.rejects(relay(payload, authority, signal), revoked);
  assert.equal(keyResolved, true);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(grantReads, 1);
});

void test("model health flags offered models with a recent majority of unavailable turns", async (t) => {
  const home = path.resolve(".artifacts", `model-health-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const key = path.join(home, "key");
  const env = { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_PROTECTED_STORAGE_KEY_FILE: key };
  const previous = Object.keys(env).map((name) => [name, process.env[name]] as const);
  const db = resolveOpenClawStateSqlitePath(env);
  Object.assign(process.env, env);
  const lifecycle: { release?: () => void; shutdown?: () => Promise<void> } = {};
  t.after(async () => {
    try {
      await lifecycle.shutdown?.();
      await closeOpenClawStateDatabaseByPathAsync(db);
    } finally {
      lifecycle.release?.();
      for (const [name, value] of previous) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      await rm(home, { recursive: true, force: true });
    }
  });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(key, randomBytes(32), { mode: 0o600 });
  const owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  lifecycle.release = owner.release;
  await prepareProtectedSharedState(stateDir, owner.assertCurrent);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const origin = "https://client.example";
  const issuer = "https://identity.example";
  const app = createProtectedHttp({
    origin,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["synthetic-member"] },
    stateDir,
    usersRoot: await root(stateDir),
    verifyIdentity: async (request) => {
      if (!request.headers.has("x-signed-in")) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject: "synthetic-member",
        kind: "human",
        sessionId: "synthetic-member-session",
        expiresAt: now + 120_000,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    turns: {
      models: ["down", "half", "private-only", "refused", "two-only"].map((id) => ({
        provider: "github-copilot",
        id,
        label: id,
        thinking: { levels: ["low"], default: "low" },
      })),
      async run() {
        assert.fail("Checking model health must not run a model.");
      },
      async steer() {
        assert.fail("Checking model health must not run a model.");
      },
    },
    maxChatsPerUser: 1,
    maxFileBytes: 1024,
  });
  lifecycle.shutdown = () => app.shutdown();
  const requestFor = (model: string, outcome: string) => ({
    requestId: randomUUID(),
    provider: "github-copilot",
    model,
    outcome,
    usageSource: null,
    wallDurationMs: 1,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
  const record = (
    model: string,
    member: string,
    {
      errorCode = null,
      requests = [requestFor(model, errorCode ? "http_error" : "completed")],
      createdAt = now,
      chatId = null,
    }: Partial<
      Pick<ProtectedTurnTelemetryInput, "errorCode" | "requests" | "createdAt" | "chatId">
    > = {},
  ) => {
    const id = randomUUID();
    return recordProtectedUsage(stateDir, {
      runId: id,
      profileId: member,
      model: `github-copilot/${model}`,
      messages: 1,
      tokens: null,
      failed: errorCode !== null,
      now: createdAt,
      telemetry: {
        id,
        profileId: member,
        memberLabel: member,
        createdAt,
        agentId: null,
        status: errorCode ? "failed" : "complete",
        chatId,
        responseId: null,
        errorCode,
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 1,
        files: [],
        requests,
        storageOverheadBytes: 0,
      },
    });
  };
  await record("down", "alice", { errorCode: "provider_busy" });
  await record("down", "bob", {
    requests: [requestFor("down", "provider_unavailable"), requestFor("fallback", "completed")],
  });
  await record("down", "carol");
  await record("refused", "alice", {
    requests: [requestFor("refused", "provider_unavailable"), requestFor("fallback", "completed")],
  });
  await record("down", "alice", { createdAt: now - 15 * 60_000 - 1 });
  await record("two-only", "alice", {
    requests: [requestFor("two-only", "overloaded"), requestFor("two-only", "overloaded")],
  });
  await record("two-only", "bob", { errorCode: "provider_busy" });
  await record("hidden", "alice", { errorCode: "provider_timeout" });
  await record("hidden", "bob", { errorCode: "provider_busy" });
  await record("hidden", "carol", { errorCode: "provider_busy" });
  await record("half", "alice", { errorCode: "provider_timeout" });
  await record("half", "bob", { errorCode: "provider_busy" });
  await record("half", "carol", { errorCode: "provider_rejected" });
  await record("half", "carol");
  const privateChatId = randomUUID();
  await record("private-only", "alice", { errorCode: "provider_busy", chatId: privateChatId });
  await record("private-only", "bob", { errorCode: "provider_busy" });
  await record("private-only", "carol");
  const fixtureDb = new DatabaseSync(db);
  try {
    fixtureDb
      .prepare(
        "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
      )
      .run("alice", privateChatId);
  } finally {
    fixtureDb.close();
  }

  const get = (authenticated = true) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1/model-health`, {
        headers: authenticated ? { "x-signed-in": "yes" } : undefined,
      }),
    );
  assert.equal((await get(false)).status, 401);
  const first = await get();
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal(first.headers.get("cache-control"), "no-store");
  const down = {
    models: [{ provider: "github-copilot", id: "down" }],
  };
  assert.deepEqual(await first.json(), down);
  t.mock.timers.tick(1);
  await record("down", "bob", { createdAt: Date.now() });
  await record("refused", "alice", { createdAt: Date.now() });
  assert.deepEqual(await (await get()).json(), down);
  t.mock.timers.tick(30_001);
  assert.deepEqual(await (await get()).json(), { models: [] });
});
