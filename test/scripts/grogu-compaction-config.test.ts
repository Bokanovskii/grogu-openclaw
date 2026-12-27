import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { stageGroguCompactionConfig } from "../../grogu/compaction-config.js";
import type { OperatorProfile } from "../../grogu/operator.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const execute = promisify(execFile);
const directories = useAutoCleanupTempDirTracker(afterEach);

it("applies and rolls back staged compaction configuration without a full backup", async () => {
  const directory = directories.make("grogu-compaction-");
  const stateDir = path.join(directory, "state");
  const profile: OperatorProfile = {
    profileFile: path.join(directory, "profile.json"),
    runtime: { node: process.execPath, cli: path.join(directory, "openclaw.mjs") },
    stateDir,
    configFile: path.join(stateDir, "openclaw.json"),
    oauthDir: path.join(stateDir, "credentials"),
    recoveryDir: path.join(directory, "recovery"),
    releasesDir: path.join(directory, "releases"),
    gatewayPort: 18789,
    gatewayUrl: "ws://127.0.0.1:18789",
  };
  const { profileFile, ...operator } = profile;
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(
    profileFile,
    JSON.stringify({
      schemaVersion: 1,
      operator,
      bindings: {
        compaction: { agentId: "grogu", pluginDirectory: path.join(directory, "plugin") },
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    profile.runtime.cli,
    'if (process.argv.slice(2).join(" ") !== "config validate --json") throw new Error("Unexpected command");\nconsole.log(JSON.stringify({ valid: true }));\n',
  );
  const original = JSON.stringify({ plugins: { allow: [] } });
  await writeFile(profile.configFile, original);
  const staged = await stageGroguCompactionConfig(profile);
  await execute(process.execPath, [staged.applyFile], {
    env: { ...process.env, GROGU_VERIFIED_BACKUP_RECEIPT: "" },
  });
  expect(JSON.parse(await readFile(profile.configFile, "utf8"))).toMatchObject({
    agents: { defaults: { compaction: { provider: "grogu-digest" } } },
  });
  await execute(process.execPath, [staged.rollbackFile]);
  expect(await readFile(profile.configFile, "utf8")).toBe(original);
  expect((await readdir(staged.directory)).some((file) => file.endsWith(".tar.gz"))).toBe(false);
});
