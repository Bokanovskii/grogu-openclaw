import "./system-agent.mocks.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { applyWizardMetadata } from "../../commands/onboard-helpers.js";
import { createConfigIO } from "../../config/config.js";
import { defaultRuntime } from "../../runtime.js";
import { SystemAgentChatEngine } from "../../system-agent/chat-engine.js";
import { SystemAgentInferenceUnavailableError } from "../../system-agent/inference-error.js";
import { detectSetupInference } from "../../system-agent/setup-inference-detect.js";
import type { WizardPrompter } from "../../wizard/prompts.js";
import type { SystemAgentChatSession } from "./system-agent.js";
import {
  callChat,
  inferenceFallbackMocks,
  makeContext,
  makeRespond,
  systemAgentHandler,
  transcriptStoreMocks,
  useSystemAgentGatewayTestFixture,
} from "./system-agent.test-support.js";

const {
  systemAgentTempDirs,
  requireVerifiedInferenceFixture,
  requireVerifiedInferenceDeps,
  makeVerifiedEngine,
  seededSession,
} = useSystemAgentGatewayTestFixture();

const waitOneTask = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

async function runSensitiveChannelSetup(_channel: string, prompter: WizardPrompter) {
  await prompter.text({ message: "Bot token", sensitive: true });
}

function stubEngineOverview() {
  return vi.spyOn(SystemAgentChatEngine.prototype, "loadOverview").mockResolvedValue({
    config: { path: "/tmp/openclaw.json", exists: true, valid: true, issues: [], hash: null },
    agents: [],
    defaultAgentId: "main",
    defaultModel: "openai/gpt-5.5",
    tools: {
      codex: { available: false },
      claude: { available: false },
      gemini: { available: false },
      apiKeys: { openai: false, anthropic: false },
    },
    gateway: { url: "ws://127.0.0.1:18789", source: "test", reachable: true },
    references: {
      docsUrl: "https://docs.openclaw.ai",
      sourceUrl: "https://github.com/openclaw/openclaw",
    },
  } as never);
}

describe("openclaw.chat", () => {
  let pendingDiscovery: Promise<void> | undefined;

  afterEach(async () => {
    // A timeout does not cancel the body. Join it before the outer fixture resets
    // mocks and env, so its reads cannot overlap the next case.
    if (pendingDiscovery) {
      await Promise.allSettled([pendingDiscovery]);
      pendingDiscovery = undefined;
    }
  });

  it("refuses to create a session before inference is available", async () => {
    inferenceFallbackMocks.verify.mockResolvedValueOnce({
      ok: false,
      status: "unavailable",
      error: "no configured model",
    });
    const sessions = new Map<string, SystemAgentChatSession>();

    const call = await callChat(makeContext(sessions), { sessionId: "s1" });

    expect(call).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "OpenClaw requires working inference: no configured model",
        details: {
          code: "system_agent_inference_unavailable",
        },
      },
    });
    expect(sessions.size).toBe(0);
    expect(inferenceFallbackMocks.verify).toHaveBeenCalledWith({
      runtime: defaultRuntime,
    });
  });

  it("coalesces concurrent initialization for the same session", async () => {
    stubEngineOverview();
    const started = createDeferred();
    const release = createDeferred();
    inferenceFallbackMocks.verify.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return {
        ok: true,
        modelRef: "openai/gpt-5.5",
        latencyMs: 10,
        binding: requireVerifiedInferenceFixture(),
      };
    });
    const sessions = new Map<string, SystemAgentChatSession>();
    const context = makeContext(sessions);

    const first = callChat(context, { sessionId: "shared" });
    await started.promise;
    const second = callChat(context, { sessionId: "shared" });
    await waitOneTask();
    release.resolve();
    const [firstCall, secondCall] = await Promise.all([first, second]);

    expect(inferenceFallbackMocks.verify).toHaveBeenCalledOnce();
    expect(sessions.size).toBe(1);
    expect([firstCall.ok, secondCall.ok]).toEqual([true, true]);
  });

  it.each(["none", "doctor"])(
    "detects inference for the selected agent without writing config after %s metadata",
    (metadataCommand) => {
      pendingDiscovery = (async () => {
        const stateDir = systemAgentTempDirs.make("openclaw-native-catalog-consent-");
        const configPath = path.join(stateDir, "openclaw.json");
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
        const io = createConfigIO({
          env: { ...process.env, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: stateDir },
          homedir: () => stateDir,
        });
        // Exercise first-write privacy separately from roster arrangement: the
        // ownership-transition writer also runs unrelated legacy cron migration.
        await io.writeConfigFile(
          metadataCommand === "doctor"
            ? applyWizardMetadata({}, { command: "doctor", mode: "local" })
            : {},
        );
        const { sourceConfig } = await io.readConfigFileSnapshot();
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...sourceConfig,
            agents: {
              ...sourceConfig.agents,
              ownership: "explicit",
              entries: { main: {}, research: {} },
            },
          }),
        );
        const before = fs.readFileSync(configPath, "utf8");
        const detectInferenceBackends = vi.fn(async () => []);
        await detectSetupInference(
          {
            detectInferenceBackends,
            resolveManifestProviderAuthChoices: () => [],
          },
          "research",
        );
        expect(detectInferenceBackends).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: "research" }),
        );
        expect(fs.readFileSync(configPath, "utf8")).toBe(before);
      })();
      return pendingDiscovery;
    },
  );

  it("rejects invalid params", async () => {
    const call = await callChat(makeContext(new Map()), {});
    expect(call.ok).toBe(false);
  });

  it("trims, canonicalizes, and forwards valid UI context for a user turn", async () => {
    const engine = makeVerifiedEngine();
    const handle = vi
      .spyOn(engine, "handle")
      .mockResolvedValue({ text: "Everything is healthy.", action: "none" });
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);

    const call = await callChat(makeContext(sessions), {
      sessionId: "s1",
      message: "What about this page?",
      context: {
        page: "  /settings/channels  ",
        source: "client",
        plugin: {
          id: "example",
          name: "Example",
          config: { apiKey: "never forwarded" },
          setting: {
            path: ["accounts", "name.with.dots"],
            label: "Account",
            value: "never forwarded",
          },
        },
      },
    });

    expect(call.ok).toBe(true);
    expect(handle).toHaveBeenCalledWith("What about this page?", {
      uiContext: {
        page: "/settings/channels",
        plugin: {
          id: "example",
          name: "Example",
          setting: { path: ["accounts", "name.with.dots"], label: "Account" },
        },
      },
    });
  });

  it.each([
    { name: "unsafe characters", page: "channels?tab=all" },
    { name: "an overlong id", page: "a".repeat(65) },
    { name: "a Unicode case-folding character", page: "\u212A" },
  ])("drops UI context with $name without rejecting the turn", async ({ page }) => {
    const engine = makeVerifiedEngine();
    const handle = vi
      .spyOn(engine, "handle")
      .mockResolvedValue({ text: "Everything is healthy.", action: "none" });
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);

    const call = await callChat(makeContext(sessions), {
      sessionId: "s1",
      message: "Status please.",
      context: { page },
    });

    expect(call.ok).toBe(true);
    expect(handle).toHaveBeenCalledWith("Status please.");
  });

  it.each([
    { id: "bad?id", name: "Example" },
    { id: "example", name: "n".repeat(97) },
  ])("drops an invalid plugin reference while keeping the human turn", async (plugin) => {
    const engine = makeVerifiedEngine();
    const handle = vi.spyOn(engine, "handle").mockResolvedValue({ text: "Ready.", action: "none" });
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);
    const call = await callChat(makeContext(sessions), {
      sessionId: "s1",
      message: "Help with this",
      context: { page: "plugin-settings", plugin },
    });
    expect(call.ok).toBe(true);
    expect(handle).toHaveBeenCalledWith("Help with this", {
      uiContext: { page: "plugin-settings" },
    });
  });

  it("bounds escaped plugin reference data before forwarding it", async () => {
    const engine = makeVerifiedEngine();
    const handle = vi.spyOn(engine, "handle").mockResolvedValue({ text: "Ready.", action: "none" });
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);
    await callChat(makeContext(sessions), {
      sessionId: "s1",
      message: "Help with this",
      context: {
        page: "plugin-settings",
        plugin: {
          id: "example",
          name: "Example",
          setting: { path: Array(16).fill("\u0000".repeat(64)), label: "Large" },
        },
      },
    });
    expect(handle).toHaveBeenCalledWith("Help with this", {
      uiContext: { page: "plugin-settings", plugin: { id: "example", name: "Example" } },
    });
  });

  it("persists completed turns from the engine's sanitized history", async () => {
    const engine = new SystemAgentChatEngine({
      verifiedInference: requireVerifiedInferenceFixture(),
      deps: requireVerifiedInferenceDeps(),
      runAgentTurn: async () => ({ text: "Everything is healthy." }),
    });
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);

    const call = await callChat(makeContext(sessions), {
      sessionId: "s1",
      message: "How is this machine doing?",
      context: { page: "dashboard", plugin: { id: "example", name: "Example", installed: false } },
    });

    expect(call.payload).toMatchObject({ reply: "Everything is healthy." });
    expect(transcriptStoreMocks.appendTurn).toHaveBeenCalledTimes(2);
    expect(transcriptStoreMocks.appendTurn).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ role: "user", text: "How is this machine doing?" }),
    );
    expect(transcriptStoreMocks.appendTurn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ role: "assistant", text: "Everything is healthy." }),
    );
    expect(JSON.stringify(transcriptStoreMocks.appendTurn.mock.calls)).not.toMatch(
      /ui-context|plugin-reference|Example/,
    );
  });

  it("persists only the mask marker for a sensitive hosted-wizard answer", async () => {
    const engine = new SystemAgentChatEngine(
      {
        surface: "gateway",
        verifiedInference: requireVerifiedInferenceFixture(),
        deps: requireVerifiedInferenceDeps(),
        runAgentTurn: async () => null,
      },
      { wizardDependencies: { runChannelSetupWizard: runSensitiveChannelSetup } },
    );
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);
    const context = makeContext(sessions);

    const prompt = await callChat(context, { sessionId: "s1", message: "connect telegram" });
    expect(prompt.payload).toMatchObject({ sensitive: true, wizardInputPending: true });
    transcriptStoreMocks.appendTurn.mockClear();

    await callChat(context, { sessionId: "s1", message: "raw-secret-value" });

    const persisted = transcriptStoreMocks.appendTurn.mock.calls.map(([turn]) => turn);
    expect(persisted).toContainEqual(
      expect.objectContaining({ role: "user", text: "<redacted secret>" }),
    );
    expect(JSON.stringify(persisted)).not.toContain("raw-secret-value");
  });

  it("returns history oldest-first with default and explicit bounded limits", async () => {
    const turns = [
      { role: "user" as const, text: "one", at: 1 },
      { role: "assistant" as const, text: "two", at: 2 },
    ];
    transcriptStoreMocks.readTranscriptTailAsync.mockImplementation(async (limit: number) =>
      turns.slice(-limit),
    );
    const invoke = async (params: Record<string, unknown>) => {
      const { calls, respond } = makeRespond();
      await systemAgentHandler("openclaw.chat.history")({ params, respond } as never);
      return calls[0];
    };

    expect(await invoke({})).toEqual({ ok: true, payload: { turns }, error: undefined });
    expect(transcriptStoreMocks.readTranscriptTailAsync).toHaveBeenLastCalledWith(100);
    expect(await invoke({ limit: 1 })).toEqual({
      ok: true,
      payload: { turns: [turns[1]] },
      error: undefined,
    });
    expect((await invoke({ limit: 501 }))?.ok).toBe(false);
  });

  it.each(["revoked", "rejected"] as const)(
    "does not disclose %s pending history",
    async (outcome) => {
      const read =
        createDeferred<Awaited<ReturnType<typeof transcriptStoreMocks.readTranscriptTailAsync>>>();
      transcriptStoreMocks.readTranscriptTailAsync.mockReturnValueOnce(read.promise);
      let current = true;
      const { calls, respond } = makeRespond();
      const pending = systemAgentHandler("openclaw.chat.history")({
        params: {},
        respond,
        hasCurrentClientAuthority: () => current,
      } as never);
      expect(calls).toEqual([]);
      const error =
        outcome === "revoked" ? "Gateway requester authority changed" : "history reader refused";
      const rejected = expect(pending).rejects.toThrow(error);
      if (outcome === "revoked") {
        current = false;
        read.resolve([{ role: "assistant", text: "private history", at: 1 }]);
      } else {
        read.reject(new Error(error));
      }
      await rejected;
      expect(calls).toEqual([]);
    },
  );

  it("reuses a live session, then requires fresh fallback verification after failure", async () => {
    stubEngineOverview();
    const engine = new SystemAgentChatEngine({
      verifiedInference: requireVerifiedInferenceFixture(),
      runAgentTurn: async () => {
        throw new SystemAgentInferenceUnavailableError("agent-turn", [
          new Error("workspace owner openclaw is missing from the roster"),
        ]);
      },
      deps: requireVerifiedInferenceDeps(),
    });
    const dispose = vi.spyOn(engine, "dispose").mockResolvedValue();
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);
    const context = makeContext(sessions);

    const failed = await callChat(context, { sessionId: "s1", message: "status please" });

    expect(failed).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("workspace owner openclaw is missing from the roster"),
        details: { code: "system_agent_session_invalidated" },
      },
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(sessions.has("s1")).toBe(false);
    expect(inferenceFallbackMocks.verify).not.toHaveBeenCalled();

    const retried = await callChat(context, { sessionId: "s1" });

    expect(retried.ok).toBe(true);
    expect(inferenceFallbackMocks.verify).toHaveBeenCalledOnce();
    expect(sessions.has("s1")).toBe(true);
  });

  it("does not relabel unrelated session failures as inference errors", async () => {
    const engine = makeVerifiedEngine();
    vi.spyOn(engine, "handle").mockRejectedValue(new Error("wizard bug"));
    const sessions = new Map<string, SystemAgentChatSession>([["s1", seededSession({ engine })]]);

    await expect(
      callChat(makeContext(sessions), { sessionId: "s1", message: "status please" }),
    ).rejects.toThrow("wizard bug");
    expect(sessions.has("s1")).toBe(true);
  });
});
