import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { c as createArchive } from "tar";
import {
  createProtectedPreparedRelease,
  extractProtectedRelease,
  publishProtectedClient,
} from "./prepared-release.js";

async function fixture(t: TestContext) {
  const directory = path.join(os.tmpdir(), `protected-release-${randomUUID()}`);
  await mkdir(directory, { mode: 0o700 });
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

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
