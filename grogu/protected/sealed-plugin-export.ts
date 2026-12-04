import { cpSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { inspectPluginSourceDependencies } from "../../src/plugins/plugin-generation-source-inspection.js";
import { makeSealedPluginManifest } from "./sealed-plugin-inventory.js";
import type { SealedPluginCapturedGroup } from "./sealed-plugin-module-index.js";
import type { SealedPluginProvenance } from "./sealed-plugin-provenance.js";

/** Unprivileged preparation. Only the native release owner can attest the resulting tree. */
export async function exportProtectedPluginGeneration(options: {
  releaseRoot: string;
  stagingTree: string;
  entries: readonly { rootDir: string; entryFile: string }[];
  provenance: SealedPluginProvenance;
}) {
  const releaseRoot = realpathSync(options.releaseRoot);
  const entries = options.entries.map(({ rootDir, entryFile }) => ({
    rootDir: realpathSync(rootDir),
    entryFile: realpathSync(entryFile),
  }));
  if (
    entries.length === 0 ||
    entries.some(
      ({ rootDir, entryFile }) =>
        !isPathInside(releaseRoot, rootDir) || !isPathInside(rootDir, entryFile),
    )
  ) {
    throw new Error("Protected plugin capture entries must belong to the prepared release.");
  }
  mkdirSync(options.stagingTree, { mode: 0o700 });
  const stagingTree = realpathSync(options.stagingTree);
  const groups = new Map<string, SealedPluginCapturedGroup>();
  let count = 0;
  const inspection = inspectPluginSourceDependencies(entries, undefined, (capture) => {
    const target = path.join(stagingTree, `capture-${++count}`);
    cpSync(capture.root, target, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    const modulePaths = new Map<string, string>();
    for (const [original, copied] of capture.paths) {
      if (isPathInside(releaseRoot, original) && isPathInside(capture.root, copied)) {
        const destination = path.join(target, path.relative(capture.root, copied));
        modulePaths.set(original, destination);
      }
    }
    if (modulePaths.has(capture.entry)) {
      groups.set(capture.entry, { paths: modulePaths, references: capture.references });
    }
  });
  inspection.assertSourceCurrent();
  if (entries.some(({ entryFile }) => !groups.has(entryFile))) {
    throw new Error("The generated plugin inventory is missing a required entry.");
  }
  return await makeSealedPluginManifest(stagingTree, options.provenance, {
    releaseRoot,
    groups,
  });
}
