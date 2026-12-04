import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { admitSealedPluginGeneration } from "./sealed-plugin-admission.js";
import { readSealedPluginProvenance } from "./sealed-plugin-provenance.js";

const expected = {
  arch: "arm64",
  configSha256: "1".repeat(64),
  dependencySha256: "2".repeat(64),
  node: "26.12.1",
  platform: "darwin",
  sourceCommit: "3".repeat(40),
  transportSha256: "4".repeat(64),
};
const manifestSha256 = "5".repeat(64);
const generation = createHash("sha256")
  .update(JSON.stringify([1, expected, manifestSha256]))
  .digest("hex");
const seal = { version: 1, generation, manifestSha256, provenance: expected };

test("matches the installer generation only to its exact release and runtime inputs", () => {
  assert.deepEqual(readSealedPluginProvenance(seal, expected), { generation, manifestSha256 });
  for (const [field, other] of Object.entries({
    sourceCommit: "6".repeat(40),
    transportSha256: "7".repeat(64),
    configSha256: "8".repeat(64),
    dependencySha256: "9".repeat(64),
    node: "26.12.2",
    arch: "x64",
    platform: "linux",
  })) {
    assert.equal(readSealedPluginProvenance(seal, { ...expected, [field]: other }), undefined);
  }
});

test("rejects replaced manifest references and unknown seal versions", () => {
  assert.equal(
    readSealedPluginProvenance({ ...seal, manifestSha256: "6".repeat(64) }, expected),
    undefined,
  );
  assert.equal(
    readSealedPluginProvenance({ ...seal, generation: "../previous" }, expected),
    undefined,
  );
  assert.equal(readSealedPluginProvenance({ ...seal, version: 2 }, expected), undefined);
});

test("refuses a correctly hashed pointer under a writable custody chain", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "grogu-unsealed-provenance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "active.json"), JSON.stringify(seal), { mode: 0o444 });
  assert.equal(await admitSealedPluginGeneration(directory, expected), undefined);
  assert.equal(await admitSealedPluginGeneration(`${directory}/../missing`, expected), undefined);
});
