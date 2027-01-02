// Sandbox prune tests cover runtime removal ordering and registry cleanup
// behavior for stale sandbox entries.
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../../test-utils/env.js";
import type { SandboxRegistryEntry } from "./registry.js";
import { captureSandboxStateOwner } from "./state-owner.js";

let maybePruneSandboxes: typeof import("./prune.js").maybePruneSandboxes;
const roots = useAutoCleanupTempDirTracker(afterEach);

const configMocks = vi.hoisted(() => ({
  getRuntimeConfig: vi.fn(),
}));

const backendMocks = vi.hoisted(() => ({
  getSandboxBackendManager: vi.fn(),
  removeRuntime: vi.fn(),
}));

const registryMocks = vi.hoisted(() => ({
  assertSandboxBrowserRegistryEntryCurrent: vi.fn(),
  readBrowserRegistry: vi.fn(),
  readRegistry: vi.fn(),
  removeBrowserRegistryEntry: vi.fn(),
  removeRegistryEntry: vi.fn(),
}));

const runtimeMocks = vi.hoisted(() => ({
  error: vi.fn(),
}));

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: configMocks.getRuntimeConfig,
}));

vi.mock("../../runtime.js", () => ({
  defaultRuntime: runtimeMocks,
}));

vi.mock("./backend.js", () => ({
  getSandboxBackendManager: backendMocks.getSandboxBackendManager,
  usesSandboxRuntimeReservations: () => false,
}));

vi.mock("./docker-backend.js", () => ({
  dockerSandboxBackendManager: backendMocks,
}));

// mock-isolation: Prune selection uses synthetic rows; worker predicate behavior lives in registry tests.
vi.mock("./registry.js", () => ({
  assertSandboxBrowserRegistryEntryCurrent: registryMocks.assertSandboxBrowserRegistryEntryCurrent,
  readBrowserRegistry: registryMocks.readBrowserRegistry,
  readRegistry: registryMocks.readRegistry,
  removeBrowserRegistryEntry: registryMocks.removeBrowserRegistryEntry,
  removeRegistryEntry: registryMocks.removeRegistryEntry,
  removeSandboxRegistryGeneration: (
    _kind: string,
    entry: SandboxRegistryEntry,
    assertCurrent?: () => void,
  ) => {
    assertCurrent?.();
    return registryMocks.removeBrowserRegistryEntry(entry.containerName);
  },
  removeSandboxRegistryRuntime: async (
    entry: SandboxRegistryEntry,
    removeRuntime: (current: SandboxRegistryEntry) => Promise<void>,
  ) => {
    await removeRuntime(entry);
    await registryMocks.removeRegistryEntry(entry.containerName);
  },
  withSandboxRegistryEntryLock: async (
    _entry: SandboxRegistryEntry,
    operation: () => Promise<unknown>,
  ) => operation(),
}));

function buildPruneConfig(): OpenClawConfig {
  return {
    agents: {
      defaults: {
        sandbox: {
          mode: "all",
          prune: { idleHours: 1, maxAgeDays: 0 },
        },
      },
    },
  };
}

describe("maybePruneSandboxes", () => {
  beforeEach(async () => {
    vi.resetModules();
    configMocks.getRuntimeConfig.mockReset();
    registryMocks.assertSandboxBrowserRegistryEntryCurrent.mockReset();
    backendMocks.getSandboxBackendManager.mockReset().mockReturnValue(backendMocks);
    backendMocks.removeRuntime.mockReset();
    registryMocks.readBrowserRegistry.mockReset();
    registryMocks.readRegistry.mockReset();
    registryMocks.removeBrowserRegistryEntry.mockReset();
    registryMocks.removeRegistryEntry.mockReset();
    runtimeMocks.error.mockReset();

    configMocks.getRuntimeConfig.mockReturnValue({});
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        {
          containerName: "sandbox-1",
          backendId: "docker",
          sessionKey: "agent:main:main",
          createdAtMs: Date.now() - 4 * 60 * 60 * 1000,
          lastUsedAtMs: Date.now() - 2 * 60 * 60 * 1000,
          image: "openclaw-sandbox:bookworm-slim",
        },
      ],
    });
    backendMocks.removeRuntime.mockResolvedValue(undefined);
    ({ maybePruneSandboxes } = await import("./prune.js"));
  });

  it("removes the registry entry after runtime removal succeeds", async () => {
    await maybePruneSandboxes(buildPruneConfig());

    expect(backendMocks.removeRuntime).toHaveBeenCalledTimes(1);
    expect(registryMocks.removeRegistryEntry).toHaveBeenCalledWith("sandbox-1");
  });

  it("rejects hosted custody released during registry inspection before runtime removal", async () => {
    const root = roots.make("sandbox-prune-custody-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      const owner = acquireGatewayStateOwner({
        databasePath: resolveOpenClawStateSqlitePath(),
        payload: {
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath: path.join(root, "openclaw.json"),
          role: "gateway",
        },
      });
      const assertCurrent = await captureSandboxStateOwner();
      const entered = createDeferred();
      const resume = createDeferred();
      const staleRegistry = await registryMocks.readRegistry();
      registryMocks.readRegistry.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return staleRegistry;
      });
      const pruning = maybePruneSandboxes(buildPruneConfig(), assertCurrent);
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          pruning,
          "Pruning skipped registry inspection",
        );
        owner.release();
        resume.resolve();
        const result = await pruning.catch((error: unknown) => error);
        expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
        expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
        expect(result).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
      } finally {
        resume.resolve();
        await pruning.catch(() => {});
        owner.release();
      }
    });
  });

  it("uses each registry owner's prune policy for containers and browsers", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: {
        defaults: {
          sandbox: { mode: "all", prune: { idleHours: 1, maxAgeDays: 0 } },
        },
        entries: {
          work: { sandbox: { prune: { idleHours: 24, maxAgeDays: 0 } } },
        },
      },
    });
    const entry = (containerName: string, agentId: string) => ({
      containerName,
      backendId: "docker",
      sessionKey: `agent:${agentId}:main`,
      createdAtMs: now - 4 * 60 * 60 * 1000,
      lastUsedAtMs: now - 2 * 60 * 60 * 1000,
      image: "openclaw-sandbox:bookworm-slim",
    });
    registryMocks.readRegistry.mockResolvedValue({
      entries: [entry("main-container", "main"), entry("work-container", "work")],
    });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: [
        { ...entry("main-browser", "main"), cdpPort: 9222 },
        { ...entry("work-browser", "work"), cdpPort: 9223 },
      ],
    });

    await maybePruneSandboxes();

    expect(
      backendMocks.removeRuntime.mock.calls.map(([params]) => params.entry.containerName),
    ).toEqual(["main-container", "main-browser"]);
    expect(backendMocks.removeRuntime.mock.calls.map(([params]) => params.agentId)).toEqual([
      "main",
      "main",
    ]);
    expect(registryMocks.removeRegistryEntry).toHaveBeenCalledExactlyOnceWith("main-container");
    expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledExactlyOnceWith(
      "main-browser",
    );
  });

  it("uses global prune policy for shared runtimes despite the caller override", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: {
        defaults: { sandbox: { mode: "all", prune: { idleHours: 24, maxAgeDays: 0 } } },
        entries: {
          main: { sandbox: { prune: { idleHours: 1, maxAgeDays: 0 } } },
        },
      },
    });
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        {
          containerName: "shared-runtime",
          backendId: "docker",
          sessionKey: "shared",
          createdAtMs: now - 4 * 60 * 60 * 1000,
          lastUsedAtMs: now - 2 * 60 * 60 * 1000,
          image: "openclaw-sandbox:bookworm-slim",
        },
      ],
    });
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [] });

    await maybePruneSandboxes();

    expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
  });

  it("keeps the registry entry when runtime removal fails", async () => {
    // The registry is the retry source; keep it until the backend confirms the
    // runtime was removed.
    backendMocks.removeRuntime.mockRejectedValueOnce(new Error("docker rm failed"));

    await maybePruneSandboxes(buildPruneConfig());

    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
    expect(runtimeMocks.error).toHaveBeenCalledWith(
      "Sandbox prune failed to remove sandbox-1: docker rm failed",
    );
  });

  it("keeps the registry entry when its sandbox backend plugin is unavailable", async () => {
    backendMocks.getSandboxBackendManager.mockReturnValueOnce(null);
    registryMocks.readRegistry.mockResolvedValueOnce({
      entries: [
        {
          containerName: "openshell-1",
          backendId: "openshell",
          sessionKey: "agent:main:main",
          createdAtMs: Date.now() - 4 * 60 * 60 * 1000,
          lastUsedAtMs: Date.now() - 2 * 60 * 60 * 1000,
          image: "openclaw",
        },
      ],
    });

    await maybePruneSandboxes(buildPruneConfig());

    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
    expect(runtimeMocks.error).toHaveBeenCalledWith(
      'Sandbox prune failed to remove openshell-1: Sandbox backend "openshell" is unavailable; enable its plugin before removing this runtime.',
    );
  });

  it("prunes entries with out-of-range registry timestamps", async () => {
    registryMocks.readRegistry.mockResolvedValueOnce({
      entries: [
        {
          containerName: "sandbox-out-of-range",
          backendId: "docker",
          sessionKey: "agent:main:main",
          createdAtMs: Date.now(),
          lastUsedAtMs: Number.MAX_SAFE_INTEGER,
          image: "openclaw-sandbox:bookworm-slim",
        },
      ],
    });

    await maybePruneSandboxes(buildPruneConfig());

    expect(backendMocks.removeRuntime).toHaveBeenCalledTimes(1);
    expect(registryMocks.removeRegistryEntry).toHaveBeenCalledWith("sandbox-out-of-range");
  });

  it("keeps the browser registry entry until runtime removal can retry", async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    registryMocks.readRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: [
        {
          containerName: "browser-1",
          sessionKey: "agent:coder:main",
          createdAtMs: now - 4 * 60 * 60 * 1000,
          lastUsedAtMs: now - 2 * 60 * 60 * 1000,
          image: "openclaw-sandbox-browser:bookworm-slim",
          cdpPort: 9222,
        },
      ],
    });
    backendMocks.removeRuntime.mockRejectedValueOnce(new Error("runtime removal failed"));

    await maybePruneSandboxes(buildPruneConfig());

    expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();
    expect(runtimeMocks.error).toHaveBeenCalledWith(
      "Sandbox prune failed to remove browser-1: runtime removal failed",
    );

    const order: string[] = [];
    backendMocks.removeRuntime.mockImplementationOnce(async () => {
      order.push("runtime");
    });
    registryMocks.removeBrowserRegistryEntry.mockImplementationOnce(async () => {
      order.push("registry");
    });
    nowSpy.mockReturnValue(now + 6 * 60 * 1000);

    await maybePruneSandboxes(buildPruneConfig());

    expect(order).toEqual(["runtime", "registry"]);
    nowSpy.mockRestore();
  });
});
