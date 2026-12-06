import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ResolveContextEngineOptions } from "../../../context-engine/registry.js";
import type { callGateway } from "../../../gateway/call.js";
import { bindGatewayLifecycleRequest } from "../../../gateway/server-recovery-runtime-context.js";
import type { PluginRegistry } from "../../../plugins/registry-types.js";
import { createLazyImportLoader, createLazyPromiseLoader } from "../../../shared/lazy-promise.js";
import { importRuntimeModule } from "../../../shared/runtime-import.js";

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
const preparedModelRuntimeLoader = createLazyPromiseLoader(
  () => import("../../prepared-model-runtime.js"),
);
const preparedPluginLifetimeLoader = createLazyPromiseLoader(
  () => import("../../prepared-model-runtime.plugin-lifetime.js"),
);

export const loadSubagentAnnounceModule = subagentAnnounceLoader.load;
export const loadSubagentBrowserCleanupModule = browserCleanupLoader.load;
export const callSubagentRegistryGateway: typeof callGateway = (request) =>
  bindGatewayLifecycleRequest()(request);

export type SubagentRegistryPluginRuntime = {
  registry: PluginRegistry | undefined;
  release: () => Promise<void>;
};

export async function acquireSubagentRegistryPluginRuntime(params: {
  config: OpenClawConfig;
  workspaceDir?: string;
  allowGatewaySubagentBinding?: boolean;
}): Promise<SubagentRegistryPluginRuntime> {
  const [runtimePlugins, preparedRuntime, pluginLifetime] = await Promise.all([
    subagentRegistryPluginRuntimeLoader.load(),
    preparedModelRuntimeLoader.load(),
    preparedPluginLifetimeLoader.load(),
  ]);
  // Cleanup runs after the turn: the current bindable registry already holds its hooks and
  // context engines, so a full reload (tens of seconds of plugin capture) is avoided. Selection
  // and retention are synchronous, so a republish cannot dispose the borrowed generation first.
  const published = preparedRuntime.listPublishedBindablePluginGenerations();
  const registry = runtimePlugins.loadAgentRuntimePluginRegistryHandle({
    ...params,
    reuseBindableRegistry: {
      published: published.flatMap(({ pluginRegistry }) =>
        pluginRegistry ? [pluginRegistry] : [],
      ),
    },
  });
  const borrowed = published.find(({ pluginRegistry }) => pluginRegistry === registry);
  return {
    registry,
    release: borrowed ? pluginLifetime.retainPreparedPluginGeneration(borrowed) : async () => {},
  };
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
  preparedModelRuntimeLoader.clear();
  preparedPluginLifetimeLoader.clear();
  subagentAnnounceLoader.clear();
  browserCleanupLoader.clear();
}
