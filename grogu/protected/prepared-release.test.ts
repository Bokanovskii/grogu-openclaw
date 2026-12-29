import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import { c as createArchive, x as extractArchive } from "tar";
import { readAdminTelemetry } from "./admin-telemetry.js";
import {
  callProtectedDeploymentControl,
  createProtectedDeploymentControl,
} from "./deployment-control.js";
import {
  createProtectedPreparedRelease,
  extractProtectedRelease,
  publishProtectedClient,
} from "./prepared-release.js";
import { createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedTelemetryWriter } from "./telemetry-store.js";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pr-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

void test("the standalone entry archive can complete the release ready check", async (t) => {
  const home = await fixture(t);
  const config = path.join(home, "config");
  const entry = path.join(home, "entry");
  const output = await fixture(t);
  await Promise.all([mkdir(config, { mode: 0o700 }), mkdir(entry)]);
  await build({
    entryPoints: {
      entry: "grogu/protected/release-entry-main.ts",
      release: "grogu/protected/prepared-release-main.ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outdir: output,
    outExtension: { ".js": ".mjs" },
    banner: {
      js: 'import { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);',
    },
    logLevel: "error",
  });
  const archive = path.join(output, "entry.tar");
  const files = ["entry.mjs", "release.mjs"];
  await createArchive({ cwd: output, file: archive }, files);
  await extractArchive({ cwd: entry, file: archive });
  assert.deepEqual((await readdir(entry)).toSorted(), files);
  const actions: string[] = [];
  const control = await createProtectedDeploymentControl(
    path.join(config, "entry-control.sock"),
    async (action) => {
      actions.push(action);
      return { status: "ready" };
    },
    "entry",
  );
  t.after(() => control.close());
  for (const action of ["entry-pin-check", "ready"]) {
    await promisify(execFile)(process.execPath, [path.join(entry, "release.mjs"), action], {
      cwd: entry,
      env: { HOME: home },
      timeout: 10_000,
    });
  }
  assert.deepEqual(actions, ["ready"]);
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      [path.join(entry, "entry.mjs"), path.join(config, "missing.json"), path.join(home, "client")],
      { cwd: entry, env: { HOME: home }, timeout: 10_000 },
    ),
    { code: 1 },
  );
  const stateDir = path.join(home, "state");
  const writer = createProtectedTelemetryWriter(stateDir);
  try {
    await writer.ingestFailures();
  } finally {
    await writer.close();
  }
  const failure = await readAdminTelemetry(
    stateDir,
    "SELECT kind, reason, count FROM failures",
    AbortSignal.timeout(10_000),
  );
  assert.equal(failure.failed, false, failure.text);
  assert.deepEqual(JSON.parse(failure.text).rows, [["host", "entry_start_failed", 1]]);
});

void test("activation reports only valid, role-bound check body timing pairs", async (t) => {
  for (const mode of ["success", "duplicate", "refused"]) {
    const home = await fixture(t);
    const service = path.join(home, "service");
    const candidate = path.join(home, "releases/candidate");
    const bin = path.join(home, "runtime/node/bin");
    await Promise.all([service, candidate, bin].map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(path.join(service, "identity"), "installed");
    await writeFile(path.join(candidate, "identity"), "candidate");
    await writeFile(
      path.join(bin, "node"),
      [
        "#!/bin/sh",
        'case "$PWD" in',
        "  */service) start=10; end=12;;",
        `  */candidate) start=20; end=23; ${mode === "refused" ? "exit 9" : ":"};;`,
        "esac",
        `if [ "$start" = 20 ] && [ "${mode}" = duplicate ]; then`,
        '  printf "protected.release-timing release-check-body start 19\\n" >&2',
        "fi",
        'printf "protected.release-timing release-check-body start %s\\n" "$start" >&2',
        'printf "unrelated diagnostic content\\n" >&2',
        'printf "protected.release-timing release-check-body end %s\\n" "$end" >&2',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "grogu/protected/prepared-release-main.ts", "activate"],
      { env: { ...process.env, HOME: home }, encoding: "utf8" },
    );
    assert.ifError(result.error);
    assert.equal(result.status, mode === "refused" ? 1 : 0, result.stderr);
    const timing = result.stderr
      .split("\n")
      .filter((line) =>
        /^protected\.release-timing activate-(installed|candidate)-body /u.test(line),
      );
    const installed = [
      "protected.release-timing activate-installed-body start 10",
      "protected.release-timing activate-installed-body end 12",
    ];
    assert.deepEqual(
      timing,
      mode === "refused"
        ? []
        : mode === "duplicate"
          ? installed
          : [
              ...installed,
              "protected.release-timing activate-candidate-body start 20",
              "protected.release-timing activate-candidate-body end 23",
            ],
    );
    assert.doesNotMatch(result.stderr, /unrelated diagnostic content/u);
    assert.equal(
      await readFile(path.join(service, "identity"), "utf8"),
      mode === "refused" ? "installed" : "candidate",
    );
  }
});

void test("prepared release controls the entry while runtime operations remain isolated", async (t) => {
  const controls: Awaited<ReturnType<typeof createProtectedDeploymentControl>>[] = [];
  t.after(async () => {
    await Promise.all(controls.map((control) => control.close()));
  });
  const home = await fixture(t);
  const config = path.join(home, "config");
  await mkdir(config, { mode: 0o700 });
  const entrySocket = path.join(config, "entry-control.sock");
  const runtimeSocket = path.join(config, "runtime-control.sock");
  const entry = createProtectedReleaseEntry({
    origin: "https://entry.invalid",
    runtimeUrl: "http://127.0.0.1:1",
    fetch: async () => Response.json({ ready: true }),
  });
  controls.push(await createProtectedDeploymentControl(entrySocket, entry.control, "entry"));
  const runtimeActions: string[] = [];
  controls.push(
    await createProtectedDeploymentControl(runtimeSocket, async (action) => {
      runtimeActions.push(action);
      return { drained: true };
    }),
  );
  const release = createProtectedPreparedRelease(home);
  assert.deepEqual(await callProtectedDeploymentControl(entrySocket, "status", "entry"), {
    status: "ready",
  });
  await release.begin();
  assert.deepEqual(runtimeActions, ["drain"]);
  assert.deepEqual(await callProtectedDeploymentControl(entrySocket, "status", "entry"), {
    status: "maintenance",
  });
  assert.deepEqual(await callProtectedDeploymentControl(entrySocket, "probe", "entry"), {
    maintenance: true,
    runtime: "ready",
  });
  const releases = path.join(home, "releases");
  await mkdir(releases);
  const archive = path.join(releases, "candidate.tar");
  await writeFile(archive, "partial archive");
  await assert.rejects(release.settlePairedPreparation(), /unsettled release/u);
  assert.deepEqual(await callProtectedDeploymentControl(entrySocket, "status", "entry"), {
    status: "maintenance",
  });
  await rm(archive);
  await release.settlePairedPreparation();
  assert.deepEqual(await callProtectedDeploymentControl(entrySocket, "status", "entry"), {
    status: "ready",
  });
  for (const action of ["drain", "member-worker-acceptance"]) {
    await assert.rejects(callProtectedDeploymentControl(entrySocket, action), /refused/u);
  }
  for (const action of ["begin", "ready", "status", "probe"]) {
    await assert.rejects(
      callProtectedDeploymentControl(runtimeSocket, action, "entry"),
      /refused/u,
    );
  }
  assert.deepEqual(runtimeActions, ["drain"]);
});

void test("exact artifacts reject a wrong revision or digest before publication", async (t) => {
  const directory = await fixture(t);
  const source = path.join(directory, "source");
  await mkdir(source);
  await writeFile(
    path.join(source, "grogu-release.json"),
    JSON.stringify({
      kind: "frontend",
      sourceCommit: "a".repeat(40),
    }),
  );
  await writeFile(path.join(source, "index.html"), "synthetic entry");
  const archive = path.join(directory, "frontend.tar");
  await createArchive({ file: archive, cwd: source }, ["grogu-release.json", "index.html"]);
  const sha256 = createHash("sha256")
    .update(await readFile(archive))
    .digest("hex");
  await assert.rejects(
    extractProtectedRelease(archive, path.join(directory, "wrong-digest"), {
      kind: "frontend",
      sourceCommit: "a".repeat(40),
      sha256: "0".repeat(64),
    }),
    /digest differs/u,
  );
  await assert.rejects(
    extractProtectedRelease(archive, path.join(directory, "wrong-source"), {
      kind: "frontend",
      sourceCommit: "b".repeat(40),
      sha256,
    }),
    /source revision/u,
  );
  await assert.rejects(lstat(path.join(directory, "wrong-source")), { code: "ENOENT" });
  const candidate = path.join(directory, "candidate");
  await extractProtectedRelease(archive, candidate, {
    kind: "frontend",
    sourceCommit: "a".repeat(40),
    sha256,
  });
  assert.equal(await readFile(path.join(candidate, "index.html"), "utf8"), "synthetic entry");
});

void test("linked artifacts and preexisting candidates remain outside preparation ownership", async (t) => {
  const home = await fixture(t);
  const source = path.join(home, "source");
  await mkdir(source);
  await symlink("/outside-prepared-release", path.join(source, "linked"));
  const archive = path.join(home, "linked.tar");
  await createArchive({ file: archive, cwd: source }, ["linked"]);
  const candidate = path.join(home, "releases/candidate");
  await assert.rejects(
    extractProtectedRelease(archive, candidate, {
      kind: "frontend",
      sourceCommit: "a".repeat(40),
      sha256: createHash("sha256")
        .update(await readFile(archive))
        .digest("hex"),
    }),
    /linked archive paths/u,
  );
  await mkdir(candidate, { recursive: true });
  await writeFile(path.join(candidate, "owned"), "active preparation");
  await assert.rejects(
    createProtectedPreparedRelease(home).prepare(
      "frontend",
      "a".repeat(40),
      "0".repeat(64),
      Readable.from(["invalid artifact"]),
    ),
    /existing candidate/u,
  );
  assert.equal(await readFile(path.join(candidate, "owned"), "utf8"), "active preparation");
});

void test("backend preparation refuses a different entry pair after synchronization", async (t) => {
  const home = await fixture(t);
  const source = path.join(home, "source");
  const entry = path.join(home, "entry");
  await Promise.all([mkdir(source), mkdir(entry)]);
  const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const sourceCommit = "a".repeat(40);
  const entryCode = "export const entry = true;\n";
  const releaseCode = "export const release = true;\n";
  const banner = `// grogu-entry-source: ${"b".repeat(40)}\n`;
  await writeFile(path.join(entry, "entry.mjs"), banner + entryCode);
  await writeFile(path.join(entry, "release.mjs"), banner + "export const release = false;\n");
  await writeFile(
    path.join(source, "grogu-release.json"),
    JSON.stringify({
      kind: "backend",
      sourceCommit,
      entry: { entrySha256: sha(entryCode), releaseSha256: sha(releaseCode) },
    }),
  );
  const archive = path.join(home, "artifact.tar");
  await createArchive({ file: archive, cwd: source }, ["grogu-release.json"]);
  const bytes = await readFile(archive);
  const prepare = () =>
    createProtectedPreparedRelease(home).prepare(
      "backend",
      sourceCommit,
      sha(bytes),
      Readable.from([bytes]),
    );
  await assert.rejects(prepare(), /Installed entry pair differs/u);
  assert.deepEqual(await readdir(path.join(home, "releases")), []);
  await writeFile(path.join(entry, "release.mjs"), banner + releaseCode);
  // Matching code passes the entry check even when its source banner is older.
  await assert.rejects(prepare(), /ENOENT.*main.ts/u);
});

void test("frontend publication retains old hashes and refuses changed bytes for a retained name", async (t) => {
  const directory = await fixture(t);
  const client = path.join(directory, "client");
  const candidate = path.join(directory, "candidate");
  await mkdir(path.join(client, "assets"), { recursive: true });
  await mkdir(path.join(candidate, "assets"), { recursive: true });
  await writeFile(path.join(client, "assets/app-old.js"), "old module");
  await writeFile(path.join(client, "index.html"), "old entry");
  await writeFile(path.join(candidate, "assets/app-new.js"), "new module");
  await writeFile(path.join(candidate, "index.html"), "new entry");
  await publishProtectedClient(candidate, client);
  assert.equal(await readFile(path.join(client, "assets/app-old.js"), "utf8"), "old module");
  assert.equal(await readFile(path.join(client, "assets/app-new.js"), "utf8"), "new module");
  assert.equal(await readFile(path.join(client, "index.html"), "utf8"), "new entry");
  await writeFile(path.join(candidate, "assets/app-old.js"), "changed old module");
  await writeFile(path.join(candidate, "index.html"), "must not publish");
  await assert.rejects(publishProtectedClient(candidate, client), /different bytes/u);
  assert.equal(await readFile(path.join(client, "index.html"), "utf8"), "new entry");
});

void test("frontend replay discards its interrupted staging without using backend preparation", async (t) => {
  const home = await fixture(t);
  const stage = path.join(home, ".frontend-release");
  const source = path.join(home, "source");
  const commit = "a".repeat(40);
  await Promise.all([mkdir(stage), mkdir(source)]);
  await writeFile(path.join(stage, "candidate.tar"), "interrupted transport");
  await writeFile(path.join(stage, "client.next"), "interrupted copy");
  await writeFile(path.join(source, "index.html"), "new frontend");
  await writeFile(
    path.join(source, "grogu-release.json"),
    JSON.stringify({ kind: "frontend", sourceCommit: commit }),
  );
  const archive = path.join(home, "frontend.tar");
  await createArchive({ file: archive, cwd: source }, ["grogu-release.json", "index.html"]);
  const bytes = await readFile(archive);
  await createProtectedPreparedRelease(home).prepare(
    "frontend",
    commit,
    createHash("sha256").update(bytes).digest("hex"),
    Readable.from([bytes]),
  );
  assert.equal(await readFile(path.join(home, "client/index.html"), "utf8"), "new frontend");
  await assert.rejects(lstat(stage), { code: "ENOENT" });
  assert.deepEqual(await readdir(path.join(home, "releases")), []);
});

void test("recovery requires the exact certified predecessor and unchanged storage metadata", async (t) => {
  const home = await fixture(t);
  const service = path.join(home, "service");
  const previous = path.join(home, "releases/previous");
  const node = path.join(home, "runtime/node/bin/node");
  for (const directory of [service, previous, path.dirname(node)]) {
    await mkdir(directory, { recursive: true });
  }
  const packageMetadata = {
    version: "synthetic",
    packageManager: "pnpm@12.15.0+synthetic",
    openclaw: { schemaVersions: { state: 1, agent: 1 }, updateAdmissionProtocol: 1 },
  };
  for (const directory of [service, previous]) {
    await writeFile(path.join(directory, "package.json"), JSON.stringify(packageMetadata));
  }
  await writeFile(
    path.join(previous, "grogu-release.json"),
    JSON.stringify({ sourceCommit: "a".repeat(40) }),
  );
  await writeFile(
    path.join(service, "grogu-release.json"),
    JSON.stringify({ sourceCommit: "b".repeat(40), rollbackCompatibleWith: "c".repeat(40) }),
  );
  await writeFile(path.join(service, "code"), "candidate code");
  await writeFile(path.join(previous, "code"), "previous code");
  await writeFile(
    node,
    '#!/bin/sh\nfor arg do last="$arg"; done\n[ "$last" = release-check ] || exit 99\n',
    { mode: 0o700 },
  );
  const release = createProtectedPreparedRelease(home);
  await assert.rejects(release.recover(), /not compatible/u);
  assert.equal(await readFile(path.join(service, "code"), "utf8"), "candidate code");
  await writeFile(
    path.join(service, "grogu-release.json"),
    JSON.stringify({ sourceCommit: "b".repeat(40), rollbackCompatibleWith: "a".repeat(40) }),
  );
  await release.recover();
  assert.equal(await readFile(path.join(service, "code"), "utf8"), "previous code");
  assert.equal(
    await readFile(path.join(home, "releases/candidate/code"), "utf8"),
    "candidate code",
  );
});

void test("declared rollback preparation runs the fixed installed command before any swap", async (t) => {
  const home = await realpath(await fixture(t));
  const service = path.join(home, "service");
  const previous = path.join(home, "releases/previous");
  const node = path.join(home, "runtime/node/bin/node");
  for (const directory of [service, previous, path.dirname(node)]) {
    await mkdir(directory, { recursive: true });
  }
  const packageMetadata = {
    version: "synthetic",
    packageManager: "pnpm@12.15.0+synthetic",
    openclaw: { schemaVersions: { state: 1, agent: 1 }, updateAdmissionProtocol: 1 },
  };
  for (const directory of [service, previous]) {
    await writeFile(path.join(directory, "package.json"), JSON.stringify(packageMetadata));
  }
  await writeFile(
    path.join(previous, "grogu-release.json"),
    JSON.stringify({ sourceCommit: "a".repeat(40) }),
  );
  const declare = (rollbackPreparation: string) =>
    writeFile(
      path.join(service, "grogu-release.json"),
      JSON.stringify({
        sourceCommit: "b".repeat(40),
        rollbackCompatibleWith: "a".repeat(40),
        rollbackPreparation,
      }),
    );
  await writeFile(path.join(service, "code"), "candidate code");
  await writeFile(path.join(previous, "code"), "previous code");
  const calls = path.join(home, "calls");
  await writeFile(
    node,
    [
      "#!/bin/sh",
      'printf "%s|%s|%s\\n" "$(pwd)" "$GROGU_RELEASE_ENTRY_CAPABILITIES" "$*" >> "$HOME/calls"',
      'case " $* " in *" rollback-prepare "*) cat "$HOME/output"; echo refused >&2; exit "$(cat "$HOME/status")";; esac',
      'for arg do last="$arg"; done',
      '[ "$last" = release-check ] || exit 99',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const receipt = {
    preparation: "rollback-prepare-v1",
    predecessor: "a".repeat(40),
    dryRun: false,
    complete: true,
    profiles: 1,
    oversizedFiles: { converted: 1, blocking: 0 },
    totals: { restoredFiles: 2, "larger-than-older-release-limit": 1 },
  };
  const attempt = async (output: string, status: number) => {
    await writeFile(path.join(home, "output"), output);
    await writeFile(path.join(home, "status"), String(status));
    await writeFile(calls, "");
  };
  const receiptFile = path.join(home, "releases/rollback-preparation.json");
  const release = createProtectedPreparedRelease(home);

  await declare("rollback-prepare-v2");
  await attempt(JSON.stringify(receipt), 0);
  await assert.rejects(release.recover(), /Unknown rollback preparation/u);
  assert.equal(await readFile(calls, "utf8"), "");

  await declare("rollback-prepare-v1");
  await writeFile(receiptFile, "stale receipt");
  await attempt("", 1);
  await assert.rejects(release.recover(), /did not finish/u);
  await assert.rejects(lstat(receiptFile), { code: "ENOENT" });
  await attempt(`${JSON.stringify({ ...receipt, complete: false })}\n`, 0);
  await assert.rejects(release.recover(), /incomplete receipt/u);
  await assert.rejects(lstat(receiptFile), { code: "ENOENT" });
  assert.equal(await readFile(path.join(service, "code"), "utf8"), "candidate code");

  await attempt(`progress\n${JSON.stringify(receipt)}\n`, 0);
  await release.recover();
  assert.deepEqual((await readFile(calls, "utf8")).trimEnd().split("\n"), [
    `${service}|rollback-prepare-v1|--import ${service}/scripts/tsx.mjs ${service}/grogu/protected/maintain.ts rollback-prepare --predecessor ${"a".repeat(40)}`,
    `${previous}|rollback-prepare-v1|--import ${previous}/scripts/tsx.mjs ${previous}/grogu/protected/maintain.ts release-check`,
  ]);
  const record = JSON.parse(await readFile(receiptFile, "utf8"));
  assert.equal(record.candidate, "b".repeat(40));
  assert.deepEqual(record.receipt, receipt);
  assert.equal((await lstat(receiptFile)).mode & 0o777, 0o600);
  assert.equal(await readFile(path.join(service, "code"), "utf8"), "previous code");
});

// A backend prepared and promoted through the owner whose start failed: service is the recorded
// generation, previous is its predecessor, candidate.tar is the exact transport archive, the
// runtime is stopped and the restarted entry holds maintenance.
// A synthetic installed backend and a reviewed successor archive that preparation admits.
async function backendSource(home: string, guestPins?: Record<string, string>) {
  const service = path.join(home, "service");
  const source = path.join(home, "source");
  const node = path.join(home, "runtime/node/bin/node");
  for (const directory of [service, path.dirname(node), path.join(source, "grogu/protected")]) {
    await mkdir(directory, { recursive: true });
  }
  for (const directory of [path.join(source, "scripts"), path.join(source, "dist")]) {
    await mkdir(directory);
  }
  await mkdir(path.join(home, "config"), { mode: 0o700 });
  const predecessor = "a".repeat(40);
  const sourceCommit = "b".repeat(40);
  await writeFile(
    path.join(service, "grogu-release.json"),
    JSON.stringify({ kind: "backend", sourceCommit: predecessor }),
  );
  await writeFile(path.join(service, "code"), "previous code");
  const entryDirectory = path.join(home, "entry");
  const entryCode = "export const entry = true;\n";
  const entryDigest = createHash("sha256").update(entryCode).digest("hex");
  await mkdir(entryDirectory);
  for (const module of ["entry.mjs", "release.mjs"]) {
    await writeFile(path.join(entryDirectory, module), entryCode);
  }
  await writeFile(
    path.join(source, "grogu-release.json"),
    JSON.stringify({
      kind: "backend",
      sourceCommit,
      entry: { entrySha256: entryDigest, releaseSha256: entryDigest },
      guestPins,
    }),
  );
  await writeFile(
    path.join(source, "package.json"),
    JSON.stringify({
      version: "synthetic",
      packageManager: "pnpm@12.15.0+synthetic",
      openclaw: { schemaVersions: { state: 1, agent: 1 }, updateAdmissionProtocol: 1 },
    }),
  );
  for (const file of [
    "grogu/protected/main.ts",
    "grogu/protected/maintain.ts",
    "scripts/tsx.mjs",
    "pnpm-lock.yaml",
    "dist/grogu-maint.js",
  ]) {
    await writeFile(path.join(source, file), "synthetic");
  }
  const transport = path.join(home, "backend.tar");
  await createArchive({ file: transport, cwd: source }, [
    "grogu-release.json",
    "package.json",
    "grogu",
    "scripts",
    "pnpm-lock.yaml",
    "dist",
  ]);
  const bytes = await readFile(transport);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { service, node, predecessor, sourceCommit, bytes, sha256 };
}

void test("host-only backend preparation refuses different guest pins before running release checks", async (t) => {
  const home = await realpath(await fixture(t));
  const guestPins = { worker: "a".repeat(64), "control.iso": "b".repeat(64) };
  const { node, sourceCommit, bytes, sha256 } = await backendSource(home, guestPins);
  const checks = path.join(home, "checks");
  await writeFile(node, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${checks}\n`, { mode: 0o700 });
  const release = createProtectedPreparedRelease(home);
  const prepare = (installedGuestPins: typeof guestPins) =>
    release.prepare("backend", sourceCommit, sha256, Readable.from([bytes]), {
      installedGuestPins,
    });
  for (const name of ["worker", "control.iso"] as const) {
    await assert.rejects(prepare({ ...guestPins, [name]: "c".repeat(64) }), /paired release/u);
    await assert.rejects(lstat(checks), { code: "ENOENT" });
    assert.deepEqual(await readdir(path.join(home, "releases")), []);
  }
  await prepare(guestPins);
  assert.match(await readFile(checks, "utf8"), /release-check/u);
});

void test("host-only preparation retires old code before drain and preserves the new rollback target", async (t) => {
  const home = await realpath(await fixture(t));
  const guestPins = { worker: "a".repeat(64), "control.iso": "b".repeat(64) };
  const { service, node, predecessor, sourceCommit, bytes, sha256 } = await backendSource(
    home,
    guestPins,
  );
  const previous = path.join(home, "releases/previous");
  await mkdir(previous, { recursive: true });
  await writeFile(path.join(previous, "old-code"), "older rollback target");
  await writeFile(node, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  let maintenance = true;
  const control = await createProtectedDeploymentControl(
    path.join(home, "config/entry-control.sock"),
    async (action) => {
      assert.equal(action, "probe");
      return { maintenance, runtime: "ready" };
    },
    "entry",
  );
  t.after(() => control.close());
  const release = createProtectedPreparedRelease(home);
  const prepare = () =>
    release.prepare("backend", sourceCommit, sha256, Readable.from([bytes]), {
      installedGuestPins: guestPins,
    });
  const installedSource = async (directory: string) =>
    JSON.parse(await readFile(path.join(directory, "grogu-release.json"), "utf8")).sourceCommit;

  await assert.rejects(prepare(), /settled host-only release/u);
  assert.equal(await readFile(path.join(previous, "old-code"), "utf8"), "older rollback target");
  maintenance = false;
  await prepare();
  await assert.rejects(lstat(previous), { code: "ENOENT" });
  assert.equal(await installedSource(service), predecessor);
  await release.activate();
  assert.equal(await installedSource(service), sourceCommit);
  assert.equal(await installedSource(previous), predecessor);
});
async function promotedGeneration(t: TestContext, legacyEntry = false, promote = true) {
  const home = await realpath(await fixture(t));
  const releases = path.join(home, "releases");
  const { service, node, predecessor, sourceCommit, bytes, sha256 } = await backendSource(home);
  // release-check refuses while the synthetic listener owns state.
  await writeFile(
    node,
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$HOME/calls"',
      'case " $* " in *" release-check "*) [ ! -e "$HOME/listener" ] || exit 1;; esac',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const runtime = { ready: false };
  const entry = createProtectedReleaseEntry({
    origin: "https://entry.invalid",
    runtimeUrl: "http://127.0.0.1:1",
    fetch: async () => Response.json({ ready: runtime.ready }),
    initialMaintenance: true,
  });
  const entrySocket = path.join(home, "config/entry-control.sock");
  const control = await createProtectedDeploymentControl(
    entrySocket,
    async (action) => {
      if (legacyEntry && action === "probe") {
        throw new Error("Unknown release entry operation.");
      }
      return entry.control(action);
    },
    "entry",
  );
  t.after(() => control.close());
  const release = createProtectedPreparedRelease(home);
  await release.prepare("backend", sourceCommit, sha256, Readable.from([bytes]));
  if (promote) {
    await release.activate();
  }
  const calls = path.join(home, "calls");
  await writeFile(calls, "");
  const record = (phase: string, overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    operation: "backend-generation-v1",
    kind: "backend",
    sourceCommit,
    transportSha256: sha256,
    predecessor,
    phase,
    ...overrides,
  });
  return {
    home,
    releases,
    bytes,
    sourceCommit,
    sha256,
    runtime,
    record,
    release,
    archive: path.join(releases, "candidate.tar"),
    generationFile: path.join(releases, "generation.json"),
    calls,
    releaseCheck: `--import ${service}/scripts/tsx.mjs ${service}/grogu/protected/maintain.ts release-check\n`,
    entry: (action: string) => callProtectedDeploymentControl(entrySocket, action, "entry"),
  };
}

void test("backend preparation runs the candidate release-check on the installer's shared layout", async (t) => {
  const group = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  if (group === undefined) {
    t.skip("needs a supplementary group");
    return;
  }
  const home = await realpath(await fixture(t));
  const { node, sourceCommit, bytes, sha256 } = await backendSource(home);
  const memberFiles = path.join(home, "state/member-files");
  await mkdir(memberFiles, { recursive: true });
  for (const [directory, mode] of [
    [home, 0o710],
    [path.join(home, "state"), 0o710],
    [memberFiles, 0o750],
  ] as const) {
    await chown(directory, -1, group);
    await chmod(directory, mode);
  }
  const layout = path.join(home, "config/layout");
  const accept = path.join(home, "config/accept");
  // Like 1631c155, this candidate refuses a shared service home until it is fixed.
  await writeFile(
    node,
    [
      "#!/bin/sh",
      'case " $* " in *" release-check "*)',
      `  for p in "$HOME" "$HOME/state" "$HOME/state/member-files" "$HOME/secrets/storage-key"; do ls -ldn "$p" | awk '{print substr($1, 1, 10), $4}'; done > ${layout}`,
      `  if ls -ldn "$HOME" | grep -q '^drwx--x---' && [ ! -e ${accept} ]; then exit 1; fi;;`,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const release = createProtectedPreparedRelease(home);
  const prepare = () => release.prepare("backend", sourceCommit, sha256, Readable.from([bytes]));
  await assert.rejects(prepare(), /release-check/u);
  assert.deepEqual(await readdir(path.join(home, "releases")), []);
  const [homeMode, stateMode, shareMode, key] = (await readFile(layout, "utf8")).trim().split("\n");
  assert.deepEqual(
    [homeMode, stateMode, shareMode],
    [`drwx--x--- ${group}`, `drwx--x--- ${group}`, `drwxr-x--- ${group}`],
  );
  assert.match(key ?? "", /^-rw-------/u);
  await writeFile(accept, "");
  await prepare();
  assert.equal(
    JSON.parse(await readFile(path.join(home, "releases/generation.json"), "utf8")).phase,
    "prepared",
  );
  assert.deepEqual((await readdir(path.join(home, "releases"))).toSorted(), [
    "candidate",
    "candidate.tar",
    "generation.json",
  ]);
});

void test("paired recovery promotes only the exact prepared predecessor and candidate", async (t) => {
  const { home, release, sourceCommit, sha256, generationFile, record, archive, bytes } =
    await promotedGeneration(t, false, false);
  const manifest = (directory: string) =>
    readFile(path.join(home, directory, "grogu-release.json"), "utf8").then(
      (value) => JSON.parse(value).sourceCommit,
    );
  const predecessor = await manifest("service");
  await writeFile(
    generationFile,
    JSON.stringify(record("prepared", { predecessor: "c".repeat(40) })),
  );
  await assert.rejects(
    release.activatePaired(sourceCommit, sha256),
    /retained candidate and predecessor/u,
  );
  assert.equal(await manifest("service"), predecessor);
  await writeFile(generationFile, JSON.stringify(record("prepared")));
  await writeFile(archive, "different archive");
  await assert.rejects(
    release.activatePaired(sourceCommit, sha256),
    /retained candidate and predecessor/u,
  );
  assert.equal(await manifest("service"), predecessor);
  await writeFile(archive, bytes);
  await rename(path.join(home, "service"), path.join(home, "releases/previous"));
  await release.activatePaired(sourceCommit, sha256);
  await release.activatePaired(sourceCommit, sha256);
  assert.equal(await manifest("service"), sourceCommit);
  assert.equal(await manifest("releases/previous"), predecessor);
  await release.resumeCheck(sourceCommit, sha256);
});

void test("resume binds the generation that preparation recorded and retires only its archive", async (t) => {
  const generation = await promotedGeneration(t);
  const { release, sourceCommit, sha256 } = generation;
  assert.deepEqual(
    JSON.parse(await readFile(generation.generationFile, "utf8")),
    generation.record("prepared"),
  );
  assert.equal((await lstat(generation.generationFile)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(generation.releases)).toSorted(), [
    "candidate.tar",
    "generation.json",
    "previous",
  ]);
  await assert.rejects(
    release.prepare("backend", "c".repeat(40), "0".repeat(64), Readable.from(["next"])),
    /unsettled backend generation/u,
  );
  assert.deepEqual(await readFile(generation.archive), generation.bytes);
  await assert.rejects(release.resume(sourceCommit, sha256), /Run resume-check/u);

  await release.resumeCheck(sourceCommit, sha256);
  assert.deepEqual(
    JSON.parse(await readFile(generation.generationFile, "utf8")),
    generation.record("checked"),
  );
  assert.equal(await readFile(generation.calls, "utf8"), generation.releaseCheck);
  // A stopped rerun keeps the same record.
  await release.resumeCheck(sourceCommit, sha256);
  assert.deepEqual(
    JSON.parse(await readFile(generation.generationFile, "utf8")),
    generation.record("checked"),
  );

  generation.runtime.ready = true;
  await release.resume(sourceCommit, sha256);
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
  assert.equal(
    await readFile(path.join(generation.releases, "previous/code"), "utf8"),
    "previous code",
  );
  assert.deepEqual(await generation.entry("status"), { status: "ready" });
});

void test("normal backend ready settles the record and failed admission records nothing", async (t) => {
  const generation = await promotedGeneration(t);
  const { release } = generation;
  generation.runtime.ready = true;
  await release.ready();
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
  assert.deepEqual(await generation.entry("status"), { status: "ready" });
  await assert.rejects(
    release.prepare(
      "backend",
      "c".repeat(40),
      generation.sha256,
      Readable.from([generation.bytes]),
    ),
    /source revision/u,
  );
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
});

void test("resume fails closed without the exact recorded generation and keeps maintenance", async (t) => {
  const generation = await promotedGeneration(t);
  const { release, sourceCommit, sha256 } = generation;
  const prepared = await readFile(generation.generationFile, "utf8");
  const unchanged = async (content: string) => {
    assert.equal(await readFile(generation.generationFile, "utf8"), content);
    assert.deepEqual(await readFile(generation.archive), generation.bytes);
    assert.deepEqual(await generation.entry("status"), { status: "maintenance" });
  };
  const refuses = async (source: string, error: RegExp) => {
    await assert.rejects(release.resumeCheck(source, sha256), error);
    await assert.rejects(release.resume(source, sha256), error);
    await assert.rejects(release.resumeSettle(source, sha256), error);
  };
  await assert.rejects(release.resumeCheck("short", sha256), /full reviewed source/u);
  // A wrong archive pair: another digest or source than the recorded generation.
  await assert.rejects(
    release.resumeCheck(sourceCommit, "0".repeat(64)),
    /different or invalid generation record/u,
  );
  await refuses("c".repeat(40), /different or invalid generation record/u);
  await writeFile(generation.archive, "replacement archive");
  await refuses(sourceCommit, /archive differs/u);
  await writeFile(generation.archive, generation.bytes);
  await mkdir(path.join(generation.releases, "candidate"));
  await refuses(sourceCommit, /partial release staging/u);
  await rm(path.join(generation.releases, "candidate"), { recursive: true });
  await writeFile(path.join(generation.home, "listener"), "");
  await assert.rejects(release.resumeCheck(sourceCommit, sha256));
  await rm(path.join(generation.home, "listener"));
  generation.runtime.ready = true;
  await assert.rejects(release.resumeCheck(sourceCommit, sha256), /stopped runtime/u);
  generation.runtime.ready = false;
  await unchanged(prepared);

  for (const [content, error] of [
    ["{}", /different or invalid generation record/u],
    [
      JSON.stringify(generation.record("prepared", { transportSha256: "0".repeat(64) })),
      /different or invalid generation record/u,
    ],
    [JSON.stringify(generation.record("ready")), /different or invalid generation record/u],
    [
      JSON.stringify(generation.record("prepared", { predecessor: "c".repeat(40) })),
      /retained previous release differs/u,
    ],
  ] as const) {
    await writeFile(generation.generationFile, content);
    await refuses(sourceCommit, error);
    await unchanged(content);
  }
  await writeFile(
    generation.generationFile,
    JSON.stringify(generation.record("prepared", { sourceCommit: "c".repeat(40) })),
  );
  await refuses("c".repeat(40), /not the exact promoted generation/u);

  // A promotion without a record, such as one prepared by an older owner, is never adopted.
  await rm(generation.generationFile);
  await refuses(sourceCommit, /No prepared generation record/u);
  await assert.rejects(lstat(generation.generationFile), { code: "ENOENT" });
  assert.deepEqual(await readFile(generation.archive), generation.bytes);

  await writeFile(generation.generationFile, JSON.stringify(generation.record("checked")));
  generation.runtime.ready = true;
  await generation.entry("ready");
  await assert.rejects(release.resume(sourceCommit, sha256), /Maintenance is not active/u);
  await assert.rejects(release.resumeSettle(sourceCommit, sha256), /Only a retired generation/u);
  generation.runtime.ready = false;
  await assert.rejects(release.resumeCheck(sourceCommit, sha256), /active maintenance/u);
  assert.deepEqual(
    JSON.parse(await readFile(generation.generationFile, "utf8")),
    generation.record("checked"),
  );
});

void test("an interrupted resume continues by phase and settles a healthy runtime in place", async (t) => {
  const generation = await promotedGeneration(t);
  const { release, sourceCommit, sha256 } = generation;
  await release.resumeCheck(sourceCommit, sha256);
  await rm(generation.archive);
  await assert.rejects(
    release.resumeCheck(sourceCommit, sha256),
    /missing without a retirement record/u,
  );
  await assert.rejects(
    release.resume(sourceCommit, sha256),
    /missing without a retirement record/u,
  );

  // Interrupted while stopped after the archive was retired: the stopped sequence finishes it.
  await writeFile(generation.generationFile, JSON.stringify(generation.record("retiring")));
  await assert.rejects(release.resumeSettle(sourceCommit, sha256), /cleared maintenance/u);
  await release.resumeCheck(sourceCommit, sha256);
  assert.deepEqual(
    JSON.parse(await readFile(generation.generationFile, "utf8")),
    generation.record("retiring"),
  );
  generation.runtime.ready = true;
  await assert.rejects(release.resumeSettle(sourceCommit, sha256), /cleared maintenance/u);
  await release.resumePaired(sourceCommit, sha256);
  await assert.rejects(lstat(generation.generationFile), { code: "ENOENT" });
  assert.deepEqual(await generation.entry("status"), { status: "ready" });

  // Interrupted after maintenance cleared: only resume-settle applies, without a stop or check.
  await writeFile(generation.generationFile, JSON.stringify(generation.record("retiring")));
  await writeFile(generation.calls, "");
  await assert.rejects(release.resumeCheck(sourceCommit, sha256), /active maintenance/u);
  await assert.rejects(release.resume(sourceCommit, sha256), /Maintenance is not active/u);
  generation.runtime.ready = false;
  await assert.rejects(release.resumeSettle(sourceCommit, sha256), /ready runtime/u);
  generation.runtime.ready = true;
  await writeFile(generation.archive, generation.bytes);
  await assert.rejects(release.resumeSettle(sourceCommit, sha256), /Only a retired generation/u);
  await writeFile(generation.generationFile, JSON.stringify(generation.record("checked")));
  await assert.rejects(release.resumeSettle(sourceCommit, sha256), /Only a retired generation/u);
  await rm(generation.archive);
  await writeFile(generation.generationFile, JSON.stringify(generation.record("retiring")));
  await release.resumePaired(sourceCommit, sha256);
  await generation.entry("begin");
  await release.resumePaired(sourceCommit, sha256);
  await assert.rejects(release.resumePaired("c".repeat(40), sha256), /settled backend/u);
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
  assert.equal(await readFile(generation.calls, "utf8"), "");
  assert.deepEqual(await generation.entry("status"), { status: "ready" });
});

// The promoted generation fails its own release-check; a reviewed successor replaces it.
async function failedGeneration(t: TestContext, candidateCheck: "pass" | "fail" = "pass") {
  const failed = await promotedGeneration(t);
  const { home } = failed;
  const successor = "c".repeat(40);
  const source = path.join(home, "source");
  const manifest = JSON.parse(await readFile(path.join(source, "grogu-release.json"), "utf8"));
  await writeFile(
    path.join(source, "grogu-release.json"),
    JSON.stringify({ ...manifest, sourceCommit: successor }),
  );
  const file = path.join(home, "successor.tar");
  await createArchive({ file, cwd: source }, [
    "grogu-release.json",
    "package.json",
    "grogu",
    "scripts",
    "pnpm-lock.yaml",
    "dist",
  ]);
  const bytes = await readFile(file);
  await writeFile(
    path.join(home, "runtime/node/bin/node"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$HOME/calls"',
      'case " $* " in *" release-check "*)',
      // Only the failed code refuses its own check.
      ` ! grep -q ${failed.sourceCommit} "$PWD/grogu-release.json" || exit 1;`,
      ` [ "$PWD" != "$HOME/releases/candidate" ] || [ "${candidateCheck}" = pass ] || exit 1;;`,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  await assert.rejects(failed.release.resumeCheck(failed.sourceCommit, failed.sha256));
  await writeFile(failed.calls, "");
  const snapshot = async () => ({
    releases: (await readdir(failed.releases)).toSorted(),
    record: await readFile(failed.generationFile, "utf8"),
    archive: await readFile(failed.archive),
    service: await readFile(path.join(home, "service/grogu-release.json"), "utf8"),
    previous: await readFile(path.join(failed.releases, "previous/code"), "utf8"),
    entry: await failed.entry("status"),
  });
  return {
    ...failed,
    successor,
    bytes,
    nextSha256: createHash("sha256").update(bytes).digest("hex"),
    snapshot,
    forward: (
      overrides: Partial<Record<"failed" | "failedSha" | "next" | "nextSha", string>> = {},
    ) =>
      failed.release.forward(
        overrides.failed ?? failed.sourceCommit,
        overrides.failedSha ?? failed.sha256,
        overrides.next ?? successor,
        overrides.nextSha ?? createHash("sha256").update(bytes).digest("hex"),
        Readable.from([bytes]),
      ),
  };
}

void test("forward replaces a promoted generation that failed its check without running it", async (t) => {
  const generation = await failedGeneration(t);
  const { home, release, successor, nextSha256, sourceCommit } = generation;
  for (const name of ["state", "secrets"]) {
    await mkdir(path.join(home, name), { mode: 0o700 });
    await writeFile(path.join(home, name, "untouched"), `synthetic ${name}`);
  }
  await generation.forward();
  assert.deepEqual((await readdir(generation.releases)).toSorted(), [
    "candidate.tar",
    "generation.json",
    "previous",
  ]);
  assert.deepEqual(await readFile(generation.archive), generation.bytes);
  assert.deepEqual(
    JSON.parse(await readFile(generation.generationFile, "utf8")),
    generation.record("prepared", {
      sourceCommit: successor,
      transportSha256: nextSha256,
      predecessor: sourceCommit,
    }),
  );
  assert.equal(
    JSON.parse(await readFile(path.join(home, "service/grogu-release.json"), "utf8")).sourceCommit,
    successor,
  );
  assert.equal(
    JSON.parse(
      await readFile(path.join(generation.releases, "previous/grogu-release.json"), "utf8"),
    ).sourceCommit,
    sourceCommit,
  );
  const calls = await readFile(generation.calls, "utf8");
  assert.ok(calls.includes(`${home}/releases/candidate/grogu/protected/maintain.ts release-check`));
  assert.ok(!calls.includes(`${home}/service/grogu/protected/maintain.ts release-check`));
  assert.deepEqual(await generation.entry("status"), { status: "maintenance" });
  for (const name of ["state", "secrets"]) {
    assert.equal(await readFile(path.join(home, name, "untouched"), "utf8"), `synthetic ${name}`);
  }
  // The installed resume owner finishes the successor.
  await release.resumeCheck(successor, nextSha256);
  generation.runtime.ready = true;
  await release.resume(successor, nextSha256);
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
  assert.deepEqual(await generation.entry("status"), { status: "ready" });
});

void test("forward restores the failed generation when the successor fails preparation or its check", async (t) => {
  const generation = await failedGeneration(t, "fail");
  const before = await generation.snapshot();
  await assert.rejects(generation.forward({ nextSha: "0".repeat(64) }));
  assert.deepEqual(await generation.snapshot(), before);
  await assert.rejects(generation.forward());
  assert.deepEqual(await generation.snapshot(), before);
  assert.ok(
    (await readFile(generation.calls, "utf8")).includes(
      `${generation.home}/releases/candidate/grogu/protected/maintain.ts release-check`,
    ),
  );
  // The restored layout accepts a rerun once the successor passes.
  await writeFile(
    path.join(generation.home, "runtime/node/bin/node"),
    `#!/bin/sh\ncase " $* " in *" release-check "*) ! grep -q ${generation.sourceCommit} "$PWD/grogu-release.json" || exit 1;; esac\n`,
    { mode: 0o700 },
  );
  await generation.forward();
  assert.equal(
    JSON.parse(await readFile(generation.generationFile, "utf8")).sourceCommit,
    generation.successor,
  );
});

void test("forward refuses wrong pins, a checked generation, an active runtime or cleared maintenance", async (t) => {
  const generation = await failedGeneration(t);
  const before = await generation.snapshot();
  for (const overrides of [
    { next: generation.sourceCommit },
    { failed: "d".repeat(40) },
    { failedSha: "0".repeat(64) },
    { next: "short" },
  ]) {
    await assert.rejects(generation.forward(overrides));
    assert.deepEqual(await generation.snapshot(), before);
  }
  for (const phase of ["checked", "retiring"]) {
    await writeFile(generation.generationFile, JSON.stringify(generation.record(phase)));
    await assert.rejects(generation.forward(), /never passed its check/u);
  }
  await writeFile(generation.generationFile, before.record);
  generation.runtime.ready = true;
  await assert.rejects(generation.forward(), /stopped runtime/u);
  await generation.entry("ready");
  generation.runtime.ready = false;
  await assert.rejects(generation.forward(), /active maintenance/u);
  assert.deepEqual(await readFile(generation.archive), before.archive);
  assert.equal(await readFile(generation.generationFile, "utf8"), before.record);
});
