// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../config/plugin-auto-enable.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { isPluginRegistryRetired } from "../plugins/registry-lifecycle.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import {
  acquireAgentRunPreparedModelRuntime,
  acquireAgentRuntimeCleanupRegistries,
  getPreparedModelRuntimeSnapshot,
  listPublishedBindablePluginGenerations,
  loadPublishedGatewayReplyDispatchRuntime,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";
import { acquireSubagentRegistryPluginRuntime } from "./subagents/registry/subagent-registry-deps.js";

const fixture = usePreparedModelRuntimeHarness({ label: "prepared-model-runtime" });
const { mocks } = fixture;

beforeEach(() => {
  mocks.configuredAgentIds = ["default"];
});

async function publishGateway() {
  const config = { agents: { defaults: { model: "openai/gpt-5.5" } } };
  await refreshPreparedModelRuntimeSnapshots(config, {
    catalogMode: "static",
    gatewayLifecycle: true,
  });
  return {
    agentId: "default",
    agentDir: fixture.state.agentDir("default"),
    config,
    workspaceDir: "/tmp/unused-workspace",
  };
}

describe("prepared model runtime Gateway leases", () => {
  it("borrows a configured generation and warms an uncovered provider once for forced OpenClaw runs", async () => {
    const config = {
      agents: { defaults: { model: "configured-provider/primary" } },
      plugins: {
        slots: { memory: "none" },
        entries: {
          "configured-plugin": { enabled: true },
          "additional-plugin": { enabled: true },
        },
      },
    };
    const configuredRegistry = createEmptyPluginRegistry();
    configuredRegistry.plugins.push(
      createPluginRecord({ id: "configured-plugin", imported: true }),
    );
    const additionalRegistry = createEmptyPluginRegistry();
    additionalRegistry.plugins.push(
      createPluginRecord({ id: "additional-plugin", imported: true }),
    );
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation((params) =>
      params.selections?.some(
        (selection: { provider: string }) => selection.provider === "additional-provider",
      )
        ? additionalRegistry
        : configuredRegistry,
    );
    const metadata = createPluginMetadataSnapshot({
      config,
      manifestRegistry: makeRegistry([
        {
          id: "configured-plugin",
          origin: "bundled",
          channels: [],
          providers: ["configured-provider"],
        },
        {
          id: "additional-plugin",
          origin: "bundled",
          channels: [],
          providers: ["additional-provider"],
        },
      ]),
    });
    await refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
      pluginMetadataSnapshot: {
        ...metadata,
        owners: {
          ...metadata.owners,
          providers: new Map([
            ["configured-provider", ["configured-plugin"]],
            ["additional-provider", ["additional-plugin"]],
          ]),
        },
      },
    });
    const published = expectDefined(
      await loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }),
      "configured dispatch runtime",
    );
    const input = {
      config,
      agentId: "default",
      agentDir: published.agentDir,
      workspaceDir: published.workspaceDir,
    };
    const configured = expectDefined(getPreparedModelRuntimeSnapshot(input), "configured snapshot");
    const loadsBeforeRun = mocks.loadAgentRuntimePluginRegistryHandle.mock.calls.length;
    await using covered = await acquireAgentRunPreparedModelRuntime({
      ...input,
      runtimePluginSelections: [
        { provider: "configured-provider", modelId: "utility", runtime: "openclaw" },
      ],
    });
    expect(covered.snapshot).toBe(configured);
    expect(covered.pluginGeneration).toBe(published.pluginGeneration);
    expect(mocks.loadAgentRuntimePluginRegistryHandle).toHaveBeenCalledTimes(loadsBeforeRun);

    const runAdditionalModel = async (modelId: string) => {
      const request = {
        ...input,
        runtimePluginSelections: [
          { provider: "additional-provider", modelId, runtime: "openclaw" },
        ],
      };
      await using lease = await acquireAgentRunPreparedModelRuntime(request);
      expect(lease.snapshot).not.toBe(configured);
      expect(lease.snapshot.pluginRegistry).toBe(additionalRegistry);
      expect(getPreparedModelRuntimeSnapshot(request)?.pluginRegistry).toBe(additionalRegistry);
      return lease.pluginGeneration;
    };
    const warmed = await runAdditionalModel("utility");
    expect(warmed).not.toBe(published.pluginGeneration);
    const next = await runAdditionalModel("account-model");
    expect(mocks.loadAgentRuntimePluginRegistryHandle).toHaveBeenCalledTimes(loadsBeforeRun + 1);
    expect(next).toBe(warmed);
    await using inferred = await acquireAgentRunPreparedModelRuntime({
      ...input,
      runtimePluginSelections: [{ provider: "additional-provider", modelId: "account-model" }],
    });
    expect(inferred.pluginGeneration).not.toBe(warmed);
    expect(getPreparedModelRuntimeSnapshot(input)).toBe(configured);
    expect(await loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" })).toBe(published);
  });

  it("lists only binding-capable configured publications for cleanup reuse", async () => {
    const config = { agents: { defaults: { model: "openai/gpt-5.5" } } };
    const publishedRegistry = async (allowGatewaySubagentBinding: boolean) => {
      await refreshPreparedModelRuntimeSnapshots(config, {
        catalogMode: "static",
        gatewayLifecycle: true,
        allowGatewaySubagentBinding,
      });
      return expectDefined(
        await loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }),
        "configured dispatch runtime",
      ).pluginGeneration.pluginRegistry;
    };

    const listed = () =>
      listPublishedBindablePluginGenerations().map(({ pluginRegistry }) => pluginRegistry);
    const confined = await publishedRegistry(false);
    expect(listed()).not.toContain(confined);
    const bindable = await publishedRegistry(true);
    expect(listed()).toEqual([bindable]);
  });

  it("keeps a borrowed configured generation alive until cleanup releases it", async () => {
    const publish = async (model: string) => {
      await refreshPreparedModelRuntimeSnapshots(
        { agents: { defaults: { model } } },
        { catalogMode: "static", gatewayLifecycle: true, allowGatewaySubagentBinding: true },
      );
      return expectDefined(listPublishedBindablePluginGenerations()[0], "bindable generation");
    };
    const borrowed = await publish("openai/gpt-5.5");
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(
      (params: { reuseBindableRegistry?: { published: readonly unknown[] } }) =>
        params.reuseBindableRegistry?.published[0] ?? createEmptyPluginRegistry(),
    );
    const runtime = await acquireSubagentRegistryPluginRuntime({
      config: {},
      allowGatewaySubagentBinding: true,
    });
    expect(runtime.registry).toBe(borrowed.pluginRegistry);
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(() =>
      createEmptyPluginRegistry(),
    );

    // A republish during cleanup must not dispose the registry the hooks are running on.
    expect(await publish("openai/gpt-5.4")).not.toBe(borrowed);
    const registry = expectDefined(borrowed.pluginRegistry, "borrowed registry");
    expect(isPluginRegistryRetired(registry)).toBe(false);
    await runtime.release();
    expect(isPluginRegistryRetired(registry)).toBe(true);
  });

  it("evicts old idle gateway run owners while reusing recent selections", async () => {
    const input = await publishGateway();
    const acquire = async (modelId: string) => {
      await using lease = await acquireAgentRunPreparedModelRuntime({
        ...input,
        loadRuntimePlugins: true,
        runtimePluginSelections: [{ provider: "openai", modelId, runtime: "codex" }],
      });
      return lease.snapshot;
    };

    const first = await acquire("run-model-0");
    for (let index = 1; index < 8; index += 1) {
      await acquire(`run-model-${index}`);
    }
    const recent = await acquire("run-model-8");
    expect(await acquire("run-model-8")).toBe(recent);
    expect(await acquire("run-model-0")).not.toBe(first);
  });

  it("retains switched-away execution registries for agent-scoped session cleanup", async () => {
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(() =>
      createEmptyPluginRegistry(),
    );
    const input = await publishGateway();
    const previous = [];
    for (const modelId of ["first", "second"]) {
      await using lease = await acquireAgentRunPreparedModelRuntime({
        ...input,
        loadRuntimePlugins: true,
        workspaceDir: fixture.state.workspaceDir,
        runtimePluginSelections: [{ provider: "openai", modelId, runtime: "codex" }],
      });
      previous.push(lease.snapshot.pluginRegistry);
    }
    mocks.loadAgentRuntimePluginRegistryHandle.mockClear();
    await using cleanup = await acquireAgentRuntimeCleanupRegistries(
      fixture.state.agentDir("default"),
    );
    for (const registry of previous) {
      expect(cleanup.registries).toContain(registry);
    }
    expect(mocks.loadAgentRuntimePluginRegistryHandle).not.toHaveBeenCalled();
    await using unrelated = await acquireAgentRuntimeCleanupRegistries(
      fixture.state.agentDir("other"),
    );
    expect(unrelated.registries).toEqual([]);
  });
});
