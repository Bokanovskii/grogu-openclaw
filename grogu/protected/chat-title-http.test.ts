import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { authorizedUserFilesDirectory } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import { firstTurnChatId } from "./chats.js";
import { createProtectedHttp } from "./http.js";
import { protectedMaxFileBytes } from "./settings.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("Sparky title work retries after the streamed reply without holding the chat", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("This fixture never calls a provider."));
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
    verifyIdentity: async () => ({
      issuer: origin,
      subject: "alice",
      kind: "human",
      sessionId: "synthetic-alice",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    turns: {
      models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
      async run(turn) {
        await turn.saveUserMessage();
        await turn.delta("Synthetic answer");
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
  });
  const call = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("content-type", "application/json");
    headers.set("x-alcove-capabilities", "first-turn-v1");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const me = await call("/me");
  assert.equal(me.status, 200);
  const { user } = await me.json();
  const headers = { "x-grogu-profile": user.id };
  const requestId = randomUUID();
  const first = await call("/first-turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ requestId, title: starter, provider: "sparky", text: source }),
  });
  assert.equal(first.status, 200, first.ok ? "" : await first.text());
  assert.match(await first.text(), /"type":"done"/);
  await retryEntered.promise;
  const id = firstTurnChatId(authorizedUserFilesDirectory(user.id), requestId);
  const { chat } = await (await call(`/chats/${id}`, { headers })).json();
  assert.equal(chat.title, starter);
  const second = await call(`/chats/${id}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "sparky", text: "A follow-up while the title runs." }),
  });
  assert.equal(second.status, 200, second.ok ? "" : await second.text());
  assert.match(await second.text(), /"type":"done"/);
  assert.equal(attempts, 2, "A concurrent turn does not start another title");
  assert.equal(titleSignal?.aborted, false);
  const logout = await call("/logout", { method: "POST", headers });
  assert.equal(logout.status, 204);
  assert.equal(titleSignal?.aborted, true);
  releaseRetry.resolve();
});
