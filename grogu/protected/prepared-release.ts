import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  chmod,
  chown,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { t as listArchive, x as extractArchive } from "tar";
import { parsePackageMetadata } from "../package-metadata.js";
import { callProtectedDeploymentControl } from "./deployment-control.js";
import {
  forwardReleaseCheckTiming,
  stampReleaseTiming,
  timeReleasePhase,
} from "./release-timing.js";

const execute = promisify(execFile);
const sourcePattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

function guestPinsMatch(candidate: unknown, installed: unknown): boolean {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    Array.isArray(candidate) ||
    typeof installed !== "object" ||
    installed === null ||
    Array.isArray(installed)
  ) {
    return false;
  }

  const expected = new Map<string, unknown>(Object.entries(candidate));
  const actual: [string, unknown][] = Object.entries(installed);
  return (
    actual.length > 0 &&
    actual.length === expected.size &&
    actual.every(
      ([name, pin]) =>
        typeof pin === "string" && digestPattern.test(pin) && expected.get(name) === pin,
    )
  );
}

function forwardGuestMatch(
  candidate: { guestPins?: unknown; guestBuildSha256?: unknown },
  failed: { guestPins?: unknown; guestBuildSha256?: unknown },
): boolean {
  return (
    candidate.guestBuildSha256 === failed.guestBuildSha256 &&
    (candidate.guestPins === undefined && failed.guestPins === undefined
      ? true
      : guestPinsMatch(candidate.guestPins, failed.guestPins))
  );
}

const readOptions = { encoding: "utf8" } as const;
const generationOperation = "backend-generation-v1";
const runtimeLaunchdLabel = "ai.grogu.protected.runtime";
// Entries a promoted backend generation may leave in releases/ before it settles.
const promotedEntries = new Set([
  "displaced",
  "forward-displaced",
  "candidate.tar",
  "generation.json",
]);

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function launchctl(args: string[]) {
  return execute("/bin/launchctl", args, {
    timeout: 5_000,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
}

async function requireForwardRuntimeStopped(run: (args: string[]) => Promise<{ stdout: string }>) {
  const { stdout } = await run(["print-disabled", "system"]);
  const disabled = stdout.trim();
  const rows = [
    ...disabled.matchAll(/^[ \t]*"ai\.grogu\.protected\.runtime"[ \t]*=>[ \t]*(.*)$/gmu),
  ];
  if (
    !disabled.startsWith("disabled services = {") ||
    !disabled.endsWith("}") ||
    rows.length !== 1 ||
    rows[0]?.[1] !== "disabled"
  ) {
    throw new Error("Disable the protected runtime in launchd before forward recovery.");
  }
  try {
    await run(["print", `system/${runtimeLaunchdLabel}`]);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === 113 &&
      "stderr" in error &&
      typeof error.stderr === "string" &&
      error.stderr.includes(`Could not find service "${runtimeLaunchdLabel}" in domain for system`)
    ) {
      return;
    }
    throw error;
  }
  throw new Error("Stop the protected runtime in launchd before forward recovery.");
}

function pause() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 3_000);
  });
}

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

async function entryCodeDigest(file: string) {
  await regular(file);
  const contents = await readFile(file);
  const newline = contents.indexOf(0x0a);
  const codeOffset =
    newline !== -1 &&
    /^\/\/ grogu-entry-source: [a-f0-9]{40}$/u.test(contents.toString("utf8", 0, newline))
      ? newline + 1
      : 0;
  return createHash("sha256").update(contents.subarray(codeOffset)).digest("hex");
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
    if (manifest.kind === "backend" && "guestBuildSha256" in manifest) {
      const file = path.join(destination, "guest-build.json");
      await regular(file);
      const metadata = await lstat(file);
      if (metadata.size === 0 || metadata.size > 16 * 1024) {
        throw new Error("The sealed guest build record exceeds its byte limit.");
      }
      const contents = await readFile(file);
      const build: unknown = JSON.parse(contents.toString("utf8"));
      if (
        createHash("sha256").update(contents).digest("hex") !== manifest.guestBuildSha256 ||
        typeof build !== "object" ||
        build === null ||
        !("pins" in build) ||
        !("guestPins" in manifest) ||
        !guestPinsMatch(build.pins, manifest.guestPins)
      ) {
        throw new Error("The guest build record differs from the reviewed backend manifest.");
      }
    }
    return manifest;
  } catch (error) {
    await rm(destination, { recursive: true });
    throw error;
  }
}

export async function publishProtectedClient(candidate: string, client: string) {
  await regular(path.join(candidate, "index.html"));
  const staged = path.join(path.dirname(candidate), "client.next");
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
    await copyFile(path.join(candidate, name), staged, constants.COPYFILE_EXCL);
    try {
      await rename(staged, target);
    } catch (error) {
      await rm(staged);
      throw error;
    }
  }
}

export function createProtectedPreparedRelease(
  home: string,
  runLaunchctl: (args: string[]) => Promise<{ stdout: string }> = launchctl,
) {
  const service = path.join(home, "service");
  const releases = path.join(home, "releases");
  const candidate = path.join(releases, "candidate");
  const displaced = path.join(releases, "displaced");
  const forwardDisplaced = path.join(releases, "forward-displaced");
  const legacyReleaseFiles = [
    path.join(releases, "previous"),
    path.join(releases, "rollback-preparation.json"),
  ] as const;
  const node = path.join(home, "runtime/node/bin/node");
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${path.dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    OPENCLAW_STATE_DIR: path.join(home, "state"),
    OPENCLAW_CONFIG_PATH: path.join(home, "config/openclaw.json"),
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets/storage-key"),
  };
  const syncReleaseDirectory = async (target = releases) => {
    const directory = await open(target, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  };
  const check = async (
    phase: "activate-installed" | "activate-candidate" | "forward" | "resume",
    directory: string,
  ) => {
    stampReleaseTiming(phase, "start");
    const result = await execute(
      node,
      [
        "--import",
        path.join(directory, "scripts/tsx.mjs"),
        path.join(directory, "grogu/protected/maintain.ts"),
        "release-check",
      ],
      { cwd: directory, env: environment, timeout: 10 * 60_000, maxBuffer: 1024 * 1024 },
    ).finally(() => stampReleaseTiming(phase, "end"));
    process.stdout.write(result.stdout);
    return result.stderr;
  };
  // The worker installer shares the service home, state and member-files with a group. The
  // candidate's own release-check must accept those exact modes and group while production runs.
  const mirrorServiceLayout = async (preflightHome: string) => {
    for (const relative of ["", "state", "state/member-files"]) {
      const source = await lstat(path.join(home, relative)).catch((error: unknown) => {
        if (relative && (error as NodeJS.ErrnoException).code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
      if (!source) {
        continue;
      }
      const target = path.join(preflightHome, relative);
      await mkdir(target, { recursive: true, mode: 0o700 });
      await chown(target, -1, source.gid);
      await chmod(target, source.mode & 0o7777);
    }
    await mkdir(path.join(preflightHome, "state/users"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(preflightHome, "secrets"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(preflightHome, "secrets/storage-key"), randomBytes(32), {
      flag: "wx",
      mode: 0o600,
    });
  };
  const metadata = async (directory: string) =>
    parsePackageMetadata(JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")));
  const entrySocket = path.join(home, "config/entry-control.sock");
  const generationFile = path.join(releases, "generation.json");
  const forwardArchive = path.join(releases, "failed-candidate.tar");
  const forwardRecord = path.join(releases, "forward-generation.next");
  type Generation = { sourceCommit: string; transportSha256: string; predecessor: string | null };
  type GenerationPhase = "prepared" | "checked" | "retiring";
  const generationRecord = (generation: Generation, phase: GenerationPhase) => ({
    schemaVersion: 1,
    operation: generationOperation,
    kind: "backend",
    sourceCommit: generation.sourceCommit,
    transportSha256: generation.transportSha256,
    predecessor: generation.predecessor,
    phase,
  });
  const generationPins = (sourceCommit: string, transportSha256: string) => {
    if (!sourcePattern.test(sourceCommit) || !digestPattern.test(transportSha256)) {
      throw new Error("Select the full reviewed source commit and artifact SHA256.");
    }
  };
  // Null only for a legacy installation without a release manifest.
  const installedManifest = async (directory: string) => {
    const file = path.join(directory, "grogu-release.json");
    try {
      await regular(file);
    } catch (error) {
      if (missing(error)) {
        return null;
      }
      throw error;
    }
    const manifest: unknown = JSON.parse(await readFile(file, readOptions));
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("sourceCommit" in manifest) ||
      typeof manifest.sourceCommit !== "string" ||
      !sourcePattern.test(manifest.sourceCommit)
    ) {
      throw new Error("An installed release manifest is invalid. Inspect the release.");
    }
    return {
      kind: "kind" in manifest ? manifest.kind : undefined,
      sourceCommit: manifest.sourceCommit,
      guestPins: "guestPins" in manifest ? manifest.guestPins : undefined,
      guestBuildSha256: "guestBuildSha256" in manifest ? manifest.guestBuildSha256 : undefined,
    };
  };
  // Only the record that preparation wrote for this exact generation is accepted. Resume never
  // creates one, so staging from an unrecorded preparation stays outside its custody.
  const readGeneration = async () => {
    let value: unknown;
    try {
      await regular(generationFile);
      value = JSON.parse(await readFile(generationFile, "utf8"));
    } catch (error) {
      if (missing(error)) {
        throw new Error(
          "No prepared generation record matches this release. Inspect the release; do not create one.",
          { cause: error },
        );
      }
      value = undefined;
    }
    const predecessor =
      typeof value === "object" && value !== null && "predecessor" in value
        ? value.predecessor
        : undefined;
    if (
      (predecessor === null ||
        (typeof predecessor === "string" && sourcePattern.test(predecessor))) &&
      typeof value === "object" &&
      value !== null &&
      "sourceCommit" in value &&
      typeof value.sourceCommit === "string" &&
      sourcePattern.test(value.sourceCommit) &&
      "transportSha256" in value &&
      typeof value.transportSha256 === "string" &&
      digestPattern.test(value.transportSha256)
    ) {
      const { sourceCommit, transportSha256 } = value;
      const generation = { sourceCommit, transportSha256, predecessor };
      for (const phase of ["prepared", "checked", "retiring"] as const) {
        if (isDeepStrictEqual(value, generationRecord(generation, phase))) {
          return { generation, phase };
        }
      }
    }
    throw new Error(
      "A different or invalid generation record requires its deployment owner. Keep maintenance active.",
    );
  };
  const pinnedGeneration = async (sourceCommit: string, transportSha256: string) => {
    const record = await readGeneration();
    if (
      record.generation.sourceCommit !== sourceCommit ||
      record.generation.transportSha256 !== transportSha256
    ) {
      throw new Error(
        "A different or invalid generation record requires its deployment owner. Keep maintenance active.",
      );
    }
    return record;
  };
  const persistGeneration = async (
    record: ReturnType<typeof generationRecord>,
    replace: boolean,
    staged = `${generationFile}.${randomUUID()}`,
  ) => {
    await writeFile(staged, `${JSON.stringify(record)}\n`, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    try {
      if (replace) {
        await rename(staged, generationFile);
      } else {
        // link() refuses an existing record, so preparation never overwrites another generation.
        await link(staged, generationFile);
        await rm(staged);
      }
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    await syncReleaseDirectory();
    if (!isDeepStrictEqual(JSON.parse(await readFile(generationFile, "utf8")), record)) {
      throw new Error("The generation record did not persist. Keep maintenance active.");
    }
  };
  // Revalidates the prepared record against the promoted layout. archived is true while the exact
  // transport archive remains to be retired.
  const verifyGeneration = async (sourceCommit: string, transportSha256: string) => {
    const { generation, phase } = await pinnedGeneration(sourceCommit, transportSha256);
    for (const directory of [releases, service]) {
      if (!(await lstat(directory)).isDirectory()) {
        throw new Error("The release layout is not a settled promotion. Keep maintenance active.");
      }
    }
    if ((await readdir(releases)).some((name) => !promotedEntries.has(name))) {
      throw new Error(
        "Unrelated or partial release staging requires inspection. Keep maintenance active.",
      );
    }
    const installed = await installedManifest(service);
    if (installed?.kind !== "backend" || installed.sourceCommit !== sourceCommit) {
      throw new Error(
        "The installed release is not the exact promoted generation. Keep maintenance active.",
      );
    }
    const retiredLayout = await releaseLayout(displaced);
    const forwardLayout = await releaseLayout(forwardDisplaced);
    if (
      (retiredLayout && !retiredLayout.isDirectory()) ||
      (forwardLayout && !forwardLayout.isDirectory()) ||
      (phase !== "retiring" &&
        (!retiredLayout ||
          ((await installedManifest(displaced))?.sourceCommit ?? null) !== generation.predecessor))
    ) {
      throw new Error(
        "The displaced release differs from the prepared generation. Keep maintenance active.",
      );
    }
    const archive = path.join(releases, "candidate.tar");
    try {
      await regular(archive);
    } catch (error) {
      if (!missing(error)) {
        throw error;
      }
      if (phase === "retiring") {
        return { generation, phase, archived: false };
      }
      throw new Error(
        "The exact transport archive is missing without a retirement record. Keep maintenance active.",
        { cause: error },
      );
    }
    if ((await digest(archive)) !== transportSha256) {
      throw new Error(
        "The retained archive differs from the exact promoted generation. Keep maintenance active.",
      );
    }
    return { generation, phase, archived: true };
  };
  const probe = async () => {
    const result = await callProtectedDeploymentControl(entrySocket, "probe", "entry");
    if (
      typeof result !== "object" ||
      result === null ||
      !("maintenance" in result) ||
      typeof result.maintenance !== "boolean" ||
      !("runtime" in result) ||
      (result.runtime !== "ready" && result.runtime !== "unavailable")
    ) {
      throw new Error("The release entry returned an invalid probe. Keep maintenance active.");
    }
    return { maintenance: result.maintenance, runtimeReady: result.runtime === "ready" };
  };
  const releaseLayout = (directory: string) =>
    lstat(directory).catch((error: unknown) => {
      if (!missing(error)) {
        throw error;
      }
      return undefined;
    });
  const removeDisplaced = () =>
    timeReleasePhase("remove-displaced", async () => {
      await rm(displaced, { recursive: true, force: true });
      await rm(forwardDisplaced, { recursive: true, force: true });
    });
  // The predecessor is needed only until the promoted generation is ready.
  const promote = async () => {
    if (await releaseLayout(displaced)) {
      throw new Error("Unsettled displaced code blocks backend promotion.");
    }
    await timeReleasePhase("promote-renames", async () => {
      await rename(service, displaced);
      try {
        await rename(candidate, service);
      } catch (error) {
        await rename(displaced, service);
        throw error;
      }
    });
  };
  const clearMaintenance = async () => {
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      try {
        await callProtectedDeploymentControl(entrySocket, "ready", "entry");
        return;
      } catch (error) {
        if (Date.now() >= deadline) {
          throw new Error(
            "Runtime readiness did not finish within 10 minutes. Keep maintenance active.",
            { cause: error },
          );
        }
        await pause();
      }
    }
  };
  return {
    // Checks the successor without running a check against the failed installation.
    async forward(
      failedSource: string,
      failedSha256: string,
      sourceCommit: string,
      sha256: string,
      input: NodeJS.ReadableStream,
    ) {
      generationPins(failedSource, failedSha256);
      generationPins(sourceCommit, sha256);
      if (sourceCommit === failedSource) {
        throw new Error("Forward recovery requires a separately qualified successor.");
      }
      const state = await probe();
      if (!state.maintenance || state.runtimeReady) {
        throw new Error(
          "Forward recovery requires active maintenance and a stopped runtime. Inspect the release first.",
        );
      }
      await requireForwardRuntimeStopped(runLaunchctl);
      const { generation, phase } = await readGeneration();
      if (phase === "retiring") {
        throw new Error("A generation that reached retirement must finish with resume.");
      }
      const archive = path.join(releases, "candidate.tar");
      const preflightHome = path.join(releases, "preflight-home");
      const entries = await readdir(releases);
      const setAside = entries.includes(path.basename(forwardArchive));
      const allowed = setAside
        ? new Set([
            ...promotedEntries,
            "candidate",
            path.basename(forwardArchive),
            path.basename(forwardRecord),
            path.basename(preflightHome),
          ])
        : promotedEntries;
      if (entries.some((name) => !allowed.has(name))) {
        throw new Error("Unrelated release staging prevents forward recovery.");
      }
      const successor = { sourceCommit, transportSha256: sha256, predecessor: failedSource };
      const recordedSuccessor = isDeepStrictEqual(generation, successor);
      if (
        !recordedSuccessor &&
        (generation.sourceCommit !== failedSource || generation.transportSha256 !== failedSha256)
      ) {
        throw new Error("The retained generation does not match the forward recovery pins.");
      }
      if (setAside) {
        await regular(forwardArchive);
        if ((await digest(forwardArchive)) !== failedSha256) {
          throw new Error("The retained failed archive does not match forward recovery.");
        }
      } else {
        await verifyGeneration(generation.sourceCommit, generation.transportSha256);
        if (recordedSuccessor) {
          return;
        }
        await rename(archive, forwardArchive);
        await syncReleaseDirectory();
      }
      const installedManifestNow = await installedManifest(service);
      if (installedManifestNow?.sourceCommit === failedSource && !recordedSuccessor) {
        // Restart preparation from the pinned input while the failed code is still installed.
        await rm(candidate, { recursive: true, force: true });
        await rm(preflightHome, { recursive: true, force: true });
        await rm(archive, { force: true });
        try {
          await this.prepare("backend", sourceCommit, sha256, input, {
            forward: installedManifestNow,
          });
          await check("forward", candidate);
        } catch (error) {
          await rm(candidate, { recursive: true, force: true });
          await rm(archive, { force: true });
          // A prior interrupted swap can already have retired the older predecessor.
          if (
            (await releaseLayout(displaced)) &&
            ((await installedManifest(displaced))?.sourceCommit ?? null) === generation.predecessor
          ) {
            await rename(forwardArchive, archive);
            await syncReleaseDirectory();
          }
          throw error;
        }
        if (await releaseLayout(displaced)) {
          const retained = await releaseLayout(forwardDisplaced);
          if (!retained) {
            await mkdir(forwardDisplaced, { mode: 0o700 });
          } else if (!retained.isDirectory()) {
            throw new Error("The forward retirement directory is not a directory.");
          }
          const replaced = path.join(forwardDisplaced, failedSource);
          if (await releaseLayout(replaced)) {
            throw new Error("The failed generation already holds displaced code.");
          }
          await rename(displaced, replaced);
          await syncReleaseDirectory(forwardDisplaced);
          await syncReleaseDirectory();
        }
        await promote();
      } else if (!(await releaseLayout(service)) && !recordedSuccessor) {
        const failed = await installedManifest(displaced);
        const next = await installedManifest(candidate);
        if (
          failed?.sourceCommit !== failedSource ||
          next?.sourceCommit !== sourceCommit ||
          !forwardGuestMatch(next, failed)
        ) {
          throw new Error("The interrupted forward swap does not match the retained releases.");
        }
        await regular(archive);
        if ((await digest(archive)) !== sha256) {
          throw new Error("The staged successor archive does not match forward recovery.");
        }
        await rename(candidate, service);
      } else if (installedManifestNow?.sourceCommit !== sourceCommit) {
        throw new Error("The installed backend does not match the forward recovery pins.");
      }
      await regular(archive);
      const failed = await installedManifest(displaced);
      const next = await installedManifest(service);
      if (
        (await digest(archive)) !== sha256 ||
        failed?.sourceCommit !== failedSource ||
        next?.sourceCommit !== sourceCommit ||
        !forwardGuestMatch(next, failed) ||
        (await releaseLayout(candidate)) ||
        (await releaseLayout(preflightHome))
      ) {
        throw new Error("The promoted successor does not match the forward recovery pins.");
      }
      await rm(forwardRecord, { force: true });
      if (!recordedSuccessor) {
        await syncReleaseDirectory(home);
        await persistGeneration(generationRecord(successor, "prepared"), true, forwardRecord);
      }
      await rm(forwardArchive);
      await syncReleaseDirectory();
    },
    async prepare(
      kind: "backend" | "frontend",
      sourceCommit: string,
      sha256: string,
      input: NodeJS.ReadableStream,
      options?: {
        forward?: { guestPins?: unknown; guestBuildSha256?: unknown };
        installedGuestPins?: unknown;
      },
    ) {
      const frontend = kind === "frontend" ? path.join(home, ".frontend-release") : null;
      const archive = path.join(frontend ?? releases, "candidate.tar");
      const unpacked = frontend ? path.join(frontend, "candidate") : candidate;
      await mkdir(releases, { recursive: true, mode: 0o700 });
      const owners: [string, string][] = [
        [candidate, "An existing candidate requires its deployment owner. Do not overwrite it."],
      ];
      if (!options?.forward) {
        owners.push([
          generationFile,
          "An unsettled backend generation requires its deployment owner. Do not overwrite it.",
        ]);
        if (!frontend) {
          owners.push([displaced, "An unsettled displaced backend requires its deployment owner."]);
          owners.push([
            forwardDisplaced,
            "An unsettled forward release requires its deployment owner.",
          ]);
        }
      }
      for (const [owned, message] of owners) {
        try {
          await lstat(owned);
          throw new Error(message);
        } catch (error) {
          if (!missing(error)) {
            throw error;
          }
        }
      }
      // The generation record binds the installed release before promotion displaces it.
      const predecessor =
        kind === "backend" ? ((await installedManifest(service))?.sourceCommit ?? null) : null;
      if (frontend) {
        // The native publication lock owns this slot, outside the backend's maintenance state.
        await rm(frontend, { recursive: true, force: true });
        await mkdir(frontend, { mode: 0o700 });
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
        const manifest = await extractProtectedRelease(archive, unpacked, {
          kind,
          sourceCommit,
          sha256,
        });
        ownsCandidate = true;
        if (frontend) {
          await publishProtectedClient(unpacked, path.join(home, "client"));
          await rm(frontend, { recursive: true });
          return;
        }
        if (
          options?.forward &&
          !forwardGuestMatch(
            {
              guestPins: "guestPins" in manifest ? manifest.guestPins : undefined,
              guestBuildSha256:
                "guestBuildSha256" in manifest ? manifest.guestBuildSha256 : undefined,
            },
            options.forward,
          )
        ) {
          throw new Error("Forward recovery cannot change the failed backend's guest build.");
        }
        if (
          options &&
          "installedGuestPins" in options &&
          !guestPinsMatch(
            "guestPins" in manifest ? manifest.guestPins : undefined,
            options.installedGuestPins,
          )
        ) {
          throw new Error(
            "The candidate guest pins do not match the installed guest. Use a paired release.",
          );
        }
        // Both native activation paths hold the deployment lock here, unlike operator preflight.
        const pins = "entry" in manifest ? manifest.entry : undefined;
        if (
          typeof pins !== "object" ||
          pins === null ||
          !("entrySha256" in pins) ||
          typeof pins.entrySha256 !== "string" ||
          !digestPattern.test(pins.entrySha256) ||
          !("releaseSha256" in pins) ||
          typeof pins.releaseSha256 !== "string" ||
          !digestPattern.test(pins.releaseSha256)
        ) {
          throw new Error("Backend archive requires reviewed entry code digests.");
        }
        if (
          (await entryCodeDigest(path.join(home, "entry/entry.mjs"))) !== pins.entrySha256 ||
          (await entryCodeDigest(path.join(home, "entry/release.mjs"))) !== pins.releaseSha256
        ) {
          throw new Error(
            "Installed entry pair differs from the backend archive. Synchronize entry before retrying.",
          );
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
        const pnpm = path.join(home, "runtime/pnpm/lib/node_modules/pnpm/bin/pnpm.mjs");
        const packageContext = {
          cwd: candidate,
          env: { HOME: home, PATH: environment.PATH },
          maxBuffer: 4 * 1024 * 1024,
        };
        await execute(node, [pnpm, "install", "--frozen-lockfile", "--ignore-scripts"], {
          ...packageContext,
          timeout: 30 * 60_000,
        });
        try {
          await execute(node, [pnpm, "store", "prune"], {
            ...packageContext,
            timeout: 5 * 60_000,
          });
        } catch {
          process.stderr.write(
            "Protected pnpm store prune failed or timed out; continuing release preparation.\n",
          );
        }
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
          await mirrorServiceLayout(preflightHome);
          await execute(
            node,
            ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "release-check"],
            {
              cwd: candidate,
              env: {
                HOME: preflightHome,
                PATH: environment.PATH,
                OPENCLAW_STATE_DIR: path.join(preflightHome, "state"),
                OPENCLAW_CONFIG_PATH: path.join(preflightHome, "config/openclaw.json"),
              },
              timeout: 10 * 60_000,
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
        const [legacyPrevious, legacyReceipt] = legacyReleaseFiles;
        const oldCode = await releaseLayout(legacyPrevious);
        const oldReceipt = await releaseLayout(legacyReceipt);
        if (oldCode || oldReceipt) {
          const state = await probe();
          if (
            (oldCode && !oldCode.isDirectory()) ||
            (oldReceipt && !oldReceipt.isFile()) ||
            state.maintenance ||
            !state.runtimeReady
          ) {
            throw new Error(
              "Cannot retire legacy release files while the installed backend is unsettled.",
            );
          }
          await rm(legacyPrevious, { recursive: true, force: true });
          await rm(legacyReceipt, { force: true });
        }
        if (!options?.forward) {
          await persistGeneration(
            generationRecord({ sourceCommit, transportSha256: sha256, predecessor }, "prepared"),
            false,
          );
        }
      } catch (error) {
        if (frontend) {
          await rm(frontend, { recursive: true, force: true });
        } else {
          if (ownsCandidate) {
            await rm(candidate, { recursive: true, force: true });
          }
          if (ownsArchive) {
            await rm(archive, { force: true });
          }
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
      const result = await timeReleasePhase("drain", () =>
        callProtectedDeploymentControl(path.join(home, "config/runtime-control.sock"), "drain"),
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
    },
    async activate(predecessorMoved = false) {
      const installedTiming = await check(
        "activate-installed",
        predecessorMoved ? displaced : service,
      );
      const candidateTiming = await check("activate-candidate", candidate);
      if (predecessorMoved) {
        await timeReleasePhase("promote-renames", () => rename(candidate, service));
      } else {
        await promote();
      }
      forwardReleaseCheckTiming("activate-installed-body", installedTiming);
      forwardReleaseCheckTiming("activate-candidate-body", candidateTiming);
    },
    async settlePairedPreparation() {
      const entries = await readdir(releases).catch((error: unknown) => {
        if (missing(error)) {
          return [];
        }
        throw error;
      });
      if (entries.some((name) => name !== "previous" && name !== "rollback-preparation.json")) {
        throw new Error("Preparation left an unsettled release. Inspect its deployment owner.");
      }
      await clearMaintenance();
    },
    async activatePaired(sourceCommit: string, transportSha256: string) {
      generationPins(sourceCommit, transportSha256);
      const state = await probe();
      if (!state.maintenance || state.runtimeReady) {
        throw new Error("Paired promotion requires maintenance and a stopped runtime.");
      }
      const installed = await installedManifest(service);
      if (installed?.sourceCommit === sourceCommit) {
        await verifyGeneration(sourceCommit, transportSha256);
        return;
      }
      const { generation, phase } = await pinnedGeneration(sourceCommit, transportSha256);
      const next = await installedManifest(candidate);
      const archive = path.join(releases, "candidate.tar");
      await regular(archive);
      const serviceLayout = await lstat(service).catch((error: unknown) => {
        if (missing(error)) {
          return undefined;
        }
        throw error;
      });
      const predecessorMoved = serviceLayout === undefined;
      const predecessor = predecessorMoved
        ? (await lstat(displaced)).isDirectory() &&
          (await installedManifest(displaced))?.sourceCommit
        : serviceLayout.isDirectory() && (installed?.sourceCommit ?? null);
      if (
        phase !== "prepared" ||
        predecessor !== generation.predecessor ||
        !(await lstat(candidate)).isDirectory() ||
        next?.kind !== "backend" ||
        next.sourceCommit !== sourceCommit ||
        (await digest(archive)) !== transportSha256
      ) {
        throw new Error("Paired promotion does not match the retained candidate and predecessor.");
      }
      await this.activate(predecessorMoved);
    },
    async ready() {
      if (
        (await releaseLayout(displaced)) ||
        (await releaseLayout(forwardDisplaced)) ||
        (await releaseLayout(forwardArchive))
      ) {
        throw new Error("Resume the promoted backend before clearing maintenance.");
      }
      await clearMaintenance();
      await rm(path.join(releases, "candidate.tar"), { force: true });
      await rm(candidate, { recursive: true, force: true });
      // Last, so a rerun of ready can finish an interrupted cleanup.
      await rm(generationFile, { force: true });
    },
    // Stopped phase: binds the recorded promoted generation before the native start.
    async resumeCheck(sourceCommit: string, transportSha256: string) {
      generationPins(sourceCommit, transportSha256);
      const state = await probe();
      if (!state.maintenance || state.runtimeReady) {
        throw new Error(
          "Resume requires active maintenance and a stopped runtime. Inspect the release first.",
        );
      }
      const { generation, phase } = await verifyGeneration(sourceCommit, transportSha256);
      // release-check also refuses while the listener owns state.
      await check("resume", service);
      const next = phase === "prepared" ? "checked" : phase;
      if (next !== phase) {
        await persistGeneration(generationRecord(generation, next), true);
      }
      process.stdout.write(`${JSON.stringify(generationRecord(generation, next))}\n`);
    },
    // Started phase: wait for readiness before retiring the exact release inputs.
    async resume(sourceCommit: string, transportSha256: string) {
      generationPins(sourceCommit, transportSha256);
      const { generation, phase } = await verifyGeneration(sourceCommit, transportSha256);
      if (phase === "prepared") {
        throw new Error("Run resume-check while the runtime is stopped before resume.");
      }
      const deadline = Date.now() + 10 * 60_000;
      for (;;) {
        const state = await probe().catch(() => undefined);
        if (state && !state.maintenance) {
          throw new Error(
            "Maintenance is not active. Use the native resume command or inspect the release.",
          );
        }
        if (state?.runtimeReady) {
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            "Runtime readiness did not finish within 10 minutes. Keep maintenance active.",
          );
        }
        await pause();
      }
      const retiring = generationRecord(generation, "retiring");
      if (phase === "checked") {
        await persistGeneration(retiring, true);
      }
      await removeDisplaced();
      if ((await verifyGeneration(sourceCommit, transportSha256)).archived) {
        await rm(path.join(releases, "candidate.tar"));
      }
      await syncReleaseDirectory();
      await clearMaintenance();
      await rm(generationFile);
      process.stdout.write(`${JSON.stringify({ ...retiring, phase: "ready" })}\n`);
    },
    // Healthy phase: resume retired the archive and cleared maintenance, then stopped before it
    // removed the record. Settles without stopping the ready runtime.
    async resumeSettle(sourceCommit: string, transportSha256: string) {
      generationPins(sourceCommit, transportSha256);
      const { generation, phase, archived } = await verifyGeneration(sourceCommit, transportSha256);
      if (
        phase !== "retiring" ||
        archived ||
        (await releaseLayout(displaced)) ||
        (await releaseLayout(forwardDisplaced))
      ) {
        throw new Error(
          "Only a retired generation can settle while the runtime runs. Inspect the release.",
        );
      }
      const state = await probe();
      if (state.maintenance || !state.runtimeReady) {
        throw new Error(
          "Settle requires cleared maintenance and a ready runtime. Inspect the release; the record remains.",
        );
      }
      await rm(generationFile);
      process.stdout.write(
        `${JSON.stringify({ ...generationRecord(generation, "retiring"), phase: "ready" })}\n`,
      );
    },
    async resumeLoaded(sourceCommit: string, transportSha256: string) {
      if ((await probe()).maintenance) {
        return await this.resume(sourceCommit, transportSha256);
      }
      return await this.resumeSettle(sourceCommit, transportSha256);
    },
    async resumePaired(sourceCommit: string, transportSha256: string) {
      generationPins(sourceCommit, transportSha256);
      const retained = await lstat(generationFile).catch((error: unknown) => {
        if (missing(error)) {
          return undefined;
        }
        throw error;
      });
      if (retained) {
        await this.resumeLoaded(sourceCommit, transportSha256);
        return;
      }
      // The paired lock still binds the artifact after resume retires its generation record.
      const installed = await installedManifest(service);
      if (installed?.kind !== "backend" || installed.sourceCommit !== sourceCommit) {
        throw new Error("The settled backend does not match the paired release.");
      }
      await this.settlePairedPreparation();
    },
  };
}
