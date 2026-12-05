import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import * as copilotApi from "../../extensions/github-copilot/api.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import { createSharingFixture } from "./sharing-fixture.test-support.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { createCanonicalProtectedTurns } from "./turns.js";

test("the configured owner chat uses the worker for Sparky and its own Copilot account", async (t) => {
  const luna = "gpt-6-luna";
  const copilotBase = "https://api.individual.githubcopilot.com";
  const token = "synthetic-owner-oauth";
  let accountChecks = 0;
  t.mock.module(new URL("../../extensions/github-copilot/api.ts", import.meta.url).href, {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        accountChecks++;
        assert.equal(githubToken, token);
        return { apiKey: token, source: "fixture", baseUrl: copilotBase };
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
            contextWindow: 1_000_000,
            maxTokens: 1024,
          },
        ];
      },
      isCopilotCatalogModelVisible: () => true,
      getCopilotCatalogContextSizes: () => ({
        options: [272_000, 872_000],
        default: 272_000,
        longContextSurcharge: true,
      }),
    },
  });
  const stateDir = path.resolve(".artifacts", `owner-copilot-chat-${randomUUID()}`);
  const cleanup = await useTestStorageKey(t, stateDir);
  const fixture = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    { stateDir },
  );
  const { call, ok } = fixture;
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  await createProtectedModelAccounts(stateDir, () => {}).connect(
    { profileId: fixture.id("admin"), assertCurrent() {}, async revalidate() {} },
    { accessToken: token },
  );
  const prompts: string[] = [];
  const broker = createProtectedScriptBroker({
    onCleanupError(error) {
      throw new Error("Unexpected broker cleanup failure.", { cause: error });
    },
  });
  const canonical = createCanonicalProtectedTurns({
    config: {
      models: { providers: { sparky: { baseUrl: "https://provider.test/v1", models: [] } } },
    },
    workspaceDir: path.join(stateDir, "workspace"),
    agentDir: path.join(stateDir, "agent"),
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    resolveSparkyKey: async () => assert.fail("Credentials are resolved by the real broker only."),
    scripts: {
      ...broker,
      async runOwnerCopilotTurn(invocation, input) {
        await invocation.revalidate();
        prompts.push(input.prompt);
        if (input.model === luna) {
          assert.equal(input.provider, "github-copilot");
          assert.equal(input.baseUrl, copilotBase);
          assert.equal(await input.resolveCredential(invocation.signal), token);
          assert.equal(input.reasoningEffort, "medium");
          assert.ok(input.onReasoningSummary);
          await input.onReasoningSummary("Checking the answer.");
        }
        const reply = ["First reply.", "Second reply.", "Luna reply."][prompts.length - 1];
        assert.ok(reply);
        await input.onEvent({ type: "delta", text: reply });
        await input.onEvent({ type: "usage", inputTokens: 7, outputTokens: 2 });
        return reply;
      },
    },
  });
  fixture.useCanonicalTurns(canonical);
  await fixture.restart({ ownerCopilotChat: chat.id });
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
  assert.equal(accountChecks, 0);
  const f15Capabilities =
    "sharing-v1, model-accounts-server-v1, model-context-v1, specialist-stream-v1, automation-conversations-v1";
  const nonDefault = await call(
    "admin",
    `/chats/${chat.id}/turns`,
    {
      method: "POST",
      body: {
        text: "Reject this explicit context override.",
        provider: "github-copilot",
        model: luna,
        account: "server",
        thinking: "off",
        contextSize: 872_000,
      },
    },
    f15Capabilities,
  );
  assert.equal(nonDefault.status, 200);
  assert.match(await nonDefault.text(), /"code":"context_size_unavailable"/);
  assert.equal(prompts.length, 0);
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
    assert.equal(response.status, 200);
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
});
