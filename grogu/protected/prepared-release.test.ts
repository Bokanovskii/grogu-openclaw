import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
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
  await release.ready();
  assert.deepEqual(await callProtectedDeploymentControl(entrySocket, "status", "entry"), {
    status: "ready",
  });
  for (const action of ["drain", "member-worker-acceptance"]) {
    await assert.rejects(callProtectedDeploymentControl(entrySocket, action), /refused/u);
  }
  for (const action of ["begin", "ready", "status"]) {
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
