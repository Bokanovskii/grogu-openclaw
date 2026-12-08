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
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { recordProtectedUsage } from "./usage-store.js";

void test("Sparky health ignores unauthenticated probes and requires confirmed recovery", async () => {
  const health = createSparkyHealth();
  await health.refresh(async () => 401);
  await health.refresh(async () => 401);
  assert.equal(health.status(), "unknown");

  await health.refresh(async () => 530);
  assert.equal(health.status(), "unknown");
  await health.refresh(async () => 503);
  assert.equal(health.status(), "down");

  await health.refresh(async () => 200);
  await health.refresh(async () => 401);
  await health.refresh(async () => 200);
  assert.equal(health.status(), "down");
  const slow = Promise.withResolvers<number>();
  const staleProbe = health.refresh(() => slow.promise);
  health.turn(false);
  slow.resolve(200);
  await staleProbe;

  await health.refresh(async () => 200);
  assert.equal(health.status(), "down");
  await health.refresh(async () => 200);
  assert.equal(health.status(), "up");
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
