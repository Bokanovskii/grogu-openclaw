import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ResolveContextEngineOptions } from "../../../context-engine/registry.js";
import type { callGateway } from "../../../gateway/call.js";
import { bindGatewayLifecycleRequest } from "../../../gateway/server-recovery-runtime-context.js";
import type { PluginRegistry } from "../../../plugins/registry-types.js";
import { getPluginRuntimeGenerationRegistry } from "../../../plugins/runtime/generation-state.js";
import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { createLazyImportLoader, createLazyPromiseLoader } from "../../../shared/lazy-promise.js";
import { importRuntimeModule } from "../../../shared/runtime-import.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../../agent-scope.js";

const subagentAnnounceLoader = createLazyImportLoader(
  () => import("../announce/subagent-announce.js"),
);
const browserCleanupLoader = createLazyImportLoader(
  () => import("../../../browser-lifecycle-cleanup.js"),
);
const subagentRegistryRuntimeLoader = createLazyPromiseLoader(() =>
  importRuntimeModule<typeof import("./subagent-registry.runtime.js")>(import.meta.url, [
    "./subagent-registry.runtime",
    ".js",
  ]),
);
const subagentRegistryPluginRuntimeLoader = createLazyPromiseLoader(
  () => import("../../runtime-plugins.js"),
);
const subagentPreparedRuntimeLoader = createLazyPromiseLoader(
  () => import("../../prepared-model-runtime.js"),
);

export const loadSubagentAnnounceModule = subagentAnnounceLoader.load;
export const loadSubagentBrowserCleanupModule = browserCleanupLoader.load;
export const callSubagentRegistryGateway: typeof callGateway = (request) =>
  bindGatewayLifecycleRequest()(request);

export async function acquireSubagentRegistryPluginRuntimeHandle(params: {
  config: OpenClawConfig;
  childSessionKey: string;
  agentDir?: string;
  workspaceDir?: string;
  allowGatewaySubagentBinding?: boolean;
}): Promise<{ registry: PluginRegistry | undefined; [Symbol.asyncDispose](): Promise<void> }> {
  const agentId = parseAgentSessionKey(params.childSessionKey)?.agentId;
  if (agentId) {
    // Completion retains its actor's admitted source without changing artifact policy or bindings.
    const prepared = await subagentPreparedRuntimeLoader.load();
    const retained = await prepared.acquireAgentRuntimeCleanupRegistries(
      params.agentDir ?? resolveAgentDir(params.config, agentId),
      {
        config: params.config,
        agentId,
        workspaceDir: params.workspaceDir ?? resolveAgentWorkspaceDir(params.config, agentId),
        registry: getPluginRuntimeGenerationRegistry(),
      },
    );
    const registry = retained.registries[0];
    if (registry) {
      return {
        registry,
        [Symbol.asyncDispose]: () => retained[Symbol.asyncDispose](),
      };
    }
    await retained[Symbol.asyncDispose]();
  }
  const registry = (
    await subagentRegistryPluginRuntimeLoader.load()
  ).loadAgentRuntimePluginRegistryHandle(params);
  return { registry, async [Symbol.asyncDispose]() {} };
}

export async function resolveSubagentRegistryContextEngine(
  cfg: OpenClawConfig,
  options?: ResolveContextEngineOptions,
) {
  const runtime = await subagentRegistryRuntimeLoader.load();
  return await runtime.resolveContextEngine(cfg, {
    ...options,
    initialize: runtime.ensureContextEnginesInitialized,
  });
}

export function resetSubagentRegistryRuntimeLoadersForTests() {
  subagentRegistryRuntimeLoader.clear();
  subagentRegistryPluginRuntimeLoader.clear();
  subagentPreparedRuntimeLoader.clear();
  subagentAnnounceLoader.clear();
  browserCleanupLoader.clear();
}
