import { appendRuntimePluginToolGrant } from "../plugins/tool-grant-allowlist.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";

export function resolveCodingPluginToolPolicy(
  { policy }: ResolvedConversationCapabilityProfile,
  ownerOnlyCoreToolDenylist: readonly string[],
) {
  return {
    pluginToolAllowlist: appendRuntimePluginToolGrant(
      policy.explicitToolAllowlist,
      policy.runtimePluginToolGrant,
    ),
    pluginToolDenylist: [...policy.explicitToolDenylist, ...ownerOnlyCoreToolDenylist],
  };
}
