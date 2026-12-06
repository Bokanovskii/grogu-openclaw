import { scopePreparedModelRuntimeLease } from "../../src/agents/prepared-model-runtime-generation-scope.js";
import type { PreparedModelRuntimeInput } from "../../src/agents/prepared-model-runtime.types.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";

type TurnRuntimeScope = {
  config: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
};

/**
 * The confined prepared runtime used by paths that do not inherit a shared turn lease.
 */
export function protectedTurnRuntimeInput(
  scope: TurnRuntimeScope,
  provider: string,
  modelId: string,
): PreparedModelRuntimeInput {
  return {
    ...scope,
    allowGatewaySubagentBinding: false,
    runtimePluginSelections: [{ provider, modelId, runtime: "openclaw" }],
  };
}

/** Keeps one confined registry for the full, fixed protected provider set. */
export function createProtectedSharedTurnRuntime(
  scope: Omit<TurnRuntimeScope, "agentId">,
  models: readonly { provider: string }[],
) {
  const providerIds = new Set(models.map((model) => model.provider));
  const runtimePluginSelections = [...providerIds].map((provider) => ({
    provider,
    modelId: "",
    runtime: "openclaw" as const,
  }));
  async function acquire(agentId: string, signal?: AbortSignal) {
    const { acquireAgentRunPreparedModelRuntime } =
      await import("../../src/agents/prepared-model-runtime.js");
    return scopePreparedModelRuntimeLease(
      await acquireAgentRunPreparedModelRuntime(
        { ...scope, agentId, allowGatewaySubagentBinding: false, runtimePluginSelections },
        { catalogMode: "static", abortSignal: signal },
      ),
    );
  }
  return {
    async warm(agentId: string) {
      await using _ = await acquire(agentId);
    },
    async run<T>(agentId: string, provider: string, signal: AbortSignal, run: () => Promise<T>) {
      if (!providerIds.has(provider)) {
        return await run();
      }
      let prepared: Awaited<ReturnType<typeof acquire>>;
      try {
        prepared = await acquire(agentId, signal);
      } catch {
        signal.throwIfAborted();
        process.stderr.write(
          "Shared protected model runtime unavailable; preparing the requested model.\n",
        );
        return await run();
      }
      await using runtime = prepared;
      signal.throwIfAborted();
      return await runtime.run(run);
    },
  };
}
