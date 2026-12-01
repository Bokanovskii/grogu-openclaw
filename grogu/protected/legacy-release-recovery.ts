import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { callProtectedDeploymentControl } from "./deployment-control.js";

// The fixed native caller supplies the incident pins. This owner never invents an old generation.
export function createProtectedLegacyRecovery(home: string) {
  const releases = path.join(home, "releases");
  const uid = process.getuid?.();
  const inspectPath = async (file: string) => {
    const info = await lstat(file);
    if (info.uid !== uid || (info.mode & 0o022) !== 0 || info.isSymbolicLink()) {
      throw new Error("Legacy recovery requires service-owned, non-writable, unlinked paths.");
    }
    return info;
  };
  const directory = async (file: string) => {
    if (!(await inspectPath(file)).isDirectory()) {
      throw new Error("Legacy recovery requires real directories.");
    }
  };
  const hashFile = async (file: string) => {
    const info = await inspectPath(file);
    if (!info.isFile() || info.nlink !== 1) {
      throw new Error("Legacy recovery requires single-link regular files.");
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk);
    }
    return hash.digest("hex");
  };
  const treeHash = async (root: string) => {
    const hash = createHash("sha256");
    const walk = async (relative: string): Promise<void> => {
      const file = path.join(root, relative);
      const info = await lstat(file);
      if (info.uid !== uid || (!info.isSymbolicLink() && (info.mode & 0o022) !== 0)) {
        throw new Error("Legacy staging has unexpected ownership or writable paths.");
      }
      let value: string;
      if (info.isSymbolicLink()) {
        value = await readlink(file);
        const target = path.resolve(path.dirname(file), value);
        if (
          path.isAbsolute(value) ||
          (target !== root && !target.startsWith(`${root}${path.sep}`))
        ) {
          throw new Error("Legacy staging contains an escaping link.");
        }
      } else if (info.isDirectory()) {
        value = "directory";
      } else {
        value = await hashFile(file);
      }
      hash.update(`${JSON.stringify([relative, info.mode, value])}\n`);
      if (info.isDirectory()) {
        for (const name of (await readdir(file)).toSorted()) {
          await walk(path.join(relative, name));
        }
      }
    };
    await directory(root);
    await walk("");
    return hash.digest("hex");
  };
  const manifest = async (root: string, sourceCommit: string) => {
    const file = path.join(root, "grogu-release.json");
    await hashFile(file);
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (
      typeof value !== "object" ||
      value === null ||
      !("kind" in value) ||
      value.kind !== "backend" ||
      !("sourceCommit" in value) ||
      value.sourceCommit !== sourceCommit
    ) {
      throw new Error("Legacy recovery source differs from the pinned failed deployment.");
    }
  };
  const inspect = async (sourceCommit: string, transportSha256: string, predecessor: string) => {
    if (
      !/^[a-f0-9]{40}$/u.test(sourceCommit) ||
      !/^[a-f0-9]{40}$/u.test(predecessor) ||
      !/^[a-f0-9]{64}$/u.test(transportSha256)
    ) {
      throw new Error("Legacy recovery requires full source and archive pins.");
    }
    if ((await realpath(home)) !== home) {
      throw new Error("Legacy recovery refuses aliased service homes.");
    }
    for (const file of [home, releases, path.join(home, "service"), path.join(home, "config")]) {
      await directory(file);
    }
    if (JSON.stringify((await readdir(releases)).toSorted()) !== '["candidate.tar","previous"]') {
      throw new Error("Legacy recovery requires only the unrecorded archive and previous staging.");
    }
    await manifest(path.join(home, "service"), sourceCommit);
    await manifest(path.join(releases, "previous"), predecessor);
    if ((await hashFile(path.join(releases, "candidate.tar"))) !== transportSha256) {
      throw new Error("Legacy recovery archive differs from the pinned failed deployment.");
    }
    const state = await callProtectedDeploymentControl(
      path.join(home, "config/entry-control.sock"),
      "status",
      "entry",
    );
    if (
      typeof state !== "object" ||
      state === null ||
      !("status" in state) ||
      state.status !== "maintenance"
    ) {
      throw new Error("Legacy recovery requires active entry maintenance.");
    }
    // A native status of 113 is also required by the fixed root caller, under its release lock.
    try {
      await lstat(path.join(home, "config/runtime-control.sock"));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return {
          sourceCommit,
          transportSha256,
          predecessor,
          previousTreeSha256: await treeHash(path.join(releases, "previous")),
        };
      }
      throw error;
    }
    throw new Error("Legacy recovery refuses a retained runtime socket. Inspect its owner.");
  };
  return {
    inspect,
    async quarantine(sourceCommit: string, transportSha256: string, predecessor: string) {
      const evidence = await inspect(sourceCommit, transportSha256, predecessor);
      const parent = path.join(home, "release-quarantine");
      try {
        await mkdir(parent, { mode: 0o700 });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
      }
      await directory(parent);
      if (((await lstat(parent)).mode & 0o777) !== 0o700) {
        throw new Error("The quarantine parent must have mode 0700.");
      }
      const destination = path.join(
        parent,
        `legacy1668-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`,
      );
      await mkdir(destination, { mode: 0o700 });
      const receipt = { operation: "legacy1668-forward-recovery-v1", ...evidence, destination };
      await writeFile(path.join(destination, "receipt.json"), `${JSON.stringify(receipt)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      // Rename, never copy or delete. A partial move remains in exclusive custody for inspection.
      for (const name of ["previous", "candidate.tar"]) {
        await rename(path.join(releases, name), path.join(destination, name));
      }
      if (
        (await hashFile(path.join(destination, "candidate.tar"))) !== transportSha256 ||
        (await treeHash(path.join(destination, "previous"))) !== evidence.previousTreeSha256
      ) {
        throw new Error("Quarantine verification failed. Keep the release lock and maintenance.");
      }
      process.stdout.write(`${JSON.stringify({ ...receipt, status: "quarantined" })}\n`);
    },
  };
}
