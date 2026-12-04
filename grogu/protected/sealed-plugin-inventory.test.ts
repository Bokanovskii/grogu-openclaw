import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { inventorySealedPluginTree, makeSealedPluginManifest } from "./sealed-plugin-inventory.js";
import { parseSealedPluginManifest } from "./sealed-plugin-manifest.js";
import { admitSealedPluginModuleIndex } from "./sealed-plugin-module-index.js";
import { readSealedPluginProvenance } from "./sealed-plugin-provenance.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "grogu-plugin-inventory-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = path.join(root, "tree");
  await mkdir(tree, { mode: 0o700 });
  return { root, tree };
}

test("records deterministic file content and in-tree package links at installation", async (t) => {
  const { tree } = await fixture(t);
  const bytes = "export default 42;\n";
  await writeFile(path.join(tree, "entry.js"), bytes, { mode: 0o400 });
  await symlink("entry.js", path.join(tree, "alias.js"));
  const expected = [
    { name: "alias.js", kind: "symlink", target: "entry.js" },
    {
      name: "entry.js",
      kind: "file",
      mode: 0o400,
      bytes: Buffer.byteLength(bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  ];
  assert.deepEqual(await inventorySealedPluginTree(tree), expected);
  const provenance = {
    arch: "arm64",
    configSha256: "1".repeat(64),
    dependencySha256: "2".repeat(64),
    node: "26.12.1",
    platform: "darwin",
    sourceCommit: "3".repeat(40),
    transportSha256: "4".repeat(64),
  };
  const first = await makeSealedPluginManifest(tree, provenance);
  assert.deepEqual(JSON.parse(first.manifest.toString()), { version: 1, entries: expected });
  assert.deepEqual([...parseSealedPluginManifest(first.manifest)!.files.keys()], ["entry.js"]);
  assert.equal(
    readSealedPluginProvenance(first.pointer, provenance)?.generation,
    first.pointer.generation,
  );
  await writeFile(path.join(tree, "new.js"), bytes);
  const changed = await makeSealedPluginManifest(tree, provenance);
  assert.notEqual(changed.pointer.generation, first.pointer.generation);
});

test("the startup index rejects duplicate paths and entries outside the verified tree", () => {
  const file = { name: "entry.js", kind: "file", sha256: "1".repeat(64) };
  for (const entries of [
    [file, { ...file }],
    [{ ...file, name: "../entry.js" }],
    [file, { name: "alias.js", kind: "symlink", target: "../entry.js" }],
  ]) {
    assert.equal(
      parseSealedPluginManifest(Buffer.from(JSON.stringify({ version: 1, entries }))),
      undefined,
    );
  }
});

test("admission maps an original module to the matching immutable file after promotion", () => {
  const digest = "1".repeat(64);
  const files = new Map([["capture-1/package-1/entry.js", { sha256: digest }]]);
  const entries = [
    {
      original: "grogu/protected/tools/index.js",
      captured: "capture-1/package-1/entry.js",
      sha256: digest,
    },
  ];
  const entry = entries[0]!.original;
  assert.deepEqual(
    admitSealedPluginModuleIndex("/runtime", "/generation/tree", files, [
      { entry, modules: entries, references: [] },
    ]),
    new Map([
      [
        "/runtime/grogu/protected/tools/index.js",
        {
          modules: new Map([
            [
              "/runtime/grogu/protected/tools/index.js",
              "/generation/tree/capture-1/package-1/entry.js",
            ],
          ]),
          references: new Map(),
          capturedReferences: new Map(),
        },
      ],
    ]),
  );
  assert.equal(
    admitSealedPluginModuleIndex("/runtime", "/generation/tree", files, [
      { entry, modules: [{ ...entries[0], sha256: "2".repeat(64) }], references: [] },
    ]),
    undefined,
  );
  assert.equal(
    admitSealedPluginModuleIndex("/runtime", "/generation/tree", files, [
      { entry, modules: [{ original: entry, captured: "capture-1/unlisted.js" }], references: [] },
    ]),
    undefined,
  );
});

test("rejects escaping aliases and files with another inode owner", async (t) => {
  const { tree, root } = await fixture(t);
  const outside = path.join(root, "outside.js");
  await writeFile(outside, "export default 42;\n");
  const alias = path.join(tree, "entry.js");
  await symlink("../outside.js", alias);
  await assert.rejects(() => inventorySealedPluginTree(tree), /external link/);
  await rm(alias);
  await link(outside, alias);
  await assert.rejects(() => inventorySealedPluginTree(tree), /unsupported file/);
});
