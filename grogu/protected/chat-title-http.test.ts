import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  PROTECTED_CHAT_TITLE_WORK_CAPABILITY,
  type ProtectedChatResponse,
} from "@openclaw/gateway-protocol/protected";
import { authorizedUserFilesDirectory } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import * as chatStorage from "./chats.js";
import { protectedMaxFileBytes } from "./settings.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("owned chat reads follow pending titles through reply completion and settlement", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("This fixture never calls a provider."));
  const savedTitle = createDeferred();
  t.mock.module(new URL("./chats.ts", import.meta.url).href, {
    namedExports: {
      ...chatStorage,
      createProtectedChats(options: Parameters<typeof chatStorage.createProtectedChats>[0]) {
        const chats = chatStorage.createProtectedChats(options);
        return {
          ...chats,
          async saveAutomaticTitle(...args: Parameters<typeof chats.saveAutomaticTitle>) {
            await chats.saveAutomaticTitle(...args);
            savedTitle.resolve();
          },
        };
      },
    },
  });
  const { createProtectedHttp } = await import("./http.js");
  const stateDir = path.resolve(".artifacts", `first-turn-title-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const scope = await useTestStorageKey(t, stateDir);
  scope.defer(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://first-turn-title.example";
  await migrateProtectedSubjects(stateDir, { issuer: origin, subjects: ["alice"] });
  const source = `Plan a train trip${" ".repeat(44)}${"across the Alps ".repeat(100)}`.trim();
  const starter = source.slice(0, 60);
  const firstAttempt = createDeferred();
  const retryEntered = createDeferred();
  const releaseRetry = createDeferred();
  const oldSnapshot = createDeferred();
  const releaseSnapshot = createDeferred();
  const noDeltaTitleEntered = createDeferred();
  const releaseNoDeltaTitle = createDeferred();
  const noDelta = "Find a seaside day trip.";
  const expiresAt = Date.now() + 120_000;
  let attempts = 0;
  let titleSignal: AbortSignal | undefined;
  const app = createProtectedHttp({
    origin,
    accessIssuer: origin,
    directory: { issuer: origin, allowedSubjects: ["alice"] },
    stateDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 3,
    maxFileBytes: protectedMaxFileBytes,
    verifyIdentity: async (request) => {
      let checks = 0;
      return {
        issuer: origin,
        subject: "alice",
        kind: "human",
        sessionId: request.headers.get("x-test-session") ?? "synthetic-alice",
        expiresAt,
        assertCurrent() {},
        async revalidate() {
          if (request.headers.has("x-test-hold-read") && ++checks === 2) {
            oldSnapshot.resolve();
            await releaseSnapshot.promise;
          }
        },
      };
    },
    turns: {
      models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
      async run(turn) {
        await turn.saveUserMessage();
        if (turn.input.text !== noDelta) {
          await turn.delta("Synthetic answer");
        }
        if (turn.input.text === source) {
          await firstAttempt.promise;
          assert.equal(attempts, 1, "Do not retry while the reply holds the provider");
        }
        await turn.saveChildResult({
          runId: randomUUID(),
          agentId: "travel",
          text: "Synthetic answer",
          timestamp: Date.now(),
        });
      },
      async generateChatTitle(input, text, { signal }) {
        assert.equal(input.provider, "sparky");
        if (text === noDelta) {
          titleSignal = signal;
          noDeltaTitleEntered.resolve();
          await releaseNoDeltaTitle.promise;
          return "Seaside day trip";
        }
        assert.equal(text, source.slice(0, 1_000));
        if (++attempts === 1) {
          firstAttempt.resolve();
          throw new Error("Synthetic provider busy.");
        }
        titleSignal = signal;
        retryEntered.resolve();
        await releaseRetry.promise;
        return "Alpine train trip";
      },
      async steer() {
        assert.fail("No steering in this fixture.");
      },
    },
  });
  scope.defer(() => app.shutdown());
  scope.defer(() => {
    firstAttempt.resolve();
    releaseRetry.resolve();
    releaseSnapshot.resolve();
    releaseNoDeltaTitle.resolve();
  });
  const call = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("content-type", "application/json");
    if (!headers.has("x-alcove-capabilities")) {
      headers.set("x-alcove-capabilities", "first-turn-v1");
    }
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const me = await call("/me");
  assert.equal(me.status, 200);
  const { user } = await me.json();
  const headers = { "x-grogu-profile": user.id };
  const negotiated = {
    ...headers,
    "x-alcove-capabilities": `first-turn-v1, ${PROTECTED_CHAT_TITLE_WORK_CAPABILITY}`,
  };
  const readChat = async (id: string, extra?: Record<string, string>) => {
    const response = await call(`/chats/${id}`, { headers: { ...negotiated, ...extra } });
    assert.equal(response.status, 200, response.ok ? "" : await response.text());
    const result: ProtectedChatResponse = await response.json();
    return result;
  };
  const requestId = randomUUID();
  const first = await call("/first-turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ requestId, title: starter, provider: "sparky", text: source }),
  });
  assert.equal(first.status, 200, first.ok ? "" : await first.text());
  assert.match(await first.text(), /"type":"done"/);
  await retryEntered.promise;
  const id = chatStorage.firstTurnChatId(authorizedUserFilesDirectory(user.id), requestId);
  const working = await readChat(id);
  assert.equal(working.chat.title, starter);
  assert.equal(working.titleWork, true);
  const legacy = await call(`/chats/${id}`, { headers });
  const { titleWork: _titleWork, ...legacyShape } = working;
  assert.deepEqual(await legacy.json(), legacyShape);
  const anotherSession = await readChat(id, { "x-test-session": "second-session" });
  assert.deepEqual(anotherSession, legacyShape);
  const list = await call("/chats", { headers: negotiated });
  assert.equal(list.status, 200);
  const { chats } = await list.json();
  assert.equal(chats[0].title, starter);
  assert.equal(Object.hasOwn(chats[0], "titleWork"), false);
  const recovered = await call(`/first-turns/${requestId}`, { headers: negotiated });
  assert.equal(recovered.status, 200);
  assert.equal(Object.hasOwn(await recovered.json(), "titleWork"), false);
  const second = await call(`/chats/${id}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "sparky", text: "A follow-up while the title runs." }),
  });
  assert.equal(second.status, 200, second.ok ? "" : await second.text());
  assert.match(await second.text(), /"type":"done"/);
  assert.equal(attempts, 2, "A concurrent turn does not start another title");
  assert.equal(titleSignal?.aborted, false);

  const duringSave = readChat(id, { "x-test-hold-read": "true" });
  await withinTest(
    awaitGateBeforeSettlement(oldSnapshot.promise, duringSave, "GET did not hold its snapshot."),
    t.signal,
  );
  releaseRetry.resolve();
  await withinTest(savedTitle.promise, t.signal);
  const settled = await readChat(id);
  assert.equal(settled.chat.title, "Alpine train trip");
  assert.ok(Number(settled.chat.version) > Number(working.chat.version));
  assert.equal(Object.hasOwn(settled, "titleWork"), false);
  releaseSnapshot.resolve();
  const stale = await duringSave;
  assert.equal(stale.chat.title, starter);
  assert.equal(stale.titleWork, true, "The client must read again after receiving old data");

  const noDeltaRequest = randomUUID();
  const noDeltaReply = await call("/first-turns", {
    method: "POST",
    headers: negotiated,
    body: JSON.stringify({ requestId: noDeltaRequest, provider: "sparky", text: noDelta }),
  });
  assert.equal(noDeltaReply.status, 200);
  const stream = noDeltaReply.body?.getReader();
  assert.ok(stream);
  try {
    let output = "";
    const decoder = new TextDecoder();
    while (!output.includes('"type":"done"')) {
      const chunk: ReadableStreamReadResult<Uint8Array> = await stream.read();
      if (chunk.done) {
        assert.fail(output);
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
    const noDeltaId = chatStorage.firstTurnChatId(
      authorizedUserFilesDirectory(user.id),
      noDeltaRequest,
    );
    assert.equal((await readChat(noDeltaId)).titleWork, true);
  } finally {
    await stream.cancel();
  }
  await withinTest(noDeltaTitleEntered.promise, t.signal);
  const logout = await call("/logout", { method: "POST", headers });
  assert.equal(logout.status, 204);
  assert.equal(titleSignal?.aborted, true);
  releaseNoDeltaTitle.resolve();
});
