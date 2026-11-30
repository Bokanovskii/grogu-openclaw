import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { c as createArchive } from "tar";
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

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pr-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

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
  await release.ready();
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

// A promoted backend whose start failed: service is the new generation, previous is retained,
// candidate.tar is the exact transport archive, the runtime is stopped and maintenance is held.
async function promotedGeneration(t: TestContext) {
  const home = await fixture(t);
  const service = path.join(home, "service");
  const releases = path.join(home, "releases");
  const node = path.join(home, "runtime/node/bin/node");
  for (const directory of [service, path.join(releases, "previous"), path.dirname(node)]) {
    await mkdir(directory, { recursive: true });
  }
  await mkdir(path.join(home, "config"), { mode: 0o700 });
  const sourceCommit = "b".repeat(40);
  await writeFile(
    path.join(service, "grogu-release.json"),
    JSON.stringify({ kind: "backend", sourceCommit }),
  );
  await writeFile(path.join(releases, "previous/code"), "previous code");
  const archive = path.join(releases, "candidate.tar");
  await writeFile(archive, "exact transport archive");
  const sha256 = createHash("sha256").update("exact transport archive").digest("hex");
  // release-check refuses while the synthetic listener owns state.
  await writeFile(
    node,
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$HOME/calls"',
      'for arg do last="$arg"; done',
      '[ "$last" = release-check ] || exit 99',
      '[ ! -e "$HOME/listener" ] || exit 1',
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
  const control = await createProtectedDeploymentControl(entrySocket, entry.control, "entry");
  t.after(() => control.close());
  const record = (phase: string, sha = sha256) => ({
    schemaVersion: 1,
    operation: "exact-generation-resume-v1",
    kind: "backend",
    sourceCommit,
    transportSha256: sha,
    phase,
  });
  return {
    home,
    releases,
    archive,
    sourceCommit,
    sha256,
    runtime,
    record,
    receipt: path.join(releases, "resume.json"),
    status: () => callProtectedDeploymentControl(entrySocket, "status", "entry"),
    release: createProtectedPreparedRelease(home),
  };
}

void test("exact-generation resume binds, starts and retires only the promoted archive", async (t) => {
  const generation = await promotedGeneration(t);
  const { release, sourceCommit, sha256 } = generation;
  await release.resumeCheck(sourceCommit, sha256);
  assert.deepEqual(
    JSON.parse(await readFile(generation.receipt, "utf8")),
    generation.record("checked"),
  );
  assert.equal((await lstat(generation.receipt)).mode & 0o777, 0o600);
  assert.equal(
    await readFile(path.join(generation.home, "calls"), "utf8"),
    `--import ${generation.home}/service/scripts/tsx.mjs ${generation.home}/service/grogu/protected/maintain.ts release-check\n`,
  );
  // A stopped rerun keeps the same receipt.
  await release.resumeCheck(sourceCommit, sha256);
  await assert.rejects(
    release.prepare("backend", "c".repeat(40), "0".repeat(64), Readable.from(["next"])),
    /unsettled resume/u,
  );
  assert.equal(await readFile(generation.archive, "utf8"), "exact transport archive");

  generation.runtime.ready = true;
  await release.resume(sourceCommit, sha256);
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
  assert.equal(
    await readFile(path.join(generation.releases, "previous/code"), "utf8"),
    "previous code",
  );
  assert.deepEqual(await generation.status(), { status: "ready" });
});

void test("exact-generation resume refuses mismatched, partial or live state and keeps maintenance", async (t) => {
  const generation = await promotedGeneration(t);
  const { release, sourceCommit, sha256 } = generation;
  await assert.rejects(release.resume(sourceCommit, sha256), /No resume receipt/u);
  await assert.rejects(release.resumeCheck("short", sha256), /full reviewed source/u);
  await assert.rejects(
    release.resumeCheck("c".repeat(40), sha256),
    /not the exact promoted generation/u,
  );
  await assert.rejects(release.resumeCheck(sourceCommit, "0".repeat(64)), /archive differs/u);
  await mkdir(path.join(generation.releases, "candidate"));
  await assert.rejects(release.resumeCheck(sourceCommit, sha256), /partial release staging/u);
  await rm(path.join(generation.releases, "candidate"), { recursive: true });
  await writeFile(path.join(generation.home, "listener"), "");
  await assert.rejects(release.resumeCheck(sourceCommit, sha256));
  await rm(path.join(generation.home, "listener"));
  generation.runtime.ready = true;
  await assert.rejects(release.resumeCheck(sourceCommit, sha256), /stopped runtime/u);
  generation.runtime.ready = false;
  await assert.rejects(lstat(generation.receipt), { code: "ENOENT" });

  for (const content of ["{}", JSON.stringify(generation.record("checked", "0".repeat(64)))]) {
    await writeFile(generation.receipt, content);
    await assert.rejects(release.resumeCheck(sourceCommit, sha256), /resume receipt/u);
    await assert.rejects(release.resume(sourceCommit, sha256), /resume receipt/u);
    assert.equal(await readFile(generation.receipt, "utf8"), content);
  }
  await rm(generation.receipt);
  assert.equal(await readFile(generation.archive, "utf8"), "exact transport archive");
  assert.deepEqual(await generation.status(), { status: "maintenance" });

  generation.runtime.ready = true;
  await callProtectedDeploymentControl(
    path.join(generation.home, "config/entry-control.sock"),
    "ready",
    "entry",
  );
  generation.runtime.ready = false;
  await assert.rejects(release.resumeCheck(sourceCommit, sha256), /active maintenance/u);
});

void test("an interrupted resume continues only from its retirement receipt", async (t) => {
  const generation = await promotedGeneration(t);
  const { release, sourceCommit, sha256 } = generation;
  await release.resumeCheck(sourceCommit, sha256);
  await rm(generation.archive);
  await assert.rejects(
    release.resumeCheck(sourceCommit, sha256),
    /missing without a retirement receipt/u,
  );

  // Interrupted after the archive was retired: a stopped rerun binds and finishes the same receipt.
  await writeFile(generation.receipt, JSON.stringify(generation.record("retiring")));
  await release.resumeCheck(sourceCommit, sha256);
  generation.runtime.ready = true;
  await release.resume(sourceCommit, sha256);
  await assert.rejects(lstat(generation.receipt), { code: "ENOENT" });
  assert.deepEqual(await generation.status(), { status: "ready" });

  // Interrupted after maintenance was cleared: the rerun only settles the receipt.
  await writeFile(generation.receipt, JSON.stringify(generation.record("retiring")));
  await release.resume(sourceCommit, sha256);
  assert.deepEqual((await readdir(generation.releases)).toSorted(), ["previous"]);
  assert.deepEqual(await generation.status(), { status: "ready" });
});
