import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import type { OperatorProfile } from "./operator.js";
import { buildRelease } from "./release.js";
import { cleanupGroguArtifacts, withGroguStorageLock } from "./storage-artifacts.js";

const execute = promisify(execFile);
const temp = useAutoCleanupTempDirTracker(afterEach);

void test("failed builds retain diagnostics without blocking artifact cleanup", async () => {
  const root = temp.make("grogu-release-");
  const stateDir = path.join(root, "state");
  const source = path.join(root, "source");
  const profile: OperatorProfile = {
    runtime: { node: process.execPath, cli: path.join(root, "installed", "openclaw.mjs") },
    stateDir,
    configFile: path.join(stateDir, "openclaw.json"),
    oauthDir: path.join(stateDir, "credentials"),
    profileFile: path.join(root, "profile.json"),
    recoveryDir: path.join(root, "recovery"),
    releasesDir: path.join(root, "releases"),
    gatewayPort: 18789,
    gatewayUrl: "ws://127.0.0.1:18789",
  };
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(profile.profileFile, "{}", { mode: 0o600 });
  await execute("git", ["init", "--quiet", source]);
  const gitCommit = [
    "-C",
    source,
    "-c",
    "user.name=Synthetic fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
  ];
  await execute("git", [...gitCommit, "--allow-empty", "-m", "upstream fixture"]);
  const { stdout: pnpmVersion } = await execute("pnpm", ["--version"]);
  const metadata = {
    name: "openclaw",
    version: "1.0.0",
    packageManager: `pnpm@${pnpmVersion.trim()}+fixture`,
    openclaw: { schemaVersions: { state: 1, agent: 1 }, updateAdmissionProtocol: 1 },
  };
  const { stdout: upstreamCommit } = await execute("git", ["-C", source, "rev-parse", "HEAD"]);
  await mkdir(path.join(source, "grogu"));
  await mkdir(path.join(source, "scripts"));
  await writeFile(path.join(source, "package.json"), JSON.stringify(metadata));
  await writeFile(
    path.join(source, "grogu/toolchain.json"),
    JSON.stringify({
      node: process.versions.node,
      pnpm: pnpmVersion.trim(),
    }),
  );
  await writeFile(
    path.join(source, "grogu/upstream.json"),
    JSON.stringify({
      commit: upstreamCommit.trim(),
    }),
  );
  const diagnostics = "synthetic build diagnostic\n".repeat(4000);
  await writeFile(
    path.join(source, "scripts/package-openclaw-for-docker.mjs"),
    `process.stdout.write(${JSON.stringify(diagnostics)}, () => process.exit(1));`,
  );
  await execute("git", ["-C", source, "add", "."]);
  await execute("git", [...gitCommit, "-m", "failed build fixture"]);
  await assert.rejects(
    buildRelease(profile, source),
    /Release build failed; candidate not admitted/,
  );
  const [name] = await readdir(profile.releasesDir);
  assert.ok(name);
  const failed = path.join(profile.releasesDir, name);
  const output = JSON.parse(await readFile(path.join(failed, "release-build-output.json"), "utf8"));
  assert.equal(output.stdout, diagnostics);
  const cleaned = await withGroguStorageLock(profile, (assertCurrent) =>
    cleanupGroguArtifacts(profile, { apply: true, assertCurrent }),
  );
  assert.deepEqual(cleaned.removed, [failed]);
  assert.deepEqual(await readdir(profile.releasesDir), []);
});
