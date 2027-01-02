// Sandbox management tests cover browser runtime listing/removal metadata and
// backend manager wiring.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  listSandboxBrowsers,
  removeSandboxContainer,
  removeSandboxBrowserContainer,
} from "./manage.js";

const configMocks = vi.hoisted(() => ({
  getRuntimeConfig: vi.fn(),
}));

const registryMocks = vi.hoisted(() => ({
  readBrowserRegistry: vi.fn(),
  readRegistry: vi.fn(),
  removeBrowserRegistryEntry: vi.fn(),
  removeRegistryEntry: vi.fn(),
}));

const backendMocks = vi.hoisted(() => ({
  describeRuntime: vi.fn(),
  removeRuntime: vi.fn(),
}));

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: configMocks.getRuntimeConfig,
}));

vi.mock("./registry.js", () => ({
  readBrowserRegistry: registryMocks.readBrowserRegistry,
  readRegistry: registryMocks.readRegistry,
  removeBrowserRegistryEntry: registryMocks.removeBrowserRegistryEntry,
  removeRegistryEntry: registryMocks.removeRegistryEntry,
}));

vi.mock("./docker-backend.js", () => ({
  createDockerSandboxBackend: vi.fn(),
  createPodmanSandboxBackend: vi.fn(),
  dockerSandboxBackendManager: {
    describeRuntime: backendMocks.describeRuntime,
    removeRuntime: backendMocks.removeRuntime,
  },
  podmanSandboxBackendManager: {
    describeRuntime: vi.fn(),
    removeRuntime: vi.fn(),
  },
}));

function firstDescribeRuntimeInput(): { agentId?: string; entry?: { configLabelKind?: string } } {
  const input = backendMocks.describeRuntime.mock.calls[0]?.[0] as
    | { agentId?: string; entry?: { configLabelKind?: string } }
    | undefined;
  if (!input) {
    throw new Error("expected describe runtime input");
  }
  return input;
}

function firstRemoveRuntimeInput(): {
  entry?: {
    containerName?: string;
    configLabelKind?: string;
    runtimeLabel?: string;
    backendId?: string;
  };
} {
  const input = backendMocks.removeRuntime.mock.calls[0]?.[0] as
    | {
        entry?: {
          containerName?: string;
          configLabelKind?: string;
          runtimeLabel?: string;
          backendId?: string;
        };
      }
    | undefined;
  if (!input) {
    throw new Error("expected remove runtime input");
  }
  return input;
}

describe("listSandboxBrowsers", () => {
  beforeEach(async () => {
    configMocks.getRuntimeConfig.mockReset();
    registryMocks.readBrowserRegistry.mockReset();
    registryMocks.readRegistry.mockReset();
    registryMocks.removeBrowserRegistryEntry.mockReset();
    registryMocks.removeRegistryEntry.mockReset();
    backendMocks.describeRuntime.mockReset();
    backendMocks.removeRuntime.mockReset();

    configMocks.getRuntimeConfig.mockReturnValue({
      agents: {
        defaults: {
          sandbox: {
            mode: "all",
            scope: "session",
            workspaceAccess: "none",
            docker: {
              image: "openclaw-sandbox:bookworm-slim",
            },
            browser: {
              enabled: true,
              image: "openclaw-sandbox-browser:bookworm-slim",
            },
          },
        },
        entries: {},
      },
    });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: [
        {
          containerName: "browser-1",
          sessionKey: "agent:coder:main",
          createdAtMs: 1,
          lastUsedAtMs: 1,
          image: "stale-entry-image",
          cdpPort: 9222,
        },
      ],
    });
    backendMocks.describeRuntime.mockResolvedValue({
      running: true,
      actualConfigLabel: "openclaw-sandbox-browser:bookworm-slim",
      configLabelMatch: true,
    });
  });

  it("compares browser runtimes against sandbox.browser.image", async () => {
    // Browser containers have a different configured image than shell sandboxes;
    // management views must compare against the browser label kind.
    const results = await listSandboxBrowsers();

    const describeInput = firstDescribeRuntimeInput();
    expect(describeInput?.agentId).toBe("coder");
    expect(describeInput?.entry?.configLabelKind).toBe("BrowserImage");
    expect(results).toHaveLength(1);
    expect(results[0]?.image).toBe("openclaw-sandbox-browser:bookworm-slim");
    expect(results[0]?.running).toBe(true);
    expect(results[0]?.imageMatch).toBe(true);
  });

  it("removes browser runtimes with BrowserImage config label kind", async () => {
    const order: string[] = [];
    backendMocks.removeRuntime.mockImplementationOnce(async () => {
      order.push("runtime");
    });
    registryMocks.removeBrowserRegistryEntry.mockImplementationOnce(async () => {
      order.push("registry");
    });

    await removeSandboxBrowserContainer("browser-1");

    expect(order).toEqual(["runtime", "registry"]);
    const removeInput = firstRemoveRuntimeInput();
    expect(removeInput?.entry?.containerName).toBe("browser-1");
    expect(removeInput?.entry?.configLabelKind).toBe("BrowserImage");
    expect(removeInput?.entry?.runtimeLabel).toBe("browser-1");
    expect(removeInput?.entry?.backendId).toBe("docker");
    expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledWith("browser-1");
  });

  it("preserves a sandbox registry entry when its backend plugin is unavailable", async () => {
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        {
          containerName: "openshell-1",
          backendId: "openshell",
          runtimeLabel: "openshell-1",
          sessionKey: "agent:coder:main",
          createdAtMs: 1,
          lastUsedAtMs: 1,
          image: "openclaw",
        },
      ],
    });

    await expect(removeSandboxContainer("openshell-1")).rejects.toThrow(
      'Sandbox backend "openshell" is unavailable',
    );
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
  });

  it("retains the browser registry entry when runtime removal fails", async () => {
    backendMocks.removeRuntime.mockRejectedValueOnce(new Error("runtime removal failed"));

    await expect(removeSandboxBrowserContainer("browser-1")).rejects.toThrow(
      "runtime removal failed",
    );

    expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();

    await expect(removeSandboxBrowserContainer("browser-1")).resolves.toBeUndefined();
    expect(backendMocks.removeRuntime).toHaveBeenCalledTimes(2);
    expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledOnce();
  });
});
