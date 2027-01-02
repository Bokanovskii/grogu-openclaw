import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runQaSuiteCommand = vi.hoisted(() => vi.fn());
const resolveLiveTransportQaScenarioIds = vi.hoisted(() => vi.fn());
const runFlowWorkers = vi.hoisted(() =>
  vi.fn<typeof import("../../suite-run-standard.js").runQaFlowSuiteStandard>(),
);

vi.mock("../../cli.runtime.js", () => ({ runQaSuiteCommand }));
vi.mock("../../suite-run-standard.js", () => ({ runQaFlowSuiteStandard: runFlowWorkers }));
vi.mock("../../suite-run-isolated.js", () => ({ runQaFlowSuiteIsolated: runFlowWorkers }));
vi.mock("./scenario-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scenario-selection.js")>()),
  resolveLiveTransportQaScenarioIds,
}));

import {
  runLiveTransportQaSuiteCommand,
  runStandardLiveTransportQaSuiteCommand,
} from "./live-transport-suite.runtime.js";

describe("live transport suite runtime", () => {
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_QA_CREDENTIAL_SOURCE", "");
    vi.stubEnv("OPENCLAW_QA_CREDENTIAL_ROLE", "");
    vi.stubEnv("OPENCLAW_QA_MATRIX_DISABLE_FORCE_EXIT", "1");
    vi.clearAllMocks();
    runQaSuiteCommand.mockReset();
    resolveLiveTransportQaScenarioIds.mockReset();
    runFlowWorkers.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("normalizes one live command into the shared suite host", async () => {
    const options = {
      repoRoot: "/repo",
      outputDir: ".artifacts/slack",
      primaryModel: "openai/gpt-5.5",
      alternateModel: "openai/gpt-5.5-alt",
      fastMode: true,
      allowFailures: true,
      failFast: true,
      credentialFile: "/secure/slack-qa.json",
      credentialSource: " convex ",
      credentialRole: " ci ",
      sutAccountId: "slack-sut",
    };
    await runLiveTransportQaSuiteCommand({
      channelId: "slack",
      defaultProviderMode: "live-frontier",
      options: { ...options },
      selectScenarioIds: ({ primaryModel, providerMode, scenarioIds }) => {
        expect(primaryModel).toBe("openai/gpt-5.5");
        expect(providerMode).toBe("live-frontier");
        expect(scenarioIds).toBeUndefined();
        return ["slack-canary"];
      },
    });

    expect(runQaSuiteCommand).toHaveBeenCalledWith({
      ...options,
      providerMode: "live-frontier",
      channelDriver: "live",
      channel: "slack",
      scenarioIds: ["slack-canary"],
      credentialSource: "convex",
      credentialRole: "ci",
      explicitScenarioSelection: false,
    });
  });

  it("propagates selection context through the standard suite owner", async () => {
    const channelId = "discord";
    const scenarioId = "discord-canary";
    resolveLiveTransportQaScenarioIds.mockReturnValueOnce([scenarioId]);

    await runStandardLiveTransportQaSuiteCommand({
      channelId,
      options: {
        primaryModel: "openai/custom-selection-model",
        profile: "all",
        providerMode: "mock-openai",
        scenarioIds: [scenarioId, scenarioId],
      },
    });

    expect(resolveLiveTransportQaScenarioIds).toHaveBeenLastCalledWith({
      channelId,
      primaryModel: "openai/custom-selection-model",
      profile: "all",
      providerMode: "mock-openai",
      scenarioIds: [scenarioId, scenarioId],
      supportsModuleFlows: true,
    });
    expect(runQaSuiteCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: channelId,
        primaryModel: "openai/custom-selection-model",
        providerMode: "mock-openai",
        scenarioIds: [scenarioId],
        explicitScenarioSelection: true,
      }),
    );
  });

  it("normalizes the shared credential source environment override", async () => {
    vi.stubEnv("OPENCLAW_QA_CREDENTIAL_SOURCE", " convex ");

    await runLiveTransportQaSuiteCommand({
      channelId: "buzz",
      defaultProviderMode: "mock-openai",
      options: {},
      selectScenarioIds: () => ["channel-canary"],
    });

    expect(runQaSuiteCommand).toHaveBeenCalledWith(
      expect.objectContaining({ credentialSource: "convex" }),
    );
  });

  it("rejects shared credentials for disposable transports", async () => {
    await expect(
      runLiveTransportQaSuiteCommand({
        channelId: "matrix",
        credentialMode: "env-only",
        defaultProviderMode: "live-frontier",
        envCredentialReason: "its homeserver is disposable and local.",
        laneLabel: "Matrix",
        options: { credentialSource: "convex" },
        selectScenarioIds: () => ["channel-chat-baseline"],
      }),
    ).rejects.toThrow(
      "QA Lab Matrix supports only --credential-source env because its homeserver is disposable and local.",
    );
    await expect(
      runLiveTransportQaSuiteCommand({
        channelId: "matrix",
        credentialMode: "env-only",
        defaultProviderMode: "live-frontier",
        laneLabel: "Matrix",
        options: { credentialRole: "ci" },
        selectScenarioIds: () => ["channel-chat-baseline"],
      }),
    ).rejects.toThrow("QA Lab Matrix does not use credential roles.");
    expect(runQaSuiteCommand).not.toHaveBeenCalled();
  });

  it("rejects unknown provider modes before suite dispatch", async () => {
    await expect(
      runLiveTransportQaSuiteCommand({
        channelId: "discord",
        defaultProviderMode: "live-frontier",
        options: { providerMode: "unknown" },
        selectScenarioIds: () => ["discord-canary"],
      }),
    ).rejects.toThrow("unknown QA provider mode: unknown");
    expect(runQaSuiteCommand).not.toHaveBeenCalled();
  });
});
