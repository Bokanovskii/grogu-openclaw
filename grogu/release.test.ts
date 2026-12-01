import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { sha256File, type OperatorProfile } from "./operator.js";
import {
  activatePersonalRelease,
  buildRelease,
  deployPersonalRelease,
  prepareRelease,
} from "./release.js";
import { cleanupGroguArtifacts, withGroguStorageLock } from "./storage-artifacts.js";

const execute = promisify(execFile);
const temp = useAutoCleanupTempDirTracker(afterEach);

// This executable emulates only the native CLI's external service contract.
// Release selection, filesystem admission, packaging and dependencies are real.
function nativeFixture(candidate: boolean) {
  return `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("fixture"); process.exit(0); }
const state = process.env.OPENCLAW_STATE_DIR;
const selectedCandidate = fs.readFileSync(path.join(state, "gateway-service"), "utf8")
  .includes("/runtime/node_modules/openclaw/openclaw.mjs");
fs.appendFileSync(path.join(state, "calls"), JSON.stringify({candidate:${candidate},selectedCandidate,args})+"\\n");
const statusFile = path.join(state, "status");
const mode = fs.readFileSync(path.join(state, "mode"), "utf8");
const cleanupFile = path.join(state, "cleanup-job");
const cleanup = JSON.parse(fs.readFileSync(cleanupFile, "utf8"));
if (args[1] === "restart") {
  if (selectedCandidate && mode !== "ok") {
    fs.writeFileSync(statusFile, mode === "fail" ? "stopped" : "running");
    console.log(JSON.stringify({ok:false,error:"synthetic candidate failure"}));
    process.exit(1);
  }
  fs.writeFileSync(statusFile, "running");
  fs.writeFileSync(path.join(state, "serving-build"), selectedCandidate ? "fixture-build" : "previous-build");
}
let result = {ok:true};
if (args[1] === "status") result = {service:{
  loaded:true, command:{programArguments:[path.join(state,"gateway-service")]},
  runtime:{status:fs.readFileSync(statusFile,"utf8")}
}, rpc:{ok:true,server:{buildId:fs.readFileSync(path.join(state, "serving-build"), "utf8")}}};
if (args[2] === "cron.list") result = {
  jobs:[{id:"synthetic-job",name:"synthetic-job",enabled:true,createdAtMs:1,updatedAtMs:1,
    configRevision:"fixture",schedule:{kind:"every",everyMs:60000},sessionTarget:"isolated",
    wakeMode:"now",payload:{kind:"command",argv:["openclaw","status"]},state:{runningAtMs:1}},cleanup],
  snapshotRevision:"fixture",hasMore:false,nextOffset:null};
if (args[2] === "cron.update") {
  const params = JSON.parse(args[args.indexOf("--params")+1]);
  if (params.id !== cleanup.id || params.expectedConfigRevision !== cleanup.configRevision) {
    throw new Error("synthetic cleanup revision conflict");
  }
  Object.assign(cleanup, params.patch, {configRevision:"updated-fixture"});
  fs.writeFileSync(cleanupFile, JSON.stringify(cleanup));
  result = cleanup;
}
if (args[2] === "cron.runs") result = {entries:[{runAtMs:1,error:"job interrupted by gateway restart"}]};
if (args[2] === "health") {
  // Like the Gateway, quarantine a plugin whose host link names another runtime.
  const link = path.join(state, "npm/node_modules/@fixture/plugin/node_modules/openclaw");
  let linked = !fs.existsSync(path.dirname(link));
  try { linked ||= fs.realpathSync(link) === fs.realpathSync(path.dirname(process.argv[1])); } catch {}
  result = {ok:true, plugins:{unavailable: linked ? [] :
    [{id:"fixture-plugin", diagnostic:{reason:"missing-openclaw-peer-link"}}]}};
}
console.log(JSON.stringify(result));
`;
}

async function fixture(mode = "ok", schema = 1) {
  const root = temp.make("personal-release-");
  const state = path.join(root, "personal");
  const directory = path.join(root, "releases/candidate");
  const source = path.join(root, "source");
  const previous = path.join(root, "installed");
  for (const entry of [state, directory, path.join(source, "package/dist"), previous]) {
    await mkdir(entry, { recursive: true, mode: 0o700 });
  }
  const metadata = (stateSchema = 1) => ({
    name: "openclaw",
    version: "1.0.0",
    packageManager: "pnpm@11.0.0+fixture",
    openclaw: { schemaVersions: { state: stateSchema, agent: 1 }, updateAdmissionProtocol: 1 },
  });
  await writeFile(path.join(previous, "package.json"), JSON.stringify(metadata()));
  await writeFile(path.join(previous, "openclaw.mjs"), nativeFixture(false));
  await writeFile(path.join(source, "package/package.json"), JSON.stringify(metadata(schema)));
  await writeFile(path.join(source, "package/openclaw.mjs"), nativeFixture(true));
  for (const name of ["grogu-maint.js", "model-request-telemetry-store.worker.js"]) {
    await writeFile(path.join(source, "package/dist", name), "");
  }
  await writeFile(path.join(source, ".gitignore"), "package/dist/build-info.json\n");
  await execute("git", ["init", "--quiet", source]);
  await execute("git", ["-C", source, "add", "."]);
  await execute("git", [
    "-C",
    source,
    "-c",
    "user.name=Synthetic fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "fixture",
  ]);
  const { stdout } = await execute("git", ["-C", source, "rev-parse", "HEAD"]);
  const sourceCommit = stdout.trim();
  await writeFile(
    path.join(source, "package/dist/build-info.json"),
    JSON.stringify({
      commit: sourceCommit,
      buildId: "fixture-build",
    }),
  );
  const filename = "openclaw-fixture.tgz";
  await execute("tar", ["-czf", path.join(directory, filename), "-C", source, "package"]);
  const manifest = path.join(directory, "release-manifest.json");
  await writeFile(
    manifest,
    JSON.stringify({
      schemaVersion: 1,
      sourceCommit,
      upstreamCommit: "a".repeat(40),
      packageVersion: "1.0.0",
      node: process.versions.node,
      pnpm: "11.0.0",
      platform: process.platform,
      arch: process.arch,
      stateSchemaVersion: schema,
      agentSchemaVersion: 1,
      updateAdmissionProtocol: 1,
      filename,
      sha256: await sha256File(path.join(directory, filename)),
      rollbackCertified: false,
    }),
  );
  const profile: OperatorProfile = {
    runtime: { node: process.execPath, cli: path.join(previous, "openclaw.mjs") },
    stateDir: state,
    configFile: path.join(state, "openclaw.json"),
    oauthDir: path.join(state, "credentials"),
    profileFile: path.join(root, "profile.json"),
    recoveryDir: path.join(root, "recovery"),
    releasesDir: path.join(root, "releases"),
    gatewayPort: 18789,
    gatewayUrl: "ws://127.0.0.1:18789",
  };
  const launcher = path.join(state, "gateway-service");
  const launcherText = `#!/bin/sh\nexport OPENCLAW_STATE_DIR=${state}\nexport OPENCLAW_CONFIG_PATH=${profile.configFile}\nexec ${process.execPath} ${profile.runtime.cli} "$@"\n`;
  await writeFile(launcher, launcherText, { mode: 0o700 });
  await writeFile(path.join(state, "openclaw"), launcherText, { mode: 0o700 });
  const { profileFile: _profileFile, ...operator } = profile;
  await writeFile(profile.profileFile, JSON.stringify({ schemaVersion: 1, operator }), {
    mode: 0o600,
  });
  await writeFile(path.join(state, "mode"), mode);
  await writeFile(path.join(state, "status"), "running");
  await writeFile(path.join(state, "serving-build"), "previous-build");
  await writeFile(
    path.join(state, "cleanup-job"),
    JSON.stringify({
      id: "cleanup",
      declarationKey: "grogu-storage-cleanup-v1",
      name: "cleanup",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      configRevision: "fixture",
      schedule: { kind: "every", everyMs: 300000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      state: {},
      payload: {
        kind: "command",
        argv: [
          profile.runtime.node,
          path.join(previous, "dist/grogu-maint.js"),
          "--profile",
          profile.profileFile,
          "storage-cleanup",
          "--apply",
        ],
        timeoutSeconds: 900,
      },
    }),
  );
  const protectedLauncher = path.join(root, "protected-launcher");
  await writeFile(protectedLauncher, "protected service unchanged");
  return { root, state, profile, manifest, launcher, launcherText, source, protectedLauncher };
}

async function calls(state: string) {
  return (await readFile(path.join(state, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { candidate: boolean; selectedCandidate: boolean; args: string[] },
    );
}

void test("failed builds retain diagnostics without blocking artifact cleanup", async () => {
  const f = await fixture();
  const { stdout: pnpmVersion } = await execute("pnpm", ["--version"]);
  const metadata = JSON.parse(await readFile(path.join(f.source, "package/package.json"), "utf8"));
  metadata.packageManager = `pnpm@${pnpmVersion.trim()}+fixture`;
  const { stdout: upstreamCommit } = await execute("git", ["-C", f.source, "rev-parse", "HEAD"]);
  await mkdir(path.join(f.source, "grogu"));
  await mkdir(path.join(f.source, "scripts"));
  await writeFile(path.join(f.source, "package.json"), JSON.stringify(metadata));
  await writeFile(
    path.join(f.source, "grogu/toolchain.json"),
    JSON.stringify({
      node: process.versions.node,
      pnpm: pnpmVersion.trim(),
    }),
  );
  await writeFile(
    path.join(f.source, "grogu/upstream.json"),
    JSON.stringify({
      commit: upstreamCommit.trim(),
    }),
  );
  const diagnostics = "synthetic build diagnostic\n".repeat(4000);
  await writeFile(
    path.join(f.source, "scripts/package-openclaw-for-docker.mjs"),
    `process.stdout.write(${JSON.stringify(diagnostics)}, () => process.exit(1));`,
  );
  await execute("git", ["-C", f.source, "add", "."]);
  await execute("git", [
    "-C",
    f.source,
    "-c",
    "user.name=Synthetic fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "failed build fixture",
  ]);
  await assert.rejects(
    buildRelease(f.profile, f.source),
    /Release build failed; candidate not admitted/,
  );
  const name = (await readdir(f.profile.releasesDir)).find((entry) => entry !== "candidate")!;
  const failed = path.join(f.profile.releasesDir, name);
  const output = JSON.parse(await readFile(path.join(failed, "release-build-output.json"), "utf8"));
  assert.equal(output.stdout, diagnostics);
  const cleaned = await withGroguStorageLock(f.profile, (assertCurrent) =>
    cleanupGroguArtifacts(f.profile, { apply: true, assertCurrent }),
  );
  assert.deepEqual(cleaned.removed, [failed]);
  assert.deepEqual(await readdir(f.profile.releasesDir), ["candidate"]);
});

test("complete personal preparation leaves the serving launcher intact and unchanged deploy is a no-op", async () => {
  const f = await fixture();
  const prepared = await prepareRelease(f.profile, f.manifest);
  assert.equal(await readFile(f.launcher, "utf8"), f.launcherText);
  await activatePersonalRelease(f.profile, f.manifest, f.launcher, () => {});
  assert.ok((await readFile(f.launcher, "utf8")).includes(prepared.cli));
  assert.ok((await readFile(path.join(f.state, "openclaw"), "utf8")).includes(prepared.cli));
  assert.equal(
    JSON.parse(await readFile(f.profile.profileFile, "utf8")).operator.runtime.cli,
    prepared.cli,
  );
  const cleanup = JSON.parse(await readFile(path.join(f.state, "cleanup-job"), "utf8"));
  assert.equal(
    cleanup.payload.argv[1],
    path.join(path.dirname(prepared.cli), "dist/grogu-maint.js"),
  );
  assert.equal(cleanup.schedule.everyMs, 300000);
  const result = await deployPersonalRelease(f.profile, f.source, f.launcher, () => {});
  assert.equal(result.status, "already-current");
  const restarts = (await calls(f.state)).filter((call) => call.args[1] === "restart");
  assert.equal(restarts.length, 1);
  assert.ok(restarts[0]!.args.includes("--preserve-definition"));
  assert.ok(restarts[0]!.args.includes("10m"));
  assert.equal(await readFile(f.protectedLauncher, "utf8"), "protected service unchanged");
  assert.equal(await readFile(f.profile.runtime.cli, "utf8"), nativeFixture(false));
});

test("a stopped failed candidate restores compatible personal code through native lifecycle", async () => {
  const f = await fixture("fail");
  await prepareRelease(f.profile, f.manifest);
  await assert.rejects(
    activatePersonalRelease(f.profile, f.manifest, f.launcher, () => {}),
    /previous personal code recovered/,
  );
  assert.equal(await readFile(f.launcher, "utf8"), f.launcherText);
  assert.equal(
    JSON.parse(await readFile(path.join(f.state, "cleanup-job"), "utf8")).payload.argv[1],
    path.join(path.dirname(f.profile.runtime.cli), "dist/grogu-maint.js"),
  );
  assert.deepEqual(
    (await calls(f.state)).filter((c) => c.args[1] === "restart").map((c) => c.selectedCandidate),
    [true, false],
  );
  assert.equal(await readFile(f.protectedLauncher, "utf8"), "protected service unchanged");
});

test("a still-starting candidate is retained without another restart", async () => {
  const f = await fixture("warming");
  const prepared = await prepareRelease(f.profile, f.manifest);
  await assert.rejects(
    activatePersonalRelease(f.profile, f.manifest, f.launcher, () => {}),
    /no extra restart issued/,
  );
  assert.ok((await readFile(f.launcher, "utf8")).includes(prepared.cli));
  assert.equal((await calls(f.state)).filter((c) => c.args[1] === "restart").length, 1);
});

test("unchanged source refuses a stale serving build without another restart", async () => {
  const f = await fixture();
  await prepareRelease(f.profile, f.manifest);
  await activatePersonalRelease(f.profile, f.manifest, f.launcher, () => {});
  await writeFile(path.join(f.state, "serving-build"), "another-build");
  await assert.rejects(
    deployPersonalRelease(f.profile, f.source, f.launcher, () => {}),
    /fixture-build/,
  );
  assert.equal((await calls(f.state)).filter((c) => c.args[1] === "restart").length, 1);
});

test("schema-incompatible candidate is refused before selection or restart", async () => {
  const f = await fixture("ok", 2);
  await prepareRelease(f.profile, f.manifest);
  await assert.rejects(
    activatePersonalRelease(f.profile, f.manifest, f.launcher, () => {}),
    /separately approved migration/,
  );
  assert.equal(await readFile(f.launcher, "utf8"), f.launcherText);
  assert.equal((await calls(f.state)).filter((c) => c.args[1] === "restart").length, 0);
});

async function installLinkedPlugin(f: Awaited<ReturnType<typeof fixture>>) {
  const plugin = path.join(f.state, "npm/node_modules/@fixture/plugin");
  await mkdir(path.join(plugin, "node_modules"), { recursive: true });
  await writeFile(
    path.join(plugin, "package.json"),
    JSON.stringify({
      name: "@fixture/plugin",
      version: "1.0.0",
      peerDependencies: { openclaw: "*" },
    }),
  );
  const link = path.join(plugin, "node_modules/openclaw");
  await symlink(path.dirname(f.profile.runtime.cli), link);
  return link;
}

test("personal activation moves plugin host links with the selected runtime", async () => {
  const f = await fixture();
  const link = await installLinkedPlugin(f);
  const prepared = await prepareRelease(f.profile, f.manifest);
  await activatePersonalRelease(f.profile, f.manifest, f.launcher, () => {});
  assert.equal(await realpath(link), await realpath(path.dirname(prepared.cli)));

  const failed = await fixture("fail");
  const failedLink = await installLinkedPlugin(failed);
  await prepareRelease(failed.profile, failed.manifest);
  await assert.rejects(
    activatePersonalRelease(failed.profile, failed.manifest, failed.launcher, () => {}),
    /previous personal code recovered/,
  );
  assert.equal(
    await realpath(failedLink),
    await realpath(path.dirname(failed.profile.runtime.cli)),
  );
});
