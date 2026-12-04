import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { parseSealedPluginManifest } from "./sealed-plugin-manifest.js";
import { admitSealedPluginModuleIndex } from "./sealed-plugin-module-index.js";
import {
  readSealedPluginProvenance,
  sealedPluginManifestMaxBytes,
} from "./sealed-plugin-provenance.js";

type Provenance = Parameters<typeof readSealedPluginProvenance>[1];
const maxSealBytes = 4_096;

function rootControlled(info: Stats, writeMask: number): boolean {
  return info.uid === 0 && (info.mode & writeMask) === 0;
}

async function rootDirectory(directory: string, immutable = false): Promise<boolean> {
  const info = await lstat(directory);
  return info.isDirectory() && rootControlled(info, immutable ? 0o222 : 0o022);
}

async function rootFile(file: string, maximumBytes: number): Promise<Buffer | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      !rootControlled(info, 0o222) ||
      info.nlink !== 1 ||
      info.size === 0 ||
      info.size > maximumBytes
    ) {
      return;
    }
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    return length === info.size ? bytes.subarray(0, length) : undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Validate only the sealed manifest and its root-owned custody chain. The release
 * installer must already have removed writable ACLs and verified all payload paths.
 */
export async function admitSealedPluginGeneration(
  root: string,
  expected: Provenance,
  releaseRoot?: string,
) {
  if (
    !path.isAbsolute(root) ||
    root === "/" ||
    root !== path.normalize(root) ||
    root.endsWith("/")
  ) {
    return;
  }
  try {
    let ancestor = "/";
    for (const component of root.split("/").slice(1)) {
      ancestor = path.join(ancestor, component);
      if (!(await rootDirectory(ancestor))) {
        return;
      }
    }
    const pointer = await rootFile(path.join(root, "active.json"), maxSealBytes);
    if (!pointer) {
      return;
    }
    const value: unknown = JSON.parse(pointer.toString("utf8"));
    const seal = readSealedPluginProvenance(value, expected);
    if (!seal) {
      return;
    }
    const generation = path.join(root, seal.generation);
    if (!(await rootDirectory(generation, true))) {
      return;
    }
    const tree = path.join(generation, "tree");
    if (!(await rootDirectory(tree, true))) {
      return;
    }
    const manifest = await rootFile(
      path.join(generation, "manifest.json"),
      sealedPluginManifestMaxBytes,
    );
    if (!manifest || createHash("sha256").update(manifest).digest("hex") !== seal.manifestSha256) {
      return;
    }
    const index = parseSealedPluginManifest(manifest);
    if (!index) {
      return;
    }
    const modules = releaseRoot
      ? admitSealedPluginModuleIndex(releaseRoot, tree, index.files, index.modules)
      : undefined;
    if (releaseRoot && !modules) {
      return;
    }
    return { tree, files: index.files, modules };
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP"))
    ) {
      return;
    }
    throw error;
  }
}
