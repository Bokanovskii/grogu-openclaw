import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { resetConfigRuntimeState } from "../config/io.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderAuthConfigPatch, writeProviderAuthConfig } from "./provider-auth-config.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let configPath: string;
const model = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  maxTokens: 1024,
  contextWindow: 8192,
});
const connection = { baseUrl: "http://127.0.0.1:11434", models: [model("existing")] };
const writeConfig = (config: OpenClawConfig) => writeFileSync(configPath, JSON.stringify(config));
const readConfig = async () => (await readConfigFileSnapshot()).sourceConfig;

beforeEach(() => {
  const stateDir = tempDirs.make("provider-auth-config-");
  configPath = join(stateDir, "openclaw.json");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  writeConfig({
    plugins: { allow: [] },
    messages: { ackReaction: "before" },
    models: { providers: { fixture: connection } },
  });
});

afterEach(() => {
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
});

async function prepareLogin(provider = connection) {
  const configSnapshot = await readConfigFileSnapshot();
  expect(configSnapshot.valid).toBe(true);
  const config = configSnapshot.config;
  const configPatch = createProviderAuthConfigPatch(config, {
    ...config,
    auth: { profiles: { "fixture:default": { provider: "fixture", mode: "api_key" } } },
    models: { providers: { fixture: provider } },
  });
  return () =>
    writeProviderAuthConfig({ config, configSnapshot, configPatch, credentialsSaved: true });
}

it("preserves invalid edits and reports that credentials were saved", async () => {
  const complete = await prepareLogin();
  const invalid = '{ "messages":';
  writeFileSync(configPath, invalid);

  await expect(complete()).rejects.toThrow(
    "Credentials saved, but provider settings could not be applied",
  );
  expect(readFileSync(configPath, "utf8")).toBe(invalid);
});

it("keeps unrelated edits made while login is pending", async () => {
  const complete = await prepareLogin();
  writeConfig({ ...(await readConfig()), messages: { ackReaction: "concurrent-edit" } });

  await complete();
  expect(await readConfig()).toMatchObject({
    messages: { ackReaction: "concurrent-edit" },
    auth: { profiles: { "fixture:default": { provider: "fixture", mode: "api_key" } } },
  });
});

it("keeps distinct model rows added by login and a concurrent editor", async () => {
  const complete = await prepareLogin({
    ...connection,
    models: [...connection.models, model("prepared")],
  });
  writeConfig({
    ...(await readConfig()),
    models: {
      providers: {
        fixture: { ...connection, models: [...connection.models, model("concurrent")] },
      },
    },
  });

  await complete();
  expect((await readConfig()).models?.providers?.fixture?.models).toEqual([
    model("existing"),
    model("concurrent"),
    model("prepared"),
  ]);
});

it("reports saved credentials and preserves edits to the same setting", async () => {
  const editedUrl = "http://127.0.0.1:11436";
  const complete = await prepareLogin({ ...connection, baseUrl: "http://127.0.0.1:11435" });
  writeConfig({
    ...(await readConfig()),
    models: { providers: { fixture: { ...connection, baseUrl: editedUrl } } },
  });

  await expect(complete()).rejects.toThrow(
    /Credentials saved, but provider settings could not be applied.*Review the current settings and retry/u,
  );
  expect((await readConfig()).models?.providers?.fixture?.baseUrl).toBe(editedUrl);
});
