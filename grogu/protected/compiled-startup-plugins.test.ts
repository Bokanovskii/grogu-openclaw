import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createPluginCache,
  retirePluginCache,
  withPluginCache,
} from "../../src/plugins/plugin-cache.js";
import { bindPluginInstanceModuleLoader } from "../../src/plugins/plugin-instance-module-loader.js";
import { PluginInstance } from "../../src/plugins/plugin-instance.js";
import { withReleaseCompiledPluginEntrypoints } from "../../src/plugins/release-compiled-entrypoints.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { loadProtectedCompiledStartupPlugins } from "./compiled-startup-plugins.js";

async function releaseFixture(t: TestContext) {
  const dirs = createTempDirTracker();
  t.after(() => dirs.cleanup());
  const root = dirs.make("protected-compiled-startup-");
  const commit = "a".repeat(40);
  const write = async (relative: string, text: string) => {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    return { path: relative, sha256: createHash("sha256").update(text).digest("hex") };
  };
  const inputs = await Promise.all(
    [
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.json",
      "grogu/protected/build-startup-plugins.mjs",
    ].map((file) => write(file, "{}")),
  );
  const output = "dist/protected-startup-plugins";
  const artifacts = [];
  for (const name of [
    "attachment-tools",
    "automations-chat",
    "alcove-browser",
    "files",
    "script-tools",
  ]) {
    const source = `grogu/protected/${name}/index.ts`;
    const filename = `${name}.mjs`;
    const code = "export default 'compiled entry';";
    inputs.push(await write(source, "export default 'checked source';"));
    inputs.push(await write(`grogu/protected/${name}/openclaw.plugin.json`, "{}"));
    const compiled = await write(`${output}/${filename}`, code);
    artifacts.push({ filename, source, bytes: Buffer.byteLength(code), sha256: compiled.sha256 });
  }
  await write("grogu-release.json", JSON.stringify({ kind: "backend", sourceCommit: commit }));
  await write(
    `${output}/manifest.json`,
    JSON.stringify({
      version: 1,
      sourceCommit: commit,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      inputs,
      artifacts,
    }),
  );
  const source = path.join(root, "grogu/protected/files/index.ts");
  const cache = createPluginCache();
  const instance = new PluginInstance("alcove-files", { cache });
  t.after(async () => {
    await instance.dispose();
    await retirePluginCache(cache);
  });
  return {
    async load() {
      const entries = await loadProtectedCompiledStartupPlugins(root);
      return await withReleaseCompiledPluginEntrypoints(entries, async () => {
        await Promise.resolve();
        return withPluginCache(cache, () => {
          bindPluginInstanceModuleLoader({
            instance,
            origin: "config",
            source,
            rootDir: path.dirname(source),
          });
          return instance.loadModule(source);
        });
      });
    },
    replaceCompiledFilesEntry: (code: string) => write(`${output}/files.mjs`, code),
    makeCompiledFilesEntryUnreadable: () => chmod(path.join(root, output, "files.mjs"), 0),
  };
}

void test("the configured plugin loads its matching compiled backend entry", async (t) => {
  const release = await releaseFixture(t);
  const module = await release.load();
  assert.ok(isRecord(module));
  assert.equal(module.default, "compiled entry");
});

void test("a mismatched entry falls back to the checked source loader", async (t) => {
  const release = await releaseFixture(t);
  await release.replaceCompiledFilesEntry("throw new Error('must not evaluate');");
  const module = await release.load();
  assert.ok(isRecord(module));
  assert.equal(module.default, "checked source");
});

void test(
  "an unreadable entry falls back to the checked source loader",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  async (t) => {
    const release = await releaseFixture(t);
    await release.makeCompiledFilesEntryUnreadable();
    const module = await release.load();
    assert.ok(isRecord(module));
    assert.equal(module.default, "checked source");
  },
);
