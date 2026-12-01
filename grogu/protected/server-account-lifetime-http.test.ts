import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { authorizedUserFilesDirectory } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import type { Deferred } from "../../src/shared/deferred.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import * as chatStorage from "./chats.js";
import { ProtectedError } from "./errors.js";
import * as modelAccountStorage from "./model-accounts.js";
import * as models from "./models.js";
import { protectedMaxFileBytes } from "./settings.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import type { ProtectedTurns } from "./turns.js";

const modelId = "gpt-6-luna";

// Server accounts are prepared with the turn's authority; their liveness checks must outlive
// the HTTP request that admitted the turn.
async function serverAccountFixture(
  t: TestContext,
  turns: Pick<ProtectedTurns, "run"> & Partial<Pick<ProtectedTurns, "generateChatTitle">>,
) {
  t.mock.method(globalThis, "fetch", () => assert.fail("This fixture never calls a provider."));
  const savedTitle = createDeferred<string>();
  const account: {
    revoked: boolean;
    // Holds the next account revalidation, which only the automatic title performs after admission.
    hold?: { entered: Deferred<void>; release: Deferred<void>; outcome: Deferred<string> };
  } = { revoked: false };
  t.mock.module(new URL("./chats.ts", import.meta.url).href, {
    namedExports: {
      ...chatStorage,
      createProtectedChats(options: Parameters<typeof chatStorage.createProtectedChats>[0]) {
        const chats = chatStorage.createProtectedChats(options);
        return {
          ...chats,
          async saveAutomaticTitle(...args: Parameters<typeof chats.saveAutomaticTitle>) {
            await chats.saveAutomaticTitle(...args);
            savedTitle.resolve(args[3]);
          },
        };
      },
    },
  });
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
            const assertCurrent = () => {
              authority.assertCurrent();
              if (account.revoked) {
                throw new ProtectedError(
                  401,
                  "model_account_reconnect_required",
                  "Your server account permission changed.",
                );
              }
            };
            const revalidate = async () => {
              const hold = account.hold;
              if (!hold) {
                await authority.revalidate();
                assertCurrent();
                return;
              }
              account.hold = undefined;
              hold.entered.resolve();
              await hold.release.promise;
              try {
                await authority.revalidate();
                assertCurrent();
                hold.outcome.resolve("current");
              } catch (error) {
                hold.outcome.resolve(String(error));
                throw error;
              }
            };
            return {
              requestProfileId: authority.profileId,
              authProfileId: "synthetic-server-account",
              grant: undefined,
              credential: { accessToken: "synthetic-server-token" },
              assertCurrent,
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
        return async (
          _credential: unknown,
          authority: { signal: AbortSignal; revalidate: () => Promise<void> },
        ): Promise<models.ProtectedCopilotModel[]> => {
          authority.signal.throwIfAborted();
          await authority.revalidate();
          return [
            {
              model: { provider: "github-copilot", id: modelId, label: "Luna" },
              definition: {
                id: modelId,
                name: "Luna",
                api: "openai-responses",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32_000,
                maxTokens: 1024,
              },
              baseUrl: "https://copilot.synthetic.example",
            },
          ];
        };
      },
    },
  });
  const { createProtectedHttp } = await import("./http.js");
  const stateDir = path.resolve(".artifacts", `server-account-lifetime-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const scope = await useTestStorageKey(t, stateDir);
  scope.defer(() => rm(stateDir, { recursive: true, force: true }));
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
    maxChatsPerUser: 3,
    maxFileBytes: protectedMaxFileBytes,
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
      models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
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
    headers.set("x-alcove-capabilities", "first-turn-v1, model-accounts-server-v1");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const me = await call("/me");
  assert.equal(me.status, 200);
  const { user } = await me.json();
  const firstTurn = (text: string, signal?: AbortSignal) => {
    const requestId = randomUUID();
    return {
      id: chatStorage.firstTurnChatId(authorizedUserFilesDirectory(user.id), requestId),
      response: call("/first-turns", {
        method: "POST",
        headers: { "x-grogu-profile": user.id },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          requestId,
          provider: "github-copilot",
          model: modelId,
          account: "server",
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
      messages: { role: string; text: string }[];
    };
  };
  return { account, savedTitle, firstTurn, readChat };
}

void test("server-account turns outlive the request that admitted them", async (t) => {
  type Gate = {
    started: Deferred<void>;
    release: Deferred<void>;
    outcome: Deferred<string>;
  };
  const gates = new Map<string, Gate>();
  const titledText = "Plan a quiet weekend in the mountains";
  let titleSignal: AbortSignal | undefined;
  const titleHold = {
    entered: createDeferred<void>(),
    release: createDeferred<void>(),
    outcome: createDeferred<string>(),
  };
  t.after(() => titleHold.release.resolve());
  const fixture = await serverAccountFixture(t, {
    async run(turn) {
      await turn.saveUserMessage();
      const gate = gates.get(turn.input.text);
      const answer = () =>
        turn.saveChildResult({
          runId: randomUUID(),
          agentId: "grogu",
          text: `Answer to ${turn.input.text}`,
          timestamp: Date.now(),
        });
      if (!gate) {
        await turn.delta("Synthetic answer");
        await answer();
        fixture.account.hold = titleHold;
        return;
      }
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
    async generateChatTitle(_input, text, { signal }) {
      if (text !== titledText) {
        return null;
      }
      titleSignal = signal;
      return "Luna planning";
    },
  });

  // The client goes away after the provider request starts; the admitted run still settles.
  const disconnect = async (text: string, beforeRelease = () => {}) => {
    const gate: Gate = {
      started: createDeferred<void>(),
      release: createDeferred<void>(),
      outcome: createDeferred<string>(),
    };
    gates.set(text, gate);
    t.after(() => gate.release.resolve());
    const client = new AbortController();
    const turn = fixture.firstTurn(text, client.signal);
    const response = await turn.response;
    assert.equal(response.status, 200, response.ok ? "" : await response.text());
    await withinTest(gate.started.promise, t.signal);
    client.abort();
    await response.body?.cancel().catch(() => {});
    beforeRelease();
    gate.release.resolve();
    return { id: turn.id, outcome: await withinTest(gate.outcome.promise, t.signal) };
  };

  await t.test("the reply saves after its client disconnects", async () => {
    const away = await disconnect("while away");
    assert.equal(away.outcome, "saved");
    const saved = await fixture.readChat(away.id);
    assert.ok(saved.messages.some((message) => message.text === "Answer to while away"));
  });

  await t.test("the automatic title saves after the reply closes its request", async () => {
    const client = new AbortController();
    const turn = fixture.firstTurn(titledText, client.signal);
    const response = await turn.response;
    assert.equal(response.status, 200, response.ok ? "" : await response.text());
    assert.match(await response.text(), /"type":"done"/u);
    // The server adapter aborts the request once its response closes, before the title checks access.
    await withinTest(titleHold.entered.promise, t.signal);
    client.abort();
    titleHold.release.resolve();
    assert.equal(await withinTest(titleHold.outcome.promise, t.signal), "current");
    assert.equal(await withinTest(fixture.savedTitle.promise, t.signal), "Luna planning");
    assert.equal(titleSignal?.aborted, false);
    assert.equal((await fixture.readChat(turn.id)).title, "Luna planning");
  });

  await t.test("account revocation still stops a detached reply", async () => {
    const revoked = await disconnect("after revocation", () => {
      fixture.account.revoked = true;
    });
    assert.equal(revoked.outcome, "model_account_reconnect_required");
    const stopped = await fixture.readChat(revoked.id);
    assert.equal(
      stopped.messages.some((message) => message.text === "Answer to after revocation"),
      false,
    );
  });
});
