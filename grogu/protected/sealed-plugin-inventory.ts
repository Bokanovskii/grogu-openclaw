import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { createSealedPluginModuleEntries } from "./sealed-plugin-module-index.js";
import { isSealedPluginPath } from "./sealed-plugin-path.js";
import {
  createSealedPluginPointer,
  sealedPluginManifestMaxBytes,
  type SealedPluginProvenance,
} from "./sealed-plugin-provenance.js";

type Entry =
  | { name: string; kind: "directory"; mode: number }
  | { name: string; kind: "symlink"; target: string }
  | { name: string; kind: "file"; mode: number; bytes: number; sha256: string };

const maximumEntries = 100_000;

/** Inventory only a detached copy under the release owner's exclusive custody. */
export async function inventorySealedPluginTree(tree: string): Promise<Entry[]> {
  const root = await realpath(tree);
  if (root !== tree || !(await lstat(tree)).isDirectory()) {
    throw new Error("The sealed plugin staging root is not a canonical directory.");
  }
  const entries: Entry[] = [];
  async function visit(directory: string) {
    for (const component of (await readdir(directory)).toSorted()) {
      if (entries.length >= maximumEntries) {
        throw new Error("The sealed plugin generation exceeds the entry limit.");
      }
      const file = path.join(directory, component);
      const name = path.relative(root, file);
      if (!isSealedPluginPath(name)) {
        throw new Error("The sealed plugin generation contains an invalid entry path.");
      }
      const info = await lstat(file);
      if (info.isSymbolicLink()) {
        const target = await readlink(file);
        const lexical = path.resolve(directory, target);
        if (
          path.isAbsolute(target) ||
          !isPathInside(root, lexical) ||
          !isPathInside(root, await realpath(file))
        ) {
          throw new Error("The sealed plugin generation contains an external link.");
        }
        entries.push({ name, kind: "symlink", target });
      } else if (info.isDirectory()) {
        entries.push({ name, kind: "directory", mode: info.mode & 0o777 });
        await visit(file);
      } else if (info.isFile() && info.nlink === 1) {
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const admitted = await handle.stat();
          if (
            !admitted.isFile() ||
            admitted.nlink !== 1 ||
            admitted.dev !== info.dev ||
            admitted.ino !== info.ino ||
            admitted.size !== info.size ||
            admitted.mtimeMs !== info.mtimeMs
          ) {
            throw new Error("A sealed plugin file changed during inventory.");
          }
          const hash = createHash("sha256");
          for await (const chunk of handle.createReadStream({ autoClose: false })) {
            hash.update(chunk);
          }
          const settled = await handle.stat();
          if (settled.size !== admitted.size || settled.ctimeMs !== admitted.ctimeMs) {
            throw new Error("A sealed plugin file changed during inventory.");
          }
          entries.push({
            name,
            kind: "file",
            mode: admitted.mode & 0o777,
            bytes: admitted.size,
            sha256: hash.digest("hex"),
          });
        } finally {
          await handle.close();
        }
      } else {
        throw new Error("The sealed plugin generation contains an unsupported file.");
      }
    }
  }
  await visit(root);
  return entries;
}

/** Call once after the release owner has copied and sealed the tree's payload. */
export async function makeSealedPluginManifest(
  tree: string,
  provenance: SealedPluginProvenance,
  capture?: { releaseRoot: string; groups: Parameters<typeof createSealedPluginModuleEntries>[3] },
) {
  const entries = await inventorySealedPluginTree(tree);
  const modules = capture
    ? createSealedPluginModuleEntries(
        capture.releaseRoot,
        tree,
        new Map(
          entries.filter((entry) => entry.kind === "file").map((entry) => [entry.name, entry]),
        ),
        capture.groups,
      )
    : undefined;
  const manifest = Buffer.from(JSON.stringify({ version: 1, entries, modules }));
  if (manifest.length > sealedPluginManifestMaxBytes) {
    throw new Error("The sealed plugin manifest exceeds the size limit.");
  }
  const pointer = createSealedPluginPointer(
    provenance,
    createHash("sha256").update(manifest).digest("hex"),
  );
  return { manifest, pointer };
}
