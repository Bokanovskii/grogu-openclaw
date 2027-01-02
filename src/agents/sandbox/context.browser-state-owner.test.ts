import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { registerSandboxBackend } from "./backend.js";
import { resolveSandboxContext } from "./context.js";
import { resolveSandboxRuntimeStatus } from "./runtime-status.js";

vi.mock("./registry.js", () => ({
  readRegisteredSandboxRuntimeIds: async () => [],
  updateRegistry: vi.fn(),
  readBrowserRegistry: async () => ({ entries: [] }),
  updateBrowserRegistry: vi.fn(),
}));
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));

const roots = useAutoCleanupTempDirTracker(afterEach);

it("rejects legacy browser sandbox configuration before backend provisioning", async () => {
  const root = roots.make("sandbox-browser-owner-");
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
    const backend = vi.fn(async () => ({
      id: "docker",
      runtimeId: "synthetic-browser-owner",
      runtimeLabel: "Synthetic browser owner",
      workdir: "/workspace",
      capabilities: { browser: true },
      buildExecSpec: vi.fn(),
      runShellCommand: vi.fn(),
    }));
    const restore = registerSandboxBackend("docker", backend);
    const config: OpenClawConfig = {
      gateway: { auth: { mode: "token", token: "synthetic-browser-token" } },
      agents: {
        defaults: {
          workspace: path.join(root, "workspace"),
          sandbox: {
            mode: "all",
            workspaceAccess: "rw",
            prune: { idleHours: 0, maxAgeDays: 0 },
            browser: { enabled: true, network: "bridge" },
          },
        },
      },
      tools: { sandbox: { tools: { allow: ["browser"] } } },
    };
    const sessionKey = "agent:main:subagent:browser-owner";
    try {
      await expect(
        resolveSandboxContext({
          config,
          sessionKey,
          workspaceDir: path.join(root, "workspace"),
          preparedRuntimeStatus: resolveSandboxRuntimeStatus({
            cfg: config,
            sessionKey,
            preparedSessionEntry: null,
          }),
        }),
      ).rejects.toThrow("Legacy browser sandboxes are unavailable in Alcove.");
      expect(backend).not.toHaveBeenCalled();
    } finally {
      owner.release();
      restore();
    }
  });
});
