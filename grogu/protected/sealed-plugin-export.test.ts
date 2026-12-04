import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { exportProtectedPluginGeneration } from "./sealed-plugin-export.js";
import { parseSealedPluginManifest } from "./sealed-plugin-manifest.js";
import {
  admitSealedPluginModuleIndex,
  getSealedPluginReference,
} from "./sealed-plugin-module-index.js";
import { createSealedPluginResolver } from "./sealed-plugin-resolver.js";

test("release preparation exports captured sources for a later loader without executing them", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "grogu-plugin-export-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const candidate = path.join(root, "candidate");
  const plugin = path.join(candidate, "plugin");
  const entry = path.join(plugin, "index.mjs");
  const sibling = path.join(plugin, "source.mjs");
  const tree = path.join(root, "tree");
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(plugin, "package.json"), '{"type":"module"}');
  await writeFile(
    entry,
    'import { example } from "./source.mjs"; export const answer = example; ' +
      'export const rejected = () => import("./" + "unrecorded.mjs");',
  );
  await writeFile(sibling, "export const example = 42;");
  const { manifest } = await exportProtectedPluginGeneration({
    releaseRoot: candidate,
    stagingTree: tree,
    entries: [{ rootDir: plugin, entryFile: entry }],
    provenance: {
      sourceCommit: "1".repeat(40),
      transportSha256: "2".repeat(64),
      configSha256: "3".repeat(64),
      dependencySha256: "4".repeat(64),
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    },
  });
  const facts = parseSealedPluginManifest(manifest);
  assert.ok(facts);
  const release = path.join(root, "current");
  const index = admitSealedPluginModuleIndex(release, tree, facts.files, facts.modules);
  assert.ok(index);
  const group = index.get(path.join(release, "plugin/index.mjs"));
  assert.ok(group);
  const capturedSibling = group.modules.get(path.join(release, "plugin/source.mjs"));
  const capturedEntry = group.modules.get(path.join(release, "plugin/index.mjs"));
  assert.ok(capturedSibling);
  assert.ok(capturedEntry);
  assert.equal(
    getSealedPluginReference(group, capturedEntry, "./source.mjs", "import"),
    capturedSibling,
  );
  assert.equal(getSealedPluginReference(group, capturedEntry, "./other.mjs", "import"), undefined);
  assert.equal(
    getSealedPluginReference(
      group,
      path.join(release, "plugin/index.mjs"),
      "./source.mjs",
      "import",
    ),
    capturedSibling,
  );
  assert.equal(
    getSealedPluginReference(
      group,
      path.join(release, "plugin/index.mjs"),
      "./source.mjs",
      "require",
    ),
    undefined,
  );
  assert.equal(await readFile(capturedSibling, "utf8"), "export const example = 42;");
  await writeFile(sibling, "export const example = 999;");
  const resolve = createSealedPluginResolver(index, path.join(release, "plugin/index.mjs"));
  assert.ok(resolve);
  const hook = registerHooks({ resolve });
  try {
    const evaluated = await import(pathToFileURL(capturedEntry).href);
    assert.equal(evaluated.answer, 42);
    await assert.rejects(() => evaluated.rejected(), /dependency was not admitted/);
  } finally {
    hook.deregister();
  }
});
