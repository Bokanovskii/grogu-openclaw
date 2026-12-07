import { describeToolsWithSiblings } from "../../src/agents/agent-tools.deferred-followup.js";
import { applyModelProviderToolPolicy } from "../../src/agents/agent-tools.model-provider-policy.js";
import { resolveCodingPluginToolPolicy } from "../../src/agents/agent-tools.plugin-policy.js";
import { normalizeToolDefinitionParameters } from "../../src/agents/agent-tools.schema.js";
import { resolveConversationCapabilityProfile } from "../../src/agents/conversation-capability-profile.js";
import { resolveCoreToolFactoryFamily } from "../../src/agents/core-tool-factory-descriptors.js";
import { applyEmbeddedAttemptToolsAllow } from "../../src/agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { resolveLocalModelLeanPreserveToolNames } from "../../src/agents/local-model-lean.js";
import { declareOpenClawPluginToolsForOptions } from "../../src/agents/openclaw-plugin-tools.js";
import { filterToolsByClientCaps } from "../../src/agents/openclaw-tools.client-caps.js";
import { createEmbeddedMessageInvocationPolicy } from "../../src/agents/scheduled-message-invocation.js";
import { buildDeclaredToolAllowlistContext } from "../../src/agents/tool-policy-declared-context.js";
import { conversationToolDefinitions } from "../../src/agents/tools/conversation-tools.js";
import { installedSkillReadDefinition } from "../../src/agents/tools/installed-skill-tools.js";
import { prepareSessionPortalToolAccess } from "../../src/agents/tools/session-portal-target.js";
import { declareSessionsHistoryTool } from "../../src/agents/tools/sessions-history-tool.js";
import { declareSessionsListTool } from "../../src/agents/tools/sessions-list-tool.js";
import { declareSessionsSearchTool } from "../../src/agents/tools/sessions-search-tool.js";
import { declareSessionsSendTool } from "../../src/agents/tools/sessions-send-tool.js";
import { declarePrivateWidgetTool } from "../../src/canvas/widget-tool.js";
import { collectClawToolPolicyCandidates } from "../../src/claws/tool-policy-candidates.js";
import { resolveControlUiSessionLinkBase } from "../../src/config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { isEmbeddedMode } from "../../src/infra/embedded-mode.js";
import type { MemoryAudience } from "../../src/plugins/memory-provider-types.js";
import { copyPluginToolMeta, getPluginToolMeta } from "../../src/plugins/tool-metadata.js";
import type { PluginToolDeclaration } from "../../src/plugins/tool-types.js";
import { projectNativeToolDefinitions } from "./native-protected-turn.js";

type NativeToolPolicy = {
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  workspaceDir: string;
  names: string[];
  memoryAudience?: MemoryAudience;
  memoryAudienceKind?: MemoryAudience["kind"];
  hasInstalledSkills: boolean;
  canPostResult: boolean;
  senderIsOwner?: boolean;
  runtimePluginToolGrant?: Parameters<
    typeof resolveConversationCapabilityProfile
  >[0]["runtimePluginToolGrant"];
  declarationPolicies: Readonly<Record<string, unknown>>;
  preparedModelRuntime?: NonNullable<
    Parameters<typeof declareOpenClawPluginToolsForOptions>[0]["options"]
  >["preparedModelRuntime"];
};

/** Declare the protected native surface from admitted facts, within the retained plugin generation. */
export function declareProtectedNativeTools(policy: NativeToolPolicy) {
  const { config, agentId, sessionKey, sessionId, names } = policy;
  const embedded = isEmbeddedMode();
  const linkOptions = { sessionLinkBase: resolveControlUiSessionLinkBase(config) };
  const coreDefinitions: PluginToolDeclaration[] = [
    installedSkillReadDefinition,
    declarePrivateWidgetTool(),
    declareSessionsListTool({ ...linkOptions, supportsActiveOnly: !embedded }),
    declareSessionsHistoryTool(linkOptions),
    declareSessionsSearchTool(linkOptions),
    ...(embedded
      ? []
      : [
          ...Object.values(conversationToolDefinitions),
          declareSessionsSendTool(false, policy.canPostResult),
        ]),
  ];
  const supportedCore = new Set(coreDefinitions.map((tool) => tool.name));
  if (
    collectClawToolPolicyCandidates(config).length ||
    names.some((name) => resolveCoreToolFactoryFamily(name) && !supportedCore.has(name))
  ) {
    return undefined;
  }
  const coreCandidates = coreDefinitions.filter(
    (tool) => policy.hasInstalledSkills || tool !== installedSkillReadDefinition,
  );
  const capabilityProfile = resolveConversationCapabilityProfile({
    ...policy,
    runtimeToolAllowlist: names,
  });
  const { ownerOnlyCoreToolDenylist, ownerOnlyCoreToolPolicy } = prepareSessionPortalToolAccess({
    agentId,
    sessionKey,
    senderIsOwner: policy.senderIsOwner,
    sandboxed: false,
    hasAutomationGrant: false,
  });
  const pluginPolicy = resolveCodingPluginToolPolicy(capabilityProfile, ownerOnlyCoreToolDenylist);
  const clientCaps = ["inline-widgets"];
  const plugins = declareOpenClawPluginToolsForOptions({
    options: {
      ...pluginPolicy,
      config,
      agentSessionKey: sessionKey,
      sessionId,
      workspaceDir: capabilityProfile.workspace.workspaceRoot,
      requesterAgentIdOverride: agentId,
      senderIsOwner: policy.senderIsOwner,
      memoryAudience: policy.memoryAudience,
      preparedModelRuntime: policy.preparedModelRuntime,
      clientCaps,
    },
    resolvedConfig: config,
    existingToolNames: new Set(coreCandidates.map((tool) => tool.name)),
    admittedNames: names,
    declarationPolicies: policy.declarationPolicies,
    declarationMemoryAudienceKind: policy.memoryAudienceKind,
  });
  if (!plugins) {
    return undefined;
  }
  const candidates = applyModelProviderToolPolicy(
    filterToolsByClientCaps([...coreCandidates, ...plugins], clientCaps),
    {
      config,
      agentId: capabilityProfile.policy.agentId,
      sessionKey,
      localModelLeanPreserveToolNames: resolveLocalModelLeanPreserveToolNames({
        toolNames: capabilityProfile.policy.explicitToolOverrideAllowlist,
      }),
    },
  );
  const authorized = createEmbeddedMessageInvocationPolicy({
    config,
    capabilityProfile,
    runtimeProfileAlsoAllow: [],
    toolSearchControlAllowlist: [],
    ownerOnlyCoreToolPolicy,
    catalog: () => ({
      tools: candidates,
      declaredToolAllowlist: buildDeclaredToolAllowlistContext({
        config,
        workspaceDir: capabilityProfile.workspace.workspaceRoot,
        toolDenylist: pluginPolicy.pluginToolDenylist,
      }),
    }),
    isAvailable: () => false,
  }).filter();
  const normalized = authorized.map((tool) =>
    copyPluginToolMeta(tool, normalizeToolDefinitionParameters(tool)),
  );
  const described = describeToolsWithSiblings(normalized).map((tool, index) => {
    const source = normalized[index];
    return source && source !== tool ? copyPluginToolMeta(source, tool) : tool;
  });
  const permitted = applyEmbeddedAttemptToolsAllow(described, names, {
    toolMeta: getPluginToolMeta,
  });
  return projectNativeToolDefinitions(new Map(permitted.map((tool) => [tool.name, tool])).values());
}
