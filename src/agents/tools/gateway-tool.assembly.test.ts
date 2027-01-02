import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOpenClawCodingTools } from "../agent-tools.js";
import "../test-helpers/fast-coding-tools.js";
import type { AnyAgentTool } from "./common.js";

vi.mock("../openclaw-plugin-tools.js", () => ({
  resolveOpenClawPluginToolsForOptions: () => [],
}));

type AssemblyOptions = NonNullable<Parameters<typeof createOpenClawCodingTools>[0]>;

function createTools(config: OpenClawConfig, options: AssemblyOptions = {}) {
  return createOpenClawCodingTools({
    config: {
      ...config,
      agents: config.agents ?? { entries: { main: {} } },
    },
    sessionKey: "agent:main:main",
    senderIsOwner: true,
    modelProvider: "openai",
    modelId: "gpt-5.6-sol",
    disableMessageTool: true,
    wrapBeforeToolCallHook: false,
    toolConstructionPlan: {
      includeBaseCodingTools: false,
      includeShellTools: false,
      includeChannelTools: false,
      includeOpenClawTools: true,
      includePluginTools: false,
    },
    ...options,
  });
}

function gatewayActions(tools: AnyAgentTool[]) {
  const parameters = tools.find((tool) => tool.name === "gateway")?.parameters as
    | {
        properties: { action: { enum: string[] } };
      }
    | undefined;
  return parameters?.properties.action.enum ?? [];
}

describe("assembled Gateway configuration read capability", () => {
  beforeEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it.each(["coding"] as const)(
    "omits the gateway tool in the %s profile without config reads",
    (profile) => {
      const tools = createTools({ tools: { profile } });

      expect(tools.map((tool) => tool.name)).not.toContain("gateway");
    },
  );

  it.each([undefined, "full"] as const)(
    "retains existing config read authority with profile %s",
    (profile) => {
      expect(gatewayActions(createTools({ tools: { profile } }))).toEqual([
        "config.get",
        "config.schema.lookup",
      ]);
    },
  );

  it.each(["group:automation", "gate*"])(
    "retains explicit config read authority from alsoAllow %s",
    (grant) => {
      expect(
        gatewayActions(createTools({ tools: { profile: "coding", alsoAllow: [grant] } })),
      ).toContain("config.get");
    },
  );

  it.each([{ alsoAllow: ["session_status"] }])(
    "does not widen config reads from alsoAllow $alsoAllow",
    ({ alsoAllow }) => {
      expect(gatewayActions(createTools({ tools: { profile: "coding", alsoAllow } }))).toEqual([]);
    },
  );

  it.each([
    { mainGrant: true, providerGrant: false, configRead: false },
    { mainGrant: false, providerGrant: true, configRead: false },
    { mainGrant: true, providerGrant: true, configRead: true },
  ])(
    "requires config read grants in both limited profiles: main=$mainGrant provider=$providerGrant",
    ({ mainGrant, providerGrant, configRead }) => {
      const actions = gatewayActions(
        createTools({
          tools: {
            profile: "coding",
            ...(mainGrant ? { alsoAllow: ["gateway"] } : {}),
            byProvider: {
              openai: {
                profile: "minimal",
                ...(providerGrant ? { alsoAllow: ["gateway"] } : {}),
              },
            },
          },
        }),
      );

      expect(actions.includes("config.get")).toBe(configRead);
    },
  );

  it.each(["coding"] as const)(
    "uses the %s policy agent's authority rather than the execution agent's",
    (policyProfile) => {
      const actions = gatewayActions(
        createTools(
          {
            session: { scope: "global" },
            agents: {
              ownership: "explicit",
              entries: {
                main: { tools: { profile: policyProfile } },
                execution: { tools: { profile: "full" } },
              },
            },
          },
          {
            agentId: "execution",
            policyAgentId: "main",
            sessionKey: "global",
            runSessionKey: "agent:execution:main",
          },
        ),
      );

      expect(actions).toEqual([]);
    },
  );

  it.each([
    { name: "explicit deny", tools: { deny: ["gateway"] } },
    { name: "restrictive allow", tools: { allow: ["session_status"] } },
    { name: "provider deny", tools: { byProvider: { openai: { deny: ["gateway"] } } } },
  ])("preserves $name restrictions", ({ tools }) => {
    expect(
      createTools({ tools: { profile: "coding", ...tools } }).map((tool) => tool.name),
    ).not.toContain("gateway");
  });

  it.each([
    { name: "non-owner", options: { senderIsOwner: false } },
    {
      name: "subagent",
      options: { sessionKey: "agent:main:subagent:worker", senderIsOwner: true },
    },
    {
      name: "conversation allowlist",
      options: { conversationToolPolicy: { allow: ["session_status"] } },
    },
    {
      name: "runtime allowlist",
      options: { runtimeToolAllowlist: ["session_status"], inheritRuntimeToolAllowlist: true },
    },
  ])("preserves the $name boundary", ({ options }) => {
    expect(
      createTools({ tools: { profile: "coding" } }, options).map((tool) => tool.name),
    ).not.toContain("gateway");
  });
});
