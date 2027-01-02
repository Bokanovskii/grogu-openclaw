import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, AssistantMessageEvent } from "openclaw/plugin-sdk/llm";
import { processCompletionsStream } from "../../packages/ai/src/transports/openai-completions-stream.js";
import { resolveModelAsync } from "../../src/agents/embedded-agent-runner/model.js";
import { createWebSearchTool } from "../../src/agents/tools/web-search.js";
import { makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import { parseDeploySettings } from "./deployment-settings.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import {
  parseRuntimeSettings,
  protectedOpenClawConfig,
  readOptionalSparkySettings,
  readOwnerCopilotDelegationCredential,
  sparky,
  verifyOwnerCopilotDelegationRepositoryDenial,
} from "./settings.js";

const serviceRoot = fileURLToPath(new URL("../..", import.meta.url));

void test("deployment configuration keeps the files host separate from the app origin", () => {
  const deployment = {
    origin: "https://chat.example.net",
    port: 19789,
    accessIssuer: "https://example.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
  };
  const filesOrigin = "https://files.example.net";
  assert.equal(parseDeploySettings({ ...deployment, filesOrigin }).filesOrigin, filesOrigin);
  for (const invalid of [
    { filesOrigin: deployment.origin },
    { filesOrigin: `${deployment.origin}:8443` },
    { filesOrigin: "https://credential@files.example.net" },
    { origin: "http://chat.example.net" },
    { origin: `${deployment.origin}/path` },
  ]) {
    assert.throws(() => parseDeploySettings({ ...deployment, ...invalid }));
  }
});

void test("the delegation scope check accepts only explicit private repository denial", async () => {
  const request =
    (status: number): typeof fetch =>
    async (url, options) => {
      assert.equal(url, "https://api.github.com/repos/example/private");
      assert.equal(options?.redirect, "error");
      return new Response(null, { status });
    };
  for (const status of [403, 404]) {
    await verifyOwnerCopilotDelegationRepositoryDenial(
      "fixture",
      "example/private",
      request(status),
    );
  }
  for (const status of [200, 401, 429, 503]) {
    await assert.rejects(
      verifyOwnerCopilotDelegationRepositoryDenial("fixture", "example/private", request(status)),
      new RegExp(`HTTP ${status}`, "u"),
    );
  }
});

void test("the runtime delegation credential comes from a private scoped PAT file", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "protected-owner-delegation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "copilot-requests-pat");
  await assert.rejects(readOwnerCopilotDelegationCredential(file));
  await writeFile(file, "gho_syntheticPersonal", { mode: 0o600 });
  await assert.rejects(readOwnerCopilotDelegationCredential(file), /must be a scoped PAT/u);
  await writeFile(file, "github_pat_syntheticDelegation\n");
  assert.deepEqual(await readOwnerCopilotDelegationCredential(file), {
    kind: "delegated-copilot",
    token: "github_pat_syntheticDelegation",
  });
});

void test("protected native web search does not enable the host search tool", () => {
  const stateDir = "/private/isolated/state";
  const config = protectedOpenClawConfig(stateDir, serviceRoot);
  assert.equal(createWebSearchTool({ config, sandboxed: true }), null);
  assert.ok(!config.plugins?.allow?.includes("duckduckgo"));
});

void test("Sparky is absent until a private file supplies both endpoint and credential", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-sparky-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const filename = path.join(stateDir, "sparky.json");
  assert.equal(await readOptionalSparkySettings(filename), undefined);
  assert.equal(protectedOpenClawConfig(stateDir, serviceRoot).models?.providers?.sparky, undefined);

  const settings = { baseUrl: "https://models.example/v1", apiKey: "synthetic-key" };
  await writeFile(filename, '{"apiKey":"synthetic-key"', { mode: 0o600 });
  await assert.rejects(readOptionalSparkySettings(filename), {
    message: "Sparky configuration requires an HTTPS base URL and a nonempty API key.",
  });
  for (const invalid of [
    { ...settings, baseUrl: "http://models.example/v1" },
    { ...settings, baseUrl: "https://user@models.example/v1" },
    { ...settings, apiKey: "" },
  ]) {
    await writeFile(filename, JSON.stringify(invalid), { mode: 0o600 });
    await assert.rejects(readOptionalSparkySettings(filename), /HTTPS base URL/u);
  }
  await writeFile(filename, JSON.stringify(settings), { mode: 0o600 });
  const configured = await readOptionalSparkySettings(filename);
  assert.deepEqual(configured, settings);
  const config = protectedOpenClawConfig(stateDir, serviceRoot, false, configured?.baseUrl);
  assert.equal(config.models?.providers?.sparky?.baseUrl, settings.baseUrl);
  assert.equal(config.models?.providers?.sparky?.apiKey, undefined);
  const link = path.join(stateDir, "linked.json");
  await symlink(filename, link);
  await assert.rejects(readOptionalSparkySettings(link), { code: "ELOOP" });
  await chmod(filename, 0o640);
  await assert.rejects(readOptionalSparkySettings(filename), /mode 0600/u);
});

void test("member scripts require an explicit boolean startup setting and native readiness", async () => {
  const configuration = {
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: "https://example.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    stateDir: "/private/isolated/state",
    allowedSubjects: [],
    ownerCopilotDelegationCredentialFile: "/private/isolated/secrets/copilot-requests-pat",
    storageLimits: { userBytes: 1024, globalBytes: 2048, freeFloorBytes: 1024 },
  };
  for (const value of [undefined, "secrets/copilot-requests-pat"]) {
    assert.throws(
      () => parseRuntimeSettings({ ...configuration, ownerCopilotDelegationCredentialFile: value }),
      /require the owner Copilot delegation credential file/u,
    );
  }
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
    protectedOpenClawConfig(stateDir, serviceRoot, false, "https://model.example/v1"),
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
