import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { createSharingFixture } from "./sharing-fixture.test-support.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { createCanonicalProtectedTurns } from "./turns.js";

test("the configured owner chat uses the worker and keeps both turns in the canonical transcript", async (t) => {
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
        const reply = prompts.length === 1 ? "First reply." : "Second reply.";
        await input.onEvent({ type: "delta", text: reply });
        await input.onEvent({ type: "usage", inputTokens: 7, outputTokens: 2 });
        return reply;
      },
    },
  });
  fixture.useCanonicalTurns(canonical);
  await fixture.restart({ ownerCopilotChat: chat.id });
  for (const [text, reply] of [
    ["First question.", "First reply."],
    ["What was my first question?", "Second reply."],
  ]) {
    const response = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        text,
        provider: "sparky",
        model: "synthetic",
        thinking: "off",
        requestId: randomUUID(),
      },
    });
    assert.equal(response.status, 200);
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "done", JSON.stringify(events));
    assert.ok(events.some((event) => event.type === "delta" && event.text === reply));
  }
  assert.equal(prompts[0], "First question.");
  assert.ok(prompts[1]?.includes("First question."));
  assert.ok(prompts[1]?.includes("First reply."));
  const { chat: saved } = await ok(await call("admin", `/chats/${chat.id}`));
  assert.deepEqual(
    saved.messages.map(({ role, text }: { role: string; text: string }) => [role, text]),
    [
      ["user", "First question."],
      ["assistant", "First reply."],
      ["user", "What was my first question?"],
      ["assistant", "Second reply."],
    ],
  );
  const denied = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { text: "Not my chat", provider: "sparky", model: "synthetic", requestId: randomUUID() },
  });
  assert.equal(denied.status, 404);
  assert.equal(prompts.length, 2);
});
