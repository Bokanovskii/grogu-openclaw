import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, AssistantMessageEvent } from "openclaw/plugin-sdk/llm";
import { processCompletionsStream } from "../../packages/ai/src/transports/openai-completions-stream.js";
import { resolveModelAsync } from "../../src/agents/embedded-agent-runner/model.js";
import { makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { parseRuntimeSettings, protectedOpenClawConfig, sparky, sparkyRef } from "./settings.js";

const serviceRoot = fileURLToPath(new URL("../..", import.meta.url));

void test("protected web search loads only the selected provider and disables shared caching", () => {
  for (const provider of ["duckduckgo", "brave"] as const) {
    const config = protectedOpenClawConfig("/private/isolated/state", serviceRoot, false, provider);
    const other = provider === "brave" ? "duckduckgo" : "brave";
    assert.deepEqual(config.tools?.web?.search, { enabled: true, provider, cacheTtlMinutes: 0 });
    assert.ok(config.plugins?.allow?.includes(provider));
    assert.ok(
      config.plugins?.load?.paths?.includes(path.join(serviceRoot, "extensions", provider)),
    );
    assert.equal(config.plugins?.entries?.[provider]?.enabled, true);
    assert.equal(config.plugins?.allow?.includes(other), false);
  }
});

void test("member scripts require an explicit boolean startup setting and native readiness", async () => {
  const configuration = {
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: "https://example.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    stateDir: "/private/isolated/state",
    allowedSubjects: [],
    sparkySecret: sparkyRef,
    storageLimits: { userBytes: 1024, globalBytes: 2048, freeFloorBytes: 1024 },
  };
  for (const memberScripts of [undefined, false, true]) {
    const settings = parseRuntimeSettings({
      ...configuration,
      ...(memberScripts === undefined ? {} : { memberScripts }),
    });
    let prepared = false;
    const broker = createProtectedScriptBroker({
      enabled: settings.memberScripts === true,
      control: {
        async exchange(request, assertCurrent) {
          assertCurrent();
          prepared = true;
          assert.equal(request.op, "readiness");
          return {
            version: request.version,
            requestId: request.requestId,
            op: request.op,
            ready: true,
          };
        },
      },
      onCleanupError: (error) => {
        throw error;
      },
    });
    try {
      assert.deepEqual(await broker.start(), {
        available: memberScripts === true,
        reason: memberScripts === true ? "ready" : "disabled",
      });
      assert.equal(prepared, memberScripts === true);
    } finally {
      await broker.shutdown();
    }
  }
  for (const memberScripts of [null, "true", "false", 1, 0, {}, []]) {
    assert.throws(
      () => parseRuntimeSettings({ ...configuration, memberScripts }),
      /Invalid protected runtime settings/u,
    );
  }
  const settings = parseRuntimeSettings({ ...configuration, memberScripts: true });
  const unavailable = createProtectedScriptBroker({
    enabled: settings.memberScripts === true,
    onCleanupError: (error) => {
      throw error;
    },
  });
  try {
    await assert.rejects(unavailable.start(), /isolated script worker is unavailable/u);
    assert.deepEqual(unavailable.availability(), { available: false, reason: "unavailable" });
  } finally {
    await unavailable.shutdown();
  }
});

// Sparky sends its reasoning on a separate field and the answer as plain content chunks.
async function* sparkyFrames() {
  const frame = (delta: object, finishReason: "stop" | null = null) => ({
    id: "chatcmpl-sparky",
    object: "chat.completion.chunk" as const,
    created: 1,
    model: sparky.id,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  yield frame({ reasoning_content: "Checking the question." });
  yield frame({ content: "Hello " });
  yield frame({ content: "there.\n\n" });
  yield frame({ content: "Done." });
  yield frame({}, "stop");
}

// Without the model opt-in the transport marks the answer as terminal-only, which keeps every
// answer delta out of the reply stream until the model ends (live Sparky turns showed none).
test("the Sparky model Alcove resolves streams its answer live after reasoning", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-settings-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const resolved = await resolveModelAsync(
    sparky.provider,
    sparky.id,
    path.join(stateDir, "agents", "protected", "agent"),
    protectedOpenClawConfig(stateDir, serviceRoot),
    { skipAgentDiscovery: true },
  );
  assert.ok(resolved.model, resolved.error ?? "the Sparky model did not resolve");
  const { model } = resolved;
  assert.equal(model.params?.structuredReasoningStreaming, true);
  // The picker and the runtime must agree, or the runtime compacts at a different size than shown.
  assert.equal(model.contextWindow, sparky.contextWindow);
  // Long uncached prompts need more than the 120-second cloud first-event default to prefill.
  const requestTimeoutMs = (model as { requestTimeoutMs?: number }).requestTimeoutMs ?? 0;
  assert.ok(requestTimeoutMs > 120_000);

  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeZeroUsageSnapshot(),
    stopReason: "stop",
    timestamp: 1,
  };
  const events: AssistantMessageEvent[] = [];
  await processCompletionsStream(sparkyFrames(), output, model, {
    push: (event) => events.push(event),
  });

  assert.equal(output.openclawDelivery?.textPhaseRequiresTerminal, undefined);
  assert.deepEqual(
    events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : [])),
    ["Hello ", "there.\n\n", "Done."],
  );
});
