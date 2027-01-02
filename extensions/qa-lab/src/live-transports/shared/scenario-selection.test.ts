import { beforeEach, describe, expect, it, vi } from "vitest";

const { resolveExecutionSelection, resolveProfileScenarios } = vi.hoisted(() => ({
  resolveExecutionSelection: vi.fn(),
  resolveProfileScenarios: vi.fn(),
}));

vi.mock("../../profile-planning.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../profile-planning.js")>();
  return {
    ...actual,
    resolveQaProfileScenarios: (...args: Parameters<typeof actual.resolveQaProfileScenarios>) => {
      resolveProfileScenarios(...args);
      return actual.resolveQaProfileScenarios(...args);
    },
    resolveQaRunProfileExecutionSelection: (
      ...args: Parameters<typeof actual.resolveQaRunProfileExecutionSelection>
    ) => {
      resolveExecutionSelection(...args);
      return actual.resolveQaRunProfileExecutionSelection(...args);
    },
  };
});

import { resolveCatalogLiveTransportQaScenarioIds } from "./scenario-selection.js";

const MOCK_LANE = {
  providerMode: "mock-openai" as const,
  primaryModel: "mock-openai/gpt-5.6-luna",
};

describe("live transport QA scenario selection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { channelId: "matrix", scenarioId: "whatsapp-whoami-command", mismatch: "channel=whatsapp" },
    {
      channelId: "telegram",
      scenarioId: "anthropic-opus-api-key-smoke",
      mismatch: "provider=anthropic",
    },
  ] as const)(
    "rejects $scenarioId from the $channelId lane",
    ({ channelId, scenarioId, mismatch }) => {
      expect(() =>
        resolveCatalogLiveTransportQaScenarioIds({
          ...MOCK_LANE,
          channelId,
          scenarioIds: [scenarioId],
        }),
      ).toThrow(mismatch);
    },
  );

  it.each([
    { channelId: "matrix", scenarioId: "thread-follow-up" },
    { channelId: "telegram", scenarioId: "channel-canary" },
    { channelId: "telegram", scenarioId: "channel-message-flows" },
  ] as const)(
    "keeps $scenarioId eligible through both $channelId drivers",
    ({ channelId, scenarioId }) => {
      const selectForDriver = (channelDriver: "crabline" | "live") =>
        resolveCatalogLiveTransportQaScenarioIds({
          ...MOCK_LANE,
          channelId,
          channelDriver,
          scenarioIds: [scenarioId],
        });

      expect(selectForDriver("live")).toEqual([scenarioId]);
      expect(selectForDriver("crabline")).toEqual([scenarioId]);
    },
  );

  it.each([
    {
      channelId: "buzz",
      scenarioIds: ["channel-canary", "channel-mention-gating"],
    },
    { channelId: "msteams", scenarioIds: ["channel-canary"] },
  ])("keeps the $channelId plugin defaults eligible", ({ channelId, scenarioIds }) => {
    expect(
      resolveCatalogLiveTransportQaScenarioIds({
        ...MOCK_LANE,
        channelId,
        channelDriver: "live",
        scenarioIds,
      }),
    ).toEqual(scenarioIds);
  });

  it("rejects the shared channel canary on unsupported Discord drivers", () => {
    expect(() =>
      resolveCatalogLiveTransportQaScenarioIds({
        ...MOCK_LANE,
        channelId: "discord",
        channelDriver: "crabline",
        scenarioIds: ["channel-canary"],
      }),
    ).toThrow(
      "selected QA scenario(s) do not match the current QA lane: channel-canary (channel=qa-channel|telegram|buzz|msteams)",
    );
  });
});
