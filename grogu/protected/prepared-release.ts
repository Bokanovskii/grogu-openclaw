import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { t as listArchive, x as extractArchive } from "tar";
import { parsePackageMetadata } from "../release.js";
import { callProtectedDeploymentControl } from "./deployment-control.js";
import {
  parseRollbackPreparation,
  parseRollbackPreparationReceipt,
  releaseEntryCapabilitiesVariable,
  rollbackPreparation,
} from "./rollback-preparation.js";

const execute = promisify(execFile);
const sourcePattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const readOptions = { encoding: "utf8" } as const;

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function regular(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink()) {
    throw new Error("A prepared artifact must contain regular files, not links.");
  }
}

export async function extractProtectedRelease(
  archive: string,
  destination: string,
  expected: { kind: "backend" | "frontend"; sourceCommit: string; sha256: string },
) {
  if (!sourcePattern.test(expected.sourceCommit) || !digestPattern.test(expected.sha256)) {
    throw new Error("Select the full reviewed source commit and artifact SHA256.");
  }
  await regular(archive);
  if ((await digest(archive)) !== expected.sha256) {
    throw new Error("Artifact digest differs from the reviewed release.");
  }
  const names = new Set<string>();
  let unsafe = false;
  await listArchive({
    file: archive,
    onReadEntry(entry) {
      const name = entry.path.replace(/^\.\//u, "").replace(/\/$/u, "");
      if (
        !name ||
        path.isAbsolute(name) ||
        name.split("/").some((part) => part === ".." || part === "") ||
        name.includes("\\") ||
        !["File", "Directory"].includes(entry.type) ||
        names.has(name)
      ) {
        unsafe = true;
      }
      names.add(name);
    },
  });
  if (unsafe) {
    throw new Error("Artifact contains unsafe, duplicate, or linked archive paths.");
  }
  await mkdir(destination, { mode: 0o700 });
  try {
    await extractArchive({ file: archive, cwd: destination, strict: true, noChmod: true });
    if ((await digest(archive)) !== expected.sha256) {
      throw new Error("Artifact changed during preparation. Do not activate it.");
    }
    await regular(path.join(destination, "grogu-release.json"));
    const manifest: unknown = JSON.parse(
      await readFile(path.join(destination, "grogu-release.json"), readOptions),
    );
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("sourceCommit" in manifest) ||
      !("kind" in manifest) ||
      manifest.sourceCommit !== expected.sourceCommit ||
      manifest.kind !== expected.kind
    ) {
      throw new Error(
        "Artifact source revision or release kind differs from the reviewed release.",
      );
    }
  } catch (error) {
    await rm(destination, { recursive: true });
    throw error;
  }
}

export async function publishProtectedClient(candidate: string, client: string) {
  await regular(path.join(candidate, "index.html"));
  const files: string[] = [];
  async function walk(directory: string, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(directory, entry.name), name);
      } else {
        await regular(path.join(candidate, name));
        files.push(name);
      }
    }
  }
  await walk(candidate);
  // Publish entry HTML last. Old tabs still load their unchanged hashed imports.
  files.sort(
    (left, right) => Number(left.endsWith("index.html")) - Number(right.endsWith("index.html")),
  );
  for (const name of files) {
    if (name === "grogu-release.json") {
      continue;
    }
    const target = path.join(client, name);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    if (name.includes("/assets/") || name.startsWith("assets/")) {
      try {
        await regular(target);
        if ((await digest(target)) !== (await digest(path.join(candidate, name)))) {
          throw new Error("A retained asset name has different bytes. Rebuild with unique hashes.");
        }
        continue;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }
    const staged = `${target}.release`;
    await copyFile(path.join(candidate, name), staged, constants.COPYFILE_EXCL);
    try {
      await rename(staged, target);
    } catch (error) {
      await rm(staged);
      throw error;
    }
  }
}

export function createProtectedPreparedRelease(home: string) {
  const service = path.join(home, "service");
  const releases = path.join(home, "releases");
  const candidate = path.join(releases, "candidate");
  const previous = path.join(releases, "previous");
  const node = path.join(home, "runtime/node/bin/node");
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${path.dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    OPENCLAW_STATE_DIR: path.join(home, "state"),
    OPENCLAW_CONFIG_PATH: path.join(home, "config/openclaw.json"),
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets/storage-key"),
    // A candidate that declares rollbackPreparation refuses activation by an entry without this.
    [releaseEntryCapabilitiesVariable]: rollbackPreparation,
  };
  const check = async (directory: string) => {
    const result = await execute(
      node,
      [
        "--import",
        path.join(directory, "scripts/tsx.mjs"),
        path.join(directory, "grogu/protected/maintain.ts"),
        "release-check",
      ],
      { cwd: directory, env: environment, timeout: 10 * 60_000, maxBuffer: 1024 * 1024 },
    );
    process.stdout.write(result.stdout);
  };
  const metadata = async (directory: string) =>
    parsePackageMetadata(JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")));
  // The installed code returns member state to the layout the predecessor reads. The command is
  // fixed here; the manifest only selects this one supported version.
  const prepareRollback = async (candidateCommit: string, predecessor: string) => {
    const receiptFile = path.join(releases, "rollback-preparation.json");
    await rm(receiptFile, { force: true });
    let stdout: string;
    try {
      ({ stdout } = await execute(
        node,
        [
          "--import",
          path.join(service, "scripts/tsx.mjs"),
          path.join(service, "grogu/protected/maintain.ts"),
          "rollback-prepare",
          "--predecessor",
          predecessor,
        ],
        { cwd: service, env: environment, timeout: 30 * 60_000, maxBuffer: 1024 * 1024 },
      ));
    } catch (error) {
      if (error instanceof Error && "stderr" in error && typeof error.stderr === "string") {
        process.stderr.write(error.stderr);
      }
      throw new Error(
        "Rollback preparation did not finish. The current release stays installed. Keep maintenance active.",
        { cause: error },
      );
    }
    let output: unknown;
    try {
      output = JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "");
    } catch {
      output = undefined;
    }
    const record = {
      schemaVersion: 1,
      preparation: rollbackPreparation,
      candidate: candidateCommit,
      predecessor,
      completedAt: new Date().toISOString(),
      receipt: parseRollbackPreparationReceipt(output, predecessor),
    };
    const staged = `${receiptFile}.${randomUUID()}`;
    await writeFile(staged, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    try {
      await rename(staged, receiptFile);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    if (!isDeepStrictEqual(JSON.parse(await readFile(receiptFile, "utf8")), record)) {
      throw new Error("Rollback preparation receipt did not persist. Keep maintenance active.");
    }
    process.stdout.write(`${JSON.stringify(record)}\n`);
  };
  return {
    async prepare(
      kind: "backend" | "frontend",
      sourceCommit: string,
      sha256: string,
      input: NodeJS.ReadableStream,
    ) {
      const archive = path.join(releases, "candidate.tar");
      await mkdir(releases, { recursive: true, mode: 0o700 });
      try {
        await lstat(candidate);
        throw new Error(
          "An existing candidate requires its deployment owner. Do not overwrite it.",
        );
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      const { createWriteStream } = await import("node:fs");
      let ownsArchive = false;
      let ownsCandidate = false;
      const output = createWriteStream(archive, { flags: "wx", mode: 0o600 });
      output.once("open", () => {
        ownsArchive = true;
      });
      try {
        await pipeline(input, output);
        await extractProtectedRelease(archive, candidate, { kind, sourceCommit, sha256 });
        ownsCandidate = true;
        if (kind === "frontend") {
          await publishProtectedClient(candidate, path.join(home, "client"));
          await rm(candidate, { recursive: true });
          await rm(archive);
          return;
        }
        for (const file of [
          "grogu/protected/main.ts",
          "grogu/protected/maintain.ts",
          "scripts/tsx.mjs",
          "pnpm-lock.yaml",
          "dist/grogu-maint.js",
        ]) {
          await regular(path.join(candidate, file));
        }
        await metadata(candidate);
        await execute(
          node,
          [
            path.join(home, "runtime/pnpm/lib/node_modules/pnpm/bin/pnpm.mjs"),
            "install",
            "--frozen-lockfile",
            "--ignore-scripts",
          ],
          {
            cwd: candidate,
            env: { HOME: home, PATH: environment.PATH },
            timeout: 30 * 60_000,
            maxBuffer: 4 * 1024 * 1024,
          },
        );
        const preflightHome = path.join(releases, "preflight-home");
        await mkdir(preflightHome, { mode: 0o700 });
        try {
          await execute(
            node,
            ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "candidate-check"],
            {
              cwd: candidate,
              env: {
                HOME: preflightHome,
                PATH: environment.PATH,
                OPENCLAW_STATE_DIR: path.join(preflightHome, "state"),
                OPENCLAW_CONFIG_PATH: path.join(preflightHome, "config/openclaw.json"),
              },
              timeout: 90_000,
              maxBuffer: 1024 * 1024,
            },
          );
        } finally {
          await rm(preflightHome, { recursive: true });
        }
        await execute(
          node,
          [
            "--import",
            "./scripts/tsx.mjs",
            "--test",
            "--test-concurrency=1",
            "grogu/protected/maintenance.test.ts",
            "grogu/protected/release-entry.test.ts",
            "grogu/protected/runtime-workers.test.ts",
          ],
          {
            cwd: candidate,
            env: { HOME: home, PATH: environment.PATH },
            timeout: 90_000,
            maxBuffer: 1024 * 1024,
          },
        );
      } catch (error) {
        if (ownsCandidate) {
          await rm(candidate, { recursive: true, force: true });
        }
        if (ownsArchive) {
          await rm(archive, { force: true });
        }
        throw error;
      }
    },
    async begin() {
      await callProtectedDeploymentControl(
        path.join(home, "config/entry-control.sock"),
        "begin",
        "entry",
      );
      await this.drain();
    },
    async drain() {
      const result = await callProtectedDeploymentControl(
        path.join(home, "config/runtime-control.sock"),
        "drain",
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
    },
    async activate() {
      await check(service);
      await check(candidate);
      // Only settled code releases rotate. Member state never moves or gets copied.
      try {
        await lstat(previous);
        await rm(previous, { recursive: true });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      await rename(service, previous);
      try {
        await rename(candidate, service);
      } catch (error) {
        await rename(previous, service);
        throw error;
      }
    },
    async recover() {
      const installed = await metadata(service);
      const retained = await metadata(previous);
      const candidateManifest: unknown = JSON.parse(
        await readFile(path.join(service, "grogu-release.json"), "utf8"),
      );
      const previousManifest: unknown = JSON.parse(
        await readFile(path.join(previous, "grogu-release.json"), "utf8"),
      );
      if (
        typeof candidateManifest !== "object" ||
        candidateManifest === null ||
        !("rollbackCompatibleWith" in candidateManifest) ||
        typeof previousManifest !== "object" ||
        previousManifest === null ||
        !("sourceCommit" in previousManifest) ||
        typeof previousManifest.sourceCommit !== "string" ||
        !sourcePattern.test(previousManifest.sourceCommit) ||
        typeof candidateManifest.rollbackCompatibleWith !== "string" ||
        candidateManifest.rollbackCompatibleWith !== previousManifest.sourceCommit ||
        installed.stateSchemaVersion !== retained.stateSchemaVersion ||
        installed.agentSchemaVersion !== retained.agentSchemaVersion ||
        installed.updateAdmissionProtocol !== retained.updateAdmissionProtocol
      ) {
        throw new Error(
          "Previous code is not compatible with current storage. Keep maintenance active.",
        );
      }
      if (parseRollbackPreparation(candidateManifest)) {
        if (
          !("sourceCommit" in candidateManifest) ||
          typeof candidateManifest.sourceCommit !== "string" ||
          !sourcePattern.test(candidateManifest.sourceCommit)
        ) {
          throw new Error("Installed release manifest is invalid. Keep maintenance active.");
        }
        await prepareRollback(candidateManifest.sourceCommit, previousManifest.sourceCommit);
      }
      await check(previous);
      await rename(service, candidate);
      try {
        await rename(previous, service);
      } catch (error) {
        await rename(candidate, service);
        throw error;
      }
    },
    async ready() {
      const deadline = Date.now() + 10 * 60_000;
      for (;;) {
        try {
          await callProtectedDeploymentControl(
            path.join(home, "config/entry-control.sock"),
            "ready",
            "entry",
          );
          break;
        } catch (error) {
          if (Date.now() >= deadline) {
            throw new Error(
              "Runtime readiness did not finish within 10 minutes. Keep maintenance active.",
              { cause: error },
            );
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 3_000);
          });
        }
      }
      await rm(path.join(releases, "candidate.tar"), { force: true });
      await rm(candidate, { recursive: true, force: true });
    },
  };
}
