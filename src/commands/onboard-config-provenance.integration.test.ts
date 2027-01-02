// Real config IO across setup prompts; package, auth, and host effects stay synthetic.
import fs from "node:fs/promises";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readConfigFileSnapshot, resetConfigRuntimeState } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";

const controls = vi.hoisted(() => ({ mode: "remote", drift: () => {} }));

vi.mock("../plugins/manifest-registry.js", () => ({
  loadPluginManifestRegistryCore: () => ({ plugins: [], diagnostics: [] }),
}));
vi.mock("../plugins/plugin-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-registry.js")>()),
  loadPluginManifestRegistryForPluginRegistry: () => ({ plugins: [], diagnostics: [] }),
}));
vi.mock("../plugins/doctor-contract-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/doctor-contract-registry.js")>()),
  listPluginDoctorLegacyConfigRules: () => [],
  applyPluginDoctorCompatibilityMigrations: () => ({ next: null, changes: [] }),
}));
vi.mock("../config/sessions/legacy-main-session-migration.js", () => ({
  migrateLegacyMainSessionKeys: vi.fn(async () => ({ armed: false, warnings: [] })),
}));
vi.mock("./onboard-agent-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-agent-target.js")>()),
  ensureOnboardingAgentWorkspace: vi.fn(async () => {}),
}));
vi.mock("./onboard-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-helpers.js")>()),
  probeGatewayReachable: vi.fn(async () => ({ ok: false })),
  resolveAdvertisedControlUiLinks: vi.fn(async () => ({
    httpUrl: "http://127.0.0.1:18789/",
    wsUrl: "ws://127.0.0.1:18789",
  })),
}));
vi.mock("./configure.shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./configure.shared.js")>()),
  intro: vi.fn(),
  outro: vi.fn(),
  select: vi.fn(async () => {
    controls.drift();
    return controls.mode;
  }),
}));
vi.mock("./onboard-remote.js", () => ({
  promptRemoteGatewayConfig: async (config: OpenClawConfig) => ({
    ...config,
    gateway: { ...config.gateway, mode: "remote", remote: { url: "wss://gateway.example.test" } },
  }),
}));
vi.mock("./configure.gateway.js", () => ({
  promptGatewayConfig: async (config: OpenClawConfig) => ({
    config: { ...config, gateway: { ...config.gateway, port: 19001 } },
    port: 19001,
  }),
}));

import { runConfigureWizard } from "./configure.wizard.js";

const runtime = {
  log: vi.fn(),
  error: (message: unknown) => {
    throw new Error(String(message));
  },
  exit: (code: number) => {
    throw new Error(`Unexpected exit ${code}`);
  },
};

afterEach(() => {
  controls.drift = () => {};
  closeOpenClawStateDatabaseForTest();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
});

describe("configure config provenance", () => {
  it.each(["remote", "local"])(
    "preserves authored environment references in %s mode",
    async (mode) => {
      await withTempHome(async (home) => {
        const stateDir = path.join(home, ".openclaw");
        const configPath = path.join(stateDir, "openclaw.json");
        const workspace = path.join(home, "workspace");
        vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        vi.stubEnv("SETUP_PROVENANCE_TOKEN", "synthetic-before");
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          configPath,
          JSON.stringify({
            agents: {
              defaults: { workspace },
              entries: { ops: { workspace } },
            },
            gateway: { mode: "local", auth: { mode: "token", token: "${SETUP_PROVENANCE_TOKEN}" } },
          }),
        );
        resetConfigRuntimeState();
        const initial = await readConfigFileSnapshot();
        expect(initial.valid).toBe(true);
        expect(initial.sourceConfig.gateway?.auth?.token).toBe("synthetic-before");
        controls.drift = () => vi.stubEnv("SETUP_PROVENANCE_TOKEN", "synthetic-after");
        controls.mode = mode;
        await runConfigureWizard({ sections: ["gateway"] }, runtime);
        const persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as OpenClawConfig;
        expect(persisted.gateway?.auth?.token).toBe("${SETUP_PROVENANCE_TOKEN}");
        expect(persisted.gateway?.mode).toBe(mode);
        if (mode === "local") {
          expect(persisted.gateway?.port).toBe(19001);
        }
        expect(persisted.agents?.entries?.ops?.workspace).toBe(workspace);
        expect(persisted.agents?.defaults).toEqual({ workspace });
        const reloaded = await readConfigFileSnapshot();
        expect(reloaded.sourceConfig.gateway?.auth?.token).toBe("synthetic-after");
      });
    },
  );
});
